import type { Notice } from "../sources/crossref.js";
import { normalizeText } from "../sources/text.js";
import { numericValue, type Evidence } from "../workspace/evidence.js";
import { hasEntity, hasValueChange, matchingChanges, type MatchChange } from "./changes.js";
import type { Interpretation } from "./interpret.js";

export type Decision = {
  row: Evidence;
  outcome: "affected" | "review" | "unaffected";
  hold: boolean;
  reason: string;
  change?: MatchChange;
};

export function noticeType(notice: Notice): string {
  return notice.type.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

export function selectNotice(notices: Notice[]): Notice | undefined {
  return [...notices].sort((a, b) => Number(noticeType(b) === "retraction") - Number(noticeType(a) === "retraction")
    || (b.date ?? "").localeCompare(a.date ?? "") || a.doi.localeCompare(b.doi))[0];
}

function unit(value: string): string {
  const key = normalizeText(value).toLowerCase().replace(/[\s._-]+/g, "");
  if (/^(?:°?c|°?celsius|deg(?:ree)?s?°?c(?:elsius)?)$/.test(key)) return "celsius";
  if (/^(?:percent|percentage|%)$/.test(key)) return "%";
  if (/^(?:hectares?|ha)$/.test(key)) return "ha";
  if (/^(?:counts?|number|#)$/.test(key)) return "";
  if (/^(?:(?:numberof|countof)?cohorts?|cohortcount)$/.test(key)) return "cohort";
  return key;
}

const stopWords = new Set(["a", "an", "and", "at", "by", "for", "from", "in", "of", "on", "the", "to", "with"]);
export function tokens(text: string): Set<string> {
  return new Set((normalizeText(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(token => !stopWords.has(token)).map(token => token.length >= 5 && /[^s]s$/.test(token) ? token.slice(0, -1) : token));
}

export function overlap(left: Set<string>, right: Set<string>): number {
  return [...left].filter(token => right.has(token)).length;
}

function sameValue(left: string, right: string | number | null): boolean {
  if (right === null) return false;
  const before = numericValue(left);
  return before === undefined ? normalizeText(left) === normalizeText(String(right)) : before === numericValue(String(right));
}

const ordinalWords = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth",
  "eleventh", "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth", "seventeenth", "eighteenth", "nineteenth"];
const tens = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const ordinals = new Map(ordinalWords.map((word, index) => [word, String(index + 1)]));
for (const [index, ten] of tens.entries()) {
  const base = (index + 2) * 10;
  ordinals.set(ten.replace(/y$/, "ieth"), String(base));
  for (const [digit, word] of ordinalWords.slice(0, 9).entries()) ordinals.set(ten + "-" + word, String(base + digit + 1));
}
const ordinal = `(?:\\d+(?:st|nd|rd|th)|${[...ordinals.keys()].sort((a, b) => b.length - a.length).join("|").replaceAll("-", "[- ]")})`;
const coordinate = "(row|table|figure|page|column|section|panel)";
const labelFirst = new RegExp(`\\b${coordinate}\\s+(?:no\\.\\s*)?(${ordinal}|[a-z]*\\d+[a-z]?)\\b`, "g");
const ordinalFirst = new RegExp(`\\b(${ordinal})\\s+${coordinate}\\b`, "g");
const generic = new Set(["row", "rows", "table", "figure", "column", "section", "panel", "number", "count", "value", "values", "result", "data"]);

function describe(text: string): { words: Set<string>; locations: Set<string> } {
  const lower = normalizeText(text).toLowerCase();
  const locations = new Set<string>();
  const add = (name: string, index: string) => {
    const label = ordinals.get(index.replaceAll(" ", "-")) ?? index.replace(/^(\d+)(?:st|nd|rd|th)$/, "$1");
    locations.add(name + ":" + label);
    return " ";
  };
  const description = lower.replace(labelFirst, (_match, name: string, index: string) => add(name, index))
    .replace(ordinalFirst, (_match, index: string, name: string) => add(name, index));
  return { words: new Set([...tokens(description)].filter(token => !generic.has(token) && !/^\d+$/.test(token))),
    locations };
}

function conflicts(left: Set<string>, right: Set<string>): boolean {
  return [...left].some(location => {
    const name = location.slice(0, location.indexOf(":") + 1);
    return [...right].some(other => other.startsWith(name)) &&
      ![...left].some(other => other.startsWith(name) && right.has(other));
  });
}

function rowDescription(row: Evidence) {
  return describe([row.quantity, row.scenario, row.unit, unit(row.unit)].join(" "));
}

function changeDescription(change: MatchChange) {
  return describe([change.location, change.quantity, change.scenario, change.entity].join(" "));
}

function related(change: MatchChange, row: Evidence): boolean {
  const { words, locations } = changeDescription(change);
  const other = rowDescription(row);
  return overlap(describe(change.quantity).words, describe(row.quantity).words) > 0 ||
    (!conflicts(locations, other.locations) && (overlap(words, other.words) > 0 || overlap(locations, other.locations) > 0));
}

function score(change: MatchChange, row: Evidence): number | undefined {
  const changeUnit = unit(change.unit), rowUnit = unit(row.unit);
  if (change.newValue === null || (changeUnit && rowUnit && changeUnit !== rowUnit)) return;
  const description = changeDescription(change);
  const other = rowDescription(row);
  const locationMatch = overlap(description.locations, other.locations);
  if (conflicts(description.locations, other.locations)) return;
  const wordsMatch = overlap(description.words, other.words);
  const unitMatch = overlap(describe(change.unit).words, other.words);
  const quantityMatch = overlap(describe(change.quantity).words, other.words);
  const scenario = describe(change.scenario).words;
  const scenarioInQuantity = overlap(scenario, describe(row.quantity).words);
  const scenarioMatch = overlap(scenario, other.words);
  const entity = change.entity?.replace(/\s+(?:program(?:me)?|group|arm|cohort)$/i, "");
  const entityInQuantity = !!entity && hasEntity(row.quantity, entity);
  if (entity && !entityInQuantity && !hasEntity(row.scenario, entity) && !hasEntity(row.unit, entity)) return;
  if (!quantityMatch && !scenarioMatch && wordsMatch < 2 && !entity && !(locationMatch > 1 && unitMatch)) return;
  if (change.oldValue === null) {
    if (description.locations.size ? !locationMatch : !(quantityMatch && (entity || scenarioMatch))) return;
  } else if (!sameValue(row.value, change.oldValue) && !sameValue(row.value, change.newValue)) return;
  return Number(entityInQuantity) * 20 + locationMatch * 5 + quantityMatch * 4 + scenarioInQuantity * 3 + wordsMatch + scenarioMatch + unitMatch;
}

function decision(row: Evidence, outcome: Decision["outcome"], hold: boolean, reason: string, change?: MatchChange): Decision {
  return { row, outcome, hold, reason, change };
}

export function matchNotice(notice: Notice, interpretation: Interpretation, rows: Evidence[]): Decision[] {
  const type = noticeType(notice);
  const record = interpretation.status === "interpreted" ? interpretation.record : undefined;
  const kind = ["correction", "retraction", "expression_of_concern"].includes(type) ? type : record?.kind ?? type;
  const results = rows.filter(row => row.role === "result");
  const changes = kind === "correction" ? record?.changes.flatMap(matchingChanges) ?? [] : [];
  const valueChanges = changes.filter(hasValueChange);
  const verified = valueChanges.filter(change => change.verified);
  const textOnly = changes.length > 0 && valueChanges.length === 0;
  const matches = new Map<string, Decision>();
  let accountedFor = verified.length > 0 && verified.length === valueChanges.length;
  if (kind === "correction") {
    for (const change of verified) {
      const candidates = results.flatMap(row => {
        const rank = score(change, row);
        return rank === undefined ? [] : [{ row, rank }];
      }).sort((a, b) => b.rank - a.rank);
      const best = candidates.filter(candidate => candidate.rank === candidates[0]?.rank);
      if (best.length !== 1) accountedFor = false;
      for (const { row } of best) {
        const previous = matches.get(row.evidence_id);
        if (previous?.outcome === "review") continue;
        if (best.length > 1) {
          matches.set(row.evidence_id, decision(row, "review", true, "ambiguous correction: equally good evidence rows", change));
        } else if (!previous) {
          const next = sameValue(row.value, change.newValue) ? decision(row, "unaffected", false, "row already equals the corrected value", change)
            : decision(row, "affected", true, change.oldValue === null ? "verified correction matches location and quantity"
              : "row matches the original value in the verified correction", change);
          matches.set(row.evidence_id, next);
        } else if (previous.change && !sameValue(String(previous.change.newValue), change.newValue)) {
          accountedFor = false;
          matches.set(row.evidence_id, decision(row, "review", true, "ambiguous correction: conflicting changes for the evidence row"));
        }
      }
    }
  }
  return rows.map(row => {
    if (kind === "retraction") {
      if (row.role === "result") return decision(row, "affected", true, "retraction: row relies on a retracted result");
      if (row.role === "method") return decision(row, "review", false, "retraction: method-only evidence needs review");
      return decision(row, "unaffected", false, "retraction: context row uses no retracted result");
    }
    if (kind === "correction") {
      if (row.role !== "result") return decision(row, "unaffected", false, `correction: ${row.role} row uses no corrected result`);
      if (textOnly && !changes.some(change => related(change, row))) {
        const descriptions = changes.map(change => {
          const location = change.location.trim();
          const quantity = change.quantity.trim();
          if (location && quantity && !location.toLowerCase().includes(quantity.toLowerCase())) return `${quantity} in ${location}`;
          return location || quantity || "text change";
        });
        return decision(row, "unaffected", false, `correction changes no value this row uses (${[...new Set(descriptions)].join(", ")})`);
      }
      const matched = matches.get(row.evidence_id);
      if (matched) return matched;
      if (textOnly || (accountedFor && changes.some(change => !hasValueChange(change) && related(change, row)))) {
        return decision(row, "review", true, "correction changes text related to this row");
      }
      if (accountedFor) return decision(row, "unaffected", false, "all verified correction changes are accounted for by other evidence rows");
      return decision(row, "review", true, "correction changes values that could not be matched; this row can't be ruled out");
    }
    if (row.role === "result" && (kind === "expression_of_concern" || interpretation.status === "unresolved")) {
      return decision(row, "review", true, kind === "expression_of_concern" ? "expression of concern about a cited result" : "notice interpretation unresolved");
    }
    return decision(row, "unaffected", false, `notice has no identified effect on ${row.role} evidence`);
  });
}

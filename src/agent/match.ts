import type { Notice } from "../sources/crossref.js";
import { normalizeText } from "../sources/text.js";
import { numericValue, type Evidence } from "../workspace/evidence.js";
import type { Interpretation, VerifiedChange } from "./interpret.js";

export type Decision = {
  row: Evidence;
  outcome: "affected" | "review" | "unaffected";
  hold: boolean;
  reason: string;
  change?: VerifiedChange;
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
  if (key === "cohorts") return "cohort";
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

function matchesLocation(location: string, row: Evidence): boolean {
  const rowText = normalizeText(row.quantity + " " + row.scenario).toLowerCase();
  const locationTokens = tokens(location);
  const coordinates = normalizeText(location).toLowerCase().match(/\b(?:table|figure|row|column|section)\s+[a-z]*\d+[a-z]*\b/g) ?? [];
  return locationTokens.size > 0 && overlap(locationTokens, tokens(rowText)) === locationTokens.size
    && coordinates.every(coordinate => rowText.replace(/\s+/g, " ").includes(coordinate));
}

function score(change: VerifiedChange, row: Evidence): number | undefined {
  if (unit(change.unit) !== unit(row.unit) || change.newValue === null) return;
  const rowQuantity = tokens(row.quantity);
  const rowScenario = tokens(row.scenario);
  const changeScenario = tokens(change.scenario);
  const scenarioInQuantity = overlap(changeScenario, rowQuantity);
  const scenarioInScenario = overlap(changeScenario, rowScenario);
  const quantityMatch = overlap(tokens(change.quantity), rowQuantity);
  const locationMatch = matchesLocation(change.location, row);
  if (!quantityMatch) return;
  if (changeScenario.size && rowScenario.size && !scenarioInQuantity && !scenarioInScenario) return;
  if (change.oldValue === null) {
    if (!locationMatch) return;
  } else if (!sameValue(row.value, change.oldValue) && !sameValue(row.value, change.newValue)) return;
  return quantityMatch * 5 + scenarioInQuantity * 3 + scenarioInScenario
    + overlap(tokens(change.location), rowScenario) + Number(locationMatch) * 2;
}

function decision(row: Evidence, outcome: Decision["outcome"], hold: boolean, reason: string, change?: VerifiedChange): Decision {
  return { row, outcome, hold, reason, change };
}

export function matchNotice(notice: Notice, interpretation: Interpretation, rows: Evidence[]): Decision[] {
  const type = noticeType(notice);
  const record = interpretation.status === "interpreted" ? interpretation.record : undefined;
  const kind = ["correction", "retraction", "expression_of_concern"].includes(type) ? type : record?.kind ?? type;
  const results = rows.filter(row => row.role === "result");
  const verified = record?.changes.filter(change => change.verified) ?? [];
  const matches = new Map<string, Decision>();
  if (kind === "correction") {
    for (const change of verified) {
      const candidates = results.flatMap(row => {
        const rank = score(change, row);
        return rank === undefined ? [] : [{ row, rank }];
      }).sort((a, b) => b.rank - a.rank);
      const best = candidates.filter(candidate => candidate.rank === candidates[0]?.rank);
      for (const { row } of best) {
        const previous = matches.get(row.evidence_id);
        const next = best.length > 1 ? decision(row, "review", true, "ambiguous correction: equally good evidence rows", change)
          : sameValue(row.value, change.newValue) ? decision(row, "unaffected", false, "row already equals the corrected value", change)
          : decision(row, "affected", true, change.oldValue === null ? "verified correction matches location and quantity"
            : "row matches the original value in the verified correction", change);
        if (!previous) matches.set(row.evidence_id, next);
        else if (previous.outcome !== next.outcome || previous.change?.newValue !== change.newValue) {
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
      if (!verified.length) return decision(row, "review", true, "correction exists, details not verified");
      return matches.get(row.evidence_id) ?? decision(row, "unaffected", false, "no verified correction matches this row");
    }
    if (row.role === "result" && (kind === "expression_of_concern" || interpretation.status === "unresolved")) {
      return decision(row, "review", true, kind === "expression_of_concern" ? "expression of concern about a cited result" : "notice interpretation unresolved");
    }
    return decision(row, "unaffected", false, `notice has no identified effect on ${row.role} evidence`);
  });
}

import { z } from "zod";
import { normalizeText } from "../sources/text.js";
import { numericValue } from "../workspace/evidence.js";

const valueSchema = z.union([z.number(), z.string()]).nullable();
const changeSchema = z.object({ location: z.string(), quantity: z.string(), scenario: z.string(), unit: z.string(),
  oldValue: valueSchema, newValue: valueSchema, quote: z.string() }).strict();
const recordFields = {
  kind: z.enum(["correction", "retraction", "expression_of_concern", "other"]),
  resultsAffected: z.enum(["yes", "no", "unclear"]),
};
export const changeRecordSchema = z.strictObject({ ...recordFields, changes: z.array(changeSchema) });
export const verifiedChangeRecordSchema = z.strictObject({ ...recordFields,
  changes: z.array(changeSchema.extend({ verified: z.boolean(), reason: z.string() })) });
export type ChangeRecord = z.infer<typeof changeRecordSchema>;
export type Change = z.infer<typeof changeSchema>;
export type VerifiedChange = z.infer<typeof verifiedChangeRecordSchema>["changes"][number];
export type VerifiedChangeRecord = z.infer<typeof verifiedChangeRecordSchema>;

const number = String.raw`[+\-−]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:e[+\-]?\d+)?`;
const numericPattern = new RegExp(String.raw`(?<![\p{L}\p{N}.])${number}(?![\p{L}\p{N}]|\.\d)`, "giu");
const list = new RegExp(String.raw`^${number}(?:\s*(?:[,;/]\s*(?:and\s+)?|\band\b\s*)${number})+$`, "iu");
const entity = String.raw`\p{L}[\p{L}\p{N}_-]*(?:\s+(?!(?:and|or|in|of|for|were|was|respectively)\b)[\p{L}\p{N}][\p{L}\p{N}_-]*){0,3}`;
const valueFirst = new RegExp(String.raw`(?<![\p{L}\p{N}.])(${number})(?:\s+for\s+(${entity})|\s*\(\s*(${entity})\s*\))`, "giu");
const entityFirst = new RegExp(String.raw`(?:^|[,;]|\band\b)\s*(${entity})\s*[:=]\s*(${number})(?![\p{L}\p{N}]|\.\d)`, "giu");
const reference = /\b(?:fig(?:ure)?s?|tables?|pages?|pp?)\.?\s+(?:(?:no\.?|#)\s*)?[a-z]?\d+[a-z]?(?:\s*[-–—]\s*[a-z]?\d+[a-z]?)?\b/giu;
const referenceQuantity = /^(?:(?:supplementary|extended data) )?(?:fig(?:ure)?s?|tables?|pages?)(?: (?:numbers?|labels?|references?|captions?))?$/iu;
type Pair = { entity: string; value: number };

function normalized(text: string): string {
  return normalizeText(text).replace(/\s+/gu, " ");
}

export function valueMatches(text: string, value: string | number): RegExpMatchArray[] {
  const amount = numericValue(String(value));
  if (amount !== undefined) return [...text.matchAll(numericPattern)].filter(match => numericValue(match[0]) === amount);
  const literal = String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return literal ? [...text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, "gu"))] : [];
}

export function hasValueChange(change: Change): boolean {
  const unit = normalized(change.unit).toLowerCase();
  const referenceLabel = referenceQuantity.test(normalized(change.quantity));
  return [change.oldValue, change.newValue].some(value => {
    if (value === null) return false;
    const text = normalized(String(value)).replace(reference, " ").trim();
    if (numericValue(text) !== undefined) return !referenceLabel && unit !== "text";
    const amount = unit && unit !== "text" && text.toLowerCase().endsWith(unit) ? text.slice(0, -unit.length) : text;
    return amount.match(numericPattern) !== null;
  });
}

function assignments(text: string): Pair[] {
  const following = Array.from(text.matchAll(valueFirst), ([, value, afterFor, inParentheses]) =>
    ({ entity: (afterFor ?? inParentheses).toLowerCase(), value: numericValue(value)! }));
  const pairs = following.length ? following : Array.from(text.matchAll(entityFirst), ([, label, value]) =>
    ({ entity: label.toLowerCase(), value: numericValue(value)! }));
  return pairs.filter(pair => pair.value !== undefined);
}

export function hasEntity(text: string, label: string): boolean {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(normalized(text));
}

// Pair grouped values only where the exact quote assigns each value to a distinct entity.
// undefined denotes a scalar, while an empty array denotes an unresolved group.
function valueGroup(value: Change["newValue"], quote: string, description = ""): Pair[] | undefined {
  if (value === null) return;
  const raw = normalized(String(value));
  const declared = assignments(raw);
  const quoted = assignments(quote);
  let pairs: Pair[];
  if (declared.length > 1) {
    const positions = declared.map(pair => quoted.findIndex(item => item.value === pair.value && hasEntity(item.entity, pair.entity)));
    if (positions.includes(-1) || new Set(positions).size !== declared.length) return [];
    pairs = declared;
  } else if (list.test(raw)) {
    const amounts = [...raw.matchAll(numericPattern)].map(match => numericValue(match[0]));
    pairs = quoted.filter(pair => amounts.includes(pair.value));
    const sorted = (values: (number | undefined)[]) => values.slice().sort((a, b) => (a ?? Infinity) - (b ?? Infinity));
    const actual = sorted(pairs.map(pair => pair.value));
    if (pairs.length !== amounts.length || sorted(amounts).some((amount, index) => amount !== actual[index])) return [];
  } else {
    const amount = numericValue(raw);
    if (amount === undefined) return;
    pairs = quoted.filter(pair => hasEntity(description, pair.entity));
    if (pairs.length < 2 || !pairs.some(pair => pair.value === amount)) return;
  }
  return new Set(pairs.map(pair => pair.entity)).size === pairs.length ? pairs : [];
}

function splitGroup(change: Change): (Change & { entity: string })[] | undefined {
  const quote = normalized(change.quote);
  const description = normalized([change.location, change.quantity, change.scenario].join(" "));
  const proposed = valueGroup(change.newValue, quote, description);
  if (!proposed) return;
  const original = change.oldValue === null ? undefined : valueGroup(change.oldValue, quote);
  if (change.oldValue !== null && (!original || original.length !== proposed.length
    || proposed.some(pair => !original.some(previous => previous.entity === pair.entity)))) return [];
  return proposed.map(pair => ({ ...change, entity: pair.entity, oldValue: original?.find(previous => previous.entity === pair.entity)?.value ?? null,
    newValue: pair.value }));
}

export type MatchChange = VerifiedChange & { entity?: string };

export function matchingChanges(change: VerifiedChange): MatchChange[] {
  const group = splitGroup(change);
  if (group?.length) return group.map(part => ({ ...part, verified: change.verified, reason: change.reason }));
  if (change.newValue === null) return [change];
  const amount = numericValue(String(change.newValue));
  const pairs = assignments(normalized(change.quote)).filter(pair => pair.value === amount);
  return pairs.length === 1 ? [{ ...change, entity: pairs[0].entity }] : [change];
}

function replacementQuote(change: Change, text: string, quote: string, start: number): string | undefined {
  if (change.oldValue === null || change.newValue === null || numericValue(String(change.oldValue)) === undefined ||
    numericValue(String(change.newValue)) === undefined || !/[‘“'"]/.test(text.charAt(start - 1))) return;
  const [old, duplicate] = valueMatches(quote, change.oldValue);
  if (!old || duplicate) return;
  const end = start + quote.length;
  // Require an explicit replacement of the quoted wording, with only the value changed.
  const replacement = /^\.?[’”'"]\.? The correct version (?:instead )?(?:states|reads) [‘“'"](.+?)[’”'"]/iu.exec(text.slice(end));
  if (!replacement) return;
  const corrected = replacement[1].replace(/\.$/u, "");
  const original = quote.replace(/\.$/u, "");
  if (valueMatches(corrected, change.newValue).some(({ 0: value, index = 0 }) =>
    corrected.slice(0, index) + old[0] + corrected.slice(index + value.length) === original)) {
    return text.slice(start - 1, end + replacement[0].length);
  }
}

export function verifyChanges(record: ChangeRecord, notice: string): VerifiedChange[] {
  const text = normalized(notice);
  return record.changes.map(change => {
    const quote = normalized(change.quote);
    const start = quote ? text.indexOf(quote) : -1;
    const group = splitGroup(change);
    const reason = start === -1 ? "quote missing from notice text"
      : group ? group.length ? undefined : "could not verify values for distinct entities in the quote"
      : change.newValue === null || !valueMatches(quote, change.newValue).length ? "new value missing from quote"
      : change.oldValue !== null && !valueMatches(quote, change.oldValue).length ? "old value missing from quote"
      : undefined;
    if (record.kind === "correction" && reason === "new value missing from quote") {
      const replacement = replacementQuote(change, text, quote, start);
      if (replacement) return { ...change, quote: replacement, verified: true, reason: "old and corrected wording appear together in notice text" };
    }
    return { ...change, verified: !reason, reason: reason ?? "quote and values appear in notice text" };
  });
}

import { doiPattern } from "../workspace/evidence.js";

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function arrayStart(text: string): number | undefined {
  const first = text.search(/\S/);
  if (text[first] === "[") return first;
  if (text[first] !== "{") return;
  const collection = /"(?:items|records|references|works|bibliography)"\s*:\s*\[/i.exec(text);
  if (collection) return collection.index + collection[0].length - 1;
}

function recover(text: string, first: number): { records: unknown[]; tail: string } {
  const records: unknown[] = [];
  let cursor = first + 1;
  while (cursor < text.length) {
    while (/\s/.test(text[cursor] ?? "")) cursor++;
    if (cursor >= text.length) break;
    const start = cursor;
    const closer: string[] = [];
    let quoted = false;
    let escaped = false;
    for (; cursor < text.length; cursor++) {
      const character = text[cursor];
      if (quoted) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') quoted = false;
      } else if (!closer.length && (character === "," || character === "]")) break;
      else if (character === '"') quoted = true;
      else if (character === "{" || character === "[") closer.push(character === "{" ? "}" : "]");
      else if ((character === "}" || character === "]") && closer.pop() !== character) return { records, tail: text.slice(start) };
    }
    if (quoted || closer.length) return { records, tail: text.slice(start) };
    try { records.push(JSON.parse(text.slice(start, cursor))); }
    catch { return { records, tail: text.slice(start) }; }
    if (text[cursor] !== ",") break;
    cursor++;
  }
  return { records, tail: text.slice(cursor) };
}

export function lintBibliography(text: string, byteLength: number, currentYear: number):
{ problems: string[]; clean: string[]; recovered: boolean; scanText: string } {
  let records: unknown[];
  let recovered = false;
  const problems: string[] = [];
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return { problems, clean: [], recovered, scanText: text };
    records = parsed;
  } catch (error) {
    const first = arrayStart(text);
    if (!(error instanceof SyntaxError) || first === undefined) return { problems, clean: [], recovered, scanText: "" };
    const position = /\bposition (\d+)\b/.exec(error.message)?.[1];
    const atEnd = /unexpected end|unterminated string/i.test(error.message) || Number(position) >= text.trimEnd().length;
    const prefix = recover(text, first);
    recovered = true;
    records = prefix.records;
    const offset = atEnd ? byteLength : Buffer.byteLength(text.slice(0, position === undefined ? text.length - prefix.tail.length : Number(position)));
    problems.push(`${atEnd ? "truncated JSON" : "broken JSON"} at byte offset ${offset}`);
    const completeId = /"id"\s*:\s*("(?:[^"\\]|\\.)*")/i.exec(prefix.tail)?.[1];
    const cutDoi = /"doi"\s*:\s*"((?:[^"\\]|\\.)*)$/i.exec(prefix.tail)?.[1];
    let id: string | undefined;
    if (completeId) {
      try { id = JSON.parse(completeId); } catch { /* An invalid id cannot identify the incomplete record. */ }
    }
    if (cutDoi !== undefined) problems.push(`${id ? `id ${id}` : "incomplete record"}: truncated DOI ${cutDoi.trim() || "(empty)"}`);
  }
  const counts = new Map<string, number>();
  for (const row of records) {
    const id = object(row)?.id;
    if (typeof id === "string" && id.trim()) counts.set(id.trim(), (counts.get(id.trim()) ?? 0) + 1);
  }
  const clean: string[] = [];
  for (const [index, value] of records.entries()) {
    const row = object(value);
    const id = typeof row?.id === "string" ? row.id.trim() : "";
    const label = id ? `id ${id} (record ${index + 1})` : `record ${index + 1}`;
    const issues: string[] = [];
    if (!id) issues.push("invalid id");
    if (id && (counts.get(id) ?? 0) > 1) issues.push("duplicate id");
    const doi = row?.DOI ?? row?.doi;
    if (doi == null || (typeof doi === "string" && !doi.trim())) issues.push("missing DOI");
    else if (typeof doi !== "string" || !doiPattern.test(doi.trim())) issues.push("malformed DOI");
    if (row?.title !== undefined && (typeof row.title !== "string" || !row.title.trim())) issues.push("invalid title");
    const dateParts = object(row?.issued)?.["date-parts"];
    const year = Array.isArray(dateParts) && Array.isArray(dateParts[0]) ? dateParts[0][0] : row?.year;
    if (typeof year === "string" && /\p{L}/u.test(year)) issues.push(`year contains letters (${year})`);
    else if ((typeof year === "string" || typeof year === "number") && Number(year) > currentYear) issues.push(`year in the future (${year})`);
    if (!issues.length) clean.push(id);
    else for (const issue of issues) problems.push(`${label}: ${issue}`);
  }
  return { problems, clean, recovered, scanText: recovered ? JSON.stringify(records) : text };
}

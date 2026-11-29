import MarkdownIt from "markdown-it";
import { valueMatches } from "../agent/changes.js";
import { overlap, tokens } from "../agent/match.js";
import { numericValue, uses, type Evidence } from "./evidence.js";
import { citationKeys, type Brief } from "./index.js";

const markdown = new MarkdownIt();
const outputs = ["text", "table"] as const;
type EvidenceOutput = typeof outputs[number];
type Located = { start: number; end: number; rank: number; contextStart: number; contextEnd: number };
export type EvidenceDisagreement = { row: Evidence; output: EvidenceOutput; reason: string };

export function locate(brief: Brief, row: Evidence, output: EvidenceOutput, value: string): Located | undefined {
  const offsets = [0, ...[...brief.body.matchAll(/\n/g)].map(match => match.index! + 1), brief.body.length];
  const candidates: Located[] = [];
  const quantity = tokens(row.quantity), scenario = tokens(row.scenario);
  let strongestContext = 0;
  const scoring = (text: string) => {
    const words = tokens(text);
    return overlap(words, quantity) * 4 + overlap(words, scenario);
  };
  // Rank the citation contexts even when they lack the requested value.
  // A weaker sentence or row cannot supply the value for a stronger match.
  const considerContext = (rank: number) => {
    if (!rank || rank < strongestContext) return false;
    if (rank > strongestContext) {
      strongestContext = rank;
      candidates.length = 0;
    }
    return true;
  };
  for (const token of markdown.parse(brief.body, {})) {
    if (!token.map || token.type !== (output === "table" ? "tr_open" : "paragraph_open")) continue;
    const start = offsets[token.map[0]];
    const block = brief.body.slice(start, offsets[token.map[1]]);
    if (!citationKeys(block).includes(row.citekey)) continue;
    if (output === "table") {
      const rank = scoring(block);
      if (!considerContext(rank)) continue;
      const boundaries = [-1, ...[...block.matchAll(/(?<!\\)\|/g)].map(match => match.index!), block.length];
      for (let i = 0; i < boundaries.length - 1; i++) {
        const cellStart = boundaries[i] + 1;
        const cellEnd = boundaries[i + 1];
        const cell = block.slice(cellStart, cellEnd);
        const match = valueMatches(cell, value)[0];
        if (!match) continue;
        const before = cell.slice(0, match.index).trim();
        const after = cell.slice(match.index! + match[0].length).trim();
        if (!/^(?:\*\*|__)?$/.test(before) || (after !== before && after !== row.unit && after !== row.unit + before)) continue;
        candidates.push({ start: start + cellStart + match.index!, end: start + cellStart + match.index! + match[0].length,
          contextStart: start + cellStart, contextEnd: start + cellEnd, rank });
      }
    } else {
      const sentences = [...block.matchAll(/[^.!?]*(?:[.!?](?!\s+[A-Z]|\s*$)[^.!?]*)*(?:[.!?]|$)/gu)];
      for (const sentence of sentences) {
        const rank = scoring(sentence[0]);
        if (!considerContext(rank)) continue;
        for (const match of valueMatches(sentence[0], value)) {
          const local = match.index! + match[0].length;
          const hasUnit = row.unit && sentence[0].slice(local).trimStart().startsWith(row.unit);
          const offset = start + sentence.index! + match.index!;
          const contextStart = start + sentence.index!;
          candidates.push({ start: offset, end: offset + match[0].length, contextStart,
            contextEnd: contextStart + sentence[0].length, rank: rank + (hasUnit ? 3 : 0) });
        }
      }
    }
  }
  candidates.sort((a, b) => b.rank - a.rank);
  return candidates[0]?.rank !== candidates[1]?.rank ? candidates[0] : undefined;
}

function withUnit(value: string, unit: string): string {
  return unit ? `${value}${unit === "%" ? "" : " "}${unit}` : value;
}

export function evidenceDisagreements(brief: Brief, rows = brief.rows, verifiedOldValue?: string): EvidenceDisagreement[] {
  const issues: EvidenceDisagreement[] = [];
  for (const row of rows) {
    if (!row.value) continue;
    const numeric = numericValue(row.value);
    const oldValue = verifiedOldValue === row.value || (verifiedOldValue !== undefined && numeric !== undefined &&
      numericValue(verifiedOldValue) === numeric) ? undefined : verifiedOldValue;
    for (const output of outputs) {
      if (!uses(row, output)) continue;
      const expected = locate(brief, row, output, row.value);
      const old = oldValue === undefined ? undefined : locate(brief, row, output, oldValue);
      const stale = old && (!expected || old.rank >= expected.rank) ? oldValue : undefined;
      if (stale === undefined && expected) continue;
      const detail = stale === undefined ? "doesn't state it" : `still states the verified old value ${withUnit(stale, row.unit)}`;
      issues.push({ row, output, reason: `evidence row ${row.evidence_id} says ${withUnit(row.value, row.unit)}, but the brief ${output} ${detail}` });
    }
  }
  return issues;
}


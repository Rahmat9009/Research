import { readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import MarkdownIt from "markdown-it";
import { chartFilename, renderChart } from "../export/chart.js";
import type { BriefEdit } from "../policy/store.js";
import type { Log } from "../trace/index.js";
import { numericValue, parseEvidence, serializeEvidence, uses, type Evidence } from "../workspace/evidence.js";
import { atomicWrite } from "../workspace/files.js";
import { citationKeys, parseBrief, type Brief } from "../workspace/index.js";
import { valueMatches } from "./interpret.js";
import { overlap, tokens, type Decision } from "./match.js";
import type { StagedFiles } from "./revision.js";

const markdown = new MarkdownIt();
type Span = { start: number; end: number };
type Patch = { row: Evidence; value: string };
type Located = Span & { rank: number; contextStart: number; contextEnd: number };
type LocatedPatch = Located & { patch: Patch; output: "text" | "table" };

function locate(brief: Brief, row: Evidence, output: "text" | "table", value: string): Located | undefined {
  const offsets = [0, ...[...brief.body.matchAll(/\n/g)].map(match => match.index! + 1), brief.body.length];
  const candidates: Located[] = [];
  const scoring = (text: string) => overlap(tokens(text), tokens(row.quantity)) * 4 + overlap(tokens(text), tokens(row.scenario));
  for (const token of markdown.parse(brief.body, {})) {
    if (!token.map || token.type !== (output === "table" ? "tr_open" : "paragraph_open")) continue;
    const start = offsets[token.map[0]];
    const block = brief.body.slice(start, offsets[token.map[1]]);
    if (!citationKeys(block).includes(row.citekey)) continue;
    if (output === "table") {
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
        const rank = scoring(block.slice(0, cellStart) + block.slice(cellEnd));
        if (rank) candidates.push({ start: start + cellStart + match.index!, end: start + cellStart + match.index! + match[0].length,
          contextStart: start + cellStart, contextEnd: start + cellEnd, rank });
      }
    } else {
      const sentences = [...block.matchAll(/[^.!?]*(?:[.!?](?!\s+[A-Z]|\s*$)[^.!?]*)*(?:[.!?]|$)/gu)];
      for (const sentence of sentences) {
        const rank = scoring(sentence[0]);
        if (!rank) continue;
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

function previewEdits(body: string, patches: LocatedPatch[]): BriefEdit[] {
  const contexts = new Map<string, LocatedPatch[]>();
  for (const patch of patches) {
    const key = `${patch.output}:${patch.contextStart}:${patch.contextEnd}`;
    contexts.set(key, [...contexts.get(key) ?? [], patch]);
  }
  return [...contexts.values()].map(group => {
    const { output, contextStart, contextEnd } = group[0];
    const before: BriefEdit["before"] = [], after: BriefEdit["after"] = [];
    let offset = contextStart;
    for (const { start, end, patch } of group) {
      const unchanged = { text: body.slice(offset, start), changed: false };
      before.push(unchanged, { text: body.slice(start, end), changed: true });
      after.push(unchanged, { text: patch.value, changed: true });
      offset = end;
    }
    const suffix = { text: body.slice(offset, contextEnd), changed: false };
    before.push(suffix);
    after.push(suffix);
    return { output, evidenceIds: group.map(({ patch }) => patch.row.evidence_id), before, after };
  });
}

export async function stageRepair(root: string, brief: Brief, decisions: Decision[], signal: AbortSignal, log: Log):
Promise<{ paths: string[]; agreement: string; issues: string[]; edits: BriefEdit[]; files: StagedFiles }> {
  signal.throwIfAborted();
  const issues: string[] = [];
  const patches: Patch[] = decisions.flatMap(({ row, change }) => {
    const value = change?.newValue === null || change?.newValue === undefined ? "" : String(change.newValue);
    if (numericValue(value) === undefined) {
      issues.push(`${row.evidence_id}: proposed value is not a supported number for automated repair`);
      return [];
    }
    return [{ row, value }];
  });
  const replacements = new Map<number, LocatedPatch[]>();
  for (const patch of patches) {
    for (const output of ["text", "table"] as const) {
      if (!uses(patch.row, output)) continue;
      const span = locate(brief, patch.row, output, patch.row.value);
      if (!span) issues.push(`${patch.row.evidence_id}: could not locate a unique original value in brief ${output}`);
      else replacements.set(span.start, [...replacements.get(span.start) ?? [], { ...span, patch, output }]);
    }
  }
  let body = brief.body;
  const applied: LocatedPatch[] = [];
  for (const [, group] of [...replacements].sort(([a], [b]) => b - a)) {
    if (group.length !== 1) {
      issues.push(`${group.map(({ patch }) => patch.row.evidence_id).join(", ")}: multiple repairs target the same brief value`);
      continue;
    }
    const [{ start, end, patch }] = group;
    if (applied.length && end > applied.at(-1)!.start) {
      issues.push(`${patch.row.evidence_id}: repair overlaps another brief value`);
      continue;
    }
    applied.push(group[0]);
    body = body.slice(0, start) + patch.value + body.slice(end);
  }
  const values = new Map(patches.map(({ row, value }) => [row.evidence_id, value]));
  const rows = brief.rows.map(row => ({ ...row, value: values.get(row.evidence_id) ?? row.value }));
  const directory = join(root, "staging", brief.id);
  const chart = chartFilename(brief.id);
  const briefPath = join(directory, "brief.md");
  const evidencePath = join(directory, "evidence.csv");
  const chartPath = join(directory, chart);
  const paths: string[] = [];
  const files = {
    brief: Buffer.from(brief.source.slice(0, brief.bodyOffset) + body),
    evidence: Buffer.from(serializeEvidence(rows)),
    chart: Buffer.from(renderChart(rows)),
  };
  const staged = [[briefPath, files.brief], [evidencePath, files.evidence], [chartPath, files.chart]] as const;
  try {
    for (const [path, content] of staged) {
      await atomicWrite(path, content, signal);
      paths.push(relative(root, path).split(sep).join("/"));
      await log("write", { type: "staged_file", briefId: brief.id, path });
    }
    const [readBrief, readEvidence, readChart] = await Promise.all([briefPath, evidencePath, chartPath]
      .map(path => readFile(path, { encoding: "utf8", signal })));
    const reopenedBrief = parseBrief(readBrief, "staged brief");
    const reopenedEvidence = parseEvidence(readEvidence);
    if (reopenedEvidence.issues.length || JSON.stringify(rows) !== JSON.stringify(reopenedEvidence.rows)) {
      issues.push("staged evidence rows disagree with the repair");
    }
    if (readChart !== renderChart(reopenedEvidence.rows)) issues.push("staged chart disagrees with chart rows in staged evidence");
    for (const { row, value } of patches) {
      for (const output of ["text", "table"] as const) {
        if (uses(row, output) && !locate(reopenedBrief, row, output, value)) {
          issues.push(`${row.evidence_id}: staged brief ${output} does not identify the proposed value ${value}`);
        }
      }
    }
  } catch {
    signal.throwIfAborted();
    issues.push("could not write or reopen all staged files");
  }
  const agreement = issues.length ? "disagrees: " + issues.join("; ") : "agrees";
  await log("stage_check", { briefId: brief.id, agreement });
  return { paths, agreement, issues, edits: previewEdits(brief.body, applied.reverse()), files };
}

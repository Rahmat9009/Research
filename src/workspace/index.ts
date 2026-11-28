import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import MarkdownIt from "markdown-it";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { doiPattern, idPattern, parseEvidence, type Evidence, type WorkspaceIssue } from "./evidence.js";

const markdown = new MarkdownIt();
const frontMatter = z.object({ id: z.string().regex(idPattern), title: z.string().trim().min(1),
  evidence: z.array(z.string().min(1)).default([]) });
const bibliographyItem = z.object({ id: z.string().trim().min(1), title: z.string().trim().min(1).optional(),
  DOI: z.string().trim().toLowerCase().regex(doiPattern).optional() });

export type Brief = { id: string; title: string; path: string; source: string; body: string; bodyOffset: number;
  citations: string[]; evidenceIds: string[]; rows: Evidence[]; issues: WorkspaceIssue[] };
export type Work = { doi: string; citekey: string; title: string };
export type DoiEntry = Work & { citekeys: string[]; rows: Evidence[]; briefs: Brief[] };
export type Workspace = { briefs: Brief[]; dois: Map<string, DoiEntry>; issues: WorkspaceIssue[] };

export function citationKeys(text: string): string[] {
  return [...text.matchAll(/\[[^\[\]\r\n]*\]/gu)].flatMap(([group]) =>
    [...group.slice(1, -1).matchAll(/(?:^|[\s;])-?@([\p{L}\p{N}_](?:[\p{L}\p{N}_.:/+?-]*[\p{L}\p{N}_])?)/gu)]
      .map(match => match[1]));
}

export function parseBrief(source: string, path: string): Brief {
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!header) throw new Error(`unresolved: ${path} is missing YAML front matter`);
  let meta: z.infer<typeof frontMatter>;
  try {
    meta = frontMatter.parse(parseYaml(header[1], { maxAliasCount: 0 }));
  } catch {
    throw new Error(`unresolved: ${path} has invalid YAML front matter`);
  }
  const body = source.slice(header[0].length);
  const keys = markdown.parse(body, {}).flatMap(token => (token.children ?? [])
    .filter(child => child.type === "text").flatMap(child => citationKeys(child.content)));
  return { id: meta.id, title: meta.title, path, source, body, bodyOffset: header[0].length,
    citations: [...new Set(keys)], evidenceIds: meta.evidence, rows: [], issues: [] };
}

async function loadBibliography(path: string, signal: AbortSignal): Promise<Map<string, Work | undefined>> {
  let json: unknown;
  try {
    json = JSON.parse(await readFile(path, { encoding: "utf8", signal }));
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(error instanceof SyntaxError ? "unresolved: bibliography.json contains broken JSON"
      : "unresolved: bibliography.json could not be read");
  }
  const bibliography = z.array(bibliographyItem).safeParse(json);
  if (!bibliography.success) throw new Error("unresolved: bibliography.json is not a valid CSL JSON array");
  const works = new Map<string, Work | undefined>();
  for (const { id, DOI, title } of bibliography.data) {
    if (works.has(id)) throw new Error("unresolved: bibliography.json has duplicate citation keys");
    works.set(id, DOI ? { doi: DOI, citekey: id, title: title ?? "" } : undefined);
  }
  return works;
}

export async function loadWorkspace(root: string, signal: AbortSignal): Promise<Workspace> {
  signal.throwIfAborted();
  const folder = join(root, "workspace");
  const briefsFolder = join(folder, "briefs");
  const [works, files, csv] = await Promise.all([
    loadBibliography(join(folder, "bibliography.json"), signal),
    readdir(briefsFolder, { withFileTypes: true }),
    readFile(join(folder, "evidence.csv"), { encoding: "utf8", signal }),
  ]);
  const { rows, issues } = parseEvidence(csv);
  const briefs = new Map<string, Brief>();
  const dois = new Map<string, DoiEntry>();
  for (const work of works.values()) {
    if (!work) continue;
    const entry = dois.get(work.doi) ?? { ...work, citekeys: [], rows: [], briefs: [] };
    if (!entry.title) entry.title = work.title;
    entry.citekeys.push(work.citekey);
    dois.set(work.doi, entry);
  }
  for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!file.isFile() || !file.name.endsWith(".md")) continue;
    const path = join(briefsFolder, file.name);
    const brief = parseBrief(await readFile(path, { encoding: "utf8", signal }), file.name);
    if (briefs.has(brief.id)) throw new Error("unresolved: duplicate brief ID " + brief.id);
    briefs.set(brief.id, brief);
    for (const key of brief.citations) {
      const work = works.get(key);
      if (!work) issues.push({ briefId: brief.id, reason: `unresolved: citation ${key} has no DOI in the bibliography` });
      else {
        const entry = dois.get(work.doi)!;
        if (!entry.briefs.includes(brief)) entry.briefs.push(brief);
      }
    }
  }
  for (const row of rows) {
    const brief = briefs.get(row.brief_id);
    const work = works.get(row.citekey);
    const problem = !brief ? "unknown brief" : work?.doi !== row.doi ? "citation and DOI disagree"
      : !brief.citations.includes(row.citekey) ? "citation missing from brief" : undefined;
    if (problem) {
      issues.push({ briefId: row.brief_id, evidenceId: row.evidence_id, reason: `unresolved: ${row.evidence_id} (${problem})` });
    } else if (brief) {
      brief.rows.push(row);
      dois.get(row.doi)!.rows.push(row);
    }
  }
  for (const brief of briefs.values()) {
    for (const id of brief.evidenceIds) {
      if (!brief.rows.some(row => row.evidence_id === id)) {
        issues.push({ briefId: brief.id, evidenceId: id, reason: `unresolved: ${id} has no valid evidence row` });
      }
    }
    brief.issues = issues.filter(issue => !issue.briefId || issue.briefId === brief.id);
  }
  signal.throwIfAborted();
  return { briefs: [...briefs.values()], dois, issues };
}

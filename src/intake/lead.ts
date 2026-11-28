import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, relative, sep } from "node:path";
import { simpleParser } from "mailparser";
import { projectRoot } from "../config.js";
import { redact } from "../net/http.js";
import { sha256 } from "../recordings/index.js";
import { sanitise, type Flag } from "./sanitise.js";

const types = [".eml", ".html", ".md", ".txt", ".json", ".csv"] as const;
type LeadType = typeof types[number];
export type Lead = { name: string; hash: string; type: LeadType; text: string; flags: Flag[] };

function combinedFlags(...sets: Flag[][]): Flag[] {
  const counts = new Map<string, number>();
  for (const flags of sets) for (const { label, count } of flags) counts.set(label, (counts.get(label) ?? 0) + count);
  return [...counts].map(([label, count]) => ({ label, count }));
}

export async function readLead(file: string, signal: AbortSignal): Promise<Lead> {
  const type = extname(file).toLowerCase();
  if (!types.some(supported => supported === type)) throw new Error(`unresolved: unsupported lead type ${type || "(none)"}`);
  signal.throwIfAborted();
  const path = await realpath(file);
  if (extname(path).toLowerCase() !== type) throw new Error("unresolved: lead type differs from its target");
  const parts = relative(projectRoot, path).split(sep);
  if (parts[0].toLowerCase() === "eval") throw new Error("unresolved: lead location is excluded by repository rules");
  if (!(await stat(path)).isFile()) throw new Error("unresolved: lead is not a regular file");
  const bytes = await readFile(path, { signal });
  let decoded;
  if (type === ".eml") {
    const email = await simpleParser(bytes, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
    const html = typeof email.html === "string" ? sanitise(email.html, true) : undefined;
    if (typeof email.text === "string" && (email.text.trim() || !html)) {
      const plain = sanitise(email.text);
      decoded = { text: plain.text, flags: combinedFlags(plain.flags, html?.flags ?? []) };
    } else decoded = html ?? { text: "", flags: [] };
  } else {
    decoded = sanitise(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes), type === ".html");
  }
  signal.throwIfAborted();
  const secrets = new Set([process.env.OPENAI_API_KEY, process.env.ANTHROPIC_API_KEY, process.env.GOOGLE_GENERATIVE_AI_API_KEY,
    process.env.KEENABLE_API_KEY, process.env.CROSSREF_MAILTO].map(value => value?.trim()).filter((value): value is string => !!value));
  let credentials = 0;
  const redacted = redact(decoded.text, secrets);
  if (redacted !== decoded.text) credentials += redacted.split("[redacted]").length - decoded.text.split("[redacted]").length;
  const text = redacted.replace(/(\b(?:[A-Z][A-Z0-9_]*_API_KEY\s*=\s*|authorization\s*:\s*bearer\s+))[^\s,;]+/gi, (_, label: string) => {
    credentials++;
    return `${label}[redacted]`;
  });
  if (credentials) decoded.flags.push({ label: "credentials removed", count: credentials });
  return { name: basename(file), hash: sha256(bytes), type: type as LeadType, text, flags: decoded.flags };
}

export function leadDois(text: string): string[] {
  return [...new Set([...text.matchAll(/(?<![\p{L}\p{N}])10\.\d{4,9}\/[\p{L}\p{N}._;()/:+\-]+/giu)].map(([raw]) => {
    let doi = raw.toLowerCase().replace(/[.,:;]+$/, "");
    while (doi.endsWith(")") && (doi.match(/\)/g)?.length ?? 0) > (doi.match(/\(/g)?.length ?? 0)) doi = doi.slice(0, -1);
    return doi;
  }).filter(doi => !doi.endsWith("/")))];
}

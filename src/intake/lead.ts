import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, relative, sep } from "node:path";
import { simpleParser } from "mailparser";
import { projectRoot } from "../config.js";
import { redact } from "../net/http.js";
import { sha256 } from "../recordings/index.js";
import { sanitise, type Flag } from "./sanitise.js";
import { conflictingDeadlines, plantedInstructions, textProblems } from "./text-lint.js";

const types = [".eml", ".html", ".md", ".txt", ".json", ".csv"] as const;
type LeadType = typeof types[number];
export type Lead = { name: string; hash: string; byteLength: number; type: LeadType; text: string; flags: Flag[] };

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
  const emailDetails: string[] = [];
  if (type === ".eml") {
    const email = await simpleParser(bytes, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
    const html = typeof email.html === "string" ? sanitise(email.html, true) : undefined;
    if (typeof email.text === "string" && (email.text.trim() || !html)) {
      const plain = sanitise(email.text);
      decoded = { ...plain, flags: combinedFlags(plain.flags, html?.flags ?? []) };
    } else decoded = html ?? { text: "", flags: [] };
    if (email.subject) emailDetails.push(email.subject);
    for (const header of email.headerLines) if (header.key === "date") emailDetails.push(header.line);
    for (const part of email.attachments) {
      if (/^(?:text\/calendar|application\/ics)$/i.test(part.contentType)) {
        emailDetails.push(new TextDecoder("utf-8", { ignoreBOM: true }).decode(part.content));
      }
    }
  } else {
    decoded = sanitise(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes), type === ".html", type === ".csv" || type === ".json");
  }
  signal.throwIfAborted();
  const secrets = new Set([process.env.OPENAI_API_KEY, process.env.ANTHROPIC_API_KEY, process.env.GOOGLE_GENERATIVE_AI_API_KEY,
    process.env.KEENABLE_API_KEY, process.env.CROSSREF_MAILTO].map(value => value?.trim()).filter((value): value is string => !!value));
  let credentials = 0;
  const redactText = (value: string, count = true): string => {
    const redacted = redact(value, secrets);
    if (count && redacted !== value) credentials += redacted.split("[redacted]").length - value.split("[redacted]").length;
    return redacted.replace(/(\b(?:[A-Z][A-Z0-9_]*_API_KEY\s*=\s*|authorization\s*:\s*bearer\s+))[^\s,;]+/gi, (_, label: string) => {
      if (count) credentials++;
      return `${label}[redacted]`;
    });
  };
  const text = redactText(decoded.text);
  const details = emailDetails.map(value => sanitise(value));
  const readableDetails = details.map(value => redactText(value.text));
  if (credentials) decoded.flags.push({ label: "credentials removed", count: credentials });
  const instructionText = decoded.instructionText === undefined ? text : redactText(decoded.instructionText, false);
  const notes = [...plantedInstructions(instructionText), ...readableDetails.flatMap(plantedInstructions),
    ...conflictingDeadlines([text, ...readableDetails].join("\n\n")),
    ...(type === ".txt" || type === ".eml" || type === ".md" ? [text, ...readableDetails].flatMap(textProblems) : [])];
  const flags = combinedFlags(decoded.flags, ...details.map(value => value.flags), notes.map(label => ({ label, count: 1 })));
  return { name: basename(file), hash: sha256(bytes), byteLength: bytes.length, type: type as LeadType, text, flags };
}

export function leadDois(text: string): string[] {
  return [...new Set([...text.matchAll(/(?<![\p{L}\p{N}])10\.\d{4,9}\/[\p{L}\p{N}._;()/:+\-]+/giu)].map(([raw]) => {
    let doi = raw.toLowerCase().replace(/[.,:;]+$/, "");
    while (doi.endsWith(")") && (doi.match(/\)/g)?.length ?? 0) > (doi.match(/\(/g)?.length ?? 0)) doi = doi.slice(0, -1);
    return doi;
  }).filter(doi => !doi.endsWith("/")))];
}

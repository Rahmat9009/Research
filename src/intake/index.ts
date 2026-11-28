import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { discoverNotices, type DiscoveryResult } from "../sources/crossref.js";
import type { Log } from "../trace/index.js";
import { loadWorkspace, type Workspace } from "../workspace/index.js";
import { leadDois, type Lead } from "./lead.js";
import { withWorkspaceCopy } from "./sandbox.js";
import type { Flag } from "./sanitise.js";

type DoiCheck = { doi: string; status: "ignored: not in library" } | { doi: string; status: "checked"; discovery: DiscoveryResult };
export type IntakeResult = { flags: Flag[]; dois: DoiCheck[];
  imported?: { kind: "bibliography" | "evidence"; problems: string[] } };

export async function intakeLead(lead: Lead, root: string, workspace: Workspace, signal: AbortSignal, log: Log): Promise<IntakeResult> {
  signal.throwIfAborted();
  await log("inbox_lead", { location: `workspace/inbox/${lead.name}`, flags: lead.flags });
  const result: IntakeResult = { flags: lead.flags, dois: [] };
  for (const doi of leadDois(lead.text)) {
    const work = workspace.dois.get(doi);
    const check: DoiCheck = work ? { doi, status: "checked", discovery: await discoverNotices(work.doi, signal) }
      : { doi, status: "ignored: not in library" };
    result.dois.push(check);
    await log("intake_doi", check);
  }
  if (lead.type === ".json" || lead.type === ".csv") {
    const kind = lead.type === ".json" ? "bibliography" : "evidence";
    const target = lead.type === ".json" ? "bibliography.json" : "evidence.csv";
    const problems = await withWorkspaceCopy(root, signal, async temporary => {
      await writeFile(join(temporary, "workspace", target), lead.text + "\n", { signal });
      try {
        return [...new Set((await loadWorkspace(temporary, signal, { reportAll: true })).issues.map(issue => issue.reason))];
      } catch (error) {
        signal.throwIfAborted();
        return [error instanceof Error ? error.message : "unresolved: import could not be validated"];
      }
    });
    result.imported = { kind, problems };
    await log("intake_import", result.imported);
  }
  return result;
}

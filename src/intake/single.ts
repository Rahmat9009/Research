import { join } from "node:path";
import { projectRoot } from "../config.js";
import { withHttpTrace } from "../net/http.js";
import { diskArchive, RunRecording } from "../recordings/index.js";
import { openTrace, type Log } from "../trace/index.js";
import { loadWorkspace, type Workspace } from "../workspace/index.js";
import { readLead, type Lead } from "./lead.js";
import { withWorkspaceCopy } from "./sandbox.js";

export async function runSingle(command: string, action: (lead: Lead, root: string, workspace: Workspace, signal: AbortSignal,
  log: Log, run: RunRecording) => Promise<unknown>): Promise<void> {
  const [file, ...rest] = process.argv.slice(2);
  if (!file || rest.length) throw new Error(`Usage: npm run ${command} -- <file>`);
  const { signal } = new AbortController();
  const trace = await openTrace(projectRoot, signal);
  await trace.log("run_start", { mode: "live", command, runId: trace.id });
  try {
    const result = await withWorkspaceCopy(projectRoot, signal, async root => {
      const lead = await readLead(file, signal);
      const workspace = await loadWorkspace(root, signal);
      const directory = join(root, "recordings");
      const run = new RunRecording(diskArchive(directory), { version: 1, id: trace.id, startedAt: trace.startedAt,
        traceFile: `${trace.id}.jsonl`, keenablePublic: !process.env.KEENABLE_API_KEY?.trim(), entries: [] });
      return withHttpTrace("live", event => trace.log("http_call", event), async () => {},
        () => action(lead, root, workspace, signal, trace.log, run), directory, run, undefined, { log: trace.log });
    });
    await trace.log("run_end", { status: "completed" });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unresolved: lead processing failed";
    await trace.log("run_end", { status: reason });
    throw error;
  } finally {
    console.log(`Trace: ${trace.path}`);
  }
}

import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

export type Log = (event: string, fields?: Record<string, unknown>) => Promise<void>;

export async function openTrace(root: string, signal: AbortSignal): Promise<{ path: string; log: Log }> {
  signal.throwIfAborted();
  const directory = join(root, "traces");
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}.jsonl`);
  const log: Log = async (event, fields) => {
    if (event !== "run_end") signal.throwIfAborted();
    await appendFile(path, JSON.stringify({ time: new Date().toISOString(), event, ...fields }) + "\n");
  };
  return { path, log };
}

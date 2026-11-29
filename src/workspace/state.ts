import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { checkStop } from "../agent/stop.js";
import { missing } from "./files.js";

export async function stateDirectory(root: string): Promise<string> {
  const path = join(await realpath(root), "state");
  const entry = await lstat(path).catch(error => { if (!missing(error)) throw error; });
  if (entry && (!entry.isDirectory() || await realpath(path) !== path)) {
    throw new Error("Refusing to clear an unexpected state directory.");
  }
  return path;
}

// The caller holds store.lock throughout the reset.
export async function clearState(root: string, signal: AbortSignal): Promise<void> {
  const directory = await stateDirectory(root);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    checkStop(signal);
    if (entry.name === "store.lock" || entry.name === "STOP") continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory() && await realpath(path) !== path) throw new Error("Refusing to clear an unexpected state entry.");
    await rm(path, { recursive: entry.isDirectory(), force: true });
  }
}

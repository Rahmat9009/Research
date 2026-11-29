import { execFileSync } from "node:child_process";
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { isStoreLockEntry, withStoreLock } from "../policy/lock.js";
import { openTrace } from "../trace/index.js";
import { missing } from "./files.js";

try {
  const root = await realpath(process.cwd());
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  if (relative(root, await realpath(git("rev-parse", "--show-toplevel").trim()))) {
    throw new Error("Run npm run reset from the repository root.");
  }
  for (const name of ["workspace", "state", "staging", "exports"]) {
    const path = join(root, name);
    const entry = await lstat(path).catch(error => { if (!missing(error)) throw error; });
    if (entry && (!entry.isDirectory() || relative(root, await realpath(path)) !== name)) {
      throw new Error(`Refusing to reset an unexpected ${name} directory.`);
    }
  }
  const { signal } = new AbortController();
  await withStoreLock(root, signal, async () => {
    git("restore", "--source=HEAD", "--worktree", "--", "workspace/");
    git("clean", "-fdx", "--", "workspace/");
    for (const name of ["staging", "exports"]) await rm(join(root, name), { recursive: true, force: true });
    for (const name of await readdir(join(root, "state"))) {
      if (!isStoreLockEntry(name)) await rm(join(root, "state", name), { recursive: true, force: true });
    }
  }, {
    command: "reset",
    log: async (event, fields) => {
      const trace = await openTrace(root, signal);
      await trace.log(event, fields);
    },
  });
  console.log("Restored workspace/ and cleared state/, staging/ and exports/.");
} catch (error) {
  console.error(error instanceof Error ? error.message : "Reset failed");
  process.exitCode = 1;
}

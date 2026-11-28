import { copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export async function withWorkspaceCopy<T>(source: string, signal: AbortSignal, action: (root: string) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const parent = await realpath(tmpdir());
  const prefix = "research-intake-";
  const root = await mkdtemp(join(parent, prefix));
  try {
    const from = join(source, "workspace");
    const to = join(root, "workspace");
    const briefs = join(from, "briefs");
    if (!(await lstat(from)).isDirectory() || !(await lstat(briefs)).isDirectory()) throw new Error("unresolved: invalid workspace directory");
    await mkdir(join(to, "briefs"), { recursive: true });
    for (const name of ["bibliography.json", "evidence.csv"]) {
      if (!(await lstat(join(from, name))).isFile()) throw new Error("unresolved: invalid workspace file");
      await copyFile(join(from, name), join(to, name));
    }
    for (const file of await readdir(briefs, { withFileTypes: true })) {
      signal.throwIfAborted();
      if (file.isFile() && file.name.endsWith(".md")) await copyFile(join(briefs, file.name), join(to, "briefs", file.name));
    }
    return await action(root);
  } finally {
    const path = await realpath(root);
    if (dirname(path) !== parent || !basename(path).startsWith(prefix)) throw new Error("could not locate the temporary workspace for cleanup");
    await rm(path, { recursive: true });
  }
}

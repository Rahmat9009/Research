import { lstat, mkdir, readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { modelRecordingSchema } from "../agent/interpret.js";
import { projectRoot } from "../config.js";
import { atomicWrite, missing } from "../workspace/files.js";

async function checkDirectory(path: string, optional = false): Promise<boolean> {
  const info = await lstat(path).catch(error => {
    if (optional && missing(error)) return undefined;
    throw error;
  });
  if (info && !info.isDirectory()) throw new Error(`Expected a directory at ${path}`);
  return !!info;
}

async function recordingFiles(path: string, optional = false): Promise<string[]> {
  if (!await checkDirectory(path, optional)) return [];
  const files = await readdir(path, { withFileTypes: true });
  if (files.some(file => !file.isFile() || !/^[a-f0-9]{64}\.json$/.test(file.name))) {
    throw new Error(`Unexpected entry in ${path}`);
  }
  return files.map(file => file.name).sort();
}

async function freeze(): Promise<void> {
  const source = join(projectRoot, "recordings");
  await checkDirectory(source);
  const tests = join(projectRoot, "tests");
  const fixtures = join(tests, "fixtures");
  const target = join(fixtures, "recordings");
  await checkDirectory(tests);
  await checkDirectory(fixtures, true);
  await checkDirectory(target, true);
  const snapshots = [];
  for (const kind of ["model", "http"] as const) {
    const from = join(source, kind);
    const to = join(target, kind);
    const previous = await recordingFiles(to, true);
    const files = new Map<string, Buffer>();
    for (const name of await recordingFiles(from, kind === "model")) {
      const content = await readFile(join(from, name));
      if (kind === "model") {
        let json: unknown;
        try { json = JSON.parse(content.toString("utf8")); }
        catch { throw new Error(`Invalid model recording ${name}: expected JSON`); }
        const parsed = modelRecordingSchema.safeParse(json);
        if (!parsed.success) {
          const fields = [...new Set(parsed.error.issues.map(issue => String(issue.path[0] ?? "recording")))];
          throw new Error(`Invalid model recording ${name}: missing or invalid ${fields.join(", ")}`);
        }
      }
      files.set(name, content);
    }
    snapshots.push({ kind, to, previous, files });
  }

  const { signal } = new AbortController();
  for (const { kind, to, previous, files } of snapshots) {
    await mkdir(to, { recursive: true });
    for (const [name, content] of files) await atomicWrite(join(to, name), content, signal);
    for (const name of previous) if (!files.has(name)) await unlink(join(to, name));
    console.log(`Frozen ${files.size} ${kind} recordings`);
  }
}

try {
  await freeze();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not freeze recordings");
  process.exitCode = 1;
}

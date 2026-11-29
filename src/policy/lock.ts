import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rmdir, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { checkStop } from "../agent/stop.js";
import type { Log } from "../trace/index.js";
import { missing } from "../workspace/files.js";

const lockName = "store.lock";
const claimPrefix = `${lockName}-recovery-`;
const host = hostname();
const localClaims = claimPrefix + createHash("sha256").update(host).digest("hex").slice(0, 16) + "-";
const pidSchema = z.number().int().min(1).max(0x7fffffff);
const holderSchema = z.object({
  pid: pidSchema, hostname: z.string().trim().min(1), command: z.string().trim().min(1), startedAt: z.iso.datetime(),
});

export function isStoreLockEntry(name: string): boolean {
  return name === lockName || name.startsWith(claimPrefix);
}

function processExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Only ESRCH confirms the process is gone. Permission errors can mean it is still running.
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}

async function readHolder(path: string): Promise<z.infer<typeof holderSchema> | undefined> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error();
    return holderSchema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (missing(error)) return undefined;
    throw new Error("unresolved: state/store.lock is empty or unreadable. It can be deleted if no agent command is running.");
  }
}

function assertStale(holder: z.infer<typeof holderSchema>): void {
  if (holder.hostname !== host || !processExited(holder.pid)) {
    throw new Error(`unresolved: another command holds the store lock (${holder.command}, pid ${holder.pid}, host ${holder.hostname})`);
  }
}

async function removeClaim(path: string): Promise<void> {
  await rmdir(path).catch(error => { if (!missing(error)) throw error; });
}

async function recoverLock(directory: string, path: string, signal: AbortSignal, log: Log): Promise<boolean> {
  // Publish our PID before looking for other reclaimers. Only a sole live claimant
  // may re-read and unlink the lock. A later claimant will see ours until we finish.
  const claim = await mkdtemp(join(directory, `${localClaims}${process.pid}-`));
  try {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(localClaims) || entry.name === basename(claim)) continue;
      const pid = pidSchema.safeParse(Number(entry.name.slice(localClaims.length).split("-", 1)[0]));
      if (!pid.success) continue;
      if (!processExited(pid.data)) return false;
      await removeClaim(join(directory, entry.name));
    }
    checkStop(signal);
    const holder = await readHolder(path);
    if (!holder) return true;
    assertStale(holder);
    await unlink(path);
    const { pid, command, startedAt } = holder;
    await log("stale_lock_removed", { ...holder, message: `removed stale lock from pid ${pid} (${command}, started ${startedAt})` });
    return true;
  } finally {
    await removeClaim(claim);
  }
}

export async function withStoreLock<T>(root: string, signal: AbortSignal, action: () => Promise<T>,
  { command, log }: { command: string; log: Log }): Promise<T> {
  const startedAt = new Date().toISOString();
  checkStop(signal);
  const directory = join(root, "state");
  await mkdir(directory, { recursive: true });
  const path = join(directory, lockName);
  for (;;) {
    checkStop(signal);
    let lock;
    try {
      lock = await open(path, "wx");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      const holder = await readHolder(path);
      if (!holder) continue;
      assertStale(holder);
      if (!(await recoverLock(directory, path, signal, log))) await delay(25 + Math.random() * 50, undefined, { signal });
      continue;
    }
    try {
      try {
        await lock.writeFile(JSON.stringify({ pid: process.pid, hostname: host, command, startedAt }) + "\n");
      } finally {
        await lock.close();
      }
      checkStop(signal);
      return await action();
    } finally {
      await unlink(path);
    }
  }
}

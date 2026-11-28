import { randomUUID } from "node:crypto";
import { linkSync, renameSync } from "node:fs";
import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { checkStop } from "../agent/stop.js";

export function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function atomicWrite(path: string, content: string | Uint8Array, signal: AbortSignal): Promise<void> {
  checkStop(signal);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    checkStop(signal);
    await writeFile(temporary, content, { flag: "wx", signal });
    checkStop(signal);
    renameSync(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function atomicWriteOnce(path: string, content: string | Uint8Array, signal: AbortSignal): Promise<boolean> {
  checkStop(signal);
  const existing = await lstat(path).catch(error => { if (!missing(error)) throw error; });
  if (existing) {
    if (!existing.isFile()) throw new Error(`Invalid recording destination ${path}`);
    return false;
  }
  checkStop(signal);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    checkStop(signal);
    await writeFile(temporary, content, { flag: "wx", signal });
    checkStop(signal);
    linkSync(temporary, path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

import { closeSync, existsSync, lstatSync, mkdirSync, openSync, unlinkSync, watch } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const stopped = "stopped by kill switch";
const latch = (root: string) => join(root, "state", "STOP");
const checkpoints = new WeakMap<AbortSignal, () => void>();

export function onShutdown(handler: () => void): () => void {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, handler);
  return () => { for (const signal of signals) process.off(signal, handler); };
}

export function isStopRequested(root: string): boolean {
  return !!lstatSync(latch(root), { throwIfNoEntry: false });
}

export function assertStopCleared(root: string): void {
  if (isStopRequested(root)) {
    throw new Error("state/STOP is set. Clear it with npm run stop -- --clear");
  }
}

export function requestStop(root: string): void {
  mkdirSync(join(root, "state"), { recursive: true });
  try {
    closeSync(openSync(latch(root), "wx"));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
}

export function clearStop(root: string): void {
  try {
    unlinkSync(latch(root));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

export function checkStop(signal: AbortSignal): void {
  checkpoints.get(signal)?.();
  signal.throwIfAborted();
}

export function watchStop(root: string, signal: AbortSignal, onStop: (requestedAt: number) => void): () => void {
  const state = join(root, "state");
  let detected = false;
  let stateWatcher: ReturnType<typeof watch> | undefined;
  const check = () => {
    if (detected) return;
    const file = lstatSync(latch(root), { throwIfNoEntry: false });
    if (file) {
      detected = true;
      onStop(Math.min(Date.now(), file.mtimeMs));
    }
  };
  const attach = () => {
    check();
    if (stateWatcher || detected || !existsSync(state)) return;
    try {
      stateWatcher = watch(state, { persistent: false }, check);
      stateWatcher.on("error", () => { stateWatcher?.close(); stateWatcher = undefined; });
    } catch {
      // Polling also covers directory replacement and unavailable filesystem notifications.
    }
  };
  let rootWatcher: ReturnType<typeof watch> | undefined;
  try {
    rootWatcher = watch(root, { persistent: false }, attach);
    rootWatcher.on("error", () => rootWatcher?.close());
  } catch {
    // The referenced poll still detects the latch if fs.watch is unavailable.
  }
  const timer = setInterval(attach, 100);
  checkpoints.set(signal, check);
  attach();
  return () => {
    checkpoints.delete(signal);
    clearInterval(timer);
    rootWatcher?.close();
    stateWatcher?.close();
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { clear: { type: "boolean" } } });
    if (values.clear) {
      clearStop(process.cwd());
      console.log("Stop latch cleared.");
    } else {
      requestStop(process.cwd());
      console.log("Stop requested. Clear the latch with npm run stop -- --clear.");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Could not update stop latch");
    process.exitCode = 1;
  }
}

import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { configuredHours } from "../config.js";
import { reportRun, runAgent } from "./run.js";
import { isStopRequested, requestStop } from "./stop.js";

const root = process.cwd();
const controller = new AbortController();
const { signal } = controller;
const interrupt = () => requestStop(root);
const terminate = () => controller.abort();
process.on("SIGINT", interrupt);
process.on("SIGTERM", terminate);

try {
  const { values } = parseArgs({ options: { replay: { type: "boolean" }, once: { type: "boolean" } } });
  const interval = configuredHours(process.env, "SCHEDULE_HOURS", 6) * 3_600_000;
  const mode = values.replay || process.env.AGENT_MODE === "replay" ? "replay" : "live";
  while (!signal.aborted && !isStopRequested(root)) {
    const next = performance.now() + interval;
    let failed = false;
    try {
      failed = reportRun(await runAgent({ root, mode, signal, trigger: "schedule" }), mode);
    } catch (error) {
      if (signal.aborted || isStopRequested(root)) break;
      console.error(error instanceof Error ? error.message : "Scheduled run failed");
      failed = true;
    }
    if (values.once) {
      if (failed) process.exitCode = 1;
      break;
    }
    while (!isStopRequested(root) && performance.now() < next) {
      // Poll while idle so setting the latch also stops a sleeping scheduler.
      await delay(Math.min(1000, Math.max(1, next - performance.now())), undefined, { signal });
    }
  }
  if (isStopRequested(root)) console.log("Schedule stopped. Clear the latch with npm run stop -- --clear.");
} catch (error) {
  if (!signal.aborted) {
    console.error(error instanceof Error ? error.message : "Schedule failed");
    process.exitCode = 1;
  }
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", terminate);
}

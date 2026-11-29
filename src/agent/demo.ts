import { once } from "node:events";
import type { Server } from "node:http";
import { join } from "node:path";
import { projectRoot } from "../config.js";
import { startMonitor } from "../monitor/server.js";
import { diskArchive } from "../recordings/index.js";
import { reportRun, runAgent } from "./run.js";
import { onShutdown, requestStop } from "./stop.js";

const root = process.cwd();
const directory = join(projectRoot, "tests", "fixtures", "recordings");
const env = { ...process.env, RECORDINGS_DIR: directory };
const shutdown = new AbortController();
const unlisten = onShutdown(() => {
  requestStop(root);
  shutdown.abort();
});
let server: Server | undefined;
try {
  server = await startMonitor(root).catch(error => {
    if (error.code !== "EADDRINUSE") throw error;
    return startMonitor(root, 0);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Monitor did not start on a local port.");
  const url = `http://127.0.0.1:${address.port}`;
  console.log(`Monitor ${url}\nOpen this now to watch the run live. Press Stop to test the kill switch.`);
  const { signal } = new AbortController();
  const run = await runAgent({ root, mode: "replay", realtime: true, archive: diskArchive(directory), env, signal, command: "demo" });
  if (reportRun(run, "replay")) process.exitCode = 1;
  if (!shutdown.signal.aborted) {
    console.log(`Reviews ${url}/reviews/\nThe monitor stays open until you press Ctrl+C.`);
    await once(shutdown.signal, "abort");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Demo failed");
  process.exitCode = 1;
} finally {
  server?.close();
  server?.closeAllConnections();
  unlisten();
}

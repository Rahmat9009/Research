import { join } from "node:path";
import { projectRoot } from "../config.js";
import { startMonitor } from "../monitor/server.js";
import { diskArchive } from "../recordings/index.js";
import { reportRun, runAgent } from "./run.js";
import { requestStop } from "./stop.js";

const root = process.cwd();
const directory = join(projectRoot, "tests", "fixtures", "recordings");
const env = { ...process.env, RECORDINGS_DIR: directory };
const server = await startMonitor(root).catch(error => {
  if (error.code !== "EADDRINUSE") throw error;
  return startMonitor(root, 0);
});
const onInterrupt = () => requestStop(root);
process.on("SIGINT", onInterrupt);
try {
  const { signal } = new AbortController();
  const run = await runAgent({ root, mode: "replay", realtime: true, archive: diskArchive(directory), env, signal });
  if (reportRun(run, "replay")) {
    process.exitCode = 1;
    server.close();
  } else {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Monitor did not start on a local port.");
    const url = `http://127.0.0.1:${address.port}`;
    console.log(`Monitor ${url}\nReviews ${url}/reviews/`);
  }
} catch (error) {
  server.close();
  console.error(error instanceof Error ? error.message : "Demo failed");
  process.exitCode = 1;
} finally {
  process.off("SIGINT", onInterrupt);
}

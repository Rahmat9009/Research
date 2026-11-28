import { intakeLead } from "./index.js";
import { runSingle } from "./single.js";

try {
  await runSingle("intake", (lead, root, workspace, signal, log) => intakeLead(lead, root, workspace, signal, log));
} catch (error) {
  console.error(error instanceof Error ? error.message : "unresolved: intake failed");
  process.exitCode = 1;
}

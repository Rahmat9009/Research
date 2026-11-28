import project from "../package.json" with { type: "json" };
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

try {
  process.loadEnvFile();
} catch (error) {
  if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
    console.error("Could not load .env. Using the inherited environment.");
  }
}

export const projectName = project.name;
export const userAgent = project.name + "/" + project.version;

export const projectRoot = fileURLToPath(new URL("../", import.meta.url));

export function recordingsDirectory(env = process.env, root = projectRoot): string {
  return resolve(root, env.RECORDINGS_DIR?.trim() || "recordings");
}

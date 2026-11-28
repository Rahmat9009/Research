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

export function configuredHours(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const hours = env[name]?.trim() ? Number(env[name]) : fallback;
  if (!Number.isFinite(hours) || hours <= 0 || !Number.isFinite(hours * 3_600_000)) {
    throw new Error(`${name} must be a positive number of hours`);
  }
  return hours;
}

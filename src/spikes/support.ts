import { mkdir, rename, rm, writeFile } from "node:fs/promises";

export function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

export function retryAfterMs(value: string | null): number {
  if (!value) return 0;
  if (/^\d+$/.test(value)) {
    const delay = Number(value) * 1_000;
    return Number.isFinite(delay) ? delay : 0;
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? 0 : Math.max(0, date - Date.now());
}

export async function writeFixture(directory: URL, name: string, fixture: unknown): Promise<void> {
  const destination = new URL(name, directory);
  const temporary = new URL(`.${name}.${crypto.randomUUID()}.tmp`, directory);
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(temporary, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
    await rename(temporary, destination);
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw new Error("could not save fixture");
  }
}

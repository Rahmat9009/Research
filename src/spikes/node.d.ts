// Subset of Node built-ins used by the spike, so no Node typings package is needed.
declare const process: {
  loadEnvFile(): void;
  env: { CROSSREF_MAILTO?: string };
  exitCode: number | undefined;
};

declare module "node:fs/promises" {
  export function mkdir(path: URL, options: { recursive: true }): Promise<string | undefined>;
  export function writeFile(path: URL, data: string, encoding: "utf8"): Promise<void>;
  export function rename(oldPath: URL, newPath: URL): Promise<void>;
  export function rm(path: URL, options: { force: true }): Promise<void>;
}

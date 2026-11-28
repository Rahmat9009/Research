import { modelRecordingSchema } from "../agent/interpret.js";
import { readHttpBody, type Manifest, type RecordingArchive } from "../recordings/index.js";

export async function frozenRunFiles(archive: RecordingArchive, manifest: Manifest, trace: string,
  signal: AbortSignal): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const manifestPath = `runs/${manifest.id}.json`;
  files.set(manifestPath, await archive.read(manifestPath, signal));
  files.set(`traces/${manifest.traceFile}`, trace);
  for (const entry of manifest.entries) {
    if (entry.outcome !== "success") continue;
    const path = entry.kind === "http" ? `http/${entry.bodyHash}.json` : `model/${entry.promptHash}.json`;
    if (files.has(path)) continue;
    const content = await archive.read(path, signal);
    if (entry.kind === "http") {
      await readHttpBody(archive, entry.bodyHash, signal, content);
    } else {
      const parsed = modelRecordingSchema.safeParse(JSON.parse(content));
      if (!parsed.success) {
        const fields = [...new Set(parsed.error.issues.map(issue => String(issue.path[0] ?? "recording")))];
        throw new Error(`Invalid model recording ${entry.promptHash}: missing or invalid ${fields.join(", ")}`);
      }
      if (parsed.data.provider !== manifest.model?.provider || parsed.data.model !== manifest.model?.name) {
        throw new Error(`Invalid model recording ${entry.promptHash}: provider or model differs from the manifest`);
      }
    }
    files.set(path, content);
  }
  return files;
}

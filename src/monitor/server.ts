import { createHash } from "node:crypto";
import { lstat, open, readdir, readFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { requestStop } from "../agent/stop.js";
import { idPattern } from "../workspace/evidence.js";
import { missing } from "../workspace/files.js";

const host = "127.0.0.1";
const traceName = /^[a-z0-9][a-z0-9_-]{0,127}\.jsonl$/i;
const pendingReviews = `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Brief reviews</title>
<p>Review pages appear here when the run finishes. Refresh in a minute.</p></html>`;
const exportHeaders = { "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'" };

function send(response: ServerResponse, event: string, value: unknown): void {
  const data = JSON.stringify(value).replaceAll("&", "\\u0026").replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  response.write(`event: ${event}\ndata: ${data}\n\n`);
}

async function latestTrace(directory: string): Promise<string | undefined> {
  const stat = (path: string) => lstat(path).catch(error => {
    if (missing(error)) return undefined;
    throw error;
  });
  const metadata = await stat(directory);
  if (!metadata?.isDirectory()) return undefined;
  const entries = await readdir(directory, { withFileTypes: true });
  const candidates = await Promise.all(entries.filter(file => file.isFile() && traceName.test(file.name)).map(async file => {
    const details = await stat(join(directory, file.name));
    return details?.isFile() ? { name: file.name, time: details.birthtimeMs || details.mtimeMs } : undefined;
  }));
  let newest: { name: string; time: number } | undefined;
  for (const candidate of candidates) {
    if (candidate && (!newest || candidate.time > newest.time || (candidate.time === newest.time && candidate.name > newest.name))) {
      newest = candidate;
    }
  }
  return newest?.name;
}

function followTrace(root: string, response: ServerResponse): void {
  const directory = join(root, "traces");
  let current: string | undefined;
  let offset = 0;
  let partial = "";
  let decoder = new StringDecoder("utf8");
  let busy = false;
  let heartbeat = Date.now();
  const poll = async () => {
    if (busy || response.destroyed || response.writableNeedDrain) return;
    busy = true;
    try {
      const newest = await latestTrace(directory);
      if (response.destroyed) return;
      if (current !== newest) {
        current = newest;
        offset = 0;
        partial = "";
        decoder = new StringDecoder("utf8");
        send(response, "reset", { trace: newest ?? null });
      }
      if (Date.now() - heartbeat >= 15_000) {
        response.write(": heartbeat\n\n");
        heartbeat = Date.now();
      }
      if (!current) return;
      const file = await open(join(directory, current), "r");
      try {
        const { size } = await file.stat();
        if (size < offset) {
          offset = 0;
          partial = "";
          decoder = new StringDecoder("utf8");
          send(response, "reset", { trace: current });
        }
        if (size === offset) return;
        const buffer = Buffer.alloc(Math.min(65536, size - offset));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
        offset += bytesRead;
        const lines = (partial + decoder.write(buffer.subarray(0, bytesRead))).split("\n");
        partial = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim() || response.destroyed) continue;
          let value: unknown;
          try { value = JSON.parse(line); } catch { continue; }
          if (value && typeof value === "object" && "event" in value) send(response, "trace", value);
        }
      } finally {
        await file.close();
      }
    } catch (error) {
      if (!missing(error) && !response.destroyed) send(response, "monitor_error", { message: "Could not read the local trace." });
    } finally {
      busy = false;
    }
  };
  response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
  response.write(": connected\n\n");
  const timer = setInterval(() => void poll(), 100);
  response.once("close", () => clearInterval(timer));
  void poll();
}

async function serveExport(root: string, url: string, response: ServerResponse): Promise<void> {
  const match = /^\/(reviews\/)?([^/]+)\.html$/.exec(url);
  if (!match || !idPattern.test(match[2])) {
    response.writeHead(404).end();
    return;
  }
  const directory = join(root, "exports", ...(match[1] ? ["review"] : []));
  const path = join(directory, `${match[2]}.html`);
  const stat = (file: string) => lstat(file).catch(error => {
    if (missing(error)) return undefined;
    throw error;
  });
  try {
    const details = await stat(path);
    // The index is written after the individual review pages.
    if (!details && match[1] && (match[2] === "index" || !(await stat(join(directory, "index.html"))))) {
      response.writeHead(200, exportHeaders).end(pendingReviews);
      return;
    }
    if (!details?.isFile()) {
      response.writeHead(404).end();
      return;
    }
    const page = await readFile(path, "utf8");
    response.writeHead(200, exportHeaders).end(page);
  } catch (error) {
    response.writeHead(missing(error) ? 404 : 500).end();
  }
}

export async function startMonitor(root: string, port = 4321): Promise<Server> {
  const page = await readFile(new URL("./index.html", import.meta.url), "utf8");
  const script = /<script>([\s\S]*?)<\/script>/.exec(page)![1].replace(/\r\n?/g, "\n");
  const scriptHash = createHash("sha256").update(script).digest("base64");
  const server = createServer((request, response) => {
    const address = server.address();
    const authority = address && typeof address !== "string" ? `${host}:${address.port}` : "";
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "no-store");
    if (request.headers.host !== authority) {
      response.writeHead(403).end();
    } else if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'` });
      response.end(page);
    } else if (request.method === "GET" && request.url === "/events") {
      followTrace(root, response);
    } else if (request.method === "GET" && request.url === "/reviews") {
      response.writeHead(302, { Location: "/reviews/" }).end();
    } else if (request.method === "GET" && request.url) {
      void serveExport(root, request.url === "/reviews/" ? "/reviews/index.html" : request.url, response);
    } else if (request.method === "POST" && request.url === "/stop") {
      if (request.headers.origin !== `http://${authority}`) {
        response.writeHead(403).end();
        return;
      }
      try {
        requestStop(root);
        response.writeHead(204).end();
      } catch {
        response.writeHead(500).end();
      }
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      ready();
    });
  });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await startMonitor(process.cwd());
    console.log("Monitor running at http://127.0.0.1:4321");
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Could not start the monitor");
    process.exitCode = 1;
  }
}

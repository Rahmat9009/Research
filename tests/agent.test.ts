import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { approveRevision } from "../src/agent/approve.js";
import { changeRecordSchema, verifiedChangeRecordSchema, verifyChanges, type ChangeRecord } from "../src/agent/changes.js";
import { matchNotice, selectNotice } from "../src/agent/match.js";
import { releaseHold } from "../src/agent/release.js";
import { readStagedFiles, revisionId } from "../src/agent/revision.js";
import { runAgent } from "../src/agent/run.js";
import { stageRepair } from "../src/agent/stage.js";
import { clearStop, requestStop, stopped } from "../src/agent/stop.js";
import { escapeMarkup } from "../src/export/chart.js";
import { exportBrief } from "../src/export/index.js";
import { frozenRunFiles } from "../src/fixtures/snapshot.js";
import { startMonitor } from "../src/monitor/server.js";
import { getText, withHttpTrace } from "../src/net/http.js";
import { withStoreLock } from "../src/policy/lock.js";
import { applyReviews, makeReview } from "../src/policy/reviews.js";
import { heldReviews, loadStore, saveStore } from "../src/policy/store.js";
import { diskArchive, loadManifest, readHttpBody, RunRecording, sha256, type RecordingArchive } from "../src/recordings/index.js";
import { evidenceDisagreements } from "../src/workspace/agreement.js";
import { parseEvidence, serializeEvidence } from "../src/workspace/evidence.js";
import { loadWorkspace } from "../src/workspace/index.js";

const repo = fileURLToPath(new URL("../", import.meta.url));
const recordingsDir = fileURLToPath(new URL("./fixtures/recordings/", import.meta.url));
const signal = new AbortController().signal;
const replayEnv = { RECORDINGS_DIR: recordingsDir, EXPORT_MAX_CHECK_AGE_HOURS: String(24 * 365 * 100) };
process.env.AGENT_MODE = "replay";
process.env.RECORDINGS_DIR = recordingsDir;
process.env.CROSSREF_MAILTO = "";
process.env.KEENABLE_API_KEY = "";
const original = "10.1038/s41586-024-07219-0";
const retraction = { doi: "10.1038/s41586-025-09726-0", type: "retraction", sources: ["publisher"], date: "2025-12-03" };
const cohortPaper = "10.1371/journal.pone.0340539";
const cohortNotice = "10.1371/journal.pone.0362566";

async function fixture(t: TestContext, focused?: "damages" | "warming" | "cohorts"): Promise<string> {
  const temp = await realpath(tmpdir());
  const prefix = "research-agent-test-";
  const root = await mkdtemp(join(temp, prefix));
  t.after(async () => {
    const path = await realpath(root);
    assert.equal(dirname(path).toLowerCase(), temp.toLowerCase());
    assert.ok(basename(path).startsWith(prefix));
    await rm(path, { recursive: true });
  });
  await mkdir(join(root, "workspace"));
  if (focused) {
    const focusDoi = focused === "cohorts" ? cohortPaper : focused === "warming" ? "10.1038/s43247-024-01808-7" : original;
    const briefPattern = focused === "cohorts" ? /^c-/ : focused === "warming" ? /^[ab]-/ : /^[de]-/;
    await mkdir(join(root, "workspace", "briefs"));
    const workspace = join(repo, "workspace");
    for (const name of await readdir(join(workspace, "briefs"))) {
      if (briefPattern.test(name)) await cp(join(workspace, "briefs", name), join(root, "workspace", "briefs", name));
    }
    const { rows } = parseEvidence(await readFile(join(workspace, "evidence.csv"), "utf8"));
    const works = JSON.parse(await readFile(join(workspace, "bibliography.json"), "utf8")) as { DOI: string }[];
    await writeFile(join(root, "workspace", "evidence.csv"), serializeEvidence(rows.filter(row => row.doi === focusDoi)));
    await writeFile(join(root, "workspace", "bibliography.json"), JSON.stringify(works.filter(work => work.DOI === focusDoi)));
    return root;
  }
  await Promise.all([
    cp(join(repo, "workspace", "briefs"), join(root, "workspace", "briefs"), { recursive: true }),
    cp(join(repo, "workspace", "evidence.csv"), join(root, "workspace", "evidence.csv")),
    cp(join(repo, "workspace", "bibliography.json"), join(root, "workspace", "bibliography.json")),
  ]);
  return root;
}

async function correctWarmingEvidence(root: string) {
  const path = join(root, "workspace", "evidence.csv");
  const { rows } = parseEvidence(await readFile(path, "utf8"));
  const warming = rows.find(row => row.evidence_id === "A-E1");
  assert.equal(warming?.value, "1.1");
  warming.value = "0.8";
  await writeFile(path, serializeEvidence(rows));
  return (await loadWorkspace(root, signal)).briefs.find(brief => brief.id === "a")!;
}

function parseTrace(trace: string) {
  return trace.trim().split("\n").map(line => JSON.parse(line));
}

const exitedHolder = () => {
  const child = spawnSync(process.execPath, ["-e", ""], { timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0);
  assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" });
  return { pid: child.pid, hostname: hostname(), command: "demo", startedAt: new Date().toISOString() };
};

async function writeLock(root: string, contents: string): Promise<string> {
  const state = join(root, "state");
  await mkdir(state, { recursive: true });
  const lock = join(state, "store.lock");
  await writeFile(lock, contents, { flag: "wx" });
  return lock;
}

test("replay removes and traces a lock left by an exited local process", async t => {
  const root = await fixture(t);
  const holder = exitedHolder();
  const path = await writeLock(root, JSON.stringify(holder));
  const result = await runAgent({ root, mode: "replay", signal, env: replayEnv });
  assert.equal(result.error, undefined);
  const events = parseTrace(await readFile(result.tracePath, "utf8"));
  assert.equal(events.find(entry => entry.event === "stale_lock_removed")?.message,
    `removed stale lock from pid ${holder.pid} (demo, started ${holder.startedAt})`);
  assert.equal(events.at(-1).event, "run_end");
  assert.equal(events.at(-1).status, "completed");
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

test("concurrent stale lock recovery keeps the new holder's lock intact", async t => {
  const root = await fixture(t, "warming");
  const path = await writeLock(root, JSON.stringify(exitedHolder()));
  const log = t.mock.fn(async () => {});
  let holding = false;
  const results = await Promise.allSettled(["agent", "schedule"].map(command => withStoreLock(root, signal, async () => {
    assert.equal(holding, false);
    holding = true;
    try {
      await delay(100);
      assert.equal(JSON.parse(await readFile(path, "utf8")).command, command);
    } finally {
      holding = false;
    }
  }, { command, log })));
  assert.ok(results.some(result => result.status === "fulfilled"));
  for (const result of results) {
    if (result.status === "rejected") assert.match(result.reason.message, /another command holds the store lock|empty or unreadable/);
  }
  assert.equal(log.mock.callCount(), 1);
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

test("replay refuses locks held by a live or remote process and leaves unreadable locks alone", async t => {
  const local = { pid: process.pid, hostname: hostname(), command: "schedule", startedAt: new Date().toISOString() };
  const remote = { ...exitedHolder(), hostname: hostname() + "-remote", command: "agent" };
  for (const holder of [local, remote, "", "not JSON"]) {
    const root = await fixture(t, "warming");
    const contents = typeof holder === "string" ? holder : JSON.stringify(holder);
    const path = await writeLock(root, contents);
    const result = await runAgent({ root, mode: "replay", signal, env: replayEnv });
    assert.ok(result.error);
    if (typeof holder === "string") {
      assert.match(result.error, /can be deleted if no agent command is running/);
    } else {
      assert.match(result.error, /another command holds the store lock/);
      assert.ok(result.error.includes(`${holder.command}, pid ${holder.pid}`));
    }
    assert.equal(await readFile(path, "utf8"), contents);
  }
});

test("reset refuses a live holder, then removes and traces an exited holder's lock", async t => {
  const root = await fixture(t, "warming");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe", timeout: 10000 });
  git("init", "-q");
  git("add", "--", "workspace");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture", "--no-gpg-sign");
  const reset = () => {
    const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), join(repo, "src/workspace/reset.ts")],
      { cwd: root, encoding: "utf8", timeout: 10000 });
    assert.ifError(result.error);
    return result;
  };
  const holder = exitedHolder();
  const live = JSON.stringify({ ...holder, pid: process.pid });
  const path = await writeLock(root, live);
  const state = join(root, "state", "old-state.json");
  await writeFile(state, "{}");
  const refused = reset();
  assert.equal(refused.status, 1, refused.stderr);
  assert.ok(refused.stderr.includes(`demo, pid ${process.pid}`));
  assert.equal(await readFile(path, "utf8"), live);
  assert.equal(await readFile(state, "utf8"), "{}");

  await writeFile(path, JSON.stringify(holder));
  const recovered = reset();
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.deepEqual(await readdir(join(root, "state")), []);
  const [trace] = await readdir(join(root, "traces"));
  const events = parseTrace(await readFile(join(root, "traces", trace), "utf8"));
  assert.equal(events.find(entry => entry.event === "stale_lock_removed")?.pid, holder.pid);
});

test("SIGTERM cancels an in-flight replay, writes run_end and releases the lock", {
  skip: process.platform === "win32" && "Windows cannot deliver SIGTERM to a child process.",
  timeout: 20000,
}, async t => {
  const root = await fixture(t);
  const manifest = await loadManifest(diskArchive(recordingsDir), undefined, signal);
  const recordings = join(root, "recordings");
  await mkdir(join(recordings, "runs"), { recursive: true });
  await writeFile(join(recordings, "runs", `${manifest.id}.json`), JSON.stringify({
    ...manifest, entries: manifest.entries.map(entry => entry.kind === "http" ? { ...entry, gapMs: 0, durationMs: 30000 } : entry),
  }));
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), join(repo, "src/agent/run.ts"), "--replay", "--realtime"],
    { cwd: root, env: { ...process.env, RECORDINGS_DIR: recordings }, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const closed = once(child, "close");
  const traces = join(root, "traces");
  const lock = join(root, "state", "store.lock");
  const checking = new AbortController();
  try {
    const tracePath = await Promise.race([(async () => {
      for (;;) {
        const [name] = await readdir(traces).catch(error => { if (error.code === "ENOENT") return []; throw error; });
        if (name && (await readFile(join(traces, name), "utf8")).includes('"event":"http_start"')) return join(traces, name);
        await delay(20, undefined, { signal: AbortSignal.any([t.signal, checking.signal]) });
      }
    })(), closed.then(() => assert.fail(`Replay exited before starting the request. ${stderr}`))]);
    const holder = JSON.parse(await readFile(lock, "utf8"));
    assert.equal(holder.pid, child.pid);
    assert.equal(holder.hostname, hostname());
    assert.equal(holder.command, "agent:replay");
    assert.equal(new Date(holder.startedAt).toISOString(), holder.startedAt);
    assert.equal(child.kill("SIGTERM"), true);
    assert.deepEqual(await closed, [1, null], stderr);
    await assertStopped(root, tracePath, ["http"]);
    await assert.rejects(readFile(lock), { code: "ENOENT" });
  } finally {
    checking.abort();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
});

function comparableTrace(trace: ReturnType<typeof parseTrace>) {
  return trace.flatMap(({ time, mode, event, briefIds, ...fields }) => {
    if (event === "decision" || (event === "step" && ["fetch_notice", "interpret"].includes(fields.step))) return [{ event, ...fields }];
    if (event === "model_call" || event === "model_unresolved") return [{ event, promptHash: fields.promptHash, status: fields.status, reason: fields.reason }];
    return [];
  });
}

function memoryArchive(files = new Map<string, string>()): RecordingArchive {
  return {
    async read(path) {
      const text = files.get(path);
      if (text === undefined) throw Object.assign(new Error(), { code: "ENOENT" });
      return text;
    },
    async writeOnce(path, text) {
      if (files.has(path)) return false;
      files.set(path, text);
      return true;
    },
    async runs() { return [...files.keys()].filter(path => path.startsWith("runs/")).map(path => path.slice(5, -5)); },
  };
}

async function monitor(t: TestContext, root: string): Promise<string> {
  const server = await startMonitor(root, 0);
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  assert.equal(address.address, "127.0.0.1");
  assert.equal(address.family, "IPv4");
  return `http://127.0.0.1:${address.port}`;
}

async function assertStopped(root: string, path: string, calls: string[]): Promise<void> {
  const events = parseTrace(await readFile(path, "utf8"));
  const stop = events.findIndex(entry => entry.event === "stop_requested");
  assert.ok(stop > 0);
  for (const kind of calls) {
    const start = events.slice(0, stop).filter(entry => entry.event === `${kind}_start`).at(-1);
    assert.ok(start);
    const finishes = events.filter(entry => entry.callId === start.callId && entry.event === `${kind}_finish`);
    assert.equal(finishes.length, 1);
    assert.equal(finishes[0].status, "cancelled");
    assert.ok(events.indexOf(finishes[0]) > stop);
    assert.ok(finishes[0].durationMs >= 0);
  }
  assert.ok(!events.slice(stop + 1).some(entry => ["write", "export_attempt", "export_result"].includes(entry.event)));
  const end = events.at(-1);
  assert.equal(end.event, "run_end");
  assert.equal(end.status, stopped);
  assert.ok(end.stopToLastCancelledMs >= 0);
  await assert.rejects(readFile(join(root, "state", "store.json")), { code: "ENOENT" });
  for (const directory of ["staging", join("workspace", "charts")]) {
    await assert.rejects(readdir(join(root, directory)), { code: "ENOENT" });
  }
  assert.deepEqual(await readdir(join(root, "exports")), ["review"]);
  assert.match(await readFile(join(root, "exports", "review", "index.html"), "utf8"), /stopped by kill switch/);
}

test("the latch cancels an in-flight HTTP request, blocks a new run and can be cleared", { timeout: 10000 }, async t => {
  const root = await fixture(t, "warming");
  const archive = memoryArchive();
  let dispatched!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>(resolve => { dispatched = resolve; });
  t.mock.method(globalThis, "fetch", (_request: URL, init: RequestInit) => new Promise((_resolve, reject) => {
    const active = init.signal!;
    active.addEventListener("abort", () => reject(active.reason), { once: true });
    dispatched(active);
  }));
  const env = { MODEL_PROVIDER: "openai", MODEL_NAME: "gpt-4.1-mini", OPENAI_API_KEY: "fixture-only",
    MODEL_PRICE_INPUT_PER_MTOK: "1", MODEL_PRICE_OUTPUT_PER_MTOK: "1" };
  const run = runAgent({ root, mode: "live", signal: t.signal, archive, env });
  const traces = join(root, "traces");
  let active: AbortSignal;
  let file: string;
  try {
    active = await Promise.race([started, run.then(() => assert.fail("run ended before making the request"))]);
    [file] = await readdir(traces);
    assert.equal(parseTrace(await readFile(join(traces, file), "utf8")).at(-1).event, "http_start");
  } finally {
    requestStop(root);
    await run;
  }
  const result = await run;
  assert.equal(active.aborted, true);
  assert.equal(result.error, stopped);
  assert.deepEqual(await archive.runs(), []);
  await assertStopped(root, result.tracePath, ["http"]);
  await assert.rejects(runAgent({ root, mode: "replay", signal, env: replayEnv }), /npm run stop -- --clear/);
  assert.deepEqual(await readdir(traces), [file]);
  clearStop(root);
  assert.equal((await runAgent({ root, mode: "replay", signal, env: replayEnv })).error, undefined);
});

test("the monitor Stop request cancels a timed replay model call and its HTTP request", { timeout: 10000 }, async t => {
  const root = await fixture(t);
  const base = await monitor(t, root);
  const disk = diskArchive(recordingsDir);
  const manifest = await loadManifest(disk, undefined, signal);
  const archive: RecordingArchive = { ...disk, read: (path, readSignal) => path === `runs/${manifest.id}.json`
    ? Promise.resolve(JSON.stringify({ ...manifest, entries: manifest.entries.map(entry => entry.kind === "http"
      ? { ...entry, gapMs: 0, durationMs: entry.method === "POST" ? 5000 : 0 } : entry) }))
    : disk.read(path, readSignal) };
  const controller = new AbortController();
  const pending = runAgent({ root, mode: "replay", signal: AbortSignal.any([controller.signal, t.signal]),
    archive, realtime: true, runId: manifest.id, env: replayEnv });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const stream = await fetch(base + "/events", { signal: AbortSignal.any([t.signal, AbortSignal.timeout(8000)]) });
    reader = stream.body!.getReader();
    let observed = "";
    const decode = new TextDecoder();
    while (!observed.includes('"method":"POST"')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      observed += decode.decode(chunk.value, { stream: true });
    }
    assert.match(observed, /"event":"model_start"/);
    await assert.rejects(readdir(join(root, "exports", "review")), { code: "ENOENT" });
    for (const path of ["/reviews/", "/reviews/a.html"]) {
      const page = await fetch(base + path);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /Review pages appear here when the run finishes\. Refresh in a minute\./);
    }
    assert.equal((await fetch(base + "/a.html")).status, 404);
    assert.equal((await fetch(base + "/stop", { method: "POST", headers: { Origin: base } })).status, 204);
    const result = await pending;
    assert.equal(result.error, stopped);
    await assertStopped(root, result.tracePath, ["http", "model"]);
  } finally {
    controller.abort();
    try { await reader?.cancel(); } finally { await pending; }
  }
});

test("the loopback monitor sends trace data safely and renders hostile text as text", { timeout: 5000 }, async t => {
  const root = await fixture(t);
  const base = await monitor(t, root);
  const attack = '<img src=x onerror="alert(1)"> & </script>';
  const traces = join(root, "traces");
  await mkdir(traces);
  await writeFile(join(traces, "z-first.jsonl"), JSON.stringify({ event: "decision", briefId: "b", outcome: "review", reason: "First trace" }) + "\n");
  assert.equal((await fetch(base + "/stop", { method: "POST", headers: { Origin: "https://example.invalid" } })).status, 403);
  await assert.rejects(readFile(join(root, "state", "STOP")), { code: "ENOENT" });
  const page = await fetch(base);
  assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'sha256-/);
  const html = await page.text();
  const stream = await fetch(base + "/events", { signal: AbortSignal.timeout(3000) });
  const reader = stream.body!.getReader();
  let received = "";
  const readUntil = async (marker: string) => {
    while (!received.includes(marker)) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      received += new TextDecoder().decode(chunk.value);
    }
  };
  try {
    await readUntil("First trace");
    const next = join(traces, "a-next.jsonl");
    await writeFile(next, JSON.stringify({ event: "decision", briefId: "b", outcome: "review", reason: attack }));
    await readUntil("a-next.jsonl");
    await writeFile(next, "\n", { flag: "a" });
    await readUntil("\\u003cimg");
    assert.ok(!received.includes("<img"));
    assert.ok(!received.includes("</script>"));
  } finally {
    await reader.cancel();
  }
  const data = received.split("\n").find(line => line.startsWith("data: ") && line.includes("\\u003cimg"))!.slice(6);
  assert.equal(JSON.parse(data).reason, attack);
  class Element {
    textContent = "";
    children: Element[] = [];
    append(child: Element) { this.children.push(child); }
    replaceChildren() { this.children = []; }
    addEventListener() {}
    set innerHTML(_value: string) { assert.fail("trace content was inserted as markup"); }
  }
  const elements = new Map<string, Element>();
  const listeners = new Map<string, (message: { data: string }) => void>();
  const document = { createElement: () => new Element(), getElementById(id: string) {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  } };
  class Events {
    addEventListener(event: string, listener: (message: { data: string }) => void) { listeners.set(event, listener); }
  }
  runInNewContext(/<script>([\s\S]*?)<\/script>/.exec(html)![1], { document, EventSource: Events, setInterval() {} });
  listeners.get("trace")!({ data });
  assert.equal(elements.get("decisions")!.children[0].textContent, `b · review · ${attack}`);
});

test("the frozen run replays the decisions, interpretations, attempts and prompts from its live trace", async t => {
  const archive = diskArchive(recordingsDir);
  if (!(await archive.runs()).length) {
    t.skip("Capture a live run and freeze it to enable the on-disk comparison");
    return;
  }
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("replay called the network"));
  const manifest = await loadManifest(archive, undefined, signal);
  const liveTrace = parseTrace(await archive.read(`traces/${manifest.traceFile}`, signal));
  assert.ok(liveTrace.some(entry => entry.event === "run_start" && entry.mode === "live" && entry.runId === manifest.id));
  const result = await runAgent({ root: await fixture(t), mode: "replay", signal, env: replayEnv, runId: manifest.id });
  const replayTrace = parseTrace(await readFile(result.tracePath, "utf8"));
  assert.equal(result.manifestId, manifest.id);
  assert.equal(fetch.mock.callCount(), 0);
  const warmingReason = "row matches the original value in the verified correction";
  const expected = comparableTrace(liveTrace).map(entry => {
    if (liveTrace[0].fresh === true) return entry;
    if (entry.reason === "no verified correction matches this row") {
      return { ...entry, reason: "all verified correction changes are accounted for by other evidence rows" };
    }
    // The recorded model reply is unchanged, but the replacement wording now verifies both changes.
    if (entry.noticeDoi === "10.1038/s43247-024-01899-2" && entry.outcome === "unverified") {
      return { ...entry, outcome: "verified", reason: "old and corrected wording appear together in notice text" };
    }
    if (entry.evidenceId === "A-E1") return { ...entry, outcome: "affected", reason: warmingReason };
    if (entry.briefId === "a" && entry.outcome === "held") return { ...entry, reason: warmingReason };
    return entry;
  });
  const recordedBriefs = new Set(liveTrace.filter(entry => entry.event === "export_result").map(entry => entry.briefId));
  assert.deepEqual(comparableTrace(replayTrace).filter(entry => !entry.briefId || recordedBriefs.has(entry.briefId)), expected);
});

test("the frozen run reproduces the expected holds, exports, notices and recorded repair outcomes", async t => {
  const archive = diskArchive(recordingsDir);
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("replay called the network"));
  const root = await fixture(t);
  const result = await runAgent({ root, mode: "replay", signal, env: replayEnv });
  assert.equal(result.error, undefined);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(result.discoveredNotices, ["10.1038/s41598-024-52284-0", "10.1038/s41586-024-07732-2",
    "10.1038/s41586-025-09726-0", "10.1038/s43247-024-01899-2", "10.1371/journal.pone.0362566"].sort());
  const store = await loadStore(root, signal);
  assert.deepEqual(Object.keys(store.holds).sort(), ["a", "c", "d"]);
  assert.deepEqual((await readdir(join(root, "exports"))).sort(), ["b.html", "e.html", "f.html", "review"]);
  const manifest = await loadManifest(archive, result.manifestId, signal);
  const liveTrace = parseTrace(await archive.read(`traces/${manifest.traceFile}`, signal));
  assert.equal(liveTrace[0].mode, "live");
  assert.equal(liveTrace[0].fresh, true, "Re-freeze a completed live run started with --fresh");
  assert.ok(liveTrace.some(entry => entry.event === "export_result" && entry.briefId === "f" && entry.status === "exported"));
  assert.equal(result.summaries.find(summary => summary.briefId === "f")?.export.status, "exported");
  const warming = store.reviews[store.holds.a.reviewKeys[0]];
  assert.equal(warming.agreement, "agrees");
  assert.equal(warming.stagedPaths.length, 3);
  assert.deepEqual(warming.values.map(({ evidenceId, proposed }) => [evidenceId, proposed]), [["A-E1", 0.8]]);
  for (const id of ["c", "d"]) {
    const recorded = liveTrace.find(entry => entry.event === "stage_check" && entry.briefId === id);
    const stagedFiles = liveTrace.filter(entry => entry.event === "write" && entry.type === "staged_file" && entry.briefId === id);
    const review = store.reviews[store.holds[id].reviewKeys[0]];
    assert.equal(review.agreement, recorded?.agreement ?? null);
    assert.equal(review.stagedPaths.length, stagedFiles.length);
  }
});

test("replay holds the CSV-only warming edit, reports both verified values and removes the old export", async t => {
  const root = await fixture(t, "warming");
  await correctWarmingEvidence(root);
  const output = join(root, "exports", "a.html");
  await mkdir(dirname(output));
  await writeFile(output, "Stale 1.1 °C claim");
  const run = await runAgent({ root, mode: "replay", signal, env: replayEnv });
  assert.equal(run.error, undefined);
  const reason = "evidence row A-E1 says 0.8 °C, but the brief text still states the verified old value 1.1 °C";
  assert.deepEqual(run.summaries.find(summary => summary.briefId === "a"), {
    briefId: "a", decision: "held", reason, export: { status: "refused", reason },
  });
  const trace = parseTrace(await readFile(run.tracePath, "utf8"));
  assert.ok(trace.some(entry => entry.event === "decision" && entry.evidenceId === "A-E1" &&
    entry.outcome === "review" && entry.hold && entry.reason === reason));
  assert.ok(trace.some(entry => entry.event === "export_result" && entry.briefId === "a" && entry.reason === reason));
  assert.ok((await readFile(join(root, "exports", "review", "a.html"), "utf8")).includes(reason));
  const store = await loadStore(root, signal);
  assert.equal(store.holds.a.reason, reason);
  assert.equal(store.revisions.a, undefined);
  await assert.rejects(readFile(output), { code: "ENOENT" });
});

test("replay exports the warming brief when its sentence and evidence both say 0.8", async t => {
  const root = await fixture(t, "warming");
  const brief = await correctWarmingEvidence(root);
  await writeFile(join(root, "workspace", "briefs", brief.path), brief.source.replace("1.1 °C", "0.8 °C"));
  const run = await runAgent({ root, mode: "replay", signal, env: replayEnv });
  assert.equal(run.error, undefined);
  const summary = run.summaries.find(summary => summary.briefId === "a");
  assert.equal(summary?.reason, "row already equals the corrected value");
  assert.equal(summary?.export.status, "exported");
  const html = await readFile(join(root, "exports", "a.html"), "utf8");
  assert.match(html, /0\.8 °C of additional warming/);
  assert.doesNotMatch(html, /1\.1 °C/);
});

test("the export gate checks agreement even with a successful source check and no hold", async t => {
  const root = await fixture(t, "warming");
  const brief = await correctWarmingEvidence(root);
  const store = await loadStore(root, signal);
  const now = new Date().toISOString();
  store.checks[brief.dois[0]] = { checkedAt: now, observedAt: now, notices: sha256("") };
  const result = await exportBrief(root, brief, store, undefined, signal, async () => {});
  assert.deepEqual(result, { status: "refused", reason: "evidence row A-E1 says 0.8 °C, but the brief text doesn't state it" });
});

test("the sample briefs agree with their text and table evidence, including thousands and range bounds", async () => {
  const { briefs } = await loadWorkspace(repo, signal);
  assert.deepEqual(briefs.map(brief => [brief.id, evidenceDisagreements(brief)]),
    ["a", "b", "c", "d", "e", "f"].map(id => [id, []]));
  for (const id of ["b", "e", "f"]) {
    const brief = briefs.find(brief => brief.id === id)!;
    assert.ok(brief.rows.length && brief.rows.every(row => !row.value));
  }
  const cohorts = briefs.find(brief => brief.id === "c")!;
  assert.match(cohorts.body, /1,400 hectares/);
  assert.deepEqual(evidenceDisagreements({ ...cohorts, body: cohorts.body.replace("1,400 hectares", "1,500 hectares") })
    .map(issue => issue.row.evidence_id), ["C-E1"]);
  const ifa = cohorts.rows.find(row => row.evidence_id === "C-E2")!;
  assert.deepEqual(evidenceDisagreements(cohorts, [{ ...ifa, value: "4" }]).map(issue => issue.output), ["table"]);
  const damages = briefs.find(brief => brief.id === "d")!;
  assert.match(damages.body, /11–29%/u);
  assert.deepEqual(evidenceDisagreements({ ...damages, body: damages.body.replace("11–29%", "12–28%") })
    .map(issue => issue.row.evidence_id), ["D-E2", "D-E3"]);
});

const earlierHoldRunId = "2026-11-29T11-37-20-122Z-earlier-hold";
const earlierHoldReason = "correction changes values that could not be matched; this row can't be ruled out";

async function seedLegacyCaptionHold(root: string) {
  const store = await loadStore(root, signal);
  const { briefs } = await loadWorkspace(root, signal);
  const brief = briefs.find(item => item.id === "f")!;
  const review = makeReview(brief, { kind: "correction", noticeDoi: "10.1038/s41598-024-52284-0",
    evidenceIds: ["F-E1"], reason: earlierHoldReason, hold: true });
  applyReviews(store, brief.id, [review]);
  await saveStore(root, store, signal);
  const path = join(root, "traces", `${earlierHoldRunId}.jsonl`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ event: "write", type: "hold", briefId: "f", ...store.holds.f }) + "\n");
  return path;
}

test("an earlier hold stays in force and its run is labelled in the summary, trace and review pages", async t => {
  const root = await fixture(t);
  await seedLegacyCaptionHold(root);
  const result = await runAgent({ root, mode: "replay", signal, env: replayEnv });
  const reason = `held: existing hold from run ${earlierHoldRunId} (${earlierHoldReason}). This run found the brief unaffected; a reviewer can release it.`;
  assert.deepEqual(result.summaries.find(summary => summary.briefId === "f"), {
    briefId: "f", decision: "held", reason, export: { status: "refused", reason },
  });
  const events = parseTrace(await readFile(result.tracePath, "utf8"));
  assert.equal(events.find(entry => entry.evidenceId === "F-E1")?.outcome, "unaffected");
  const finding = events.find(entry => entry.event === "decision" && entry.briefId === "f" && !entry.evidenceId);
  assert.equal(finding?.reason, reason);
  assert.equal(finding?.checkOutcome, "unaffected");
  assert.equal(finding?.holdRunId, earlierHoldRunId);
  assert.equal(events.find(entry => entry.event === "export_result" && entry.briefId === "f")?.reason, reason);
  const store = await loadStore(root, signal);
  assert.equal(store.holds.f.runId, earlierHoldRunId);
  assert.equal(store.holds.f.reason, earlierHoldReason);
  for (const file of ["f.html", "index.html"]) {
    const html = await readFile(join(root, "exports", "review", file), "utf8");
    assert.ok(html.includes(escapeMarkup(reason)));
  }
});

test("reviewer release refuses a currently held brief or a retraction and records the refusal", async t => {
  const root = await fixture(t);
  const run = await runAgent({ root, mode: "replay", signal, env: replayEnv });
  await assert.rejects(releaseHold({ root, briefId: "a", reason: "Tried to release", env: replayEnv }), /latest check found the brief held/);
  await assert.rejects(releaseHold({ root, briefId: "d", reason: "Tried to release", env: replayEnv }), /retraction hold requires removing or replacing the claim/);
  const store = await loadStore(root, signal);
  assert.ok(store.holds.a && store.holds.d);
  assert.deepEqual(store.audit.map(({ event, briefId }) => [event, briefId]), [["release_refused", "a"], ["release_refused", "d"]]);
  assert.equal(store.audit[0].checkRunId, basename(run.tracePath, ".jsonl"));
  const traceFiles = await readdir(join(root, "traces"));
  const events = (await Promise.all(traceFiles.map(async file => parseTrace(await readFile(join(root, "traces", file), "utf8"))))).flat();
  assert.equal(events.filter(entry => entry.event === "release_refused").length, 2);
});

test("reviewer release requires a recent unaffected check of the same brief and records the reason", async t => {
  const root = await fixture(t);
  await seedLegacyCaptionHold(root);
  const reason = "The caption correction does not affect this claim.";
  const release = (env = replayEnv) => releaseHold({ root, briefId: "f", reason, env });
  await assert.rejects(release(), /no successful check/);
  const run = await runAgent({ root, mode: "replay", signal, env: replayEnv });
  await assert.rejects(release({ ...replayEnv, EXPORT_MAX_CHECK_AGE_HOURS: "0.00000001" }), /latest successful check is older/);
  const brief = (await loadWorkspace(root, signal)).briefs.find(item => item.id === "f")!;
  const briefPath = join(root, "workspace", "briefs", brief.path);
  await writeFile(briefPath, `${brief.source}\nChanged since check.\n`);
  await assert.rejects(release(), /changed since the latest check/);
  await writeFile(briefPath, brief.source);
  await release();
  const store = await loadStore(root, signal);
  assert.equal(store.holds.f, undefined);
  assert.deepEqual(store.audit.map(entry => entry.event), ["release_refused", "release_refused", "release_refused", "release"]);
  assert.deepEqual(store.audit.at(-1), { event: "release", briefId: "f", reason, time: store.audit.at(-1)!.time,
    holdRunId: earlierHoldRunId, checkRunId: basename(run.tracePath, ".jsonl") });
  const traceFiles = await readdir(join(root, "traces"));
  const traces = await Promise.all(traceFiles.map(async file => parseTrace(await readFile(join(root, "traces", file), "utf8"))));
  const releaseTraces = traces.filter(trace => trace[0].command === "release");
  assert.equal(releaseTraces.length, 4);
  assert.deepEqual(releaseTraces.flat().find(entry => entry.event === "release" && entry.briefId === "f"), store.audit.at(-1));
  assert.ok(!releaseTraces.flat().some(entry => entry.event === "model_start"));
  await assert.rejects(readFile(join(root, "exports", "review", "f.html")), { code: "ENOENT" });
});

test("a fresh run clears old state before scanning and preserves workspace files, traces and recordings", async t => {
  const root = await fixture(t);
  const priorTrace = await seedLegacyCaptionHold(root);
  const store = await loadStore(root, signal);
  store.audit.push({ event: "approval", briefId: "f", reason: "old approval", time: new Date().toISOString() });
  await saveStore(root, store, signal);
  const sentinel = join(root, "state", "previous-run");
  await writeFile(sentinel, "old state");
  const trace = await readFile(priorTrace, "utf8");
  const evidencePath = join(root, "workspace", "evidence.csv");
  const evidence = await readFile(evidencePath, "utf8");
  await mkdir(join(root, "recordings"));
  const recording = join(root, "recordings", "keep.json");
  await writeFile(recording, "{}");
  const result = await runAgent({ root, mode: "replay", signal, env: replayEnv, fresh: true });
  assert.equal(result.error, undefined);
  assert.equal(parseTrace(await readFile(result.tracePath, "utf8"))[0].fresh, true);
  assert.equal(result.summaries.find(summary => summary.briefId === "f")?.export.status, "exported");
  const current = await loadStore(root, signal);
  assert.equal(current.holds.f, undefined);
  assert.equal(Object.values(current.reviews).some(review => review.briefId === "f"), false);
  assert.deepEqual(current.audit, []);
  await assert.rejects(readFile(sentinel), { code: "ENOENT" });
  assert.equal(await readFile(evidencePath, "utf8"), evidence);
  assert.equal(await readFile(priorTrace, "utf8"), trace);
  assert.equal(await readFile(recording, "utf8"), "{}");
});

test("review pages show the staged repair and approval refuses changes to the files, brief, or notices", async t => {
  const root = await fixture(t);
  const initial = (await loadWorkspace(root, signal)).briefs.find(item => item.id === "a")!;
  const briefPath = join(root, "workspace", "briefs", initial.path);
  await writeFile(briefPath, initial.source.replace(/^title: .*$/m, 'title: "<script>untrusted</script>"'));
  const archive = diskArchive(join(repo, "recordings"));
  const runId = "2026-11-29T03-46-40-998Z-a13851a2-490b-42b1-b6b4-a9bb96146a5e";
  const run = await runAgent({ root, mode: "replay", signal, env: replayEnv, archive, runId, trigger: "schedule" });
  const store = await loadStore(root, signal);
  const revision = store.revisions.a.id;
  assert.equal(parseTrace(await readFile(run.tracePath, "utf8"))[0].trigger, "schedule");
  const base = await monitor(t, root);
  assert.match(await (await fetch(base + "/")).text(), /href="\/reviews"/);
  const reviewIndex = await (await fetch(base + "/reviews")).text();
  assert.match(reviewIndex, /Last successful check/);
  assert.match(reviewIndex, /href="\.\/a\.html"/);
  assert.match(reviewIndex, /href="\.\.\/b\.html"/);
  assert.equal((await fetch(base + "/b.html")).status, 200);
  const html = await (await fetch(base + "/reviews/a.html")).text();
  assert.match(html, /&lt;script&gt;untrusted&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /<mark>1\.1<\/mark>/);
  assert.match(html, /<mark>0\.8<\/mark>/);
  assert.equal(html.match(/<svg\b/g)?.length, 2);
  assert.match(html, new RegExp(`npm run approve -- a --revision ${revision}`));
  const retractionPage = await (await fetch(base + "/reviews/d.html")).text();
  assert.match(retractionPage, /<blockquote>[^<]*retract/i);
  assert.match(retractionPage, /No automatic repair: remove or replace this claim\./);

  const approve = (options: Partial<Parameters<typeof approveRevision>[0]> = {}) =>
    approveRevision({ root, briefId: "a", revision, mode: "replay", env: replayEnv, archive, runId, ...options });
  const brief = (await loadWorkspace(root, signal)).briefs.find(item => item.id === "a")!;
  const stagedPath = join(root, "staging", "a", "brief.md");
  const staged = await readFile(stagedPath);
  await writeFile(stagedPath, "\n", { flag: "a" });
  await assert.rejects(approve(), /stale approval: re-run the agent/);
  await writeFile(stagedPath, staged);
  await writeFile(briefPath, "\n", { flag: "a" });
  await assert.rejects(approve(), /stale approval: re-run the agent/);
  await writeFile(briefPath, brief.source);

  const manifest = await loadManifest(archive, runId, signal);
  const discovery = manifest.entries.find(entry => entry.kind === "http" && entry.method === "GET" &&
    new URL(entry.url).searchParams.get("filter") === `updates:${brief.dois[0]}`);
  assert.ok(discovery?.kind === "http" && discovery.outcome === "success");
  const recorded = await readHttpBody(archive, discovery.bodyHash, signal);
  const notice = JSON.parse(recorded.body);
  notice.message.items.push({ DOI: "10.9999/another-correction", "update-to": [{ DOI: brief.dois[0], type: "correction" }] });
  const body = JSON.stringify(notice);
  discovery.bodyHash = sha256(body);
  const changedArchive: RecordingArchive = { ...archive, read(path, readSignal) {
    if (path === `runs/${manifest.id}.json`) return Promise.resolve(JSON.stringify(manifest));
    if (path === `http/${discovery.bodyHash}.json`) return Promise.resolve(JSON.stringify({ ...recorded, body }));
    return archive.read(path, readSignal);
  } };
  await assert.rejects(approve({ archive: changedArchive }), /stale approval: re-run the agent/);
  await assert.rejects(approve({ briefId: "d" }), /No automatic repair/);
  assert.equal(await readFile(briefPath, "utf8"), brief.source);

  const controller = new AbortController();
  const evidencePath = join(root, "workspace", "evidence.csv");
  const before = await readFile(evidencePath);
  const cancelRecheck: RecordingArchive = { ...archive, async read(path, readSignal) {
    if (path.startsWith("http/")) {
      controller.abort(new Error("cancelled"));
      readSignal.throwIfAborted();
    }
    return archive.read(path, readSignal);
  } };
  await assert.rejects(approve({ archive: cancelRecheck, signal: controller.signal }), /cancelled/);
  assert.equal(await readFile(briefPath, "utf8"), brief.source);
  assert.deepEqual(await readFile(evidencePath), before);
  assert.equal((await loadStore(root, signal)).revisions.a.id, revision);
  await assert.rejects(readFile(join(root, "state", "store.lock")), { code: "ENOENT" });

  const chartPath = join(root, "workspace", "charts", "a-figure-1.svg");
  const originalChart = await readFile(chartPath);
  const invalidRepair = await loadStore(root, signal);
  await writeFile(stagedPath, brief.source);
  invalidRepair.revisions.a.id = revisionId(await readStagedFiles(root, "a", signal), heldReviews(invalidRepair, "a"), invalidRepair.revisions.a);
  await saveStore(root, invalidRepair, signal);
  await assert.rejects(approve({ revision: invalidRepair.revisions.a.id }), /re-check did not find the brief unaffected/);
  assert.equal(await readFile(briefPath, "utf8"), brief.source);
  assert.deepEqual(await readFile(evidencePath), before);
  assert.deepEqual(await readFile(chartPath), originalChart);
  await writeFile(stagedPath, staged);
  const afterRefusal = await loadStore(root, signal);
  afterRefusal.revisions.a.id = revision;
  await saveStore(root, afterRefusal, signal);

  await approve();
  const released = await loadStore(root, signal);
  assert.equal(released.holds.a, undefined);
  assert.ok(released.holds.d);
  assert.deepEqual(released.audit.map(entry => entry.event), ["approval_refused", "approval_refused", "approval_refused",
    "approval_refused", "approval_refused", "approval", "release"]);
  const events = (await Promise.all((await readdir(join(root, "traces"))).map(async file =>
    parseTrace(await readFile(join(root, "traces", file), "utf8"))))).flat();
  assert.equal(events.filter(entry => entry.event === "approval_refused").length, 5);
  assert.equal(events.filter(entry => entry.event === "approval" && entry.revision === revision).length, 1);
  assert.equal(events.filter(entry => entry.event === "release" && entry.revision === revision).length, 1);
  assert.equal(events.filter(entry => entry.event === "run_end" && entry.status === "cancelled").length, 1);
  assert.equal(await readFile(briefPath, "utf8"), staged.toString("utf8"));
  const evidence = parseEvidence(await readFile(join(root, "workspace", "evidence.csv"), "utf8"));
  assert.equal(evidence.rows.find(row => row.evidence_id === "A-E1")?.value, "0.8");
  assert.equal(evidence.rows.find(row => row.evidence_id === "F-E1")?.value, "");
  assert.equal(evidence.rows.length, 10);
  assert.match(await readFile(join(root, "workspace", "charts", "a-figure-1.svg"), "utf8"), /data-value="0.8"/);
  assert.equal((await fetch(base + "/reviews/a.html")).status, 404);

  const workspace = await loadWorkspace(root, signal);
  const retracted = workspace.briefs.find(item => item.id === "d")!;
  await writeFile(join(root, "workspace", "briefs", retracted.path),
    "---\nid: d\ntitle: Updated brief\nevidence: []\n---\n\nThe finding was removed.\n");
  await writeFile(join(root, "workspace", "evidence.csv"), serializeEvidence(evidence.rows.filter(row => row.brief_id !== "d")));
  await runAgent({ root, mode: "replay", signal, env: replayEnv, archive, runId });
  const afterEdit = await loadStore(root, signal);
  assert.equal(afterEdit.holds.d, undefined);
  assert.ok(afterEdit.audit.some(entry => entry.event === "release" && entry.briefId === "d"));
  assert.equal((await fetch(base + "/reviews/d.html")).status, 404);
});

test("keyless approval uses only recorded Crossref discovery after the frozen replay and enables export", async t => {
  const root = await fixture(t);
  for (const key of ["MODEL_PROVIDER", "MODEL_NAME", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "KEENABLE_API_KEY"]) {
    const value = process.env[key];
    delete process.env[key];
    if (value !== undefined) t.after(() => { process.env[key] = value; });
  }
  const archive = diskArchive(recordingsDir);
  const manifest = await loadManifest(archive, undefined, signal);
  const run = await runAgent({ root, mode: "replay", signal, env: replayEnv, archive, runId: manifest.id });
  assert.equal(run.error, undefined);
  const store = await loadStore(root, signal);
  const revision = store.revisions.a.id;
  const review = heldReviews(store, "a")[0];
  const record = review.interpretation;
  assert.ok(record?.changes.some(change => change.verified && change.newValue === 0.8));
  const discovery = manifest.entries.find(entry => entry.kind === "http" && entry.method === "GET" &&
    new URL(entry.url).searchParams.get("filter") === `updates:${review.originalDoi}`);
  assert.ok(discovery?.kind === "http" && discovery.outcome === "success");
  const recorded = await readHttpBody(archive, discovery.bodyHash, signal);
  const fetch = t.mock.method(globalThis, "fetch", (url: URL, request: RequestInit) => {
    assert.equal(url.href, discovery.url);
    assert.equal(request.method, "GET");
    return Promise.resolve(new Response(recorded.body, { status: discovery.status }));
  });
  const approve = () => approveRevision({ root, briefId: "a", revision, signal, archive: memoryArchive() });
  delete review.interpretation;
  await saveStore(root, store, signal);
  await assert.rejects(approve(), { message: "approval refused: run the agent again to re-check this brief" });
  assert.equal(fetch.mock.callCount(), 0);
  const refused = await loadStore(root, signal);
  heldReviews(refused, "a")[0].interpretation = record;
  await saveStore(root, refused, signal);

  const tracesBefore = new Set(await readdir(join(root, "traces")));
  await approve();
  assert.equal(fetch.mock.callCount(), 1);
  const newTraces = (await readdir(join(root, "traces"))).filter(file => !tracesBefore.has(file));
  assert.equal(newTraces.length, 1);
  const trace = parseTrace(await readFile(join(root, "traces", newTraces[0]), "utf8"));
  assert.ok(trace.some(entry => entry.event === "stored_change_record_used" && entry.briefId === "a" && entry.noticeDoi === review.noticeDoi));
  assert.ok(!trace.some(entry => entry.event === "model_start"));
  const updated = (await loadWorkspace(root, signal)).briefs.find(brief => brief.id === "a")!;
  assert.match(updated.source, /leads to 0\.8 °C of additional warming/);
  assert.equal(updated.rows.find(row => row.evidence_id === "A-E1")?.value, "0.8");
  assert.match(await readFile(join(root, "workspace", "charts", "a-figure-1.svg"), "utf8"), /data-value="0.8"/);
  assert.deepEqual(Object.keys((await loadStore(root, signal)).holds).sort(), ["c", "d"]);

  execFileSync(process.execPath, ["--import", import.meta.resolve("tsx"), join(repo, "src/export/cli.ts"), "a"],
    { cwd: root, stdio: "pipe", timeout: 10000 });
  assert.match(await readFile(join(root, "exports", "a.html"), "utf8"), /leads to 0\.8 °C of additional warming/);
});

test("approval checks stored records for other notices cited by the staged brief", async t => {
  const root = await fixture(t);
  const { briefs } = await loadWorkspace(root, signal);
  const brief = briefs.find(item => item.id === "a")!;
  const [context] = briefs.find(item => item.id === "e")!.rows;
  await writeFile(join(root, "workspace", "briefs", brief.path),
    brief.source.replace("evidence: [A-E1]", "evidence: [A-E1, A-E2]") + "\nThe retraction is cited for context [@kotz2024].\n");
  const evidencePath = join(root, "workspace", "evidence.csv");
  const { rows } = parseEvidence(await readFile(evidencePath, "utf8"));
  await writeFile(evidencePath, serializeEvidence([...rows, { ...context, brief_id: "a", evidence_id: "A-E2", claim_id: "A2" }]));
  const run = await runAgent({ root, mode: "replay", signal, env: replayEnv });
  assert.equal(run.error, undefined);
  const { revisions } = await loadStore(root, signal);
  assert.equal(revisions.a.additionalRecords?.[context.doi]?.noticeDoi, retraction.doi);
  await approveRevision({ root, briefId: "a", revision: revisions.a.id, mode: "replay", signal, env: replayEnv });
  assert.equal((await loadStore(root, signal)).holds.a, undefined);
});

test("export requires a recent successful check for every cited DOI", async t => {
  const root = await fixture(t, "warming");
  const { briefs } = await loadWorkspace(root, signal);
  const method = briefs.find(brief => brief.id === "b")!;
  const store = await loadStore(root, signal);
  const attempt = () => exportBrief(root, method, store, undefined, signal, async () => {}, { EXPORT_MAX_CHECK_AGE_HOURS: "1" });
  assert.deepEqual(await attempt(), { status: "refused", reason: `no successful check for DOI(s) ${method.dois[0]}` });
  const stale = new Date(Date.now() - 7_200_000).toISOString();
  store.checks[method.dois[0]] = { observedAt: stale, checkedAt: stale, notices: sha256("") };
  assert.match(JSON.stringify(await attempt()), /older than 1 hour/);
  const recent = new Date().toISOString();
  store.checks[method.dois[0]].checkedAt = recent;
  store.checks[method.dois[0]].observedAt = recent;
  await saveStore(root, store, signal);
  assert.equal((await attempt()).status, "exported");
});

test("an unlinked notice in the main pipeline never reaches the model or stages a repair", async t => {
  const root = await fixture(t, "warming");
  const archive = memoryArchive();
  const doi = "10.1038/s43247-024-01808-7";
  const notice = "10.1038/s43247-024-01899-2";
  const hosts: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    hosts.push(url.hostname);
    if (url.hostname === "api.crossref.org") {
      if (url.pathname === "/works") return Response.json({ message: { "total-results": 1,
        items: [{ DOI: notice, "update-to": [{ DOI: doi, type: "correction", source: "publisher" }] }] } });
      return Response.json({ message: { title: ["Durability of carbon dioxide removal is critical for Paris climate goals"] } });
    }
    assert.equal(url.hostname, "www.ebi.ac.uk");
    if (url.pathname.endsWith("/search")) return Response.json({ resultList: { result: [{ doi: notice, inEPMC: "Y", pmcid: "PMC123" }] } });
    return new Response("<article><body>The value in the abstract was 1.1 °C and should be 0.8 °C. This text refers to an unrelated source.</body></article>");
  });
  const env = { MODEL_PROVIDER: "openai", MODEL_NAME: "gpt-4.1-mini", OPENAI_API_KEY: "test-only-key",
    MODEL_PRICE_INPUT_PER_MTOK: "1", MODEL_PRICE_OUTPUT_PER_MTOK: "2" };
  const result = await runAgent({ root, mode: "live", signal, env, archive });
  assert.equal(result.error, undefined);
  assert.equal(result.interpretationsUnresolved, 1);
  assert.ok(!hosts.includes("api.openai.com"));
  const manifest = await loadManifest(archive, result.manifestId, signal);
  assert.ok(manifest.entries.every(entry => entry.kind === "http" && entry.method === "GET"));
  const store = await loadStore(root, signal);
  const review = store.reviews[store.holds.a.reviewKeys[0]];
  assert.ok(review.unresolvedItems.includes("unresolved: unverified: page may not be the notice"));
  assert.deepEqual(review.stagedPaths, []);
  await assert.rejects(readdir(join(root, "staging")), { code: "ENOENT" });
  assert.ok(!(await readdir(join(root, "exports"))).includes("a.html"));
});

test("freezing the timeout run keeps its Keenable prompt even with an older Europe PMC success", async t => {
  const files = new Map<string, string>();
  const archive = memoryArchive(files);
  const root = await fixture(t, "damages");
  const creds = { MODEL_PROVIDER: "openai", MODEL_NAME: "gpt-4.1-mini", OPENAI_API_KEY: "test-model-key-only",
    MODEL_PRICE_INPUT_PER_MTOK: "1", MODEL_PRICE_OUTPUT_PER_MTOK: "2" };
  const previous = process.env.KEENABLE_API_KEY;
  process.env.KEENABLE_API_KEY = "test-source-key-only";
  t.after(() => { if (previous === undefined) delete process.env.KEENABLE_API_KEY; else process.env.KEENABLE_API_KEY = previous; });
  let activeTimeout: AbortController;
  t.mock.method(AbortSignal, "timeout", () => { activeTimeout = new AbortController(); return activeTimeout.signal; });
  let europePmcTimesOut = false;
  const fetch = t.mock.method(globalThis, "fetch", async (input: URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "api.crossref.org") {
      if (url.pathname === "/works") return Response.json({ message: { "total-results": 1,
        items: [{ DOI: retraction.doi, "update-to": [{ DOI: original, type: retraction.type, source: "publisher" }] }] } });
      return Response.json({ message: { URL: "https://publisher.invalid/retraction" } });
    }
    if (url.hostname === "www.ebi.ac.uk") {
      if (europePmcTimesOut) {
        activeTimeout.abort();
        init?.signal?.throwIfAborted();
        assert.fail("timed-out request was not aborted");
      }
      if (url.pathname.endsWith("/fullTextXML")) return new Response(
        `<article><body>Correction history for ${original}. The authors have retracted this paper. Older Europe PMC text.</body></article>`,
        { headers: { "Content-Type": "application/xml" } });
      return Response.json({ resultList: { result: [{ doi: retraction.doi, inEPMC: "Y", pmcid: "PMC123456" }] } });
    }
    if (url.hostname === "api.keenable.ai") {
      assert.equal(url.pathname, "/v1/fetch");
      return Response.json({ content: `The authors have retracted this paper. Original DOI ${original}. Keenable text.` });
    }
    assert.equal(url.hostname, "api.openai.com");
    const object = { kind: "retraction", resultsAffected: "yes", changes: [] };
    return Response.json({ id: "test-provider-id", model: creds.MODEL_NAME, created: 1,
      choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(object) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 50 } });
  });
  const old = await runAgent({ root, mode: "live", signal, env: creds, archive });
  assert.equal(old.error, undefined);
  europePmcTimesOut = true;
  const live = await runAgent({ root, mode: "live", signal, env: creds, archive });
  assert.equal(live.error, undefined);
  assert.equal(live.totalCost, 0.0002);
  const selected = await loadManifest(archive, undefined, signal);
  assert.equal(selected.id, live.manifestId);
  assert.deepEqual(selected.entries.map(entry => [entry.kind, entry.outcome]), [
    ["http", "success"], ["http", "failure"], ["http", "success"], ["http", "success"], ["http", "success"], ["model", "success"],
  ]);
  assert.ok(selected.entries.some(entry => entry.kind === "http" && entry.outcome === "failure" && entry.reason === "request timed out"));
  const liveTrace = await readFile(live.tracePath, "utf8");
  const snapshot = await frozenRunFiles(archive, selected, liveTrace, signal);
  const older = await loadManifest(archive, old.manifestId, signal);
  const oldModel = older.entries.find(entry => entry.kind === "model")!;
  const oldPmc = older.entries.find(entry => entry.kind === "http" && entry.url.includes("www.ebi.ac.uk") && entry.outcome === "success");
  assert.ok(oldPmc?.kind === "http" && oldPmc.outcome === "success");
  assert.ok(!snapshot.has(`http/${oldPmc.bodyHash}.json`));
  assert.ok(!snapshot.has(`model/${oldModel.promptHash}.json`));
  assert.equal(snapshot.size, 7);
  for (const [path, content] of files) {
    assert.doesNotMatch(content, /test-source-key-only|test-model-key-only/);
    if (path.startsWith("http/")) assert.deepEqual(Object.keys(JSON.parse(content)).sort(), ["body", "contentType"]);
  }
  const liveStore = await loadStore(root, signal);
  const dispatched = fetch.mock.callCount();
  delete process.env.KEENABLE_API_KEY;
  const replay = await runAgent({ root, mode: "replay", signal, runId: selected.id, archive: memoryArchive(snapshot) });
  assert.equal(replay.error, undefined);
  assert.equal(replay.totalCost, 0);
  assert.equal(replay.recordedCost, live.totalCost);
  assert.equal(fetch.mock.callCount(), dispatched);
  const replayStore = await loadStore(root, signal);
  for (const [id, check] of Object.entries(replayStore.briefChecks)) {
    assert.equal(check.runId, basename(replay.tracePath, ".jsonl"));
    check.runId = liveStore.briefChecks[id].runId;
  }
  assert.deepEqual(replayStore, liveStore);
  const replayTrace = parseTrace(await readFile(replay.tracePath, "utf8"));
  assert.ok(replayTrace.some(entry => entry.event === "replay_manifest" && entry.runId === live.manifestId));
  assert.ok(replayTrace.some(entry => entry.event === "http_call" && entry.reason === "replayed failure: request timed out"));
  assert.deepEqual(comparableTrace(replayTrace), comparableTrace(parseTrace(liveTrace)));
});

test("replay consumes HTTP retries in order and uses each recorded body once per request", async t => {
  const url = "https://www.ebi.ac.uk/europepmc/webservices/rest/search";
  let dispatched = 0;
  const fetch = t.mock.method(globalThis, "fetch", async () => ++dispatched === 1
    ? new Response(null, { status: 429 }) : new Response("same successful body"));
  const files = new Map<string, string>();
  const archive = memoryArchive(files);
  const run = new RunRecording(archive, { version: 1, id: "retry-test", startedAt: "2026-01-01T00:00:00.000Z",
    traceFile: "retry-test.jsonl", keenablePublic: true, entries: [] });
  const log = t.mock.fn(async (_event: { reason?: string }) => {});
  const recorded = t.mock.fn(async () => {});
  const live = await withHttpTrace("live", log, recorded, async () => [
    await getText(url, { signal }), await getText(url, { signal }),
  ], "in-memory", run);
  await run.save(signal);
  const manifest = await loadManifest(archive, "retry-test", signal);
  assert.deepEqual(manifest.entries.map(entry => [entry.kind, entry.outcome]), [["http", "failure"], ["http", "success"], ["http", "success"]]);
  assert.equal(recorded.mock.callCount(), 1);
  assert.equal([...files.keys()].filter(path => path.startsWith("http/")).length, 1);
  log.mock.resetCalls();
  const replay = await withHttpTrace("replay", log, recorded, async () => {
    await assert.rejects(getText(`${url}?query=unknown`, { signal }), /unresolved: not in recording/);
    const results = [await getText(url, { signal }), await getText(url, { signal })];
    await assert.rejects(getText(url, { signal }), /unresolved: not in recording/);
    return results;
  }, "in-memory", new RunRecording(archive, manifest));
  assert.deepEqual(replay, live);
  assert.equal(fetch.mock.callCount(), 3);
  assert.ok(log.mock.calls.some(call => call.arguments[0].reason === "replayed failure: HTTP 429"));
});

test("verified changes stage the corrected values across the brief, evidence and chart", async t => {
  const root = await fixture(t);
  const { dois } = await loadWorkspace(root, signal);
  const inputs = [
    { original: "10.1038/s43247-024-01808-7", changes: [{ location: "Abstract", quantity: "Additional warming by 2500",
      scenario: "Typical 100-year storage", unit: "degC", oldValue: 1.1, newValue: 0.8,
      quote: "an incorrect additional warming value of 1.1 °C, instead of the correct value of 0.8 °C" }] },
    { original: "10.1371/journal.pone.0340539", changes: [
      { location: "Table 5, row 5", quantity: "Number of cohorts", scenario: "IFA", unit: "cohorts", oldValue: null,
        newValue: 1, quote: "Number of cohorts should indicate 1 for IFA" },
      { location: "Table 5, row 5", quantity: "Number of cohorts", scenario: "CTS", unit: "cohorts", oldValue: null,
        newValue: 3, quote: "Number of cohorts should indicate 1 for IFA and 3 for CTS" },
    ] },
  ];
  for (const { original, changes } of inputs) {
    const notice = { doi: "10.9999/example-correction", type: "correction", sources: ["publisher"] };
    const record: ChangeRecord = { kind: "correction", resultsAffected: "yes", changes };
    const work = dois.get(original)!;
    const text = changes.map(change => change.quote).join("\n");
    const decisions = matchNotice(notice, { status: "interpreted", record: { ...record, changes: verifyChanges(record, text) } }, work.rows);
    const brief = work.briefs[0];
    const affected = decisions.filter(decision => decision.outcome === "affected");
    assert.deepEqual(affected.map(({ row }) => row.evidence_id), brief.id === "a" ? ["A-E1"] : ["C-E2", "C-E3"]);
    const staged = await stageRepair(root, brief, affected, signal, async () => {});
    assert.equal(staged.agreement, "agrees");
    assert.equal(staged.paths.length, 3);
    if (brief.id === "a") {
      for (const path of staged.paths) {
        const saved = await readFile(join(root, path), "utf8");
        assert.match(saved, /\b0\.8\b/);
        assert.doesNotMatch(saved, /\b1\.1\b/);
      }
    } else {
      const saved = parseEvidence(await readFile(join(root, "staging", "c", "evidence.csv"), "utf8"));
      assert.deepEqual(saved.issues, []);
      assert.deepEqual(saved.rows.map(row => [row.evidence_id, row.value]), [["C-E1", "1400"], ["C-E2", "1"], ["C-E3", "3"]]);
      const markdown = await readFile(join(root, "staging", "c", "brief.md"), "utf8");
      assert.match(markdown, /cohorts, IFA .*\| 1 \|/);
      assert.match(markdown, /cohorts, CTS .*\| 3 \|/);
    }
  }
});

async function runCohortCorrection(t: TestContext, root: string, record: ChangeRecord, noticeText: string) {
  t.mock.method(globalThis, "fetch", async (input: URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "api.crossref.org") {
      assert.equal(url.searchParams.get("filter"), `updates:${cohortPaper}`);
      return Response.json({ message: { items: [{ DOI: cohortNotice, "update-to": [{ DOI: cohortPaper, type: "correction" }] }] } });
    }
    if (url.hostname === "api.openai.com") {
      return Response.json({ id: "cohort-correction", model: "gpt-4.1-mini", created: 1,
        choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(record) }, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 } });
    }
    assert.equal(url.hostname, "www.ebi.ac.uk");
    if (url.pathname.endsWith("/search")) return Response.json({ resultList: { result: [{ doi: cohortNotice, inEPMC: "Y", pmcid: "PMC123" }] } });
    return new Response(`<article><body><p>Correction to ${cohortPaper}. ${noticeText}</p></body></article>`);
  });
  const env = { MODEL_PROVIDER: "openai", MODEL_NAME: "gpt-4.1-mini", OPENAI_API_KEY: "fixture-model-credential",
    MODEL_PRICE_INPUT_PER_MTOK: "1", MODEL_PRICE_OUTPUT_PER_MTOK: "2" };
  const result = await runAgent({ root, mode: "live", signal, env, archive: memoryArchive(), trigger: "schedule" });
  assert.equal(result.error, undefined);
  assert.equal(result.interpretationsUnresolved, 0);
  assert.equal(result.summaries.find(summary => summary.briefId === "c")?.decision, "held");
  assert.equal(result.summaries.find(summary => summary.briefId === "c")?.export.status, "refused");
  await assert.rejects(readFile(join(root, "exports", "c.html")), { code: "ENOENT" });
  const trace = parseTrace(await readFile(result.tracePath, "utf8"));
  const interpretation = trace.find(entry => entry.event === "notice_interpretation" && entry.doi === cohortPaper);
  assert.equal(interpretation.noticeDoi, cohortNotice);
  assert.deepEqual(interpretation.record, { ...record, changes: verifyChanges(record, noticeText) });
  return trace;
}

test("a live notice with one grouped cohort change holds C and stages both corrected counts", async t => {
  const root = await fixture(t, "cohorts");
  const quote = "The corrected counts are 1 for IFA and 3 for CTS.";
  const record: ChangeRecord = { kind: "correction", resultsAffected: "unclear", changes: [{
    location: "Fifth row of Table 5", quantity: "Matched programme estimates",
    scenario: "Number of cohorts for IFA and CTS", unit: "count", oldValue: null, newValue: "1 and 3", quote,
  }] };
  const trace = await runCohortCorrection(t, root, record, quote);
  const decisions = trace.filter(entry => entry.event === "decision" && entry.briefId === "c" && entry.evidenceId);
  assert.deepEqual(decisions.map(({ evidenceId, outcome }) => [evidenceId, outcome]), [
    ["C-E1", "unaffected"], ["C-E2", "affected"], ["C-E3", "affected"],
  ]);
  const staged = join(root, "staging", "c");
  const evidence = parseEvidence(await readFile(join(staged, "evidence.csv"), "utf8"));
  assert.deepEqual(evidence.rows.map(row => [row.evidence_id, row.value]), [["C-E1", "1400"], ["C-E2", "1"], ["C-E3", "3"]]);
  const brief = await readFile(join(staged, "brief.md"), "utf8");
  assert.match(brief, /cohorts, IFA .*\| 1 \|/);
  assert.match(brief, /cohorts, CTS .*\| 3 \|/);
  const store = await loadStore(root, signal);
  assert.equal(store.reviews[store.holds.c.reviewKeys[0]].agreement, "agrees");
  const review = await readFile(join(root, "exports", "review", "c.html"), "utf8");
  assert.match(review, /Changes reported by the model/);
  assert.match(review, /<td>1 and 3<\/td>/);
  assert.match(review, /quote and values appear in notice text/);

  const { rows } = (await loadWorkspace(root, signal)).dois.get(cohortPaper)!;
  for (const [location, newValue] of [["Table 5, 5th row", "1 for IFA and 3 for CTS"],
    ["5th row of Table 5", "1 (IFA), 3 (CTS)"]] as const) {
    const variant = { ...record, changes: [{ ...record.changes[0], location, newValue }] };
    const verified = { ...variant, changes: verifyChanges(variant, quote) };
    const decisions = matchNotice({ doi: cohortNotice, type: "correction", sources: ["publisher"] },
      { status: "interpreted", record: verified }, rows);
    assert.deepEqual(decisions.filter(decision => decision.hold).map(({ row, change }) => [row.evidence_id, change?.newValue]),
      [["C-E2", 1], ["C-E3", 3]]);
  }
});

test("a live verified correction without a match holds every result row and removes the stale export", async t => {
  const root = await fixture(t, "cohorts");
  await mkdir(join(root, "exports"));
  await writeFile(join(root, "exports", "c.html"), "Prior export");
  const quote = "The validation interval in the supplemental table is 100 days instead of 99.";
  const record: ChangeRecord = { kind: "correction", resultsAffected: "yes", changes: [
    { location: "Table 12, 8th row", quantity: "Validation interval", scenario: "Pilot", unit: "days",
      oldValue: 99, newValue: 100, quote },
    { location: "Appendix", quantity: "Other interval", scenario: "", unit: "minutes",
      oldValue: null, newValue: 11, quote: "<em>Unverified quotation</em>" },
  ] };
  const trace = await runCohortCorrection(t, root, record, quote);
  const decisions = trace.filter(entry => entry.event === "decision" && entry.briefId === "c" && entry.evidenceId);
  assert.equal(decisions.length, 3);
  assert.ok(decisions.every(decision => decision.outcome === "review" && decision.hold &&
    decision.reason === "correction changes values that could not be matched; this row can't be ruled out"));
  const store = await loadStore(root, signal);
  assert.deepEqual(store.reviews[store.holds.c.reviewKeys[0]].stagedPaths, []);
  const review = await readFile(join(root, "exports", "review", "c.html"), "utf8");
  assert.match(review, /&lt;em&gt;Unverified quotation&lt;\/em&gt;/);
  assert.doesNotMatch(review, /<em>Unverified quotation/);
  assert.match(review, /<strong>Unverified<\/strong><br>quote missing from notice text/);
});

async function recordedCorrection(noticeDoi: string) {
  const path = join(repo, "tests", "fixtures", "notice-interpretations-2026-11-29.json");
  const { notices } = JSON.parse(await readFile(path, "utf8")) as {
    notices: { doi: string; noticeDoi: string; record: unknown; noticeText: string }[];
  };
  const fixture = notices.find(item => item.noticeDoi === noticeDoi);
  assert.ok(fixture);
  const { doi, record, noticeText } = fixture;
  const recorded = verifiedChangeRecordSchema.parse(record);
  const extracted = changeRecordSchema.parse({ ...recorded,
    changes: recorded.changes.map(({ verified, reason, ...change }) => change) });
  const notice = { doi: noticeDoi, type: "correction", sources: ["publisher"] };
  return { doi, notice, recorded, extracted, noticeText };
}

test("the recorded Abstract and Results changes stage one verified warming repair", async t => {
  const root = await fixture(t, "warming");
  const { doi, notice, recorded, extracted, noticeText } = await recordedCorrection("10.1038/s43247-024-01899-2");
  const { rows, briefs } = (await loadWorkspace(root, signal)).dois.get(doi)!;
  const changes = verifyChanges(extracted, noticeText);
  assert.equal(recorded.changes.length, 2);
  assert.ok(changes.every(change => change.verified && change.quote.includes("0.8 °C")));
  const decisions = matchNotice(notice, { status: "interpreted", record: { ...extracted, changes } }, rows);
  const repairs = decisions.filter(({ outcome }) => outcome === "affected");
  assert.deepEqual(repairs.map(({ row, change }) => [row.evidence_id, change?.newValue]), [["A-E1", 0.8]]);
  const staged = await stageRepair(root, briefs.find(brief => brief.id === "a")!, repairs, signal, async () => {});
  assert.equal(staged.agreement, "agrees");
  assert.equal(staged.paths.length, 3);
  assert.equal(parseEvidence(staged.files.evidence.toString("utf8")).rows.find(row => row.evidence_id === "A-E1")?.value, "0.8");

  const withoutReplacement = noticeText.replace(/The correct version[^‘]+‘[^’]+’/gu, "");
  assert.deepEqual(verifyChanges(extracted, withoutReplacement), recorded.changes);
  assert.equal(verifyChanges(extracted, noticeText.replace("0.8 °C over 400 years", "0.8 °C over 40 years"))[1].verified, false);

  const [abstract, results] = changes;
  for (const [newValue, outcome] of [["0.80", "affected"], [0.9, "review"]] as const) {
    const options = { ...extracted, changes: [abstract, { ...results, newValue }] };
    const [decision] = matchNotice(notice, { status: "interpreted", record: options }, rows);
    assert.equal(decision.outcome, outcome);
    if (outcome === "review") assert.match(decision.reason, /ambiguous correction: conflicting changes/);
  }
});

test("the recorded unverified caption change clears unrelated evidence and reviews the cited figure", async () => {
  const { doi, notice, recorded, extracted, noticeText } = await recordedCorrection("10.1038/s41598-024-52284-0");
  const { rows: [result] } = (await loadWorkspace(repo, signal)).dois.get(doi)!;
  const changes = verifyChanges(extracted, noticeText);
  assert.deepEqual(changes, recorded.changes);
  const decisions = matchNotice(notice, { status: "interpreted", record: recorded },
    [result, { ...result, evidence_id: "F-E2", scenario: "Supplementary Figure 7" }]);
  assert.deepEqual(decisions.map(({ row, outcome, hold }) => [row.evidence_id, outcome, hold]),
    [["F-E1", "unaffected", false], ["F-E2", "review", true]]);
  assert.match(decisions[0].reason, /changes no value this row uses/);
  assert.equal(decisions[1].reason, "correction changes text related to this row");

  for (const label of ["Figure", "Table", "Page"]) {
    const quote = `The reference to ${label} 7 now reads ${label} 8.`;
    for (const values of [{ oldValue: `${label} 7`, newValue: `${label} 8` }, { oldValue: 7, newValue: 8 }]) {
      const record = { ...extracted, changes: [{ ...extracted.changes[0], ...values,
        location: `Supplementary ${label} 7`, quantity: `${label} number`, unit: "", quote }] };
      const changes = verifyChanges(record, quote);
      assert.ok(changes[0].verified);
      const [decision] = matchNotice(notice, { status: "interpreted", record: { ...record, changes } }, [result]);
      assert.equal(decision.outcome, "unaffected");
      assert.equal(decision.hold, false);
    }
  }
});

test("a verified caption correction clears unrelated result evidence and reviews the cited figure", async () => {
  const work = (await loadWorkspace(repo, signal)).dois.get("10.1038/s41598-023-49725-7")!;
  const [result] = work.rows;
  assert.equal(result.evidence_id, "F-E1");
  const notice = { doi: "10.1038/s41598-024-52284-0", type: "correction", sources: ["publisher"] };
  const location = "Supplementary Information file";
  const quote = "The caption of Supplementary Figure 7 was incorrect and has been corrected.";
  const record: ChangeRecord = { kind: "correction", resultsAffected: "unclear", changes: [
    { location, quantity: "caption", scenario: "Supplementary Figure 7", unit: "text",
      oldValue: "incorrect", newValue: "corrected", quote },
  ] };
  const changes = verifyChanges(record, quote);
  assert.ok(changes[0].verified);
  const decisions = matchNotice(notice, { status: "interpreted", record: { ...record, changes } },
    [result, { ...result, evidence_id: "F-E2", scenario: "Supplementary Figure 7" },
      { ...result, evidence_id: "F-E3", scenario: "Supplementary Figure 8" }]);
  assert.deepEqual(decisions.map(({ outcome, hold, reason }) => [outcome, hold, reason]), [
    ["unaffected", false, "correction changes no value this row uses (caption in Supplementary Information file)"],
    ["review", true, "correction changes text related to this row"],
    ["unaffected", false, "correction changes no value this row uses (caption in Supplementary Information file)"],
  ]);
});

test("unmatched numeric changes hold for review even when overall results are unchanged", async () => {
  const { rows } = (await loadWorkspace(repo, signal)).dois.get(cohortPaper)!;
  const notice = { doi: cohortNotice, type: "correction", sources: ["publisher"] };
  const quote = "The pilot threshold was changed from 99 seconds to 100 seconds. Overall results are unchanged.";
  const record: ChangeRecord = { kind: "correction", resultsAffected: "no", changes: [
    { location: "Appendix", quantity: "Pilot threshold", scenario: "", unit: "seconds",
      oldValue: "99 seconds", newValue: "100 seconds", quote },
  ] };
  const changes = verifyChanges(record, quote);
  assert.ok(changes[0].verified);
  const decisions = matchNotice(notice, { status: "interpreted", record: { ...record, changes } }, rows);
  assert.ok(decisions.length > 0);
  assert.ok(decisions.every(({ outcome, hold }) => outcome === "review" && hold));
});

test("the 2024 correction alone leaves D evidence unaffected", async () => {
  const workspace = await loadWorkspace(repo, signal);
  const work = workspace.dois.get("10.1038/s41586-024-07219-0")!;
  const correction = { doi: "10.1038/s41586-024-07732-2", type: "correction", sources: ["publisher"], date: "2024-06-24" };
  assert.equal(selectNotice([{ ...correction, date: "2026-01-01" }, retraction]), retraction);
  assert.equal(selectNotice([correction, { ...correction, doi: "new", date: "2026-01-01" }])?.doi, "new");
  const record: ChangeRecord = { kind: "correction", resultsAffected: "no", changes: [{
    location: "Extended Data Table 2 and Supplementary Tables 2–4", quantity: "Display format", scenario: "Every second row",
    unit: "", oldValue: "decimal", newValue: "percentage point", quote: "were wrongly printed as a decimal, rather than a percentage point",
  }] };
  const text = "These values were wrongly printed as a decimal, rather than a percentage point.";
  const rows = matchNotice(correction, { status: "interpreted", record: { ...record, changes: verifyChanges(record, text) } },
    work.rows.filter(row => row.brief_id === "d"));
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => row.outcome === "unaffected" && !row.hold));
  const related: ChangeRecord = { ...record, changes: [{ ...record.changes[0], quantity: "Reduction in global income" }] };
  const reviews = matchNotice(correction, { status: "interpreted", record: { ...related, changes: verifyChanges(related, text) } },
    work.rows.filter(row => row.brief_id === "d"));
  assert.ok(reviews.every(row => row.outcome === "review" && row.hold));
});

test("verification rejects absent quotes and values that appear only as substrings", () => {
  const change = { location: "Table 1", quantity: "measure", scenario: "test", unit: "%", oldValue: 1.1, newValue: 0.8,
    quote: "Value changed from 1.1 to 0.8 percent." };
  const record: ChangeRecord = { kind: "correction", resultsAffected: "yes", changes: [change] };
  const [absent] = verifyChanges(record, "Value changed from 1.1 to 0.9 percent.");
  assert.equal(absent.verified, false);
  assert.match(absent.reason, /quote missing/);
  const [partial] = verifyChanges({ ...record, changes: [{ ...change, newValue: 8 }] }, change.quote);
  assert.equal(partial.verified, false);
  assert.match(partial.reason, /new value missing/);
  assert.ok(verifyChanges(record, change.quote.replace(" to ", "\n to\t"))[0].verified);
});

test("equally good matches require review and retracted methods stay exportable", async () => {
  const workspace = await loadWorkspace(repo, signal);
  const work = workspace.dois.get("10.1371/journal.pone.0340539")!;
  const result = work.rows.find(row => row.evidence_id === "C-E2")!;
  const method = { ...result, evidence_id: "METHOD", role: "method" as const };
  const duplicate = { ...result, evidence_id: "DUPLICATE" };
  const notice = { doi: "10.1371/journal.pone.0362566", type: "correction", sources: ["publisher"] };
  const change = { location: "Table 5, row 5", quantity: "Number of cohorts", scenario: "IFA", unit: "cohort",
    oldValue: null, newValue: 1, quote: "Number of cohorts should indicate 1 for IFA" };
  const record: ChangeRecord = { kind: "correction", resultsAffected: "yes", changes: [change] };
  const interpretation = { status: "interpreted" as const, record: { ...record, changes: verifyChanges(record, change.quote) } };
  const decisions = matchNotice(notice, interpretation, [result, duplicate, method]);
  assert.deepEqual(decisions.map(({ outcome, hold }) => [outcome, hold]), [["review", true], ["review", true], ["unaffected", false]]);
  assert.match(decisions[0].reason, /ambiguous/);
  const [retractedMethod] = matchNotice({ ...notice, type: "retraction" }, interpretation, [method]);
  assert.equal(retractedMethod.outcome, "review");
  assert.equal(retractedMethod.hold, false);
});

test("missing live configuration stops before scanning or publishing", async t => {
  const root = await fixture(t);
  const archive = memoryArchive();
  const result = await runAgent({ root, mode: "live", signal, archive,
    env: { MODEL_PROVIDER: "openai", MODEL_NAME: "gpt-4.1-mini" } });
  assert.match(result.error ?? "", /configure OPENAI_API_KEY/);
  assert.equal(result.doisScanned, 0);
  assert.equal(result.totalCost, 0);
  const trace = parseTrace(await readFile(result.tracePath, "utf8"));
  assert.deepEqual(trace.map(entry => entry.event), ["run_start", "run_end"]);
  const manifest = await loadManifest(archive, result.manifestId, signal);
  assert.equal(manifest.startupError, result.error);
  assert.deepEqual(manifest.entries, []);
  for (const path of ["staging", join("workspace", "charts")]) {
    await assert.rejects(readdir(join(root, path)), { code: "ENOENT" });
  }
  assert.deepEqual(await readdir(join(root, "state")), []);
  assert.deepEqual(await readdir(join(root, "exports")), ["review"]);
});

test("strict workspace parsing reports malformed rows and broken CSL JSON as unresolved", async t => {
  const root = await fixture(t);
  const evidence = await readFile(join(root, "workspace", "evidence.csv"), "utf8");
  const invalid = parseEvidence(evidence + "A-E2,a,too,few,fields\n");
  assert.equal(invalid.rows.length, 10);
  assert.match(invalid.issues[0].reason, /unresolved: evidence\.csv line 12/);
  const duplicate = parseEvidence(evidence + '"A-E1",a,too,few,fields\n');
  assert.ok(duplicate.issues.some(issue => issue.evidenceId === "A-E1" && issue.reason.includes("duplicate evidence ID")));
  await writeFile(join(root, "workspace", "bibliography.json"), "[");
  await assert.rejects(loadWorkspace(root, signal), /unresolved: bibliography\.json contains broken JSON/);
});

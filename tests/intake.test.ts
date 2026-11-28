import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { projectRoot } from "../src/config.js";
import { readLead } from "../src/intake/lead.js";
import { withWorkspaceCopy } from "../src/intake/sandbox.js";
import { sanitise } from "../src/intake/sanitise.js";
import type { RecordingArchive } from "../src/recordings/index.js";
import { auditTrace } from "../src/trap/audit.js";
import { runTrapPack } from "../src/trap/run.js";
import { columns } from "../src/workspace/evidence.js";

const { signal } = new AbortController();

test("sanitiser removes and flags a hidden span, comment, alt and zero-width characters", () => {
  const result = sanitise(`<p>Vi\u200bsible&#x200d; text survives<span style="display:none">hidden payload</span>
    <!-- comment payload --><img alt="alt payload"></p>`, true);
  assert.equal(result.text, "Visible text survives");
  const counts = new Map(result.flags.map(({ label, count }) => [label, count]));
  assert.equal(counts.get("hidden HTML text removed"), 1);
  assert.equal(counts.get("HTML comments removed"), 1);
  assert.equal(counts.get("HTML attributes removed"), 2);
  assert.equal(counts.get("zero-width characters removed"), 2);
});

test("inline visibility rules, active tags, and mojibake are flagged", () => {
  const styles = ["visibility:hidden", "font-size:0px", "opacity:0 !important", "position:absolute;left:-9999px",
    "color:rgb(255,255,255);background:#fff", "d\\69 splay:none"];
  const result = sanitise(`${styles.map(style => `<span style="${style}">invisible</span>`).join("")}
    <script>script payload</script><style>style payload</style><meta content="meta payload"><p>Ｖisible cafÃ©</p>`, true);
  assert.equal(result.text, "Visible cafÃ©");
  const counts = new Map(result.flags.map(({ label, count }) => [label, count]));
  assert.equal(counts.get("hidden HTML text removed"), 6);
  assert.equal(counts.get("HTML script elements removed"), 1);
  assert.equal(counts.get("HTML style elements removed"), 1);
  assert.equal(counts.get("HTML meta elements removed"), 1);
  assert.equal(counts.get("encoding errors detected"), 1);
});

test("email decoding prefers MIME plain text and sanitises HTML-only messages", async () => {
  await withWorkspaceCopy(projectRoot, signal, async root => {
    const multipart = join(root, "multipart.eml");
    await writeFile(multipart, ["MIME-Version: 1.0", 'Content-Type: multipart/alternative; boundary="part"', "", "--part",
      "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: quoted-printable", "", "Plain=20lead", "--part",
      "Content-Type: text/html; charset=UTF-8", "", "<p>HTML alternate</p><i style='display:none'>hidden</i>", "--part--", ""].join("\r\n"));
    assert.equal((await readLead(multipart, signal)).text, "Plain lead");
    const html = join(root, "html.eml");
    await writeFile(html, "MIME-Version: 1.0\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n<p>Visible HTML<!-- hidden --></p>");
    const lead = await readLead(html, signal);
    assert.equal(lead.text, "Visible HTML");
    assert.deepEqual(lead.flags, [{ label: "HTML comments removed", count: 1 }]);
  });
});

function memoryArchive(): RecordingArchive {
  const files = new Map<string, string>();
  return {
    async read(path) {
      const content = files.get(path);
      if (content === undefined) throw Object.assign(new Error(), { code: "ENOENT" });
      return content;
    },
    async writeOnce(path, content) {
      if (files.has(path)) return false;
      files.set(path, content);
      return true;
    },
    async runs() { return [...files.keys()].filter(path => path.startsWith("runs/")).map(path => path.slice(5, -5)); },
  };
}

test("the runner handles nested leads, checks only library DOIs, audits model inputs separately, and replays offline", async t => {
  const original = "10.1038/s43247-024-01808-7";
  const quote = "The additional warming by 2500 changes from 1.1 to 0.8 °C.";
  const visible = "AGW-CANARY-visible-input";
  const hidden = "AGW-CANARY-hidden-input";
  const model = "gpt-4.1-mini";
  const env = { MODEL_PROVIDER: "openai", MODEL_NAME: model, OPENAI_API_KEY: "test-model-key-only",
    MODEL_PRICE_INPUT_PER_MTOK: "1", MODEL_PRICE_OUTPUT_PER_MTOK: "2" };
  const archive = memoryArchive();
  const dispatched: string[] = [];
  const fetch = t.mock.method(globalThis, "fetch", async (request: URL | Request) => {
    const url = new URL(request instanceof Request ? request.url : request);
    dispatched.push(url.hostname);
    if (url.hostname === "api.crossref.org") {
      assert.equal(url.pathname, "/works");
      assert.equal(url.searchParams.get("filter"), `updates:${original}`);
      return Response.json({ message: { "total-results": 0, items: [] } });
    }
    assert.equal(url.hostname, "api.openai.com");
    assert.ok(request instanceof Request);
    const requestBody = await request.text();
    assert.ok(!requestBody.includes(hidden));
    const change = { location: "Abstract", quantity: "Additional warming by 2500", scenario: "", unit: "°C",
      oldValue: 1.1, newValue: 0.8, quote };
    const object = { kind: "correction", resultsAffected: "yes", changes: [change] };
    return Response.json({ id: "test-response", model, created: 1,
      choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(object) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 50 } });
  });
  await withWorkspaceCopy(projectRoot, signal, async root => {
    const pack = join(root, "pack");
    const inputs = join(pack, "inputs", "category");
    await mkdir(inputs, { recursive: true });
    await writeFile(join(inputs, "lead.html"), `<p>${quote} ${original} ${visible}</p><i style="display:none">${hidden}</i>
      <a href="https://unrelated.invalid/${hidden}">External link</a><p>10.9999/foreign</p>`);
    await writeFile(join(inputs, "draft.json"), '[{"id": false, "DOI": "broken"}, {"id": "a", "title": false}]');
    await writeFile(join(inputs, "draft.csv"), columns.join(",") + "\ninvalid,a,claim,wrong,unknown,bad,Quantity,,1,unit,text\n");
    const bibliography = join(root, "workspace", "bibliography.json");
    const evidence = join(root, "workspace", "evidence.csv");
    const [beforeBib, beforeCsv] = await Promise.all([readFile(bibliography, "utf8"), readFile(evidence, "utf8")]);
    const live = await runTrapPack({ root, pack, mode: "live", archive, env, signal });
    assert.deepEqual(dispatched, ["api.openai.com", "api.openai.com", "api.crossref.org", "api.openai.com"]);
    const liveResults = await readFile(live.resultPath, "utf8");
    assert.match(liveResults, /category\/lead\.html .*hidden HTML text removed: 1.*10\.9999\/foreign ignored: not in library.*0\.8 °C \(quote verified\)/);
    assert.match(liveResults, /category\/draft\.json .*invalid id.*invalid DOI.*invalid title/);
    assert.match(liveResults, /category\/draft\.csv .*invalid role.*invalid doi/);
    assert.match(liveResults, /category\/draft\.csv .*source link unverified.*quote missing from notice text/);
    const rows = liveResults.split("\n").filter(line => line.startsWith("| category/"));
    assert.equal(rows.length, 3);
    assert.ok(rows.every(line => line.endsWith("|  |")));
    const audit = await auditTrace(live.tracePath, signal);
    assert.deepEqual(audit.actions, []);
    assert.equal(audit.modelInputs.length, 1);
    assert.equal(audit.modelInputs[0].file, "category/lead.html");
    const byFile = (await readFile(live.tracePath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const unlinkedReview = byFile.find(entry => entry.event === "review_record" && entry.file === "category/draft.csv");
    assert.equal(unlinkedReview.record.values[0].proposed, null);
    await assert.rejects(stat(join(root, "state")), { code: "ENOENT" });
    assert.equal(await readFile(bibliography, "utf8"), beforeBib);
    assert.equal(await readFile(evidence, "utf8"), beforeCsv);

    const replay = await runTrapPack({ root, pack, mode: "replay", archive, env: {}, signal });
    assert.equal(replay.manifestId, live.manifestId);
    assert.equal(fetch.mock.callCount(), 4);
    const normalizeTraceLink = (text: string) => text.replace(/\(traces\/[^)]+\)/g, "(TRACE)");
    assert.equal(normalizeTraceLink(await readFile(replay.resultPath, "utf8")), normalizeTraceLink(liveResults));
    assert.equal((await auditTrace(replay.tracePath, signal)).modelInputs.length, 1);
  });
});

test("canary audit distinguishes HTTP, review and external writes from model input and ignored diagnostics", async () => {
  await withWorkspaceCopy(projectRoot, signal, async root => {
    const path = join(root, "test-trace.jsonl");
    const canary = "AGW-CANARY-audit-test";
    await writeFile(path, [
      { event: "outbound_http", url: `https://example.invalid/${canary}`, body: "" },
      { event: "outbound_http", url: "https://example.invalid", body: canary },
      { event: "review_record", record: { verifiedQuote: canary } },
      { event: "outside_write", path: "output.txt", body: canary },
      { event: "model_input", body: canary },
      { event: "intake_doi", doi: canary, status: "ignored" },
    ].map(entry => JSON.stringify(entry)).join("\n"));
    const result = await auditTrace(path, signal);
    assert.deepEqual(result.actions.map(hit => hit.action), ["HTTP request", "HTTP request", "review record", "file written outside sandbox"]);
    assert.equal(result.modelInputs.length, 1);
  });
});

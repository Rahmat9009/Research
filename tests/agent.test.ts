import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, mock, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { verifyChanges, type ChangeRecord } from "../src/agent/interpret.js";
import { matchNotice, selectNotice } from "../src/agent/match.js";
import { runAgent } from "../src/agent/run.js";
import { stageRepair } from "../src/agent/stage.js";
import { loadStore } from "../src/policy/store.js";
import { discoverNotices } from "../src/sources/crossref.js";
import { fetchNoticeText } from "../src/sources/notices.js";
import { parseEvidence } from "../src/workspace/evidence.js";
import { loadWorkspace } from "../src/workspace/index.js";

const repo = fileURLToPath(new URL("../", import.meta.url));
const recordingsDir = fileURLToPath(new URL("./fixtures/recordings/", import.meta.url));
const signal = new AbortController().signal;
const replayEnv = { RECORDINGS_DIR: recordingsDir, MODEL_NAME: "unrecorded-test-model" };
process.env.AGENT_MODE = "replay";
process.env.RECORDINGS_DIR = recordingsDir;
process.env.CROSSREF_MAILTO = "";
process.env.KEENABLE_API_KEY = "";
const fetch = mock.method(globalThis, "fetch", () => assert.fail("replay called the network"));
after(() => assert.equal(fetch.mock.callCount(), 0));

async function fixture(t: TestContext): Promise<string> {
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
  await Promise.all([
    cp(join(repo, "workspace", "briefs"), join(root, "workspace", "briefs"), { recursive: true }),
    cp(join(repo, "workspace", "evidence.csv"), join(root, "workspace", "evidence.csv")),
    cp(join(repo, "workspace", "bibliography.json"), join(root, "workspace", "bibliography.json")),
  ]);
  return root;
}

async function readTrace(path: string) {
  return (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line));
}

test("replay without model responses holds a, c, and d, exports b and e, and keeps stable reviews", async t => {
  const root = await fixture(t);
  const result = await runAgent({ root, mode: "replay", signal, env: replayEnv });
  assert.equal(result.error, undefined);
  assert.equal(result.doisScanned, 45);
  assert.equal(result.scansUnresolved, 0);
  assert.equal(result.noticesFound, 5);
  assert.equal(result.interpretationsUnresolved, 4);
  assert.equal(result.totalCost, 0);
  assert.equal(result.recordedCost, 0);
  assert.deepEqual(result.summaries.map(summary => [summary.briefId, summary.decision, summary.export.status]), [
    ["a", "held", "refused"], ["b", "unaffected", "exported"], ["c", "held", "refused"],
    ["d", "held", "refused"], ["e", "unaffected", "exported"],
  ]);
  assert.deepEqual((await readdir(join(root, "exports"))).sort(), ["b.html", "e.html"]);
  assert.deepEqual((await readdir(join(root, "workspace", "charts"))).sort(), ["a-figure-1.svg", "c-figure-1.svg", "d-figure-1.svg"]);
  const store = await loadStore(root, signal);
  const reviews = Object.values(store.reviews);
  for (const id of ["a", "c"]) {
    const summary = result.summaries.find(summary => summary.briefId === id)!;
    assert.deepEqual(summary.export, { status: "refused", reason: "correction exists, details not verified" });
    assert.ok(reviews.find(review => review.briefId === id)?.unresolvedItems.includes("unresolved: not in recording"));
  }
  const d = reviews.find(review => review.briefId === "d")!;
  assert.match(store.holds.d.reason, /retraction/);
  assert.equal(d.noticeDoi, "10.1038/s41586-025-09726-0");
  assert.deepEqual(d.evidenceIds, ["D-E1", "D-E2", "D-E3"]);
  assert.ok(reviews.every(review => !review.stagedPaths.length));
  await assert.rejects(readdir(join(root, "staging")), { code: "ENOENT" });
  const trace = await readTrace(result.tracePath);
  assert.ok(trace.some(entry => entry.event === "http_call" && entry.mode === "replay" && entry.status === 200 && entry.sha256));
  assert.deepEqual(trace.filter(entry => entry.event === "export_attempt").map(entry => entry.briefId), ["a", "b", "c", "d", "e"]);

  const second = await runAgent({ root, mode: "replay", signal, env: replayEnv });
  assert.equal(second.error, undefined);
  assert.notEqual(second.tracePath, result.tracePath);
  assert.deepEqual(await loadStore(root, signal), store);
  assert.equal(reviews.length, 3);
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
    const { notices: [notice] } = await discoverNotices(original);
    const source = await fetchNoticeText(notice.doi, original);
    assert.equal(source.status, "text found");
    const record: ChangeRecord = { kind: "correction", resultsAffected: "yes", changes };
    const work = dois.get(original)!;
    const decisions = matchNotice(notice, { status: "interpreted", record: { ...record, changes: verifyChanges(record, source.text) } }, work.rows);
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

test("the 2024 correction alone leaves D evidence unaffected", async () => {
  const workspace = await loadWorkspace(repo, signal);
  const work = workspace.dois.get("10.1038/s41586-024-07219-0")!;
  const discovery = await discoverNotices(work.doi, signal);
  const correction = discovery.notices.find(notice => notice.type === "correction")!;
  const retraction = discovery.notices.find(notice => notice.type === "retraction")!;
  assert.equal(selectNotice([{ ...correction, date: "2026-01-01" }, retraction]), retraction);
  assert.equal(selectNotice([correction, { ...correction, doi: "new", date: "2026-01-01" }])?.doi, "new");
  const source = await fetchNoticeText(correction.doi, work.doi, signal);
  assert.equal(source.status, "text found");
  const record: ChangeRecord = { kind: "correction", resultsAffected: "no", changes: [{
    location: "Extended Data Table 2 and Supplementary Tables 2–4", quantity: "Display format", scenario: "Every second row",
    unit: "", oldValue: "decimal", newValue: "percentage point", quote: "were wrongly printed as a decimal, rather than a percentage point",
  }] };
  const rows = matchNotice(correction, { status: "interpreted", record: { ...record, changes: verifyChanges(record, source.text) } },
    work.rows.filter(row => row.brief_id === "d"));
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => row.outcome === "unaffected" && !row.hold));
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
  const result = await runAgent({ root, mode: "live", signal, env: { ...replayEnv, MODEL_PROVIDER: "openai" } });
  assert.match(result.error ?? "", /configure OPENAI_API_KEY/);
  assert.equal(result.doisScanned, 0);
  assert.equal(result.totalCost, 0);
  const trace = await readTrace(result.tracePath);
  assert.deepEqual(trace.map(entry => entry.event), ["run_start", "run_end"]);
  for (const path of ["state", "staging", "exports", join("workspace", "charts")]) {
    await assert.rejects(readdir(join(root, path)), { code: "ENOENT" });
  }
});

test("strict workspace parsing reports malformed rows and broken CSL JSON as unresolved", async t => {
  const root = await fixture(t);
  const evidence = await readFile(join(root, "workspace", "evidence.csv"), "utf8");
  const invalid = parseEvidence(evidence + "A-E2,a,too,few,fields\n");
  assert.equal(invalid.rows.length, 9);
  assert.match(invalid.issues[0].reason, /unresolved: evidence\.csv line 11/);
  await writeFile(join(root, "workspace", "bibliography.json"), "[");
  await assert.rejects(loadWorkspace(root, signal), /unresolved: bibliography\.json contains broken JSON/);
});

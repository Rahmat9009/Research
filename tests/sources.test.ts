import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { getText } from "../src/net/http.js";
import { discoverNotices } from "../src/sources/crossref.js";
import { fetchNoticeText } from "../src/sources/notices.js";
import { articleText, stripMarkup } from "../src/sources/text.js";

process.env.AGENT_MODE = "replay";
process.env.RECORDINGS_DIR = fileURLToPath(new URL("./fixtures/recordings/", import.meta.url));
process.env.CROSSREF_MAILTO = "";
process.env.KEENABLE_API_KEY = "";

const fetch = mock.method(globalThis, "fetch", () => assert.fail("replay called the network"));
after(() => assert.equal(fetch.mock.callCount(), 0));

const expected = [
  {
    original: "10.1038/s43247-024-01808-7",
    notices: [
      { doi: "10.1038/s43247-024-01899-2", type: "correction", sources: ["publisher"], date: "2024-11-18", phrases: ["1.1", "0.8"] },
    ],
  },
  {
    original: "10.1371/journal.pone.0340539",
    notices: [
      { doi: "10.1371/journal.pone.0362566", type: "correction", sources: ["publisher"], date: "2026-11-10", phrases: ["1 for IFA", "3 for CTS"] },
    ],
  },
  {
    original: "10.1038/s41586-024-07219-0",
    notices: [
      { doi: "10.1038/s41586-024-07732-2", type: "correction", sources: ["publisher", "retraction-watch"], date: "2024-06-24", phrases: [] },
      { doi: "10.1038/s41586-025-09726-0", type: "retraction", sources: ["publisher", "retraction-watch"], date: "2025-12-03", phrases: [/retract/i] },
    ],
  },
];

for (const { original, notices } of expected) {
  test("discovers notices for " + original, async () => {
    const result = await discoverNotices(original);
    assert.equal(result.status, "found", result.reason);
    assert.deepEqual(
      result.notices.map(({ doi, type, sources, date }) => ({ doi, type, sources, date })),
      notices.map(({ doi, type, sources, date }) => ({ doi, type, sources, date })),
    );
  });

  for (const { doi, phrases } of notices) {
    test("reads notice " + doi, async () => {
      const result = await fetchNoticeText(doi, original);
      assert.equal(result.status, "text found", result.status === "unresolved" ? result.reason : undefined);
      assert.ok(result.text.length);
      assert.equal(result.verification, "verified");
      const text = result.text.replace(/\s+/gu, " ");
      for (const phrase of phrases) {
        if (typeof phrase === "string") assert.ok(text.includes(phrase), "missing " + phrase);
        else assert.match(text, phrase);
      }
      assert.equal(result.attempts[0]?.source, "europepmc");
      assert.deepEqual(result.attempts.at(-1), { source: result.source, outcome: "text found" });
      if (result.source === "keenable") assert.ok(result.attempts.length > 1);
    });
  }
}

test("prefers Keenable page text to a Europe PMC abstract", async () => {
  const { original, notices: [notice] } = expected[1];
  const result = await fetchNoticeText(notice.doi, original);
  assert.equal(result.status, "text found");
  assert.equal(result.label, "page text");
  assert.deepEqual(result.attempts, [
    { source: "europepmc", outcome: "not in recording" },
    { source: "keenable", outcome: "text found" },
  ]);
});

test("uses the Europe PMC abstract after both full-text attempts fail", async () => {
  const original = "10.9999/example-paper";
  const noticeDoi = "10.9999/example-correction";
  const search = `/europepmc/webservices/rest/search`;
  const fullText = "/europepmc/webservices/rest/PMC123456/fullTextXML";
  const crossref = "/works/" + encodeURIComponent(noticeDoi);
  const publisher = "https://example.invalid/correction";
  const abstract = `Correction to ${original}. The abstract lists the corrected value.`;
  const seen: string[] = [];
  const get: typeof getText = async input => {
    const url = new URL(input);
    seen.push(url.pathname);
    let body = "";
    let status = 200;
    switch (url.pathname) {
      case search:
        assert.equal(url.searchParams.get("query"), `DOI:"${noticeDoi}"`);
        body = JSON.stringify({ resultList: { result: [{ doi: noticeDoi, inEPMC: "Y", pmcid: "PMC123456",
          abstractText: `<p>${abstract}</p>` }] } });
        break;
      case fullText:
        status = 404;
        break;
      case crossref:
        body = JSON.stringify({ message: { resource: { primary: { URL: publisher } } } });
        break;
      case "/v1/fetch/public":
        assert.equal(url.searchParams.get("url"), publisher);
        status = 503;
        break;
      default:
        assert.fail(`Unexpected source path ${url.pathname}`);
    }
    return { url: url.href, status, body, fetchedAt: new Date().toISOString(), sha256: createHash("sha256").update(body).digest("hex") };
  };
  const result = await fetchNoticeText(noticeDoi, original, undefined, get);
  assert.equal(result.status, "text found");
  assert.equal(result.label, "abstract only");
  assert.equal(result.verification, "verified");
  assert.equal(result.text, abstract);
  assert.deepEqual(seen, [search, fullText, crossref, "/v1/fetch/public"]);
  assert.deepEqual(result.attempts, [
    { source: "europepmc", outcome: "HTTP 404" },
    { source: "keenable", outcome: "HTTP 503" },
    { source: "europepmc", outcome: "text found" },
  ]);
});

test("every HTTP recording uses an endpoint requested by the sources", async () => {
  const routes: Record<string, RegExp> = {
    "https://api.crossref.org": /^\/works(?:\/10\.\d{4,9}%2F[^/]+)?$/,
    "https://www.ebi.ac.uk": /^\/europepmc\/webservices\/rest\/(?:search|PMC\d+\/fullTextXML)$/,
    "https://api.keenable.ai": /^\/v1\/fetch(?:\/public)?$/,
  };
  const directory = join(process.env.RECORDINGS_DIR!, "http");
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    assert.ok(entry.isFile(), "unexpected entry in the HTTP recordings: " + entry.name);
    const recording = JSON.parse(await readFile(join(directory, entry.name), "utf8"));
    const urls = [recording.url];
    if (recording.capturedFrom !== undefined) urls.push(recording.capturedFrom);
    for (const value of urls) {
      assert.ok(typeof value === "string" && URL.canParse(value), "invalid recording URL in " + entry.name);
      const url = new URL(value);
      assert.ok(!url.username && !url.password && routes[url.origin]?.test(url.pathname),
        "recording uses an endpoint outside the source routes: " + entry.name);
    }
  }
});

test("refuses requests outside the allowlist in replay", async () => {
  await assert.rejects(getText("https://doi.org/10.1038/s43247-024-01899-2"), /egress allowlist/);
});

test("replay looks up a URL independently of credentials and checks the body digest", async () => {
  const url = new URL("https://api.crossref.org/works");
  url.searchParams.set("filter", "updates:" + expected[0].original);
  url.searchParams.set("rows", "100");
  url.searchParams.set("mailto", "replay-test@example.invalid");
  url.searchParams.set("api_key", "replay-test-key");
  const result = await getText(url);
  assert.equal(new URL(result.url).searchParams.has("mailto"), false);
  assert.equal(new URL(result.url).searchParams.has("api_key"), false);
  assert.equal(result.sha256, createHash("sha256").update(result.body).digest("hex"));
});

test("reports a missing recording as unresolved", async () => {
  const original = "10.9999/unrecorded-original";
  const missing = await discoverNotices(original);
  assert.deepEqual(missing, { status: "unresolved", reason: "not in recording", notices: [] });
  const notice = await fetchNoticeText("10.9999/unrecorded-notice", original);
  assert.equal(notice.status, "unresolved");
  assert.equal(notice.reason, "not in recording");
  assert.deepEqual(notice.attempts, [
    { source: "europepmc", outcome: "not in recording" },
    { source: "keenable", outcome: "not in recording" },
  ]);
});

test("flags readable text without evidence linking it to the original", async () => {
  const result = await fetchNoticeText(expected[0].notices[0].doi, "10.9999/unrecorded-original");
  assert.equal(result.status, "text found");
  assert.equal(result.verification, "unverified: page may not be the notice");
});

test("keeps article sections and separates adjacent text at tags", () => {
  assert.equal(stripMarkup("<td>1</td><td>0.8</td>"), "1 0.8");
  assert.equal(stripMarkup("<sup>1</sup>0.8"), "1 0.8");
  assert.equal(articleText(
    "<article><front><article-meta><title-group><article-title>Title</article-title></title-group>" +
    "<abstract><p>Abstract</p></abstract><author-notes>Ignore author notes</author-notes></article-meta></front>" +
    "<body><td>1</td><td>0.8</td><p><sup>1</sup>0.8</p></body>" +
    "<back><ref><article-title>Ignore reference</article-title></ref></back></article>",
  ), "Title Abstract 1 0.8 1 0.8");
});

test("an aborted signal throws Cancelled through the network and source layers", async () => {
  const signal = AbortSignal.abort();
  const cancelled = { name: "Cancelled", message: "Cancelled" };
  await assert.rejects(getText("https://api.crossref.org/works", { signal }), cancelled);
  await assert.rejects(discoverNotices(expected[0].original, signal), cancelled);
  await assert.rejects(fetchNoticeText(expected[0].notices[0].doi, expected[0].original, signal), cancelled);
});

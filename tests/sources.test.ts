import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, mock, test } from "node:test";
import { getText } from "../src/net/http.js";
import { discoverNotices } from "../src/sources/crossref.js";
import { fetchNoticeText } from "../src/sources/notices.js";
import { articleText, stripMarkup } from "../src/sources/text.js";

process.env.AGENT_MODE = "replay";
process.env.CROSSREF_MAILTO = "";
process.env.KEENABLE_API_KEY = "";
const fetch = mock.method(globalThis, "fetch", () => assert.fail("replay called the network"));
after(() => assert.equal(fetch.mock.callCount(), 0));

const original = "10.9999/example-paper";
const noticeDoi = "10.9999/example-correction";

function response(input: string | URL, body: string, status = 200) {
  return { url: String(input), status, body, fetchedAt: "2026-01-01T00:00:00.000Z", sha256: createHash("sha256").update(body).digest("hex") };
}

test("Crossref discovery combines matching updates and preserves their type and date", async () => {
  const get: typeof getText = async input => {
    const url = new URL(input);
    assert.equal(url.searchParams.get("filter"), `updates:${original}`);
    const updates = ["publisher", "retraction-watch"].map(source => ({ DOI: original.toUpperCase(), type: "correction", source,
      updated: { "date-parts": [[2024, 6, 24]] } }));
    return response(input, JSON.stringify({ message: { "total-results": 1, items: [{ DOI: noticeDoi, "update-to": updates }] } }));
  };
  assert.deepEqual(await discoverNotices(original, undefined, get), { status: "found", notices: [{
    doi: noticeDoi, type: "correction", title: undefined, sources: ["publisher", "retraction-watch"], date: "2024-06-24",
  }] });
});

for (const keenableStatus of [200, 503]) {
  test(keenableStatus === 200 ? "prefers Keenable page text to an abstract" : "uses the abstract after both full-text attempts fail", async () => {
    const search = "/europepmc/webservices/rest/search";
    const fullText = "/europepmc/webservices/rest/PMC123456/fullTextXML";
    const crossref = "/works/" + encodeURIComponent(noticeDoi);
    const publisher = "https://example.invalid/correction";
    const abstract = `Correction to ${original}. The abstract lists the corrected value.`;
    const page = `Correction to ${original}. The publisher page provides the full text.`;
    const seen: string[] = [];
    const get: typeof getText = async input => {
      const url = new URL(input);
      seen.push(url.pathname);
      switch (url.pathname) {
        case search:
          assert.equal(url.searchParams.get("query"), `DOI:"${noticeDoi}"`);
          return response(url, JSON.stringify({ resultList: { result: [{ doi: noticeDoi, inEPMC: "Y", pmcid: "PMC123456",
            abstractText: `<p>${abstract}</p>` }] } }));
        case fullText:
          return response(url, "", 404);
        case crossref:
          return response(url, JSON.stringify({ message: { resource: { primary: { URL: publisher } } } }));
        case "/v1/fetch/public":
          assert.equal(url.searchParams.get("url"), publisher);
          return response(url, JSON.stringify({ content: page }), keenableStatus);
        default:
          assert.fail(`Unexpected source path ${url.pathname}`);
      }
    };
    const result = await fetchNoticeText(noticeDoi, original, undefined, get);
    assert.equal(result.status, "text found");
    assert.equal(result.label, keenableStatus === 200 ? "page text" : "abstract only");
    assert.equal(result.verification, "verified");
    assert.equal(result.text, keenableStatus === 200 ? page : abstract);
    assert.deepEqual(seen, [search, fullText, crossref, "/v1/fetch/public"]);
    assert.deepEqual(result.attempts, [{ source: "europepmc", outcome: "HTTP 404" }, ...keenableStatus === 200
      ? [{ source: "keenable", outcome: "text found" }]
      : [{ source: "keenable", outcome: "HTTP 503" }, { source: "europepmc", outcome: "text found" }]]);
  });
}

test("refuses requests outside the allowlist in replay", async () => {
  await assert.rejects(getText(`https://doi.org/${noticeDoi}`), /egress allowlist/);
});

test("reports requests absent from the run manifest as unresolved", async () => {
  await assert.rejects(getText("https://api.crossref.org/works"), /unresolved: not in recording/);
  assert.deepEqual(await discoverNotices(original), { status: "unresolved", reason: "not in recording", notices: [] });
  assert.deepEqual(await fetchNoticeText(noticeDoi, original), {
    status: "unresolved", reason: "not in recording", attempts: [
      { source: "europepmc", outcome: "not in recording" }, { source: "keenable", outcome: "not in recording" },
    ],
  });
});

test("flags readable text without evidence linking it to the original", async () => {
  const get: typeof getText = async input => {
    const url = new URL(input);
    if (url.pathname.endsWith("/search")) return response(url, JSON.stringify({ resultList: { result: [{ inEPMC: "Y", pmcid: "PMC123" }] } }));
    if (url.pathname.endsWith("/fullTextXML")) return response(url, "<article><body>Readable unrelated notice.</body></article>");
    return response(url, "", 404);
  };
  const result = await fetchNoticeText(noticeDoi, original, undefined, get);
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
  await assert.rejects(discoverNotices(original, signal), cancelled);
  await assert.rejects(fetchNoticeText(noticeDoi, original, signal), cancelled);
});

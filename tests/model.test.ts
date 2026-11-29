import assert from "node:assert/strict";
import { test } from "node:test";
import { BudgetExceeded, Interpreter, modelPrompt, modelRecordingSchema, promptHash } from "../src/agent/interpret.js";
import { RunRecording, type Manifest, type RecordingArchive } from "../src/recordings/index.js";

const credentials = { MODEL_PROVIDER: "openai", MODEL_NAME: "gpt-4.1-mini", OPENAI_API_KEY: "test-only-placeholder",
  MODEL_PRICE_INPUT_PER_MTOK: "1", MODEL_PRICE_OUTPUT_PER_MTOK: "2", MAX_RUN_USD: "0.02", MODEL_MAX_RPM: "60000" };
const input = { noticeType: "correction", doi: "10.1234/example", title: "Example",
  text: "The corrected value is 0.8 instead of 1.1." };
const providerId = "chatcmpl-test-response";
const object = { kind: "correction", resultsAffected: "no", changes: [] };
const actualUsage = { prompt_tokens: 123, completion_tokens: 45, total_tokens: 168 };

function response(content = JSON.stringify(object), usage: { prompt_tokens: number; completion_tokens?: number } = actualUsage): Response {
  return Response.json({ id: providerId, model: credentials.MODEL_NAME, created: 1,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage });
}

test("records successful provider metadata and replays recorded cost without spending", async t => {
  const signal = new AbortController().signal;
  let providerResult = object;
  const fetch = t.mock.method(globalThis, "fetch", async (request: Request) => {
    const body = await request.json() as { temperature?: number };
    assert.equal(body.temperature, 0);
    return response(JSON.stringify(providerResult));
  });
  const content = new Map<string, string>();
  const archive: RecordingArchive = {
    async read(path) { assert.ok(content.has(path)); return content.get(path)!; },
    async writeOnce(path, text) {
      if (content.has(path)) return false;
      content.set(path, text);
      return true;
    },
    async runs() { return []; },
  };
  const manifest: Manifest = { version: 1, id: "provider-test", traceFile: "provider-test.jsonl", startedAt: "2026-01-01T00:00:00.000Z",
    keenablePublic: true, model: { provider: "openai", name: credentials.MODEL_NAME }, entries: [] };
  const log = t.mock.fn(async (_event: string, _fields?: Record<string, unknown>) => {});
  const live = new Interpreter("in-memory", "live", signal, log, credentials, undefined, new RunRecording(archive, manifest));
  const interpreted = await live.interpret(input);
  assert.equal(interpreted.status, "interpreted");
  const recordingPath = `model/${promptHash(credentials.MODEL_NAME, modelPrompt(input))}.json`;
  const payload = content.get(recordingPath);
  assert.ok(payload);
  const saved = modelRecordingSchema.parse(JSON.parse(payload));
  assert.equal(saved.provider, "openai");
  assert.equal(saved.model, credentials.MODEL_NAME);
  assert.ok(!Number.isNaN(Date.parse(saved.recordedAt)));
  assert.equal(saved.responseId, providerId);
  assert.deepEqual(saved.usage, { inputTokens: 123, outputTokens: 45, totalTokens: 168 });
  assert.deepEqual(saved.object, object);
  assert.equal(saved.costUsd, 0.000213);
  assert.equal(live.totalCost, saved.costUsd);
  assert.ok(!payload.includes(credentials.OPENAI_API_KEY));
  for (const field of ["provider", "model", "recordedAt"] as const) {
    const { [field]: _removed, ...incomplete } = saved;
    assert.equal(modelRecordingSchema.safeParse(incomplete).success, false);
  }

  const replay = new Interpreter("in-memory", "replay", signal, log,
    { MODEL_PROVIDER: "google", MODEL_NAME: "ambient-model", MAX_RUN_USD: "0" }, undefined,
    new RunRecording({ ...archive, writeOnce: async () => assert.fail("replay wrote a model recording") }, structuredClone(manifest)));
  assert.equal((await replay.interpret(input)).status, "interpreted");
  assert.equal(replay.totalCost, 0);
  assert.equal(replay.recordedCost, saved.costUsd);
  assert.equal(fetch.mock.callCount(), 1);

  await assert.rejects(live.interpret({ ...input, text: "x".repeat(40_000) }), BudgetExceeded);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(live.totalCost, saved.costUsd);
  assert.equal(log.mock.calls.filter(({ arguments: [event] }) => event === "write").length, 1);

  providerResult = { ...object, resultsAffected: "yes" };
  const second = new Interpreter("in-memory", "live", signal, log, credentials, undefined,
    new RunRecording(archive, { ...manifest, id: "second-model-test", traceFile: "second-model-test.jsonl", entries: [] }));
  assert.deepEqual(await second.interpret(input), interpreted);
  assert.equal(content.get(recordingPath), payload);
  assert.equal(second.totalCost, saved.costUsd);
  assert.equal(fetch.mock.callCount(), 2);
});

const otherProviders = [
  { provider: "anthropic", model: "claude-sonnet-4-6", key: "ANTHROPIC_API_KEY", inputTokens: 12, outputTokens: 5,
    body: { id: "msg_from_provider", type: "message", role: "assistant", model: "claude-sonnet-4-6", stop_reason: "end_turn",
      stop_sequence: null, usage: { input_tokens: 12, output_tokens: 5 }, content: [{ type: "text", text: JSON.stringify(object) }] },
    responseId: "msg_from_provider" },
  { provider: "google", model: "gemini-2.5-flash", key: "GOOGLE_GENERATIVE_AI_API_KEY", inputTokens: 12, outputTokens: 9,
    body: { responseId: "gemini-response", usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, thoughtsTokenCount: 4 },
      candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify(object) }] }, finishReason: "STOP" }] },
    responseId: "gemini-response" },
];

for (const { provider, model, key, body, inputTokens, outputTokens, responseId } of otherProviders) {
  test(`${provider} records the token counts and response ID from its provider payload`, async t => {
    const fetch = t.mock.method(globalThis, "fetch", async (request: Request) => {
      const payload = await request.json() as { temperature?: number; generationConfig?: { temperature?: number } };
      assert.equal(provider === "google" ? payload.generationConfig?.temperature : payload.temperature, 0);
      return Response.json(body);
    });
    const write = t.mock.fn(async (_path: string, _content: string) => {});
    const interpreter = new Interpreter("in-memory", "live", new AbortController().signal, async () => {},
      { ...credentials, MODEL_PROVIDER: provider, MODEL_NAME: model, [key]: credentials.OPENAI_API_KEY },
      { read: async () => assert.fail("live attempted to read a model recording"), write });
    assert.equal((await interpreter.interpret(input)).status, "interpreted");
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(write.mock.callCount(), 1);
    const saved = modelRecordingSchema.parse(JSON.parse(write.mock.calls[0].arguments[1]));
    assert.equal(saved.provider, provider);
    assert.equal(saved.responseId, responseId);
    assert.equal(saved.usage.inputTokens, inputTokens);
    assert.equal(saved.usage.outputTokens, outputTokens);
  });
}

const disabledRecordingIO = {
  read: async () => assert.fail("live attempted to read a model recording"),
  write: async () => assert.fail("failed call attempted to write a model recording"),
};

test("model requests count retries toward RPM and wait for the provider's retry delay", async t => {
  let now = 0;
  const clock = { now: () => now, async sleep(milliseconds: number) { now += milliseconds; } };
  const starts: number[] = [];
  t.mock.method(globalThis, "fetch", async () => {
    starts.push(now);
    if (starts.length === 1) return new Response(null, { status: 429, headers: { "Retry-After": "8" } });
    return response();
  });
  const write = t.mock.fn(async () => {});
  const interpreter = new Interpreter("in-memory", "live", new AbortController().signal, async () => {},
    { ...credentials, MODEL_MAX_RPM: "10" }, { ...disabledRecordingIO, write }, undefined, clock);
  assert.equal((await interpreter.interpret(input)).status, "interpreted");
  assert.equal((await interpreter.interpret({ ...input, text: "A second lead." })).status, "interpreted");
  assert.deepEqual(starts, [0, 8_000, 14_000]);
  assert.equal(write.mock.callCount(), 2);
  assert.equal(interpreter.totalCost, 0.000426);
});

test("a persistently rate-limited model stops after three retries and costs nothing", async t => {
  t.mock.method(Math, "random", () => 0.5);
  let now = 0;
  const clock = { now: () => now, async sleep(milliseconds: number) { now += milliseconds; } };
  const starts: number[] = [];
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    starts.push(now);
    return new Response(null, { status: 429, headers: { "Retry-After-Ms": "1500" } });
  });
  const interpreter = new Interpreter("in-memory", "live", new AbortController().signal, async () => {},
    credentials, disabledRecordingIO, undefined, clock);
  assert.deepEqual(await interpreter.interpret(input), { status: "unresolved", reason: "unresolved: model unavailable (HTTP 429)" });
  assert.deepEqual(starts, [0, 1500, 3750, 8250]);
  assert.equal(fetch.mock.callCount(), 4);
  assert.equal(interpreter.totalCost, 0);
});

test("HTTP 503 followed by success honors the provider delay and the model RPM limit", async t => {
  let now = 0;
  const clock = { now: () => now, async sleep(milliseconds: number) { now += milliseconds; } };
  const starts: number[] = [];
  t.mock.method(globalThis, "fetch", async () => {
    starts.push(now);
    return starts.length === 1
      ? new Response(null, { status: 503, headers: { "Retry-After-Ms": "8000" } })
      : response();
  });
  const log = t.mock.fn(async (_event: string, _fields?: Record<string, unknown>) => {});
  const write = t.mock.fn(async () => {});
  const interpreter = new Interpreter("in-memory", "live", AbortSignal.timeout(5_000), log,
    { ...credentials, MODEL_MAX_RPM: "10" }, { ...disabledRecordingIO, write }, undefined, clock);
  assert.equal((await interpreter.interpret(input)).status, "interpreted");
  assert.equal((await interpreter.interpret({ ...input, title: "Another work" })).status, "interpreted");
  assert.deepEqual(starts, [0, 8000, 14000]);
  assert.equal(write.mock.callCount(), 2);
  assert.equal(interpreter.totalCost, 0.000426);
  const retries = log.mock.calls.filter(call => call.arguments[0] === "model_retry").map(call => call.arguments[1]);
  assert.deepEqual(retries.map(retry => [retry?.httpStatus, retry?.retry, retry?.waitMs]), [[503, 1, 8000]]);
});

test("HTTP 503 on the initial call and all three retries stays unresolved and costs nothing", async t => {
  t.mock.method(Math, "random", () => 0.5);
  let now = 0;
  const clock = { now: () => now, async sleep(milliseconds: number) { now += milliseconds; } };
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const log = t.mock.fn(async (_event: string, _fields?: Record<string, unknown>) => {});
  const interpreter = new Interpreter("in-memory", "live", new AbortController().signal, log, credentials,
    disabledRecordingIO, undefined, clock);
  const reason = "unresolved: model unavailable (HTTP 503)";
  assert.deepEqual(await interpreter.interpret(input), { status: "unresolved", reason });
  assert.equal(fetch.mock.callCount(), 4);
  assert.equal(interpreter.totalCost, 0);
  assert.equal(interpreter.unavailableReason, undefined);
  const retries = log.mock.calls.filter(call => call.arguments[0] === "model_retry").map(call => call.arguments[1]);
  assert.deepEqual(retries.map(retry => [retry?.httpStatus, retry?.retry, retry?.waitMs]), [
    [503, 1, 1125], [503, 2, 2250], [503, 3, 4500],
  ]);
  assert.equal(log.mock.calls.at(-1)?.arguments[1]?.cost, 0);
});

test("model retries timeouts and drops before and after receiving headers", async t => {
  let now = 0;
  const clock = { now: () => now, async sleep(milliseconds: number) { now += milliseconds; } };
  let timeouts = 0;
  t.mock.method(AbortSignal, "timeout", () => ++timeouts === 1 ? AbortSignal.abort() : new AbortController().signal);
  let attempts = 0;
  const fetch = t.mock.method(globalThis, "fetch", async (_request: Request, init: RequestInit) => {
    init.signal?.throwIfAborted();
    if (++attempts === 1) throw new TypeError("connection dropped");
    if (attempts === 2) return new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError("body dropped")); },
    }));
    return response();
  });
  const log = t.mock.fn(async (_event: string, _fields?: Record<string, unknown>) => {});
  const write = t.mock.fn(async () => {});
  const interpreter = new Interpreter("in-memory", "live", new AbortController().signal, log, credentials,
    { ...disabledRecordingIO, write }, undefined, clock);
  assert.equal((await interpreter.interpret(input)).status, "interpreted");
  assert.equal(fetch.mock.callCount(), 4);
  assert.equal(write.mock.callCount(), 1);
  assert.equal(interpreter.totalCost, 0.000213);
  assert.deepEqual(log.mock.calls.filter(call => call.arguments[0] === "model_retry").map(call => call.arguments[1]?.reason), [
    "unresolved: model unavailable (request timed out)",
    "unresolved: model unavailable (network request failed)",
    "unresolved: model unavailable (response body unavailable)",
  ]);
});

for (const status of [401, 403, 404]) {
  test(`HTTP ${status} disables the model for the run and costs zero`, async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
    const log = t.mock.fn(async (_event: string, _fields?: Record<string, unknown>) => {});
    const interpreter = new Interpreter("in-memory", "live", new AbortController().signal, log, credentials, disabledRecordingIO);
    const reason = `unresolved: model unavailable (HTTP ${status}, check MODEL_NAME and the API key)`;
    assert.deepEqual(await interpreter.interpret(input), { status: "unresolved", reason });
    assert.deepEqual(await interpreter.interpret({ ...input, title: "Another work" }), { status: "unresolved", reason });
    assert.equal(interpreter.unavailableReason, reason);
    assert.equal(interpreter.totalCost, 0);
    assert.equal(fetch.mock.callCount(), 1);
    const [start, finish, attempt] = log.mock.calls;
    assert.deepEqual([start, finish, attempt].map(call => call.arguments[0]), ["model_start", "model_finish", "model_call"]);
    assert.equal(finish.arguments[1]?.callId, start.arguments[1]?.callId);
    assert.equal(finish.arguments[1]?.status, "failed");
    assert.equal(typeof finish.arguments[1]?.durationMs, "number");
    assert.equal(attempt.arguments[1]?.cost, 0);
    assert.equal(attempt.arguments[1]?.httpStatus, status);
  });
}

test("malformed output, missing usage and non-retryable provider errors never produce recordings or cost", async t => {
  const replies = [response("not structured output"), response(undefined, { prompt_tokens: 123 }), new Response(null, { status: 400 })];
  const fetch = t.mock.method(globalThis, "fetch", async () => replies.shift()!);
  const interpreter = new Interpreter("in-memory", "live", new AbortController().signal, async () => {}, credentials, disabledRecordingIO);
  for (const reason of [/structured output failed/, /provider token usage unavailable/, /HTTP 400/]) {
    const result = await interpreter.interpret(input);
    assert.equal(result.status, "unresolved");
    assert.match(result.reason, reason);
  }
  assert.equal(fetch.mock.callCount(), 3);
  assert.equal(interpreter.totalCost, 0);
  assert.equal(interpreter.unavailableReason, undefined);
});

test("aborting a live interpretation cancels the provider fetch and finishes its trace", { timeout: 5000 }, async t => {
  const controller = new AbortController();
  let dispatch!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>(resolve => { dispatch = resolve; });
  t.mock.method(globalThis, "fetch", (_request: Request, init: RequestInit) => new Promise((_resolve, reject) => {
    const signal = init.signal!;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    dispatch(signal);
  }));
  const log = t.mock.fn(async (_event: string, _fields?: Record<string, unknown>) => {});
  const interpreter = new Interpreter("in-memory", "live", AbortSignal.any([controller.signal, t.signal]), log, credentials, disabledRecordingIO);
  const pending = interpreter.interpret(input);
  let network: AbortSignal;
  try {
    network = await Promise.race([started, pending.then(() => assert.fail("interpretation ended before making the request"))]);
  } finally {
    controller.abort(new Error("test cancellation"));
    await pending.catch(() => {});
  }
  await assert.rejects(pending, /test cancellation/);
  assert.equal(network.aborted, true);
  const [start, finish] = log.mock.calls;
  assert.deepEqual(log.mock.calls.map(call => call.arguments[0]), ["model_start", "model_finish"]);
  assert.equal(finish.arguments[1]?.callId, start.arguments[1]?.callId);
  assert.equal(finish.arguments[1]?.status, "cancelled");
  assert.equal(interpreter.totalCost, 0);
});

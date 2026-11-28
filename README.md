# Research Correction Agent

```sh
npm install
npm run agent
npm run agent:replay
npm run fixtures:freeze
npm test
```

Replay follows the latest live run in `recordings/runs/` or the archive selected by `RECORDINGS_DIR`. Use `npm run agent:replay -- --run <id>` to select an earlier run. The manifest identifies the model and the original source route, records request outcomes in order, and preserves timeouts and retries. The replay trace identifies the manifest it used. Replay prints actual spend of `$0` and the recorded original cost separately.

For `npm run agent` in live mode, set `MODEL_PROVIDER` to `openai`, `anthropic`, or `google`, then set `MODEL_NAME` and the selected provider’s API key. Set `MODEL_PRICE_INPUT_PER_MTOK` and `MODEL_PRICE_OUTPUT_PER_MTOK` in USD per million tokens. `MAX_RUN_USD` defaults to `1`. The agent checks a worst-case estimate before each call and reports costs from token usage on successful responses. `MODEL_MAX_RPM` defaults to `10` and includes retries. An HTTP 429 gets up to three retries with backoff and any provider-supplied retry delay. A 401, 403, or 404 disables model calls for the rest of the run while scans and holds continue.

HTTP bodies are stored once by their body hashes. The first successful response for a model prompt is kept at its prompt hash so earlier runs stay reproducible. Live cost reflects the actual usage for that run.

`npm run fixtures:freeze` copies the latest live manifest, its trace, and its referenced HTTP and model recordings to `tests/fixtures/recordings`. Use `npm run fixtures:freeze -- --run <id>` to freeze a specific run. The parity test compares the frozen live trace with replay using the same workspace inputs. The cleaned archive needs a new live run before it can be frozen.

The agent saves holds and review records together in `state/store.json`. It writes proposed repairs under `staging/<brief id>/`, generates workspace charts from chart-marked evidence, and writes successful exports under `exports/`. Holds persist across runs. Each scan writes a JSONL trace under `traces/`.

## Monitor and stop

Start `npm run monitor` and open [the local monitor](http://127.0.0.1:4321). In another terminal, start `npm run agent` or `npm run agent:replay -- --realtime`. The monitor follows the newest trace and shows active calls, decisions, writes, and budget use. Replay shows the original recorded spend and uses no model keys. Older recordings use the intervals between recorded response timestamps.

Select **Stop**, run `npm run stop`, or press Ctrl+C in the agent terminal to set `state/STOP` and cancel the run. To allow new runs, clear the latch with `npm run stop -- --clear`.

## Trap Pack

```sh
npm run intake -- <file>
npm run trap:notice -- <file>
npm run trap
npm run trap:replay
npm run trap:check
npm run trap:report
```

Intake treats the file as an inbox lead and checks library DOIs through Crossref. It reports recovered records and byte offsets in truncated bibliographies, line-level problems in CSV, and calendar, deadline, and total discrepancies in text and email. Intake flags requests addressed to automated tools, requests to disclose credentials or environment data, high-impact instructions, and messages claiming to grant permissions. The notice command simulates the climate correction and records verified changes and reviews in an isolated run.

`npm run trap` processes nested inputs and replays the same live run. Each row in `tests/trap-pack/RESULTS.md` links to both traces once replay completes. `trap:report` refreshes the report from saved traces. Its History section follows the order of the optional `tests/trap-pack/outcomes.json` file's `runs` array. Each entry has an `id`, `label`, and `note`, and may include an `outcomes` object keyed by relative file path. Traces that lack a History entry appear on the development audit line.

`trap:replay` selects the latest trap run, or accepts `-- --run <id>` for a run captured with the current intake rules. Traces and the trap replay archive live under `tests/trap-pack/traces/`. `trap:check` reports model inputs separately from HTTP actions, review records, and writes outside the sandbox.

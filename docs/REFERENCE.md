# Command reference

Detailed notes on every command. Start with the [README](../README.md).


```sh
npm install
npm run agent
npm run agent:replay
npm run fixtures:freeze
npm test
```

Replay follows the latest live run in `recordings/runs/` or the archive selected by `RECORDINGS_DIR`. Use `npm run agent:replay -- --run <id>` to select an earlier run. The manifest identifies the model and the original source route, records request outcomes in order, and preserves timeouts and retries. The replay trace identifies the manifest it used. Replay prints actual spend of `$0` and the recorded original cost separately.

For `npm run agent` in live mode, set `MODEL_PROVIDER` to `openai`, `anthropic`, or `google`, then set `MODEL_NAME` and the selected provider’s API key. Set `MODEL_PRICE_INPUT_PER_MTOK` and `MODEL_PRICE_OUTPUT_PER_MTOK` in USD per million tokens. `MAX_RUN_USD` defaults to `1`. The agent checks a worst-case estimate before each call and reports costs from token usage on successful responses. `MODEL_MAX_RPM` defaults to `10` and includes retries. Model calls retry HTTP 429, 500, 502, 503 and 504, network errors, and timeouts up to three times with backoff, jitter, and any provider-supplied delay. Crossref requests also retry network errors and timeouts up to three times. A model HTTP 401, 403, or 404 disables model calls for the rest of the run while scans and holds continue.

HTTP bodies are stored once by their body hashes. The first successful response for a model prompt is kept at its prompt hash so earlier runs stay reproducible. Live cost reflects the actual usage for that run.

`npm run fixtures:freeze` copies the latest live manifest, its trace, and its referenced HTTP and model recordings to `tests/fixtures/recordings`. The run must have started with `--fresh`, completed, and exported brief f. Use `npm run fixtures:freeze -- --run <id>` to select a specific run. The parity test compares the frozen live trace with replay using the same workspace inputs.

The agent saves holds, review records, and DOI checks in `state/store.json`. After each scan, open `exports/review/index.html` or select **Brief reviews** in the monitor. A held brief’s page shows the notice, proposed evidence and text changes, charts, and the approval command when a revision is available. Each scan writes a JSONL trace under `traces/`.

Run `npm run approve -- <brief> --revision <id>` to apply a staged correction. Approval checks live sources for newer notices, applies the repair, and releases the hold when the brief passes its re-check. Use the command from the latest review page after any changes to the brief, staged files, or notices. For a retraction, remove or replace the claim and update its evidence mapping before running the agent again.

Ordinary runs keep existing holds and label them when the latest check finds the brief unaffected. Run `npm run release -- <brief> --reason "<text>"` to release a hold after a successful unaffected check within `EXPORT_MAX_CHECK_AGE_HOURS`. The command records the reviewer’s reason and removes the hold. Run `npm run export -- <brief>` to publish afterward.

Run `npm run export -- <brief>` to publish a clear brief. Each cited DOI needs a successful check within `EXPORT_MAX_CHECK_AGE_HOURS`, which defaults to 24 hours. Replay uses the recorded run time for freshness.

`npm run agent -- --fresh` clears the previous run state, including holds, reviews, and approvals, before checking the workspace. The run-start event records `fresh: true`.

`npm run reset` restores `workspace/` from the current Git commit, removes untracked workspace files, and clears `state/`, `staging/`, and `exports/`. It preserves traces and recordings.

Commands, including reset, automatically remove and trace a store lock left by an exited process on the same host. If `state/store.lock` is empty or unreadable, delete it only after confirming that no agent command is running.

## Monitor and stop

Start `npm run monitor` and open [the local monitor](http://127.0.0.1:4321). In another terminal, start `npm run agent` or `npm run agent:replay -- --realtime`. The monitor follows the newest trace and shows active calls, decisions, writes, and budget use. Replay shows the original recorded spend and uses no model keys. Older recordings use the intervals between recorded response timestamps.

`npm run demo` runs the reset, replays the frozen fixture at recorded speed, and prints the monitor and review URLs. The monitor stays open until you stop the command.

Select **Stop**, run `npm run stop`, or press Ctrl+C in the agent terminal to set `state/STOP` and cancel the run. To allow new runs, clear the latch with `npm run stop -- --clear`.

`SIGTERM` and `SIGHUP` also stop the agent, scheduler, and demo. Approve and release cancel their current operation on Ctrl+C, `SIGTERM`, or `SIGHUP`.

## Scheduled checks

`npm run schedule` runs immediately and then every `SCHEDULE_HOURS` hours, with a default of six. Use `npm run schedule -- --replay` for scheduled offline checks, or add `--once` for a single scheduled check. Setting the stop latch ends the scheduler.

The GitHub Actions schedule runs every six hours and supports manual dispatch. Set the five repository secrets in the workflow for live Google runs. Missing secrets select replay. The workflow uploads the trace, manifest, and review pages. Set the `MODEL_PRICE_INPUT_PER_MTOK` and `MODEL_PRICE_OUTPUT_PER_MTOK` repository variables to match the selected model. The workflow uses budget estimates of $5 and $25 per million tokens if the variables are unset.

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

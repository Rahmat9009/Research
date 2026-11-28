# Research Correction Agent

```sh
npm install
npm run agent:replay
npm run export -- b
npm run fixtures:freeze
npm test
```

Replay reads from `recordings/` or the directory set by `RECORDINGS_DIR`. Set `MODEL_NAME` to the model used for the original run. Missing model responses are unresolved, so the usual holds apply. Replay prints actual spend of `$0` and the original cost saved in the recordings it used.

For `npm run agent` in live mode, set `MODEL_PROVIDER` to `openai`, `anthropic`, or `google`, then set `MODEL_NAME` and the selected provider’s API key. Set `MODEL_PRICE_INPUT_PER_MTOK` and `MODEL_PRICE_OUTPUT_PER_MTOK` in USD per million tokens. `MAX_RUN_USD` defaults to `1`. The agent checks a worst-case estimate before each call and reports costs from token usage on successful responses. A 401, 403, or 404 disables model calls for the rest of the run while scans and holds continue.

`npm run fixtures:freeze` snapshots `recordings/http` and `recordings/model` into `tests/fixtures/recordings` after validating model recordings. The test suite reads the frozen snapshot. The current snapshot contains HTTP recordings and has an empty model archive.

The agent saves holds and review records together in `state/store.json`. It writes proposed repairs under `staging/<brief id>/`, generates workspace charts from chart-marked evidence, and writes successful exports under `exports/`. Holds persist across runs. Each scan writes a JSONL trace under `traces/`.

# Research Correction Agent

```sh
npm install
npm run agent:replay
npm run export -- b
npm test
```

Replay uses the shipped HTTP recordings and the default `replay-fixture-v1` model fixtures. The model fixtures were authored from the source recordings and use synthetic token counts. The archive covers the three papers cited by the sample briefs. The other 42 DOI lookups report `unresolved: not in recording`.

For `npm run agent` in live mode, set `MODEL_PROVIDER` to `openai`, `anthropic`, or `google`, then set `MODEL_NAME` and the selected provider’s API key. Set `MODEL_PRICE_INPUT_PER_MTOK` and `MODEL_PRICE_OUTPUT_PER_MTOK` in USD per million tokens. `MAX_RUN_USD` defaults to `1`. Live calls reserve budget for the request and its maximum response. If a dispatched request returns without token usage, the run accounts for the reservation and flags it as estimated in the trace. Replay prices default to zero and use the same budget settings when provided. To replay a different model’s recordings, set `MODEL_NAME` in your shell before running `npm run agent:replay`. The replay command uses the fixture model by default so you can keep your live model in `.env`.

The agent saves holds and review records together in `state/store.json`. It writes proposed repairs under `staging/<brief id>/`, generates workspace charts from chart-marked evidence, and writes successful exports under `exports/`. Holds persist across runs. Each scan writes a JSONL trace under `traces/`.

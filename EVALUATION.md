# Evaluation

The comparison covers 6 labelled briefs using notices and export decisions recorded in the [selected live trace](traces/2026-11-29T13-34-38-375Z-4e25faf5-be0a-45ca-b812-15dff26971e8.jsonl).

Run `npm run eval` to evaluate the latest live trace. Use `npm run eval -- --run <id> --write` to regenerate this report for a specific trace.

| Approach | Stale exports allowed | Valid exports blocked | Staged repairs whose agreement check passed |
| --- | ---: | ---: | ---: |
| Alert-only | 3 | 0 | 0 |
| Whole-reference hold | 0 | 3 | 0 |
| This agent | 0 | 0 | 2 |

## Live run metrics

All three approaches use the same notice discovery results. Run time and cost come from the agent’s trace.

| Metric | Recorded value |
| --- | ---: |
| Started fresh | Yes |
| DOIs scanned | 45 |
| Notices found | 5 |
| Unresolved scans | 0 |
| Unresolved interpretations | 0 |
| Run time | 156.521 s |
| Cost (USD) | $0.00080460 |

## Stability after the fail-safe fix

The first two runs used the fix before it was committed as `29345e3`. Each run is scored on the briefs that existed when it started. Full match evidence comes from runs whose start event records `fresh: true`. A full match requires a completed run with the expected exports, affected evidence IDs, and repair outcomes, including a passing agreement check for a and c. Runs from before the --fresh option existed don't record whether they started fresh.

**Full matches among fresh runs** 3 of 3.

| Live run (UTC) | Started fresh | Export decisions correct | Full match | Run classification | Details | Note |
| --- | --- | --- | --- | --- | --- | --- |
| [2026-11-29T03:45:01.417Z](traces/2026-11-29T03-45-01-414Z-d07ff7a6-702d-41af-ab4e-1a53a2cb2e9b.jsonl) | Not recorded | Yes | — | — | f added later | Brief f didn't exist yet, so these runs are scored on a to e. |
| [2026-11-29T03:46:41.000Z](traces/2026-11-29T03-46-40-998Z-a13851a2-490b-42b1-b6b4-a9bb96146a5e.jsonl) | Not recorded | Yes | — | — | f added later | Brief f didn't exist yet, so these runs are scored on a to e. |
| [2026-11-29T04:00:58.296Z](traces/2026-11-29T04-00-58-292Z-5907a521-b4af-434e-80fd-316ce5ccbb87.jsonl) | Not recorded | No | — | outage: failed closed | Crossref (network request failed on 45 DOIs). a (affected evidence none, repair none, expected agrees). b (refused). c (affected evidence none, repair none, expected agrees). d (affected evidence none). e (refused). f (refused) | Crossref outage: every lookup failed, so every brief was held, as designed. F-E1's blank value was also rejected; the evidence format now allows a blank value for a qualitative result. |
| [2026-11-29T04:03:19.921Z](traces/2026-11-29T04-03-19-919Z-771a6d0b-8ec6-418d-bfbd-76d1d4230668.jsonl) | Not recorded | No | — | — | f (refused) | f was held because the caption correction was read as a value change. Fixed in dea8a69. |
| [2026-11-29T04:07:26.509Z](traces/2026-11-29T04-07-26-507Z-a10535e0-21ea-4866-b9d1-ecbcb9f52fe9.jsonl) | Not recorded | No | — | outage: failed closed | Model provider (HTTP 503 for notice 10.1038/s43247-024-01899-2). a (affected evidence none, repair none, expected agrees). b (refused) | The model provider returned HTTP 503 for the Brunner notice, so a was held without a repair and b was refused. The call wasn't retried then; retries for 5xx errors were added after these runs. |
| [2026-11-29T04:10:37.374Z](traces/2026-11-29T04-10-37-372Z-b8f54e55-b1af-4d39-9031-8b38f563d818.jsonl) | Not recorded | Yes | — | outage: failed closed | Model provider (HTTP 503 for notice 10.1371/journal.pone.0362566). c (affected evidence none, repair none, expected agrees) | The model provider returned HTTP 503 for the PLOS notice, so c was held without a repair. The export decisions were still correct. |
| [2026-11-29T04:26:33.492Z](traces/2026-11-29T04-26-33-489Z-832c3e6c-c2ac-45de-984c-25a924b01cdb.jsonl) | Not recorded | Yes | — | — | a (affected evidence none, repair none, expected agrees) | a was held without a repair: the notice states the change in both the Abstract and the Results, and the two statements weren't merged. Fixed in dea8a69. |
| [2026-11-29T04:28:21.165Z](traces/2026-11-29T04-28-21-162Z-ff49918d-ba69-42f9-a2b6-54e4a417bb5c.jsonl) | Not recorded | Yes | — | — | a (affected evidence none, repair none, expected agrees) | a was held without a repair: the notice states the change in both the Abstract and the Results, and the two statements weren't merged. Fixed in dea8a69. |
| [2026-11-29T11:28:02.963Z](traces/2026-11-29T11-28-02-960Z-42038cd7-44d5-4383-b45e-e0779aa99234.jsonl) | Not recorded | No | — | — | a (affected evidence none, repair none, expected agrees). f (refused) | a was held without a repair because the Abstract and Results statements weren't merged, and f was held because the caption correction was read as a value change. Both fixed in dea8a69. |
| [2026-11-29T11:30:10.427Z](traces/2026-11-29T11-30-10-426Z-876a738b-be6d-4ed4-8b7c-7675782675be.jsonl) | Not recorded | No | — | — | a (affected evidence none, repair none, expected agrees). f (refused) | a was held without a repair because the Abstract and Results statements weren't merged, and f was held because the caption correction was read as a value change. Both fixed in dea8a69. |
| [2026-11-29T11:32:52.671Z](traces/2026-11-29T11-32-52-671Z-c1631425-b250-4331-9fdc-ec6506703338.jsonl) | Not recorded | No | — | — | a (affected evidence none, repair none, expected agrees). f (refused) | a was held without a repair because the Abstract and Results statements weren't merged, and f was held because the caption correction was read as a value change. Both fixed in dea8a69. |
| [2026-11-29T11:35:16.262Z](traces/2026-11-29T11-35-16-262Z-3407b2f0-7ed7-4bb4-98fe-ff2d6df20ae3.jsonl) | Not recorded | No | — | — | a (affected evidence none, repair none, expected agrees). f (refused) | a was held without a repair because the Abstract and Results statements weren't merged, and f was held because the caption correction was read as a value change. Both fixed in dea8a69. |
| [2026-11-29T11:37:20.126Z](traces/2026-11-29T11-37-20-122Z-ba0d9059-9359-49b9-b68d-a5987e3f2a10.jsonl) | Not recorded | No | — | — | a (affected evidence none, repair none, expected agrees). f (refused) | a was held without a repair because the Abstract and Results statements weren't merged, and f was held because the caption correction was read as a value change. Both fixed in dea8a69. |
| [2026-11-29T12:53:27.995Z](traces/2026-11-29T12-53-27-994Z-a3265b09-053f-4b89-8d11-d24561021027.jsonl) | Not recorded | No | — | — | f (refused) | f stayed on hold because an earlier run had placed a hold. This run found F-E1 unaffected but showed the old reason. Inherited holds are now labelled, and evaluation runs start fresh (a6cc01d). |
| [2026-11-29T12:56:07.129Z](traces/2026-11-29T12-56-07-128Z-9e1ca5d4-4d5c-446b-a900-657a342112ef.jsonl) | Not recorded | No | — | — | f (refused) | f stayed on hold because an earlier run had placed a hold. This run found F-E1 unaffected but showed the old reason. Inherited holds are now labelled, and evaluation runs start fresh (a6cc01d). |
| [2026-11-29T12:58:42.622Z](traces/2026-11-29T12-58-42-620Z-5016f6fe-f283-4d58-aab4-8be347689572.jsonl) | Not recorded | No | — | — | f (refused) | f stayed on hold because an earlier run had placed a hold. This run found F-E1 unaffected but showed the old reason. Inherited holds are now labelled, and evaluation runs start fresh (a6cc01d). |
| [2026-11-29T13:29:49.196Z](traces/2026-11-29T13-29-49-194Z-89d966fb-4758-4258-b267-07fdeade4e88.jsonl) | Yes | Yes | Yes | — | — | Fresh run: full match. |
| [2026-11-29T13:32:13.250Z](traces/2026-11-29T13-32-13-248Z-2687e133-7616-4274-b634-f63c35d21a26.jsonl) | Yes | Yes | Yes | — | — | Fresh run: full match. |
| [2026-11-29T13:34:38.378Z](traces/2026-11-29T13-34-38-375Z-4e25faf5-be0a-45ca-b812-15dff26971e8.jsonl) | Yes | Yes | Yes | — | — | Fresh run: full match. |

One live run before the fail-safe fix exported brief c, because the model described the PLOS correction differently and the matcher defaulted to unaffected. The fix makes unmatched corrections hold for review.

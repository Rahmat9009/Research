# Evaluation

The comparison covers 6 labelled briefs using notices and export decisions recorded in the [selected live trace](traces/2026-11-29T04-10-37-372Z-b8f54e55-b1af-4d39-9031-8b38f563d818.jsonl).

Run `npm run eval` to evaluate the latest live trace. Use `npm run eval -- --run <id> --write` to regenerate this report for a specific trace.

| Approach | Stale exports allowed | Valid exports blocked | Staged repairs whose agreement check passed |
| --- | ---: | ---: | ---: |
| Alert-only | 3 | 0 | 0 |
| Whole-reference hold | 0 | 3 | 0 |
| This agent | 0 | 0 | 1 |

## Live run metrics

All three approaches use the same notice discovery results. Run time and cost come from the agent’s trace.

| Metric | Recorded value |
| --- | ---: |
| DOIs scanned | 45 |
| Notices found | 5 |
| Unresolved scans | 0 |
| Unresolved interpretations | 1 |
| Run time | 139.888 s |
| Cost (USD) | $0.00061110 |

## Stability after the fail-safe fix

The first two runs used the fix before it was committed as `29345e3`. Brief f was added after both runs. A match requires the recorded export decision and affected evidence IDs to agree with each label.

| Live run (UTC) | Matched every label | Unresolved scans | Unresolved interpretations | Differences |
| --- | --- | ---: | ---: | --- |
| [2026-11-29T03:45:01.417Z](traces/2026-11-29T03-45-01-414Z-d07ff7a6-702d-41af-ab4e-1a53a2cb2e9b.jsonl) | No | 0 | 0 | f (no export decision) |
| [2026-11-29T03:46:41.000Z](traces/2026-11-29T03-46-40-998Z-a13851a2-490b-42b1-b6b4-a9bb96146a5e.jsonl) | No | 0 | 0 | f (no export decision) |
| [2026-11-29T04:00:58.296Z](traces/2026-11-29T04-00-58-292Z-5907a521-b4af-434e-80fd-316ce5ccbb87.jsonl) | No | 45 | 0 | a (affected evidence none), b (refused), c (affected evidence none), d (affected evidence none), e (refused), f (refused) |
| [2026-11-29T04:03:19.921Z](traces/2026-11-29T04-03-19-919Z-771a6d0b-8ec6-418d-bfbd-76d1d4230668.jsonl) | No | 0 | 0 | f (refused) |
| [2026-11-29T04:07:26.509Z](traces/2026-11-29T04-07-26-507Z-a10535e0-21ea-4866-b9d1-ecbcb9f52fe9.jsonl) | No | 0 | 1 | a (affected evidence none), b (refused) |
| [2026-11-29T04:10:37.374Z](traces/2026-11-29T04-10-37-372Z-b8f54e55-b1af-4d39-9031-8b38f563d818.jsonl) | No | 0 | 1 | c (affected evidence none) |

One live run before the fail-safe fix exported brief c, because the model described the PLOS correction differently and the matcher defaulted to unaffected. The fix makes unmatched corrections hold for review.

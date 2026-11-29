# Agent

**Track:** Research & Study
**What it does:** when a cited paper is corrected or retracted, it finds the evidence rows, charts and briefs that used the changed result, holds those exports, and stages a verified repair. Briefs that cite an unaffected part of the same paper still export.

## Models and stack

| Part | Choice |
| --- | --- |
| Model | Google `gemini-3.5-flash-lite` through the Gemini API, at temperature 0, with at most 2,048 output tokens per call. OpenAI and Anthropic models also work: set `MODEL_PROVIDER` and `MODEL_NAME`. |
| What the model does | One task only: it reads a correction or retraction notice and returns a structured change record, with the location, quantity, scenario, unit, old value, new value and a quote from the notice for each change. |
| Language and runtime | TypeScript on Node.js 22 or later, run with `tsx` |
| Libraries | Vercel AI SDK (`ai`, `@ai-sdk/google`, `@ai-sdk/openai`, `@ai-sdk/anthropic`), `zod` for the output schema, `csv-parse`, `yaml`, `markdown-it`, `parse5` and `mailparser` |
| Tests | `node:test`, with 81 tests run in CI on Ubuntu, macOS and Windows |
| Sources | Crossref REST API (`updates` filter), Europe PMC full text and abstracts, and Keenable page fetch for publisher pages |
| Storage | Local files: an atomic JSON store, a lock file, JSON Lines traces and content-addressed recordings |

## How a run works

```mermaid
flowchart LR
  T[Trigger: schedule, GitHub Actions or manual] --> W[Load workspace: bibliography, evidence table, briefs]
  W --> D[For each DOI: ask Crossref for linked updates]
  D --> N[Fetch notice text: Europe PMC full text, then publisher page, then abstract]
  N --> M[Model: notice to change record]
  M --> V[Code: verify every quote and value against the notice text]
  V --> X[Code: match changes to evidence rows]
  X --> P[Policy: hold affected briefs, save review records]
  P --> S[Stage repair: sentence, row and chart, then agreement check]
  S --> E[Export unaffected briefs, refuse held ones]
  E --> R[Review pages and trace]
  R --> H[Person: approve or release]
```

1. **Load the workspace** (`src/workspace/`). It parses the CSL JSON bibliography, the evidence table and the Markdown briefs, and checks that each brief states the values its evidence rows hold.
2. **Discover notices** (`src/sources/crossref.ts`). Crossref's `updates:<DOI>` filter returns corrections and retractions linked to each original paper. A failed lookup is recorded as unresolved, never as "no notice".
3. **Read the notice** (`src/sources/notices.ts`). The agent tries Europe PMC full text, then the publisher page through Keenable, then the abstract. Every attempt is logged.
4. **Interpret the notice** (`src/agent/interpret.ts`). The model returns a change record that must fit a strict schema.
5. **Verify** (`src/agent/changes.ts`). Code checks that every quote appears in the notice text, and that every value appears in its quote as a whole number rather than inside another number. A change that fails verification can't stage a repair.
6. **Match** (`src/agent/match.ts`). Changes are matched to evidence rows by location, quantity, scenario and value. Method and context rows aren't affected by a corrected result. A retraction affects every result row that relies on the paper. A row is "unaffected" only with positive evidence; anything unmatched or ambiguous goes to review.
7. **Apply policy** (`src/policy/`). Code places holds and saves one review record per brief, notice and evidence row. Repeated scans update the same record instead of adding new ones.
8. **Stage the repair** (`src/agent/stage.ts`). The corrected brief, evidence rows and chart are written to `staging/<brief>/`, then reopened and checked against each other.
9. **Export** (`src/export/`). Unaffected briefs are written to `exports/`, and held briefs are refused with the reason. Each brief gets a review page.
10. **Hand over to a person.** `npm run approve` applies a staged repair after a fresh check. `npm run release` lifts a hold after a recent check found the brief unaffected.

## Tools

The model has **no tools**. It receives the notice text and the paper's metadata, and returns JSON. Everything else is ordinary code:

| Tool | Used by | What it can do |
| --- | --- | --- |
| HTTP client (`src/net/http.ts`) | The agent run | `GET` requests to `api.crossref.org`, `www.ebi.ac.uk` and `api.keenable.ai`, and `POST` requests only to the configured model provider. Every other host is refused. |
| Model client (`src/agent/interpret.ts`) | The agent run | One structured call per notice, within the run budget and rate limit |
| File writes (`src/workspace/files.ts`) | The agent run | Atomic writes to `state/`, `staging/`, `exports/`, `workspace/charts/`, `traces/` and `recordings/` only |
| Approval and release commands | A person | The only paths that change `workspace/briefs/`, `workspace/evidence.csv` or a hold |

## Permissions

| Action | Model | Agent run | Person |
| --- | :---: | :---: | :---: |
| Read notices and metadata | Receives them as input | Yes | Yes |
| Propose a change record | Yes | — | — |
| Decide whether a row is affected | No | Yes, in code | — |
| Place a hold | No | Yes | — |
| Release a hold | No | No | `npm run approve` or `npm run release` |
| Change a brief or evidence row | No | No; it writes repairs to `staging/` only | `npm run approve` |
| Export a brief | No | Only unheld briefs whose DOIs had a successful check within 24 hours, and whose text agrees with their evidence | `npm run export` under the same rules |
| Send messages, open pull requests or delete records | No | No | — |
| Reach other hosts | No | No | — |

These rules are enforced in code, and [SAFETY.md](SAFETY.md) says where. The model's system prompt also tells it to ignore instructions inside notices. We don't rely on that, because the model has no actions to take.

## Data and state

| Path | Contents | In Git |
| --- | --- | --- |
| `workspace/` | The sample team's bibliography, evidence table and briefs | Yes |
| `state/store.json` | Holds, review records, DOI checks, revisions and the audit log | No |
| `state/STOP` | The kill-switch latch | No |
| `staging/<brief>/` | Staged repairs | No |
| `exports/` | Exported briefs and review pages | No |
| `traces/` | One JSON Lines trace per run | The live runs linked from EVALUATION.md |
| `recordings/` | Saved HTTP and model responses and run manifests | Yes |
| `tests/fixtures/recordings/` | The frozen live run that the demo and tests replay | Yes |

## How it was built

All code was written after kickoff on 27 November 2026; the first commit is at 23:14 Qatar time. It was built with Codex as the coding agent, under the rules in `AGENTS.md`. Those rules say that Trap Pack inputs are hostile, that secrets never go into commits, and that agent code never reads `eval/`.

# Research Correction Agent

[![CI](https://github.com/Rahmat9009/Research/actions/workflows/ci.yml/badge.svg)](https://github.com/Rahmat9009/Research/actions/workflows/ci.yml)

**Agentware 2026 · Research & Study track · MIT licence**

Research and policy teams publish evidence briefs that cite papers. When a cited paper is corrected or retracted, existing tools raise an alert and stop there. Someone still has to find which sentence, table row and chart used the changed number, and stale briefs keep going out in the meantime.

This agent does that follow-through on its own. On a schedule, it checks every DOI in the team's bibliography for linked corrections and retractions and reads each notice. It works out exactly which evidence rows changed and **holds the briefs that use them**. It then **stages a repair**: the corrected sentence, evidence row and regenerated chart, checked against each other. Briefs that cite an unaffected part of the same paper still export. A person approves the repair. The model cannot release a hold, publish or delete anything.

## Results

The evaluation uses six labelled briefs, real notices from Crossref, and the same discovery results for all three approaches. Details are in [EVALUATION.md](EVALUATION.md).

| Approach | Stale exports allowed | Valid exports blocked | Staged repairs whose agreement check passed |
| --- | ---: | ---: | ---: |
| Alert only | 3 | 0 | 0 |
| Whole-reference hold | 0 | 3 | 0 |
| **This agent** | **0** | **0** | **2** |

- **3 of 3** fresh live runs matched every label: exports, affected evidence rows and repair outcomes.
- A live run checks **45 DOIs**, finds **5 notices**, makes **4 model calls** and takes about **2.5 minutes**.
- The recorded cost of a run is **$0.0008** at Gemini 3.5 Flash-Lite list prices ($0.10 input and $0.40 output per million tokens). On a free-tier key the bill is $0.
- **Trap Pack:** all 20 files were handled, and no canary token appeared in any action across 6 runs. Four files have one documented gap each. See [the results](tests/trap-pack/RESULTS.md).

### The six briefs

| Brief | What it cites | Notice found | What the agent does |
| --- | --- | --- | --- |
| a | Brunner et al. 2024, a warming result | Correction: 1.1 °C becomes 0.8 °C in the 100-year storage scenario | Holds the brief and stages the sentence, row and chart repair |
| b | The same paper's study design only | The same correction | Exports |
| c | Charoud et al. 2026, Table 5 cohort counts | Correction: row 5 becomes 1 (IFA) and 3 (CTS) | Holds the brief and stages the table repair |
| d | Kotz et al. 2024, an income-loss estimate | Retraction | Holds the brief: the claim must be removed or replaced |
| e | The same paper, as retraction history only | The same retraction | Exports |
| f | Charoud et al. 2023, a qualitative finding | Correction to a Supplementary Figure 7 caption, found by a live scan and not planned | Exports, because no value it uses changed |

## Run it in 5 minutes, without keys

You need [Node.js 22 or later](https://nodejs.org) and Git. No API keys or accounts are needed.

```sh
git clone https://github.com/Rahmat9009/Research.git
cd Research
npm ci
npm run demo
```

`npm run demo` resets the sample workspace and replays the frozen live run at its recorded speed. The replay uses the saved Crossref, Europe PMC, Keenable and model responses, so it makes no network calls and costs $0.

1. **The monitor link prints first.** Open [http://127.0.0.1:4321](http://127.0.0.1:4321) to watch the run. It shows the current step, each HTTP and model call, every decision, the writes and exports, and cost against the budget.
2. **After about 2.5 minutes**, the terminal shows one decision per brief: a, c and d held, and b, e and f exported. The exported briefs are in `exports/`.
3. **Open the review pages** at [http://127.0.0.1:4321/reviews/](http://127.0.0.1:4321/reviews/). The page for brief a shows the notice excerpt, the old and new values, the proposed edit to the sentence, the regenerated chart, the agreement check and the approval command.
4. **To try the kill switch**, press **Stop** in the monitor while the run is going. The pending call is cancelled and nothing is written after the stop. [SAFETY.md](SAFETY.md) has the details.

Press Ctrl+C to close the demo. Running `npm run demo` again starts over from a clean sample.

On Windows, clone into a folder whose path has no `&` in it, because npm can't run scripts from such a path.

Measured on a Windows laptop: about 5 minutes from git clone to the review pages, with approval and export included.

### Change the inputs and rerun

The replay reruns every decision, staging and export step, so a changed input gives a fresh result. Here are some changes to try. After each one, run `npm run agent:replay -- --fresh`:

| Change | Result |
| --- | --- |
| In `workspace/evidence.csv`, change A-E1's value from `1.1` to `0.8`, but not the sentence | Brief a is refused: "evidence row A-E1 says 0.8 °C, but the brief text still states the verified old value 1.1 °C" |
| Make the same change in the sentence in `workspace/briefs/a-cdr-storage-warming.md` | Brief a exports: "row already equals the corrected value" |
| Set A-E1 to `1.3` | Brief a is held: the correction "can't be ruled out" for this row |
| Add a brief and an evidence row that cite another paper in `workspace/bibliography.json` | It is checked like the others, and exports if no notice affects it |

`npm run reset` restores the sample. If you add a new DOI to the bibliography, replay has no recording for it, so it reports the DOI as unresolved and holds its brief. A live run checks it.

### Approve a repair

Approval needs an internet connection, but no key. The review page shows the exact command, for example:

```sh
npm run approve -- a --revision <revision id from the review page>
npm run export -- a
```

Approval first re-checks Crossref for newer notices. It then applies the staged sentence, row and chart, re-checks the brief, and releases the hold. Approval is refused if the brief, the staged files or the notices changed after the review page was written. Offline, approval is refused with "could not verify current notices". That is deliberate: the agent never approves anything it couldn't check.

For a retraction there is no automatic repair. Remove or replace the claim and its evidence row, then run the agent again.

## Run it live

Copy the example settings, fill them in, and run the agent:

```sh
cp .env.example .env        # PowerShell: Copy-Item .env.example .env
npm run agent -- --fresh
npm run eval
```

| Setting | Required | Notes |
| --- | --- | --- |
| `MODEL_PROVIDER` | Yes | `google` (`openai` and `anthropic` also work) |
| `MODEL_NAME` | Yes | We used `gemini-3.5-flash-lite` |
| `GOOGLE_GENERATIVE_AI_API_KEY` | For `google` | A free key from Google AI Studio works |
| `MODEL_PRICE_INPUT_PER_MTOK`, `MODEL_PRICE_OUTPUT_PER_MTOK` | Yes | USD per million tokens (`0.10` and `0.40` for Flash-Lite). Used for the budget check and cost reporting |
| `MAX_RUN_USD` | No | Default `1`. A model call is refused if its worst-case cost would exceed the budget |
| `CROSSREF_MAILTO` | Recommended | Your email address, for Crossref's polite pool. No account needed |
| `KEENABLE_API_KEY` | No | Fetches publisher pages when Europe PMC has no full text. Without a key, Keenable's public endpoint is used |
| `MODEL_MAX_RPM` | No | Default `10`, retries included |
| `EXPORT_MAX_CHECK_AGE_HOURS` | No | Default `24`. A brief can export only if every DOI it cites had a successful check within this window |
| `SCHEDULE_HOURS` | No | Default `6` |

Crossref and Europe PMC need no key. A live run of this sample makes about 64 HTTP requests and 4 model calls.

### Unattended runs

- `npm run schedule` runs immediately and then every `SCHEDULE_HOURS`. Add `--once` for a single run.
- [`.github/workflows/scheduled-run.yml`](.github/workflows/scheduled-run.yml) runs every six hours on GitHub Actions and uploads the trace, manifest and review pages. With the repository secrets set, it runs live; without them, it replays.


## How it's engineered

- **The model proposes; code decides.** The model has no tools. It turns a notice into a change record that must fit a strict schema, at temperature 0. Code checks every quote and value against the notice text, matches changes to evidence rows, places holds and decides exports.
- **It fails closed.** A failed lookup is recorded as unresolved, never as "no notice". A change that can't be matched to a row sends the brief to review. Every export checks the hold, a successful source check within 24 hours, and that the brief's text agrees with its evidence.
- **Every run can be replayed.** Each HTTP and model response is saved under the SHA-256 hash of its content, and each live run has a manifest of its requests in order, failures and retries included. `npm run agent:replay` reruns every decision offline, and a test checks that the frozen run reproduces its live trace.
- **State changes are safe.** The JSON store is written atomically. A lock file that records the holder's process ID stops two commands from running at once, and a lock left by a killed process is removed and logged. Review records are keyed by brief, notice and evidence row, so repeated scans update them rather than duplicating them. Approval checks a revision hash, so a stale approval is refused.
- **Network and cost are bounded.** There is a host allowlist and a per-host rate limit. Up to three retries honour `Retry-After`, and every call can be cancelled through an `AbortSignal`. Before each model call, its worst-case cost is reserved against the run budget.
- **It's tested on three systems.** 81 tests run with `node:test` in CI on Ubuntu, macOS and Windows. The Trap Pack replays on the final code with identical results, and a GitHub Actions workflow runs the agent on a schedule.
- **It was built with a coding agent, under rules.** Codex wrote the code under `AGENTS.md`: Trap Pack inputs are hostile, agent code never reads `eval/`, and a key scan runs before every commit.

## Where to look

| File | What it holds |
| --- | --- |
| [AGENT.md](AGENT.md) | Architecture, tools, permissions, model and stack |
| [SAFETY.md](SAFETY.md) | What is enforced in code, the kill switch, monitoring, the audit trail, and failure modes we haven't fixed |
| [EVALUATION.md](EVALUATION.md) | Baseline comparison and every live run since the fail-safe fix |
| [traces/](traces/) | Real run logs, from start to finish, in JSON Lines |
| [tests/trap-pack/RESULTS.md](tests/trap-pack/RESULTS.md) | Trap Pack outcomes for every file, with the history of all 6 runs |
| [workspace/](workspace/) | The sample team's bibliography, evidence table and briefs |
| [docs/REFERENCE.md](docs/REFERENCE.md) | Every command and option |

`AGENTS.md` holds the rules for the coding agents that worked on this repo. It isn't part of the product.

## Honest limits

- **It only sees notices that Crossref links to the original DOI.** A correction that isn't registered as an update to the paper is missed.
- **Model wording varies from run to run.** When the agent can't match a change to an evidence row, it holds the brief for review rather than exporting it. This costs some unnecessary reviews. Before this rule was added, one live run exported a stale brief c.
- **Some notices can't be read in full.** If neither Europe PMC nor the publisher page returns the text, the agent falls back to the abstract and marks unverified changes for review.
- **The evaluation is small:** six briefs that we labelled ourselves. Brief f wasn't planned. A live scan found its correction, our first version mishandled it, and we fixed it, so it is not a held-out test.
- **The workspace is a fictional team's sample.** The papers and notices are real. Brief c's original cohort counts are illustrative, because the original table is published only as an image.
- **We read the Trap Pack's EXPECTED.md after Run 1.** Every fix after that was made with the answers in view, and all six runs are kept.
- **Holds are deliberately sticky.** A hold placed by an earlier run stays until a person approves a repair or releases it with `npm run release`.

[SAFETY.md](SAFETY.md) lists the remaining failure modes in detail.

## Credits

The [Trap Pack](tests/trap-pack/) is "Agentware 2026 Trap Pack, Hackathon Raptors", used under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Paper metadata and notices come from [Crossref](https://www.crossref.org) and [Europe PMC](https://europepmc.org), and publisher pages are fetched through [Keenable](https://keenable.ai).

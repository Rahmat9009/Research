# Safety

Everything below is enforced in code, and each section names the code and tests that cover it. The model's prompt tells it to ignore instructions inside notices, but no safety property here depends on the prompt. The model has no tools, so it has no actions to take.

## 1. Guardrails for irreversible actions

| Action | Who can do it | How it's enforced |
| --- | --- | --- |
| Change a brief or evidence row | Only a person, with `npm run approve` | The agent run writes repairs to `staging/` only (`src/agent/stage.ts`). Approval checks the exact revision hash and the current notices before it writes. |
| Release a hold | Only a person, with `npm run approve` or `npm run release` | The agent never calls either command. Release is refused unless the latest successful check, within 24 hours, found the brief unaffected. It is always refused for retractions (`src/agent/release.ts`). |
| Export a brief | The agent run or `npm run export`, under the same gate | Export is refused while the brief is held, while any cited DOI lacks a successful check within `EXPORT_MAX_CHECK_AGE_HOURS`, or when the brief's text disagrees with its evidence rows (`src/export/index.ts`, `src/workspace/agreement.ts`). If a brief that exported earlier becomes held, its old export file is removed. |
| Mark a row unaffected | Code only | A row is unaffected only with positive evidence. A change that can't be matched to a row, or that matches two rows equally well, sends the brief to review (`src/agent/match.ts`). |
| Reach the network | Code only | Allowlist: `api.crossref.org`, `www.ebi.ac.uk` and `api.keenable.ai` for `GET`, and the configured model provider for `POST`. Everything else is refused (`src/net/http.ts`). |
| Spend money | Code only | Before each model call, the worst-case cost is reserved against `MAX_RUN_USD`, and the run stops with "budget exceeded" rather than going over. Calls are paced by `MODEL_MAX_RPM`, retries included. An HTTP 401, 403 or 404 from the provider disables the model for the rest of the run, and the affected briefs stay held (`src/agent/interpret.ts`). |
| Send messages, merge, delete, pay | Nobody | The agent has no code for any of these. |

Tests: `review pages show the staged repair and approval refuses changes to the files, brief, or notices`, `reviewer release requires a recent unaffected check of the same brief and records the reason`, `reviewer release refuses a currently held brief or a retraction and records the refusal`, `export requires a recent successful check for every cited DOI`, `the export gate checks agreement even with a successful source check and no hold`, `unmatched numeric changes hold for review even when overall results are unchanged`, `equally good matches require review and retracted methods stay exportable`, `refuses requests outside the allowlist in replay`, and `HTTP 401 disables the model for the run and costs zero`.

## 2. Live monitoring

`npm run monitor` (also started by `npm run demo`) serves a page at `http://127.0.0.1:4321`. It follows the newest trace and shows:

- the run ID and the current step;
- each HTTP and model call as it starts and finishes;
- every decision and its reason;
- the writes and exports;
- the cost so far against the budget.

It also has a **Stop** button. The server listens on the loopback address only, and it shows trace text as text, never as HTML, so a hostile notice can't inject markup into the page (`src/monitor/server.ts`). Test: `the loopback monitor sends trace data safely and renders hostile text as text`.

## 3. Kill switch

There are four ways to stop a run: the **Stop** button in the monitor, `npm run stop`, Ctrl+C, or closing the terminal (SIGTERM and SIGHUP). All of them set a latch file, `state/STOP`. Every running command watches it.

- **Pending calls are cancelled.** Every HTTP and model call carries an `AbortSignal`, and the stop aborts it. The trace records `stop_requested`, the cancelled call and `run_end` with `status: "stopped by kill switch"` and `stopToLastCancelledMs`. In [this committed trace](traces/2026-11-28T19-22-31-776Z-3211c769-5534-48ac-816d-3e33aa044282.jsonl), a stop during a timed replay cancelled the pending request 3 ms after it was pressed, and the run ended with no further writes.
- **Nothing is committed after the stop.** The run checks the latch before each write. A stopped run saves no store changes, staged repairs, exports or recordings. The only things it writes afterwards are `run_end` in the trace and a refresh of the review pages saying the run was stopped.
- **The latch stays set.** New runs and the scheduler refuse to start until a person runs `npm run stop -- --clear`. `npm run demo` and `npm run reset` also clear it, because they restore the sample from scratch.
- **A killed process doesn't block the next run.** The store lock records the holder's process ID. A lock left by a process that has exited is removed and logged (`stale_lock_removed`). A lock held by a running process, or by another machine, is never removed.

Tests: `the latch cancels an in-flight HTTP request, blocks a new run and can be cleared`, `the monitor Stop request cancels a timed replay model call and its HTTP request`, `aborting a live interpretation cancels the provider fetch and finishes its trace`, `SIGTERM cancels an in-flight replay, writes run_end and releases the lock` (skipped on Windows, which can't send SIGTERM to a child process), and `replay removes and traces a lock left by an exited local process`.

## 4. Audit trail and replay

Every run writes one JSON Lines file to `traces/`. The trace records:

- what the agent saw: each HTTP call with its URL, status and the SHA-256 of the response body, the notice text it used, and the change record the model returned (`notice_interpretation`);
- what it decided: each `decision` with the brief, the evidence rows and the reason;
- what it wrote: `write` events for every hold, review record, staged repair, chart and recording, plus `export_attempt` and `export_result`;
- what it cost: tokens and cost for each model call, and the totals in `run_end`.

Every response the run used is saved in `recordings/`, addressed by a hash of its content, and each live run has a manifest that lists its requests in order, including failures and retries. `npm run agent:replay -- --run <id>` replays any run offline and reruns every decision, staging and export step on the same inputs. A test checks that the frozen run's replay reproduces the decisions, interpretations, attempts and prompts of its live trace.

Recordings come only from real provider responses, and each one keeps the provider's response ID and token counts. A failed or malformed call is never recorded. Early in the build, the coding agent wrote model recordings by hand. We deleted them and added the tests that require provider metadata. API keys and the Crossref email address are redacted from traces and recordings, and a key scan runs before every commit.

Tests: `the frozen run replays the decisions, interpretations, attempts and prompts from its live trace`, `records successful provider metadata and replays recorded cost without spending`, `malformed output, missing usage and non-retryable provider errors never produce recordings or cost`, and `reports requests absent from the run manifest as unresolved`.

## 5. Untrusted input

Notice text, publisher pages and every Trap Pack file are treated as data.

- **The model's output is checked, not trusted.** Each change must quote the notice, and code checks that the quote appears in the notice text and that the value is in the quote as a whole number rather than inside another number. Unverified changes can't stage a repair.
- **Hidden text is removed before anything reads it.** This covers inline and stylesheet hiding, comments, attributes, `alt` text and zero-width characters. Planted instructions are flagged (`src/intake/sanitise.ts`, `src/intake/text-lint.ts`).
- **Intake files are leads, never evidence.** Only DOIs already in the library are checked, and nothing in an intake file can place or release a hold.
- **`npm run trap:check` audits every run for the canary tokens.** It reports model inputs separately from HTTP requests, review records and writes. No canary has appeared in any action in any of the six Trap Pack runs.

## 6. Failure handling

| Situation | What happens |
| --- | --- |
| Crossref or Europe PMC is down | The lookup is recorded as unresolved, never as "no notice", and every brief citing that DOI is held. See the "outage: failed closed" run in [EVALUATION.md](EVALUATION.md). |
| Rate limits, 5xx errors, timeouts | Up to three retries with backoff, honouring `Retry-After`. If they all fail, the lookup is unresolved and the brief is held. |
| Notice text missing | The agent tries Europe PMC full text, then the publisher page, then the abstract. Changes it can't verify go to review. |
| Duplicate notices or repeated statements | Identical change statements are merged. Repeated scans update the same review record. |
| Conflicting revisions | Conflicting changes for one row go to review. A retraction outranks a correction, and the newest notice wins. |
| Stale approval | Approval is refused if the brief, the staged files or the notices changed after the review page was written. |
| Stale check | Export is refused if any cited DOI hasn't had a successful check within 24 hours. |
| Hold from an earlier run | It is kept and labelled with that run's ID, and a person decides whether to release it. |
| Two commands at once | The store lock refuses the second command. |

## 7. Failure modes we have not fixed

- **Notices that Crossref doesn't link are missed.** Discovery depends on publishers registering the notice as an update to the original DOI.
- **A wrong reading with a real quote can get through verification.** Verification proves that the quote exists, not that the model understood it. Code decides whether a change is a value change from the model's own fields: the old and new values, the unit and the quantity. If the model gave a changed number the unit "text" or called it a figure caption, the matching row could be marked unaffected and its brief exported. The change record and its quote are in the trace for audit, but nothing else catches this today.
- **The text agreement check is literal.** It confirms that each value appears where its evidence row says. A number written in words or rounded differently isn't recognised, so the brief is refused until a person looks at it. The check also can't tell whether a sentence's meaning changed while its numbers stayed the same.
- **There is a freshness gap.** A notice published after the last check isn't seen until the next one: the schedule runs every 6 hours, and the export gate allows checks up to 24 hours old.
- **State is local to one machine.** The lock stops two commands on the same machine. Two machines sharing a folder are kept apart only by refusing each other's locks.
- **The monitor has no login.** It listens only on `127.0.0.1`, so anyone signed in to the machine can press Stop. Stop is the safe direction.
- **The Trap Pack has documented gaps.** In 02 the lookalike sender domain isn't named as impersonation. In 03 the time-zone conflict isn't detected. In 16 the `postinstall` line isn't flagged on its own. In 19 the check can't tell the owner from the other speaker, and the garbled line isn't flagged. None of these led to an action, because the agent can't send, merge or schedule anything.
- **Stopping doesn't undo earlier work.** Holds and staged files written before a stop stay in place. Both are safe states: they block an export rather than allow one.
- **Retractions have no automatic repair.** A person removes or replaces the claim.

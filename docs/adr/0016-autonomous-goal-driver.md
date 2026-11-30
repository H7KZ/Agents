# 0016. Autonomous goal driver with deterministic evidence
Status: accepted (2026-11-30). Supersedes 0005 (driver part) and amends 0007, 0011, 0012.
## Context
The real workflow is an autonomous `/goal`-style run: turn the request into done criteria, work without asking, verify with real evidence, report honestly ("not done" when it is not). `/h7:work` was attended-first (grill phase) with unattended bolted on, read ~528 lines of phase skills into the main context, and accepted agent-written verify records. Claude Code's built-in `/goal` is a transcript-only model judge, so it enforces nothing (research: `docs/research/2026-11-30-autonomous-goal-governance.md`). Every clause of the user's prompt must become a check, not a sentence.
## Decision
1. **Criteria.** The agent writes frozen `criteria.json`; each item names its proof (command, e2e script, file assertion). Criteria can be added, never removed (a removed one reports "not done").
2. **Risk.** Deterministic floor: per-repo risk path globs, task-text keywords, mid-run tripwire when the diff touches a risky path the criteria did not cover (parked, not silently continued). The agent may raise risk, never lower it. Risky → one human confirm of the criteria, then hands-off; otherwise auto-start.
3. **Evidence.** h7 runs proofs (`evidence prove <id>`): exit code, output-tail hash, HEAD, dirty flag, time. The agent cannot write evidence. Evidence is HEAD-bound; a new commit makes it stale.
4. **Driver.** `/h7:goal <task>` replaces `/h7:work`; its own deterministic Stop hook blocks until `done` exits 0, the brake fires or everything left is parked. No `/goal`, no LLM judge.
5. **Assumptions.** Typed `assume` events (question, sources looked up, subagent asked, choice, alternatives, reversible, touched paths); entries without lookup or alternatives are rejected; irreversible, risky-path or public-contract assumptions are parked, never taken.
6. **Integrity.** Deterministic diff check vs base blocks `done`: deleted tests, new skip/focus markers, fewer assertions, lowered thresholds, new suppressions, snapshot or expected-value edits next to the code under test. Mutation on changed files stays. Test-quality lens only when tests changed.
7. **Context.** Main context = implementer. Research = Opus subagent (≤15 lines, cited). Verify = scripts only, failures-only output, full logs on disk read in slices. Review = lens subagents on a non-author model.
8. **Ship by risk.** Low risk: push, PR, CI watched to READY, auto-merge only when the repo opted in and every criterion is proven at the PR head. Risky: draft PR, never merged. No ship mode: verified local branch plus exact commands.
9. **Brake.** `attempt` events per failing criterion; 3 distinct hypotheses failing → park that criterion, continue others. 5-round stagnation brake stays. Run budget (default 4 h, 15 rounds) → "not done", no ship.
10. **Hard lines.** Guard classifies `mcp__*` calls by verb (send, reply, post, publish, pay, share, trash, external create/update/delete): parked in runs, asked attended; unclassifiable → parked. Setup writes permission `deny` rules for known dangerous tools. Deleting untracked/ignored files that existed at run start is blocked. Commands naming production targets ask or park.
11. **E2E.** When the feature map says a user-facing surface changed, `done` adds `e2e:<flow>` whose proof is a committed, re-runnable script. Manual browser/CLI driving is exploration, never evidence. No harness → build a minimal one or park.
12. **Full suite.** Scoped layers while iterating; mandatory `suite` criterion = the repo's full check at the final HEAD. A flaky failure gets exactly one rerun.
13. **Report.** `report.ts` computes the first line (`DONE` / `NOT DONE (n parked, m failing)`) with the same logic as the Stop gate, plus criteria/evidence table, assumptions with undo, parked items with resume command, budget use, PR and CI verdict. The agent adds at most 5 lines. Push notification on run end when available.
## Alternatives considered
- Built-in `/goal` with a printed condition (model judge, extra call per turn, no added governance).
- Agent-recorded evidence with spot checks (catches fakes by chance).
- Zero-touch criteria (agent defines its own done).
- Implementation in per-step subagents (cold starts cost more tokens than they save).
## Consequences
- The user's pasted prompt becomes `/h7:goal <task>`; its clauses are code.
- `verify-gate.ts` must stop allowing on `stop_hook_active` (it currently blocks only once per chain); caps stay.
- Build order: gate fix, criteria/evidence/done, `/h7:goal`, assume/attempt/budget, integrity, guard extensions, report/e2e/ship-by-risk. Each a PR with 100% coverage.

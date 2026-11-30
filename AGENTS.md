# AGENTS.md

This repo is the `h7kz` Claude Code plugin marketplace with one plugin, `h7`: a universal agent workflow
(safety guard, verification, review, ship). Design: `docs/design.md`. Decisions: `docs/adr/`.

## Layout

```
.claude-plugin/marketplace.json   marketplace "h7kz" -> plugins/h7
plugins/h7/.claude-plugin/        plugin.json (name "h7", NO version)
plugins/h7/hooks/hooks.json       PreToolUse safety guard (exec form: node + args)
plugins/h7/scripts/*.ts           runtime code (guard, doctor, verify and review helpers)
plugins/h7/skills/<name>/SKILL.md user-invoked skills (/h7:<name>)
plugins/h7/agents/review-<lens>.md read-only reviewer subagents spawned by /h7:review
test/plugin/                      node:test suites (*.test.ts fast, *.e2e.ts slow subprocess)
bootstrap/                        install.ps1, install.sh, configure.ts (+ test/); --dev links plugins/h7 for live edits
scripts/                          repo tooling: lint-skills.ts, check-manifests.ts (+ test/)
```

## Commands

- `npm ci` install dev tooling (TypeScript 5.9, @types/node, fast-check, Stryker)
- `npm run check` typecheck, skill lint, manifest check, all tests (fast, run before every commit)
- `npm run test:coverage` tests with 100% line/branch/function gate
- `npm run mutation` Stryker (tap-runner, perTest, incremental in reports/stryker-incremental.json), break 80; full run about 9 min locally, unchanged rerun about 15 s; CI never runs it unless dispatched by hand (mutation-full.yml, 120 min cap; runner minutes are limited)
- `claude plugin validate ./plugins/h7` and `claude plugin validate .` (the "no version" warning is intended)

## Hard rules

1. Runtime code under `plugins/h7/scripts` is TypeScript run by `node file.ts` (Node 22.18+ type stripping):
   erasable syntax only (no enums, namespaces, parameter properties), explicit `.ts` import extensions,
   Node built-ins only, zero runtime dependencies. Dev-only deps live at the repo root.
2. Cross-platform: forward slashes in config; hooks in exec form
   `{"type":"command","command":"node","args":["${CLAUDE_PLUGIN_ROOT}/scripts/guard.ts"]}`; no bash-only logic in hooks.
3. Every h7 skill has `disable-model-invocation: true`; nothing auto-triggers.
4. `plugin.json` has no `version` (commit SHA is the version).
5. Tests: node:test, unit plus property-based (fast-check) plus subprocess fixtures plus temp git repos.
   Coverage stays 100% line, branch and function. Tests touching HOME use a temp dir (`H7_HOME`).
6. Never modify anything outside the repo from tests or scripts under test; never run the bootstrap for real in tests.
7. Safety guard fails to ASK (never allow) on internal errors; `H7_GUARD=off` is the only escape hatch.
8. Guard log (`~/.h7/guard.log`) must never contain secrets: redaction happens before write.
9. Conventional Commits, small and staged; each commit passes `npm run check`. Never push without being asked.
10. AGENTS.md stays at or under 150 lines.

## Rule <-> enforcer

| Rule | Enforcer |
|---|---|
| Erasable TS syntax, `.ts` import extensions | `npm run typecheck` (tsconfig: erasableSyntaxOnly, allowImportingTsExtensions, strict) |
| Zero runtime deps in plugin | `plugins/h7/package.json` has no dependencies; imports are `node:` only (typecheck fails on missing modules) |
| Hooks in exec form, script exists | `scripts/check-manifests.ts` (hook args under `${CLAUDE_PLUGIN_ROOT}` must exist); `test/plugin/guard-core.test.ts` asserts hooks.json shape |
| No `version` in plugin.json, names match | `scripts/check-manifests.ts` |
| Valid JSON manifests | `scripts/check-manifests.ts`; `claude plugin validate` in CI |
| Skills: name equals dir, description at most 1024, user-only, at most 500 lines, links resolve | `scripts/lint-skills.ts` (`npm run lint:skills`) |
| Agents have name and description | `scripts/lint-skills.ts` |
| 100% coverage | `npm run test:coverage` (CI, 3 matrix cells) |
| Mutation score at least 80 | `npm run mutation` (local, run before merge; CI runs it only by manual dispatch) |
| Works on Windows and Linux, Node 22.18 and 24 (macOS only checked locally or by hand) | `.github/workflows/ci.yml` matrix |
| Guard blocks force push to protected branches (and deleting them), hook skipping (flags, abbreviations, core.hooksPath outside the repo; inside the repo only .husky, .githooks, .git/hooks pass, others ask), secret commits (high-confidence names, `.pem` with a private key), recursive deletes outside repo, `rm -rf .git`, `find -delete` outside repo | `test/plugin/rules-*.test.ts`, `hardening.test.ts`, `uncertainty.test.ts`, `guard.e2e.ts` |
| Destructive git on a dirty tree (tracked changes; untracked for `git clean`) is snapshotted to `refs/h7/backup/<stamp>-<n>` via a temporary index (worktree and index untouched, last 20 kept, any failed step or `clean -x` keeps the block), then allowed in every mode | `test/plugin/snapshot.test.ts`, `guard.e2e.ts` (real repo snapshot and restore) |
| Unattended runs (`run-journal.ts start --unattended` or `H7_UNATTENDED=1`) only get stricter: prompts become denies, never overriding ask mode allow/deny, bypass-derived allow or blocks; bounded symlink-safe journal read, corrupt means attended, `start` inherits the flag, file tools cannot edit an unattended journal; `park` items listed by `show` and counted by `progress` | `test/plugin/unattended.test.ts` (property test), `run-journal.test.ts`, `work-skill.test.ts` |
| Guard asks for protected pushes, deploy/publish (option-aware, wrappers, `--dry-run` allowed), ambiguous secrets, history rewrites, stash drop, git aliases | `test/plugin/rules-git.test.ts`, `rules-deploy.test.ts`, `hardening.test.ts` |
| Guard asks on what it cannot resolve: git failing or missing, shell/interpreter stdin, `xargs`, `iex`, variable command words, `cd x || ...`, unresolved targets | `test/plugin/failsafe.test.ts`, `hardening.test.ts`, `uncertainty.test.ts`, `braces.test.ts` |
| Ask mode per machine (env H7_GUARD_ASK or the owner-only config in ~/.h7; with neither set, a bypassPermissions session allows asks, any other session prompts): allow/deny never weaken blocks; internal errors never become a silent allow; agents cannot edit the config (shell mentions and Write/Edit on it block) | `test/plugin/askmode.test.ts` |
| Guard state across a chain (branch, stash, cd, staged files; subshells isolated) | `test/plugin/hardening.test.ts` |
| Non-git commands never spawn git | `test/plugin/failsafe.test.ts` |
| Guard log has no secrets, private permissions | `test/plugin/log.test.ts` (property test) |
| Git is run safely in untrusted repos | `test/plugin/git.test.ts` |
| Bootstrap idempotent, backs up the original settings, atomic write, confirms before cleanup | `bootstrap/test/configure.test.ts` |
| Zero deps in plugin, `node:`-only runtime imports, exec-form hooks | `scripts/check-manifests.ts` |
| Doctor reports dev vs marketplace mode, never both | `test/plugin/doctor.test.ts` |
| `/h7:verify` scopes the bar to the change: files and line ranges vs merge base, diff line and branch coverage from lcov, global-drop check | `test/plugin/verify-scope.test.ts`, `diff-coverage.test.ts`, `verify-skill.test.ts` |
| Stop gate blocks only while `.h7/verify.json` is incomplete; fails open on internal errors, ignores `stop_hook_active`, caps its own blocks (5, 12 h); registered by ship frontmatter only, never in `hooks.json` | `test/plugin/verify-gate.test.ts`, `verify-state.test.ts`, `verify-skill.test.ts` |
| Repo-configured textconv and attribute drivers never run in h7 diffs | `test/plugin/verify-scope.test.ts`, `git.test.ts` |
| Integrity check vs merge base (deleted tests, new skips and suppressions, fewer assertions, lowered thresholds, snapshot and expectation edits) never reads as clean on git failure, unreadable tests or configs; only user-approved keys in `goal/integrity-allow.json` are allowed | `test/plugin/integrity.test.ts` (property tests, real-git run) |
| Goal runs (`goal.ts`): criteria add-only (suite and integrity built in, covers only before begin and making the goal risky), h7 runs every proof after the guard re-checks it, evidence bound to HEAD and a clean tree, one verdict shared by `done`, the Stop gate and the report (DONE / NOT DONE computed), typed assume/attempt events (risky or irreversible choices parked, 3 distinct failing hypotheses park a criterion), budget and brake halt; machine config only, never in the repo | `test/plugin/goal-core.test.ts` (property tests), `goal.test.ts`, `goal.e2e.ts` |
| Goal Stop gate blocks while the verdict is open, ignores `stop_hook_active`, allows after 5 stops without progress, fails open on internal errors | `test/plugin/goal.test.ts`, `goal.e2e.ts` |
| askOrBlockUnattended: MCP tools by verb (read verbs pass unless a non-noun external verb follows, local servers and doc lookups pass, unknown asks), infra verbs past global options and aliases, production targets (prod contexts, profiles, stages, PROD variables, remote database hosts), deletes or moves of files in the goal baseline: asked attended, blocked unattended whatever the ask or permission mode; goal records written only by goal.ts (quotes, globs, variables and removing .h7 caught); `goal.ts confirm` and `config --set` are the person's | `test/plugin/rules-mcp.test.ts`, `unattended-block.test.ts`, `rules-baseline.test.ts`, `rules-prod.test.ts`, `goal-guard.test.ts` (property tests), `guard.e2e.ts` |
| Review agents: one per lens, tools exactly `Read, Grep, Glob, Bash` (no Write/Edit/MultiEdit/NotebookEdit), name and description, spawned only by `/h7:review`, report format the findings parser accepts | `scripts/lint-skills.ts`, `test/plugin/review-agents.test.ts` |
| A review finding survives only with a reproducing command and its output (unproven dropped, duplicates merged, ranked); the parent keeps only reproduced ids | `test/plugin/review-findings.test.ts`, `review-skill.test.ts` |
| Lens picker covers every lens exactly once, selected or skipped with a reason | `test/plugin/review-lenses.test.ts` |
| Reviewer model resolved from `~/.h7/models.json` (`H7_HOME` override), safe on missing or corrupt file, read only, never equal to the author model; codex/gemini detected on PATH without running | `test/plugin/models.test.ts` |
| CI verdict from checks, review threads and mergeability: READY only with a passing check, a CLEAN merge state and nothing failing, pending, conflicting or unresolved; one rerun per failure per head, stale base and real failure separated; never recommends merging | `test/plugin/ci-verdict.test.ts` (property tests) |
| `ci-watch.ts` shells out to `gh` only through an injected runner (absolute PATH entries, no shell); missing or unauthenticated gh, bad output or unreadable threads give BLOCKED; a rerun is recorded only after GitHub accepted it, keyed by workflow and name, state kept at the repo root via the symlink-safe atomic writer and ignored through .git/info/exclude; run ids only from the PR repo; CI text sanitised and marked untrusted | `test/plugin/ci-watch.test.ts` |
| `/h7:ship` registers the Stop gate in its own frontmatter, has all PR body sections, never pushes or merges unasked | `scripts/lint-skills.ts`, `test/plugin/ship-skill.test.ts` |
| Run journal: append-only JSONL under the repo's `.h7/runs`, one path-segment run id kept in CURRENT (never guessed), exclude written first via `git rev-parse --git-path`, symlinks and hardlinks refused, secrets (token shapes, PEM, URL and `-u` credentials, secret-named keys of any type) redacted before write, oversized events truncated, corrupt lines skipped, invalid counts rejected | `test/plugin/run-journal.test.ts`, `run-journal-core.test.ts` (property tests) |
| Loop brake: a round must beat the best earlier score (failing layers + unresolved findings), five non-improving rounds stop the run, `--limit` only lowers it, `clean` needs `.h7/verify.json` and `proven.json` to agree | `test/plugin/run-journal-core.test.ts` (property tests), `run-journal.test.ts` |
| `/h7:goal` registers the goal Stop gate in its own frontmatter (never in `hooks.json`), uses only existing scripts, loads phase skills by path, asks only the risky-goal confirmation, ships by risk class, never pushes without a ship mode | `scripts/lint-skills.ts`, `test/plugin/goal-skill.test.ts` |
| Retro rows: only evidence-backed, user-approved rows reach the Rule <-> enforcer table (named ids, dry run before `--write`, rejected never applied); contained, atomic, symlink-safe writes, secrets redacted, `AGENTS.md` kept at 150 lines | `test/plugin/retro-rows.test.ts` (property tests), `retro-skill.test.ts` |
| Improvement queue in `~/.h7/proposals` (`H7_HOME`): ids are one safe path segment, owner-only files, linked `.h7` refused, secrets redacted before write, decided once, nothing written outside the queue; the skill never pushes or edits other repos unasked | `test/plugin/proposals.test.ts` (property test), `improve-skill.test.ts` |
| Formal models declare covered source globs and a sync commit; drift (committed, uncommitted, untracked, renamed files) is detected, dead globs and unknown sync commits never read as in sync, git failure is an error not a pass | `test/plugin/formal-drift.test.ts` (property tests, real-git run) |
| Formal skills are opt-in, install only after asking, require a property shown failing on a broken variant, never weaken a property | `scripts/lint-skills.ts`, `test/plugin/formal-skills.test.ts` |
| Workspace mode: one resolver (`workspace.ts`) for state dir, settings, base and memory names; strict bounded marker parse, symlink and escape refusal, marker only inside the real home and above the repo, POSIX owner and mode checks, errors never silent fallbacks; no marker keeps the in-repo state; nothing written in a repo in workspace mode (status, exclude and worktrees unchanged) | `test/plugin/workspace.test.ts` (property tests), `workspace-wiring.test.ts`, `baseline-tree.test.ts`, `workspace-skill.test.ts` |
| Marker is guard policy: scratch, push and auto-merge only for a hash-trusted marker (code-confirmed on the terminal device `workspace.ts trust`, guard blocks agent runs), listing the repo, outside every git work tree, no `.git` under scratch; agents cannot write the marker | `test/plugin/workspace.test.ts`, `wsl.test.ts`, `marker-guard.test.ts` |
| Guard scans `wsl.exe --exec` like the direct command and asks on `--`, bare commands and unknown options, never weaker than the plain parse | `test/plugin/wsl.test.ts` (property tests) |
| Doctor validates the workspace marker and trust, finds unmarked mattpocock skill copies, warns on reviewer == author | `test/plugin/doctor-workspace.test.ts` |
| Base branch falls back to the marker, `origin/HEAD`, then main, master, develop | `test/plugin/workspace-wiring.test.ts` |
| Skills never auto-trigger | `scripts/lint-skills.ts` |
| AGENTS.md at most 150 lines | none yet |
| Conventional Commits | none yet |
| Each commit passes `npm run check` | none yet |
| No pushes without being asked | none yet |

## Notes for agents

- `${CLAUDE_PLUGIN_ROOT}` is substituted in SKILL.md bodies and hook configs, not in Bash commands.
- The guard runs on every Bash/PowerShell call: keep rules pure and fast, spawn git only when a rule needs it.
- Stryker needs the TypeScript JS API, hence TypeScript 5.9 (TypeScript 7 removed it).

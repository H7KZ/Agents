# Autonomous goal runs with strict governance: research for h7

Date: 2026-11-30. Question: how should h7 change so one autonomous "goal" run (the user's manual `/goal` prompt, quoted in §2) works reliably, uses few tokens and keeps governance strict?

Facts carry a source tag. Text marked **UNVERIFIED** is inference, not doc text. Opinions are only in the "Design implication" lines, §5 and §6.

Sources:
- **[goal]** https://code.claude.com/docs/en/goal.md
- **[hooks]** https://code.claude.com/docs/en/hooks.md
- **[pm]** https://code.claude.com/docs/en/permission-modes.md
- **[amc]** https://code.claude.com/docs/en/auto-mode-config.md
- **[perms]** https://code.claude.com/docs/en/permissions.md
- **[sbx]** https://code.claude.com/docs/en/sandboxing.md
- **[agents]** https://code.claude.com/docs/en/sub-agents.md
- **[skills]** https://code.claude.com/docs/en/skills.md
- **[loop]** https://code.claude.com/docs/en/scheduled-tasks.md
- **[cache]** https://code.claude.com/docs/en/prompt-caching.md
- **[costs]** https://code.claude.com/docs/en/costs.md
- **[sbp]** https://docs.claude.com/en/docs/agents-and-tools/agent-skills/best-practices
- **[sblog]** https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills
- **[ctx]** https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents
- Earlier note: `docs/research/2026-11-15-claude-code-extension-mechanics.md` (§3 hooks, §5 `/goal` and `/loop`).

## 1. Summary

1. `/goal` exists and is built in: a session-scoped **prompt-based Stop hook**. After each turn a small fast model reads the **transcript only** (no tools, no files) and returns not met, met or impossible. [goal]
2. So `/goal` cannot enforce anything. It trusts what the agent printed. h7 has to provide the proof: a deterministic Stop gate that reruns or checks the evidence, plus a goal condition that makes the agent print that gate's verdict.
3. Real bug when combined: `verify-gate.ts` allows the stop when `stop_hook_active` is true. That flag is true whenever any Stop hook (including `/goal`) caused the continuation [hooks], so under `/goal` the h7 gate goes quiet after the first goal turn (**UNVERIFIED** that `/goal` sets the flag; docs say "a stop hook", not which ones). Fix: rely on h7's own block counter and drop the early allow.
4. Harness limits to design around: 8 consecutive Stop continuations, reset each time Claude calls a tool (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` raises it); goal conditions of up to 4,000 chars; idle check-ins capped at 3. [hooks], [goal]
5. Can be enforced deterministically: destructive git, deploy and publish, secret commits (h7 guard today); MCP messaging and payments (permission `deny` rules on `mcp__<server>__<tool>`, which hooks cannot override [perms]); network egress (sandbox, but **not on native Windows** [sbx]); test weakening (a new diff check against the base); evidence (a structured record the gate checks).
6. Can only be instructed: "plan briefly", "look it up first", "pick the most reasonable option", "fix root causes". h7 can still make these **auditable** through journal schema fields that the gate requires (criteria, assumptions, tried approaches).
7. Auto mode is the supported unattended mode for `/goal` [goal]. Its classifier blocks production deploys, force push, irreversible deletion of files that existed before the session, IAM changes and sending sensitive data out by default [pm]. It complements the h7 guard and does not replace it. Bypass mode is "for isolated containers and VMs only" [pm].
8. h7 already covers about 70% of the prompt: guard, unattended park mode, verify record with Stop gate, the never-relaxed done predicate, the 5-round stagnation brake, proven-only review and the journal. Main gaps: no criteria checklist, a gate that accepts free-text evidence, no test-integrity check, no MCP or messaging deny list, no assumptions field, and no `/goal` integration.
9. Tokens: progressive disclosure (only skill metadata loaded up front, bodies and references on demand, scripts cost only their output) [sblog], [sbp]; subagents return 1-2k-token summaries [ctx]; `additionalContext` over 10,000 chars spills to a file [hooks]; adding or removing a tool mid-session invalidates the prompt cache [cache]. Today `/h7:work` loads 147 + 123 + 112 + 146 lines of phase skills into the main context.
10. Recommended shape: `/h7:goal <task>`, a thin driver. It writes `criteria.json`, starts an unattended journal and prints a ready `/goal` condition ("`run-journal.ts done` exits 0 and its output is shown"). Phases run as fresh-context subagents that return compact JSON. One deterministic `done` command checks every criterion's evidence, test integrity and the done predicate.

## 2. Clause to enforcement

User prompt clauses (shortened). "Strongest mechanism" is the strongest one Claude Code offers. "h7 today" names files in this repo.

| # | Clause | Strongest mechanism | h7 today | Gap |
|---|---|---|---|---|
| 1 | Sole autonomous owner, don't stop or ask until done | `/goal` (keeps the session going) [goal] + auto mode (no prompts) [goal], [pm] + a deterministic Stop gate [hooks] | Unattended mode: asks become denies and are parked (`unattended.ts`, `run-journal.ts park`); `verify-gate.ts` Stop gate from `work` frontmatter | Gate bypassed by `stop_hook_active` (summary 3); `/goal` not wired in; gate cap 5 < harness cap 8 (fine, but resets are undefined under `/goal`) |
| 2 | Turn the request into a checklist of "done" criteria first | Instruction + a **gate that requires** `criteria.json` (id, text, check kind, evidence ref) before implement events are accepted | None. Done predicate is generic (layers, findings, decisions) | Add a `criteria` journal phase and file; `done` fails while any criterion lacks evidence |
| 3 | Plan briefly, small steps, check each step | Instruction only; TaskCompleted hook can block a task without passing checks [hooks] | `work` step 3 (staged commits, each passing check, "run the code as you go") | Optional TaskCompleted command hook running the cheap check; plan length instruction-only |
| 4 | If unsure look it up; then background Opus subagent | Subagent `model: opus` or a per-call alias; `CLAUDE_CODE_SUBAGENT_MODEL` [agents]; background subagents surface prompts in the main session [agents] | `models.ts` roles (author, reviewer, ...), research via mattpocock `research` | Add a `researcher` role to `models.json` and a read-only `h7-research` agent (Read, Grep, Glob, WebFetch) returning cited JSON |
| 5 | Still ambiguous: pick, note the assumption, continue | Journal schema: an `assumption` event `{question, choice, why, reversible}`; `done` lists them; the report requires the list | `decision` events (user-answered); unattended parks anything not pre-approved | Add an `assumption` phase, distinct from `decision`, never used for clause-8 actions |
| 6 | Test and verify with real evidence: full suite + e2e of the user flow | Stop gate that **reruns** (or checks a fresh record of) the full check with command, exit code, head SHA and output hash; e2e via the repo verify skill | `verify-state.ts` layers incl. `e2e`; `pass` needs one free-text line; the done predicate demands the full check on head | Evidence is free text and the gate never reruns anything. Add `verify-state.ts run <layer> -- <cmd>` that records argv, exit, sha256 of output, HEAD and tree hash; the gate rejects records whose HEAD or tree differ from the current ones |
| 7 | Fix root causes; never fake or weaken tests | Deterministic diff check vs merge base: deleted or renamed test files, added `.skip`/`.only`/`xit`/`@pytest.mark.skip`, fewer assertions, coverage-ignore pragmas, lowered thresholds in config (`c8`, Stryker `break`, `verification.md`) | Rule in the `verify` and `work` text; `diff-coverage.ts` global-drop check; mutation layer | No integrity layer. Add `test-integrity.ts` as a verify layer; any hit = `fail` unless a journaled user decision names it |
| 8a | Work freely and reversibly | Guard snapshots a dirty tree before destructive git (`refs/h7/backup/`); worktree isolation | `snapshot.ts`, guard | Optional: run in a worktree by default for goal runs |
| 8b | Don't delete data you didn't create | Guard (deletes outside repo, `rm -rf .git`, `find -delete`); auto-mode default block "irreversibly destroying files that existed before the session" [pm]; sandbox `denyWrite` [sbx] | `rules-delete.ts` | Deletes inside the repo of files that existed before the run are allowed; consider asking for tracked files at base not touched by this run |
| 8c | Don't touch production or real accounts | Guard deploy rules + auto-mode default blocks (production deploys and migrations, IAM, shared infra, secret managers, DNS) [pm] + sandbox network allowlist (`allowedDomains`, `strictAllowlist`) [sbx] | `rules-deploy.ts` (deploy, publish, wrangler, netlify --prod, ...) | Sandbox unavailable on native Windows [sbx]; no domain allowlist shipped. Offer a settings template for Linux/WSL |
| 8d | Don't spend money | Permission `deny` on paid MCP tools (`mcp__stripe__*`, shop, ads); deny rules beat hook allow [perms] | None (guard matcher is Bash, PowerShell, Write, Edit only) | No MCP coverage. Generate a deny list at setup from the connected MCP servers |
| 8e | Don't message anyone | Permission `deny` on `mcp__.*__send.*`, `reply`, `forward`, `create_event`, `post`, ...; PreToolUse hook matcher `mcp__.*` as a second layer [hooks], [perms] | `PushNotification` to the user only (work skill) | Same as 8d; plus `gh pr comment`/`gh issue comment` stay guard asks outside ship |
| 9 | Truly blocked after several approaches: stop and report what you tried | Loop brake (5 non-improving rounds) by script; `park` events with `tried` | `run-journal.ts progress`, `park` | `tried` is optional in `park`; make it required in unattended runs |
| 10 | Final report: done, evidence per criterion, assumptions, unresolved; say "not done" | A `done` CLI that prints the report table from `criteria.json` + verify record + journal and exits non-zero unless all hold; the `/goal` condition requires its output | `work` step 7 (prose report) | Report is model-written. Generate it from state so it cannot claim more than the record shows |

## 3. Claude Code primitives

### `/goal`
- Built-in wrapper around a session-scoped prompt-based Stop hook. Each turn end, the condition and the conversation go to the small fast model, which returns **Not yet met** (keep working, the reason guides the next turn), **Met** (cleared) or **Impossible** (cleared as failed). [goal]
- The evaluator "doesn't run commands or read files independently, so write the condition as something Claude's own output can demonstrate." [goal]
- A good condition has one measurable end state, a stated check ("`npm test` exits 0") and constraints ("no other test file is modified"). It can be bounded with "or stop after 20 turns". Maximum 4,000 chars. One goal per session; it is restored on every resume route. [goal]
- Works in `-p`, the desktop app and Remote Control. A goal does not change the permission mode: "To let goal turns run unattended, run `/goal` in auto mode." [goal]
- Background work defers evaluation. Check-ins come at 30 min, then the interval doubles up to 4x; at most 3 idle check-ins per goal; `CLAUDE_CODE_GOAL_CHECKIN_MINUTES=0` turns retries and check-ins off. [goal]
- An unrecoverable turn error clears the goal ("Goal cleared after an unrecoverable error"). [goal]
- Evaluator model: the small fast model; `ANTHROPIC_DEFAULT_HAIKU_MODEL` changes it everywhere. [goal]
- Plugin integration: docs describe only the user typing `/goal`. Nothing documents a skill or hook setting a goal. **UNVERIFIED** whether a skill body can run `/goal`; h7 skills are user-only anyway. Design implication: h7 prints the condition and the user pastes it, or h7 ships its own prompt or command Stop hook in skill frontmatter (the same mechanism `/goal` uses).

### Stop, SubagentStop, TaskCompleted
- Stop and SubagentStop: `decision: "block"` + `reason`, or exit 2, keeps Claude going. `additionalContext` continues as "Stop hook feedback" without an error label. Input includes `stop_hook_active`, `last_assistant_message`, `background_tasks`, `session_crons`. [hooks]
- 8-consecutive-continuation cap; the count resets each time Claude calls a tool; `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` raises it. [hooks]
- TaskCompleted fires when a task is marked completed via TaskUpdate (or a teammate ends with tasks in progress); exit 2 or `decision: "block"` keeps the task open. No matchers. [hooks]
- Subagent-frontmatter `Stop` becomes `SubagentStop`. Skill-frontmatter hooks stay registered until exit, `/clear` or `/resume`; `once` removes them sooner. [hooks]

### Hook types
- `type: "prompt"`: one LLM call, response `{ok, reason, impossible}`, optional `model` (default: the background model), `timeout` 30 s, `continueOnBlock`. `impossible` on Stop lets the turn end. [hooks]
- `type: "agent"`: **experimental**; a subagent with Read, Grep, Glob runs up to 50 turns and returns `{ok}`; "for production workflows, prefer command hooks". [hooks]
- Async hooks deliver `additionalContext` on the next turn and are killed at `-p` teardown. [hooks]
- Design implication: keep h7 gates as `command` hooks (deterministic, testable). An `agent` hook could add an independent "is criterion X really shown" check, but it is experimental and non-deterministic.

### Permissions, auto mode, sandbox
- Modes: default, acceptEdits, plan, auto ("everything, with background safety checks"), dontAsk (anything that would prompt is denied: "locked-down CI"), bypassPermissions ("isolated containers and VMs only"). [pm]
- Auto mode blocks by default: `curl | bash`, sending sensitive data out, production deploys and migrations, mass cloud deletion, IAM or repo permission grants, shared infra changes, irreversibly destroying files that existed before the session, force push, committing changes that leak secrets or widen a deploy, `git clean -fd` and `stash drop`, amending commits not made this session, `terraform destroy`, and secret-manager, DNS or TLS writes. [pm]
- Auto-mode rules are configurable (`environment`, `allow`, `soft_deny`, `hard_deny`; trusted repos, buckets and domains); available on all providers. [amc]
- PreToolUse hooks run before the permission prompt; deny and ask **rules** apply whatever a hook returns (deny-first precedence, managed deny included). [perms]
- MCP tools match as `mcp__<server>__<tool>`; `mcp__srv__.*` matches a whole server ("the `.*` is required"). [hooks]
- Whether PreToolUse hooks fire in bypassPermissions mode is not stated on the pages read: **UNVERIFIED** (h7's `askmode` already assumes they do and reads the mode from hook input).
- Sandbox: filesystem (`allowWrite`, `denyWrite`, `denyRead`) and network (`allowedDomains`, `deniedDomains`, `strictAllowlist`); `allowUnsandboxedCommands: false` removes the escape hatch; "The sandbox doesn't run on native Windows"; WSL2 works, WSL1 doesn't. [sbx]

### Subagents and models
- Model precedence: per-call `model` alias > the definition's `model` (alias, full ID or `inherit`) > `CLAUDE_CODE_SUBAGENT_MODEL` > parent model. `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` ignores the other two. [agents]
- Background subagents have a smaller tool set, surface every permission prompt in the main session, and report through a completion notification. [agents]
- Plugin agents ignore `hooks`, `mcpServers` and `permissionMode` (earlier note §4).

### `/loop`
- Interval or self-paced re-runs of a prompt; fixed-interval loops expire after 30 days; Esc stops a self-paced loop. [loop] `/goal` is the condition-based sibling; `/loop` suits CI polling (`ci-watch.ts`), not completion. [goal]

## 4. Token optimization

| Technique | Source | Applies to h7 |
|---|---|---|
| Progressive disclosure: only name and description load at startup, the body on trigger, references on demand | [sblog], [sbp] | h7 skills are user-only, so their descriptions are not in context at all [skills] (earlier note). The cost is the bodies the driver Reads: about 528 lines per full run. Split each phase into a short checklist SKILL.md plus `references/` files read only when needed |
| Keep the SKILL.md body under 500 lines; split beyond that | [sbp] | All under 150; the lever is reading fewer of them, not trimming |
| Scripts run without loading their code; "only the script's output consumes tokens" | [sbp] | Make every helper print one compact JSON or one table row (most already do); add `--brief` defaults; never paste raw test logs, record a hash plus a tail excerpt |
| Subagents explore with tens of thousands of tokens and return 1,000-2,000 token summaries | [ctx] | Run verify and review as subagents that return `{layer, status, evidence_ref}`; the main context keeps only those. Review lenses already do this |
| Just-in-time context: keep identifiers (paths, queries) and load on demand | [ctx] | The journal and `criteria.json` hold pointers; the report renders from files, not from memory |
| `additionalContext` is injected once before the next call; over 10,000 chars it spills to a file with a 2,000-char preview; write facts, not imperatives | [hooks] | Keep the gate `reason` to one line plus a command to run; never inline failing output |
| Cache: adding or removing tools (MCP connect, deny rules) mid-session invalidates it; TTL 5 min (1 h optional at higher write cost); `/compact` after an idle gap reprocesses uncached | [cache] | Set deny rules and MCP config **before** `/goal` starts; avoid toggling tools mid-run; long background waits past the TTL cost a cold turn |
| Cheaper models for simple subagent work (`model: haiku`); a model switch also moves inheriting subagents | [costs] | `models.json` roles: cheap worker for scope, lint and parsing; Opus only for research questions and the independent reviewer |
| The skill listing budget is 1% of the context window; descriptions are dropped when it overflows | [skills] | Not an issue for user-only h7 skills; relevant if a model-invocable helper is added |

## 5. Proposed design (opinion)

1. `/h7:goal <task>`: a thin driver (target under 80 lines). Steps: workspace show, `run-journal.ts start --unattended`, write `.h7/runs/<id>/criteria.json` (from the request + `verification.md`; every criterion has a `check` of kind `command`, `e2e`, `review` or `manual-park`), print the `/goal` condition, then hand over to the phase subagents.
2. Goal condition (generated, under 4,000 chars): "`node <root>/scripts/run-journal.ts done --run <id>` was run after the last code change and its output shows `DONE` with exit 0, or it shows `STOP` (stagnation or all remaining work parked); no file under the test globs was modified except as `done` reports allowed." The evaluator only has to read one printed line.
3. `run-journal.ts done`: deterministic. Checks that every criterion has evidence bound to the current HEAD and tree, the verify record is complete and fresh, `test-integrity.ts` is clean, there are zero unresolved proven findings, every assumption is listed, and the parked items are listed. Prints the final report table. Exit 0 DONE, 1 NOT DONE (with the next action), 3 STOP.
4. The Stop gate calls the same `done` logic (one source of truth), drops the `stop_hook_active` early allow, and keeps its own cap below 8.
5. Governance settings template from `/h7:setup`: `permissions.deny` for messaging, payment and production MCP tools found on the machine; auto-mode `soft_deny` text mirroring clause 8; sandbox block for Linux/WSL only.
6. Token budget: phases run as subagents (`verify-runner`, existing `review-*`, `h7-research` on Opus) and return compact JSON; the main thread never reads phase SKILL.md bodies in full, only a 20-line checklist plus the subagent result.

## 6. Open questions for the user

1. Paste `/goal` by hand (h7 prints it), or should h7 run its own Stop hook and skip `/goal`? The latter is deterministic and needs no small-model judgement, but gives up `/goal`'s status UI and resume.
2. Which machines run goal runs: native Windows (no sandbox, guard and deny rules only) or WSL2/Linux (sandbox network allowlist possible)?
3. Should test integrity allow intentional test edits (renames, refactors) through a journaled `assumption`, or only through a user `decision` (stricter, but it parks the run)?
4. Is auto mode acceptable as the permission mode for goal runs, with the h7 guard in `deny` ask-mode on top? Or is dontAsk with an explicit allow list preferred?
5. Research subagent on Opus: always background (cheaper on main context, but prompts surface in the main session), or foreground when the answer blocks the next step?
6. Should `criteria.json` be shown and frozen before implementation (any later change needs a journaled reason), or can the agent refine criteria mid-run?

## Cross-agent portability (verified 2026-11-30)

Primary sources only, fetched 2026-11-30. FALSE means a vendor doc contradicts the claim; UNVERIFIED means no primary statement was found.

| Agent | AGENTS.md | Skills dir (project) | In-repo hooks | Source |
|---|---|---|---|---|
| OpenAI Codex CLI | Native. Walks from the git root down to the cwd, at most one file per directory (`AGENTS.override.md` > `AGENTS.md` > fallback names), concatenated root first so closer files win; 32 KiB cap (`project_doc_max_bytes`); global `~/.codex/AGENTS.md` first | `.agents/skills` in every directory from the cwd up to the repo root (no `.codex/skills` listed) | Yes: `.codex/hooks.json` or `[hooks]` in `.codex/config.toml`, trusted projects only; `PreToolUse`, `PermissionRequest`, `Stop` (`decision:"block"` = continue with `reason` as the next prompt) | [agents-md](https://developers.openai.com/codex/guides/agents-md), [skills](https://developers.openai.com/codex/skills), [hooks](https://developers.openai.com/codex/hooks) |
| Cursor | Native, nested; parent and child files combined, more specific wins | `.agents/skills`, `.cursor/skills`, also `.claude/skills` and `.codex/skills` for compatibility; nested dirs scoped to their subtree | Yes: `.cursor/hooks.json` (trusted workspace; cloud agents load it too); `preToolUse` (allow/deny; `ask` not enforced yet), `beforeShellExecution`, `stop` (`loop_limit`) | [rules](https://cursor.com/docs/context/rules), [skills](https://cursor.com/docs/context/skills), [hooks](https://cursor.com/docs/agent/hooks) |
| GitHub Copilot (cloud agent + CLI) | Native: any number of `AGENTS.md`, nearest in the tree wins | `.github/skills`, `.claude/skills`, `.agents/skills` | Yes: `.github/hooks/*.json` (cloud agent: must be on the default branch, the only config it reads, bash/`command` only, `ask` treated as deny). CLI also reads `.github/copilot/settings.json` and `.claude/settings.json` hooks. `preToolUse`, `agentStop` (`block` forces another turn) | [instructions](https://docs.github.com/en/copilot/how-tos/configure-custom-instructions/add-repository-instructions), [skills](https://docs.github.com/en/copilot/concepts/agents/about-agent-skills), [hooks ref](https://docs.github.com/en/copilot/reference/hooks-configuration) |
| Gemini CLI | FALSE as native: default is `GEMINI.md`; AGENTS.md only via `context.fileName` in `.gemini/settings.json`. Hierarchical (global, workspace + parents, just-in-time per accessed dir), all concatenated. Replaced by Antigravity CLI for unpaid and Google One tiers since 2026-06-18 | `.gemini/skills` or `.agents/skills` (alias wins within a tier) | Yes: `hooks` in `.gemini/settings.json`; `BeforeTool` (block/rewrite), `AfterAgent` (retry/halt); project hooks fingerprinted, a changed command warns before running | [gemini-md](https://geminicli.com/docs/cli/gemini-md/), [config](https://geminicli.com/docs/reference/configuration/), [skills](https://geminicli.com/docs/cli/skills/), [hooks](https://geminicli.com/docs/hooks/) |
| Claude Code | Native since v2.1.277, but only when no `CLAUDE.md`, `.claude/CLAUDE.md` or `CLAUDE.local.md` exists in the cwd or above; otherwise only via `@AGENTS.md` import or the `claude-md-and-agents-md` Project instructions setting. A personal `CLAUDE.local.md` silently suppresses AGENTS.md | `.claude/skills` (cwd up to repo root, nested dirs load on demand); `.agents/skills` not listed | Yes: `hooks` in `.claude/settings.json` (after workspace trust); `PreToolUse`, `Stop` (`block`, 8-continuation cap) | [memory](https://code.claude.com/docs/en/memory), [skills](https://code.claude.com/docs/en/skills), [hooks](https://code.claude.com/docs/en/hooks) |
| Windsurf (docs now "Devin Local") | Native: `AGENTS.md`, `AGENTS.local.md`, `AGENT.md` at workspace root and every dir down to the working dir | `.devin/skills` (other dirs UNVERIFIED) | Yes: `.devin/hooks.v1.json`, `PreToolUse` can block; not loaded in Restricted Mode | [agents-md](https://docs.windsurf.com/windsurf/cascade/agents-md) (redirects to Devin Local customizations) |
| Aider | FALSE as native: only files passed via `--read` or `read:` in `.aider.conf.yml` (agents.md lists Aider by linking this page) | UNVERIFIED (none documented) | UNVERIFIED (none documented) | [conventions](https://aider.chat/docs/usage/conventions.html) |

Claim checks:

1. AGENTS.md native: TRUE for Codex, Cursor, Copilot, Windsurf; Claude Code conditional (see row). FALSE for Gemini CLI and Aider (config needed). Spec rule: nearest file wins, explicit user prompt overrides everything ([agents.md FAQ](https://agents.md/)). Codex and Gemini concatenate (later is stronger); Cursor combines; Copilot "nearest takes precedence".
2. Agent Skills: spec frontmatter is exactly `name` (max 64, lowercase-hyphen, matches dir), `description` (max 1024), `license`, `compatibility` (max 500), `metadata` (string map), `allowed-tools` (experimental) ([spec](https://agentskills.io/specification)). Claude Code says only these six are portable ([skills](https://code.claude.com/docs/en/skills)). Cursor honors `disable-model-invocation`; Codex uses `agents/openai.yaml` `allow_implicit_invocation: false` instead. Shared project dir: `.agents/skills` (Codex, Cursor, Copilot, Gemini), not Claude Code; `.claude/skills` is read by Claude Code, Cursor and Copilot.
3. Hooks: Codex, Cursor, Copilot, Gemini, Claude Code and Windsurf all support in-repo pre-tool and stop-style hooks; event names, file paths and JSON shapes differ per vendor; most gate on workspace trust.
4. Claude Code marketplace: partly FALSE. Committed `extraKnownMarketplaces` registers the marketplace only after the teammate accepts the trust dialog (silently ignored otherwise; `-p` only if trust was already accepted). Repo `enabledPlugins` does not install anything: each teammate runs `claude plugin install <name>@<marketplace> --scope project`; until then `/plugin` Errors shows "isn't installed here". No install prompt is documented. Exception: a local `directory` or `file` marketplace with a relative-path plugin source needs no install ([org](https://code.claude.com/docs/en/plugins/org), [loading](https://code.claude.com/docs/en/plugins/loading), [settings](https://code.claude.com/docs/en/settings)).
5. Definition of done: no normative convention. AGENTS.md has no required fields or sections ("just standard Markdown. Use any headings you like"); the FAQ only says agents "will attempt to execute relevant programmatic checks and fix failures before finishing" when test commands are listed ([agents.md](https://agents.md/)). Enforcement comes only from hooks (Stop, agentStop, AfterAgent) or CI.

Implications for "governance in AGENTS.md + native configs + CI + git hooks, personal Claude Code plugin adds autonomy":

- Keep `CLAUDE.md` with `@AGENTS.md`. Without the import, any contributor's `CLAUDE.local.md` silently drops AGENTS.md in Claude Code.
- Hard gates cannot live in AGENTS.md (advisory text, no DoD schema). Define "done" as commands that CI and git hooks enforce; AGENTS.md only names them.
- A cross-agent guard is one Node script wired from N files (`.claude/settings.json`, `.codex/hooks.json`, `.cursor/hooks.json`, `.github/hooks/*.json`, `.gemini/settings.json`); Copilot CLI already reads `.claude/settings.json` hooks. All need a trusted workspace, and `ask` differs (Cursor ignores it, Copilot cloud treats it as deny), so fail-to-ask must degrade to deny there.
- Portable skills: only the six spec fields, shared skills in `.agents/skills`, mirrored to `.claude/skills` for Claude Code; invocation control stays per vendor (`disable-model-invocation` vs `openai.yaml`).
- Repo-committed `enabledPlugins` is not an auto-install, so the personal h7 plugin stays opt-in per machine. Fits "autonomy on top", but nothing in the repo may depend on it being present.
- Git hooks and CI are the only layer every agent hits (including Aider and untrusted-folder runs): treat them as the floor, agent hooks as early feedback.

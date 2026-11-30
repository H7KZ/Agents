# h7 guide

How to get the most out of h7. Reference for every command, how they fit together, and the workflows that work best.

## The idea in one minute

You do not read every diff. You invest in the agent's environment so a bad change cannot slip through:

1. **Guard** (always on) stops accidents: force pushes, hook skipping, secrets, deletes outside the repo.
2. **Setup** (once per repo) teaches h7 how this repo is checked: commands, surfaces, how to run it.
3. **Work** (per task) runs a loop: plan with you, implement test-first, **verify**, **review**, repeat until the done predicate holds, then **ship**.
4. **Retro / improve** (weekly) turns every correction you made into a permanent check.

Everything is user-invoked (`/h7:<name>`). Nothing auto-triggers, so you always know what is running.

## Workflow at a glance

```mermaid
flowchart TD
    subgraph once[Once per machine]
        D["/h7:doctor<br/>check Node, git, gh, claude, ~/.h7"]
    end
    subgraph repo[Once per repo]
        S["/h7:setup<br/>interview the repo, commit agent state"]
    end
    D --> S
    S --> W

    subgraph task[Per task: /h7:goal drives this]
        W["/h7:goal"] --> C["frozen criteria + proofs<br/>one confirm if risky"]
        C --> I["implement<br/>failing test first, small commits"]
        I --> V["/h7:verify<br/>diff coverage, mutation, edge cases, e2e"]
        V -->|failing layer| I
        V -->|all layers pass| RV["/h7:review<br/>fresh-context lenses, proven findings only"]
        RV -->|proven findings| I
        RV -->|clean| SH["/h7:ship<br/>PR body, CI watcher"]
        SH -->|CI failure| I
        SH -->|READY| DONE([You review and merge])
    end

    DONE --> RT["/h7:retro<br/>corrections become checks"]
    RT --> IM["/h7:improve<br/>queue changes to h7 itself"]
    RT -.->|new checks land in repo| S
```

The loop stops itself after **5 non-improving rounds** and reports instead of grinding. The done predicate is never relaxed to make it pass.

## What each command does

| Command | Use it when | You get | Writes |
|---|---|---|---|
| `/h7:doctor` | New machine, or h7 behaves oddly | Read-only report with a suggested fix per failure | nothing |
| `/h7:setup` | First time in a repo, or the repo's tooling changed | `docs/agents/verification.md`, an h7 block in `AGENTS.md`, `CLAUDE.md` importing `AGENTS.md`, proven `verify-<surface>` skills with feature maps | repo files (committed) |
| `/h7:verify` | Any time you want the testing bar run on your change | Per-layer pass/fail with evidence; diff coverage 100% line+branch with no global drop, mutation at least 80% on changed files, edge-case matrix, property tests, e2e through the repo's verify skill, failing-first regression test per bug. Asks before installing missing tools | `.h7/verify.json` (git-excluded) |
| `/h7:review` | Before ship, or as a second opinion on any branch | Seven fresh-context reviewers (spec, standards, adversarial, security, performance, test-quality, architecture). Lenses are picked by change type and skipped ones are logged. Only findings with a reproducing command and output survive. Commands outside a read-only allowlist ask you first | `.h7/review/` (git-excluded) |
| `/h7:ship` | Change is verified and reviewed | Small Conventional Commits that each pass the repo check, a PR (or push, per the repo's ship mode) with Why / What / Scope / Blast radius / Verification / Review / Decisions, and a CI watcher verdict READY / WAITING / BLOCKED. Flaky job: one rerun. Real failure: log excerpt for a fix loop. Never merges unless the repo opts in | git, PR |
| `/h7:goal` | A task you want done end to end, unattended | Frozen done criteria, each with a proof h7 runs itself (full suite, test integrity, e2e of touched flows built in), no questions after begin (needs are parked), the loop above, ship by risk class, a computed DONE / NOT DONE report | `.h7/goal/` and `.h7/runs/<id>/journal.jsonl` (git-excluded); config in `~/.h7/repos/` |
| `/h7:retro` | After a run, or weekly | Your corrections turned into proposed rows (rule + enforcer). You approve row by row; approved rows are written to the rule table | `AGENTS.md` table rows you approved |
| `/h7:improve` | You have an idea for h7 itself | A queue of proposals in `~/.h7/proposals`; you accept or reject; accepted ones become branches only when you ask | `~/.h7/proposals/` |
| `/h7:formal-create` | A stateful component tests rarely reach (concurrency, ordering, sync) | A TLA+ model with checker commands and a statechart; installs tools only after asking | `docs/formal/<name>/` |
| `/h7:formal-maintain` | Code changed under a modelled component | Drift report per model; reruns checks after you approve the command | model `sync` stamp |

## Where state lives

| Path | What | Committed |
|---|---|---|
| `AGENTS.md` (h7 block) | Rules and the rule-to-enforcer table; `CLAUDE.md` just imports it | yes |
| `docs/agents/verification.md` | How to check this repo, ship mode, auto-merge opt-in | yes |
| `.claude/skills/verify-*` | Repo-specific e2e skills with feature maps | yes |
| `docs/formal/` | Formal models | yes |
| `.h7/` | Run journals, verify and review state, CI watcher state | no (added to `.git/info/exclude`) |
| `~/.h7/` | Guard log, guard ask-mode config, models.json, proposals, `workspaces.json` (hashes of workspace markers you trusted) | no (per machine, owner-only) |
| `<workspace>/.h7-workspace.json` | Workspace mode: where state lives for team repos (see below) | no (your folder, not the repos) |

### Workspace mode

For a folder of team repos where h7 is only your workflow, put `.h7-workspace.json` (version, stateDir, repos with base, verification, prTemplate, ship, autoMerge, memory names, optional scratch) in a folder above them, inside your home. With it, `.h7/` state lives in `<ws>/.h7/<repo>/`, `/h7:setup` writes `verification-<repo>.md`, `verify-<repo>` and the AGENTS block under the workspace only (no branch, no commits in the repo), `/h7:ship` reads settings from the workspace and fills the PR body by your template headings, and `/h7:retro` edits the workspace `AGENTS.md`. Base branch: the marker, else `origin/HEAD`, else main, master, develop. Glossary: `CONTEXT.md`, or `GLOSSARY.md` when that exists. Run `node <plugin>/scripts/workspace.ts show` to see what resolved and `status` for trust.

A marker is guard policy: scratch (deletes inside it count as inside the repo), push and auto-merge are honoured only after you run `workspace.ts trust` in a terminal (run it yourself in your own terminal: it shows the file and a random code only on the terminal device itself and needs that code typed back; the hash goes to `workspaces.json` under your `~/.h7`; the guard blocks agents from running it). On POSIX the file must be yours and not group or world writable; it must sit strictly above the repo inside your home and outside any git work tree. Agents cannot edit the marker (the guard blocks it); a changed marker is untrusted again. On Windows the owner cannot be verified, so the typed-yes hash is the only anchor there.

## Best workflows

**First day in a repo.** `/h7:doctor` once per machine, then `/h7:setup`. Read what it wrote; fix anything that is wrong. This is the highest-leverage ten minutes: every later command reads it.

**Normal feature or fix (default).** `/h7:goal <task>`. It writes the done criteria; a risky goal shows them once and asks you to confirm with `! node <plugin>/scripts/goal.ts confirm`. Then let it run. Come back to a report whose first line is DONE or NOT DONE, with evidence per criterion. Skim the report and PR body, not the diff.

**Small obvious change.** Edit yourself, then `/h7:verify`, then `/h7:ship`. Skip `/h7:goal` when there is nothing to prove beyond the repo check.

**Second opinion on any branch.** `/h7:review` alone. Good for colleagues' PRs or your own manual work.

**Babysit a PR.** `/h7:ship` ends by running the CI watcher. To check an open PR yourself, run `node ${CLAUDE_PLUGIN_ROOT}/scripts/ci-watch.ts` (or the plugin's path) in the repo: it reruns one flake per head commit, flags a stale base, and returns the failing log excerpt when a failure is real.

**Weekly (10 minutes).** `/h7:retro` on the week's runs. Approve only rows that name a real enforcer (a test, lint rule or hook). Then `/h7:improve` for anything that belongs in h7 itself. Over time your corrections turn into checks and you correct less.

**Hard-to-test stateful code.** `/h7:formal-create` once for that component, `/h7:formal-maintain` when it changes. Opt-in; do not model everything.

## Tips that matter

- **Keep `AGENTS.md` short** (h7's own is under 150 lines). Prose the agent must remember is weaker than a check it cannot skip.
- **Prefer a different reviewer model than the author.** Put it in `~/.h7/models.json`; `/h7:review` refuses a same-family reviewer. Optional: codex or gemini CLI if installed (asked first).
- **Let it stop.** After 5 non-improving rounds, 3 failed hypotheses on one criterion, or the budget (4 h, 15 rounds by default), `/h7:goal` reports NOT DONE instead of looping. Read the report; usually a decision is missing.
- **Trust evidence, not summaries.** The journal and `.h7/verify.json` hold the commands and outputs.
- **One task per `/h7:goal` run.** Big goals: split first, each part gets its own verify and ship.

## Safety guard cheat sheet

| Situation | Result |
|---|---|
| Force push to protected branch, delete it, `--no-verify` / `HUSKY=0`, `core.hooksPath` outside the repo | blocked |
| `git reset --hard`, `checkout -- .`, `restore`, `clean` on a dirty tree | snapshot then allow; recover with `git restore --source=refs/h7/backup/<stamp> --worktree -- .` (last 20 kept; `clean -x` and failed snapshots stay blocked) |
| Anything that would prompt, in an unattended run (`/h7:goal` after begin, `--unattended` or `H7_UNATTENDED=1`) | denied at once, parked in the journal (`run-journal.ts park`), reported at the end; never weaker than your ask mode |
| Commit with high-confidence secrets (`.env`, `id_rsa`, `*.key`, `.pem` with a private key) | blocked |
| Recursive delete outside the repo, `rm -rf .git` | blocked |
| Protected push, deploy or publish, history rewrite, unresolved targets, shell fed from a pipe, `xargs`, git aliases | asks |
| Anything inside the OS temp dir (and, with a trusted workspace marker, strictly inside its `scratch` dir) | allowed |
| `wsl.exe [-d d] --exec <program> <args>` (`bash -lc` too) | scanned like the same command run directly; `--`, a bare command or an unknown option asks |
| Writing `.h7-workspace.json` | blocked (ask the user to edit it) |

Tips: run single plain commands (long `&&` chains and `node -e` ask). Ask mode is per machine (`prompt`, `allow`, `deny`) in an owner-only config under `~/.h7`; agents cannot edit it. Hard blocks never weaken. `H7_GUARD=off` is the only escape hatch; use it consciously. It is an accident floor, not a sandbox.

## Troubleshooting

| Symptom | Fix |
|---|---|
| h7 hook loads twice, or skills duplicated | `/h7:doctor` (reports dev vs marketplace mode, fails if both) |
| `/h7:verify` says tooling missing | It asks before installing; approve, or point it at your existing tool in `docs/agents/verification.md` |
| `/h7:goal` says NOT DONE | Read "Needs a human" in the report; decide, then `/h7:goal resume` |
| `/h7:ship` BLOCKED `status-query` | No PR yet, or `gh` missing / not logged in (`gh auth login`) |
| Guard asked about something harmless | Run it as one plain command, or set ask mode on this machine |
| Scope looks wrong | `node plugins/h7/scripts/verify-scope.ts --base <ref>` shows exactly what h7 thinks changed |

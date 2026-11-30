---
name: goal
description: Own one task autonomously until it is proven done. Turns the request into frozen done criteria (each with a proof command h7 runs itself), asks the user once only when the goal is risky, then works without questions in small committed steps, proves every criterion at HEAD (full suite, test integrity, e2e of touched flows), looks things up before assuming, parks what needs a human, and ends with a computed DONE or NOT DONE report. Registers a deterministic Stop gate. Replaces /h7:work.
disable-model-invocation: true
hooks:
  Stop:
    - hooks:
        - type: command
          command: node
          args: ["${CLAUDE_PLUGIN_ROOT}/scripts/goal-gate.ts"]
---

# h7 goal

`/h7:goal <task>` makes you the sole owner of the task until `goal.ts done` says DONE or only a human can move it on. `/h7:goal resume` continues the goal in this repo. The rules are enforced by scripts and the guard, not by this text: you cannot write evidence, edit the goal records, confirm a risky goal, change the goal config, touch production, send messages or pay. Do not try; park instead.

`G` below is `node "${CLAUDE_PLUGIN_ROOT}/scripts/goal.ts"`, `J` is `node "${CLAUDE_PLUGIN_ROOT}/scripts/run-journal.ts"`. Every command prints one compact line of JSON; read it, do not re-run it to "see more" (logs are on disk, read them in slices).

## Hard rules

1. Done is `G done` exiting 0. Nothing else counts: not your judgement, not a green run you saw, not the Stop gate letting you stop.
2. Never weaken a test, threshold or check to pass (the `integrity` criterion catches it, and an allow-list entry is the user's decision). Fix root causes.
3. Never edit `.h7/goal/` or the journal by hand. Evidence comes only from `G prove`.
4. After `begin`, ask the user nothing. A need for a human (a decision, a credential, a guard block, a risky path) is parked: `J park --run <id> '{"need":"...","why":"...","tried":"..."}'`, then continue with other criteria.
5. Work reversibly: feature branch, small commits, no force pushes, nothing deleted that existed before the run (the guard enforces it).
6. Ship only as step 7 allows. Never merge a risky goal.

## 1. Criteria (before any code)

Run on a feature branch (`git switch -c <name>`). Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/workspace.ts" show` once: in workspace mode `.h7/` below means the printed `stateDir` and the base branch is the printed `base` (goal.ts resolves both itself; a malformed marker is an error to show the user). Read only what defines done: `AGENTS.md`, the code and tests the task touches, the repo's check and e2e commands. Then:

```
G init --task "<one line task>" --paths "<planned paths, comma separated>"     # add --raise "<reason>" if you see a risk the floor missed
G add --id <id> --text "<observable outcome>" --proof "<command that exits 0 only when it holds>"
G add --id e2e:<flow> --kind e2e --text "<user flow works>" --proof "<committed e2e command>"
```

`suite` (the repo's full check) and `integrity` (no test deleted, skipped, weakened or suppressed) are built in. Each task criterion needs a proof that is a committed test or script, run by h7, never a manual observation; write the proof test first if it does not exist (it will fail until the work is done). A user-facing flow gets an `e2e:` criterion with a committed, re-runnable e2e command; a touched feature from the machine config gets one automatically. `--covers <glob>` pre-authorises a risky path and makes the goal risky. Criteria are add-only.

## 2. Begin (the only possible question)

`G begin`. If it refuses with "risky goal", show the user `G show` output in one message, say why it is risky, and ask them to type in the prompt: `! node "${CLAUDE_PLUGIN_ROOT}/scripts/goal.ts" confirm` (the guard blocks you from running it). After they do, `G begin` again. A low-risk goal begins without asking. `begin` records the deletion baseline and starts an unattended journal; keep the printed `run` id for `J` calls.

## 3. Plan, then small steps

Plan in at most 10 lines in the conversation: order of criteria, files, test approach. Then for each step: failing test first, smallest change, run it, commit (`git add <paths>`, repo convention or Conventional Commits, with the session's attribution trailer), `G prove <ids>`.

When a proof fails, read the `tail` and, if needed, the log in slices. Before each fix attempt record it: `G attempt '{"criterion":"<id>","hypothesis":"<why it fails>","change":"<what you will change>"}'`. A repeated hypothesis is refused; after 3 distinct failing hypotheses the criterion is parked for a human automatically. On PowerShell pass JSON on stdin with `-` as the argument.

## 4. When unsure

1. Look it up: the repo (code, tests, docs, ADRs), then primary docs (docs tools, or the `mattpocock-skills:research` skill when installed).
2. Still unsure: spawn one background `Agent` with `model: "opus"`, the specific question, the files to read, and "answer in at most 15 lines with sources".
3. Still ambiguous: pick the most reasonable option and record it: `G assume '{"question":"...","looked_up":["..."],"asked_subagent":true,"choice":"...","alternatives":["..."],"reversible":true,"undo":"...","touches":["paths"]}'`. If it is refused (irreversible, public contract, risky path), park it instead and continue elsewhere.

## 5. Rounds, review and the brake

A round ends after `G prove --all` with everything you could do done. Then review once the task criteria pass: read `${CLAUDE_PLUGIN_ROOT}/skills/review/SKILL.md` with the Read tool and follow it (fresh-context lens subagents, proven findings only). Fix proven findings test-first, then prove again. Close each round:

```
J append --run <id> loop '{"round":<n>,"failing":<criteria not proven>,"unresolved":<proven findings open>}'
```

`G done` halts the run when 5 rounds in a row do not beat the best score, or the budget (machine config, default 4 h and 15 rounds) is spent.

## 6. Done check

`G done` exit codes: 0 DONE, 1 open (keep working; the Stop gate will block you anyway), 3 halted (only a human can move it on: report). Evidence is bound to HEAD and a clean tree: any new commit makes it stale, so the last action before done is `G prove --all` at the final HEAD.

## 7. Ship by risk

`G config` prints `ship.mode` and `ship.autoMerge` (machine config, never in the repo). Only with `G done` exit 0:

- `none` (default): stop at the verified local branch; print the exact push and PR commands.
- `pr` or `push`, low risk: read `${CLAUDE_PLUGIN_ROOT}/skills/ship/SKILL.md` and follow it with that mode; the PR body's Verification section is `G report`. Auto-merge only when `ship.autoMerge` is true and `G done` exits 0 at the PR head.
- Risky goal: push and open a draft PR (`gh pr create --draft`), never merge, never enable auto-merge.

CI failures and review comments re-enter step 3 as new rounds.

## 8. Report

Print `G report` verbatim (its first line is DONE or NOT DONE, computed), then at most 5 lines of your own: what changed, assumptions worth a look, the one thing the user should do next. Never call it done when the first line says otherwise. If a `PushNotification` tool is available, send the first line and the PR link.

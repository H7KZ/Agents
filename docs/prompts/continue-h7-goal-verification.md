# Continue: verify branch feat/h7-goal

Paste the prompt below into Claude Code in this repo, on branch `feat/h7-goal`.

```
/goal Verify and finish branch feat/h7-goal (ADR 0016 /h7:goal + ADR 0017). Do not push or merge. Done criteria:

1. `npm ci` then `npm run check` exits 0 at HEAD.
2. `npm run test:coverage` exits 0 with 100% line, branch and function coverage.
3. `npm run mutation` (Stryker, break 80) exits 0. Survivors in the new files (goal-core.ts, goal.ts, goal-gate.ts,
   integrity.ts, rules-mcp.ts, rules-baseline.ts, rules-prod.ts, guard-core.ts goal rules) get killing tests, never
   threshold changes or skipped tests.
4. `claude plugin validate ./plugins/h7` and `claude plugin validate .` pass (only the intended "no version" warning).
5. The last commit "fix(guard): .h7 followed by a variable" was committed WITHOUT running the suite: confirm its new
   test in test/plugin/goal-guard.test.ts ('.h7$X and .h7${X} count as wildcards') passes; fix root cause if not.
6. End-to-end in a throwaway git repo outside this repo (temp dir, H7_HOME set to a temp dir):
   goal.ts init -> add (a guard-refused proof is refused) -> begin -> goal-gate blocks -> commit work -> prove --all
   -> done exits 0 -> gate allows -> report starts with DONE. (test/plugin/goal.e2e.ts does this; also run it by hand once.)
7. Run `node plugins/h7/scripts/integrity.ts --base main --json` on this branch. Expected findings:
   assertions-reduced and expectation-edited in test/plugin/verify-gate.test.ts (the stop_hook_active test was
   intentionally rewritten in fdc6d2a). Report them; do not allow-list them yourself.

8. Security review finding to fix (plugins/h7/scripts/rules-baseline.ts, removedPaths): for mv/move-item the
   destination is assumed to be the last operand, so `mv -t dest notes.txt`, `mv --target-directory=dest notes.txt`
   and `Move-Item notes.txt -Destination x` misread which file is moved. Parse -t/--target-directory (joined or
   separate) and PowerShell -Destination as the destination, honor `--`, treat every other operand as moved, and fail
   closed (askOrBlockUnattended) when the options cannot be parsed. Add those three commands as failing tests first.

Each fix: failing test first, Conventional Commit ending with the session's attribution trailer, `npm run check` green.
Report each criterion with the command and its exit code, and say "not done" if any criterion fails.
```

## Known open items (not part of the criteria above)

- ADR 0017 is only partly implemented: verify, ship, review and retro still read `docs/agents/verification.md` and
  `.claude/skills/verify-<app>/`; the integrity check is not yet vendored as a repo script for target-repo CI.
- The deletion baseline rule reads `.h7/goal/baseline.json` from disk in repo mode only (not in workspace mode).
- Reading production (`kubectl describe ... --context prod`) now asks, and is blocked in goal runs. That's a deliberate change.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->

# Review subagents (report only)

Two read-only subagents live in `.claude/agents/`: `security-auditor` and `bug-hunter`. They report; they never change
code.

- **On demand:** run them when asked ("run the security auditor", "look for bugs in <area>", "full security audit").
- **Before every PR:** before opening a PR (or marking a draft ready), run both in parallel in diff mode on the branch's
  changes against `origin/main`. Show the user both reports and wait. The user decides what gets fixed; open the PR
  only after that.
- **Their Bash runs in an OS sandbox** (`.claude/tools/review-sandbox.mjs`, macOS Seatbelt, deny-by-default, as the
  separate user `_owreview`): a review copy of one commit, no network but localhost, writes only to its build output.
  Their only other tool is Read, and only for their own saved tool outputs (Grep and Glob are refused): they read
  everything through Bash. Once per Mac, the user runs `sudo .claude/tools/review-user-setup.sh` (the user, its home with its pnpm store, and one
  sudoers rule; `--remove` undoes it). The main session, around each run:
  1. Keeps the main checkout on `main` unless the branch under review changes the guard, the sandbox or the agents
     (they run under the checked-out ones; `prepare` warns). Closes any tunnel to production and opens none until
     the `remove` in step 4 (localhost is reachable from the sandbox, and a tunnel would put production's database
     logins in its reach; `ow` has a random password since 2026-12-10, PR #39). Until then it also starts no local service, or a client of one that isn't running (the
     sandbox can listen on a free localhost port and pose as it).
  2. `git fetch origin`, then `node .claude/tools/review-sandbox.mjs prepare <branch>` (add `--fetch` the first time
     and when the install says packages are missing). Without a prepared copy the agents' Bash is blocked.
  3. Runs what needs the network itself and puts the output in the prompt: `corepack pnpm audit --prod` for the
     security auditor, `gh` reads if asked.
  4. As soon as both reports are in: `node .claude/tools/review-sandbox.mjs remove` (it stops every `_owreview`
     process, deletes its shared memory and keeps the reviewed commit for `verify`). Before opening the PR:
     `node .claude/tools/review-sandbox.mjs verify <branch>` (the branch is still the reviewed commit and the checkout
     is clean; after fixes, prepare and review again). Never run the copy's code or git outside the sandbox.

# Cloud security checker (report only)

A third read-only subagent, `cloud-security-checker`, checks the Google Cloud project `optiply-workflows`
(production) against the baseline in `docs/runbooks/cloud-security.md`: Security Command Center findings, firewall,
IAM, keys, secrets, buckets, the audit log and the €5 a month cap. Three layers keep it read-only (as in the runbook):
(1) it reads as the service account `ow-cloud-checker` (custom role `owCloudChecker`: no writes, no secret values, no
bucket objects, no application logs); (2) its only command is a fixed, reviewed script
(`.claude/tools/cloud-collect.mjs`, run as `/usr/local/bin/node <absolute path>`, sha256 pinned in the guard) that
runs every check as that account and writes the results to `~/.cache/ow-cloud-check/`, and its guard
(`.claude/hooks/cloud-agent-guard.mjs`) allows exactly that command and reads only the results, `docs/`, `deploy/`,
`.claude/agents/` and `AGENTS.md`; (3) the guard fails closed (`onFailure: block`). Changing the script means pinning
its new hash in the guard in the same PR (a test fails until then). The project holds sensitive
information: the user wants a high level of security at all times. Never widen the account's role or the guard without
the user's word.

- **On demand:** run it when asked ("run the cloud security checker", "check the cloud alerts"). It needs a
  sign-in in the browser at each run (the user's, `iam` scope only, revoked after; not the user's gcloud), so the user
  must be at the Mac.
- **Fixes:** show the user the report and wait. Only after the user's yes, the main session runs each approved fix,
  one at a time: save the current state first (`describe … --format=yaml` to the scratchpad), make the change, check
  the site (health 200), then update the baseline page. Never a fix that takes the project over €5 a month.

# PRs or a direct push to `main`

`main` isn't protected on GitHub, but everything that changes what runs goes through a PR. Agreed with the user,
2026-11-20.

- **A PR** (with the review agents above first) for code, config, tests, CI and deploy files (`.github/`, `deploy/`,
  `Dockerfile`), the agents and their guard (`.claude/`), and dependencies. Why: the weekday 18:00 deploy takes the
  newest commit on `main` that passed CI, so a direct push would reach production that evening unreviewed; a PR shows
  CI's result before `main` has the change.
- **Commit and push straight to `main`** for changes only to `docs/` or other `.md` files (the handoff, runbooks,
  `AGENTS.md`), with a detailed commit message. CI skips them, so they're never deployed. A change that mixes docs
  with anything else goes through a PR.
- Don't push a docs-only commit while a deploy by hand is about to start or running: "Run workflow" builds `main`'s
  head, and a deploy tagged with a commit CI never ran on makes the next 18:00 run rebuild the latest green commit
  once (harmless, but a wasted build). Push it after the deploy.

# Setup prompt

Paste this into a fresh agent session inside a project you want orchestrated.
It runs the skills in dependency order and stops at the first thing only you can
decide.

```
/goal Stand up an army-of-agents fleet against this project and leave it running with at least one agent doing real work. NEVER git commit or push; leave changes in the working tree for me.

ORDER — each step depends on the one before it:

1. army-run, only as far as a running app: a checkout, built, and `./scripts/aoa up` for this project. An empty fleet is fine. Tell me that agents will run as my user with every tool call approved, and wait for my yes before any agent is active. Read `./scripts/aoa doctor` before anything else: a turn that cannot start usually fails one of its checks.

2. army-workload-adapter. Read this project. Import any existing agent roster, per-agent charters and human-facing files (an outbox, a standing backlog, a decisions log). If there is none, say so rather than inventing agents. Change nothing inside the project in this step.

3. STOP and ask me one question before any write path opens: how should an answer I type in the workspace be attributed? If this project has an owner channel whose authenticity comes from git authorship, you may not borrow it. Offer the three options (peer channel and never write it; write but mark unverified; a new mechanism of equal strength) and wait for my answer.

4. army-agent-contract. Write a contract for each agent that has none: reads, writes, owns, produces, done_when, then import it. Write allowlists MUST be disjoint across agents that can run at the same time: check this mechanically and fix the contract, not the schedule. Make done_when checkable by something other than the agent's own opinion.

5. Watch one agent go through a full cycle: due, precondition, dispatch, outcome, next wake. If the precondition returns false, that is a correct idle tick, not a fault. Confirm a REPORT line the agent writes mid-turn appears in its thread before the turn ends. Then army-hitl: have it ask me a real question, and confirm that it releases its session, I answer later, and the next dispatch carries the verdict.

6. army-join, only if I have a second harness logged in. Grant a reviewer join for one agent and confirm the joiner's output lands marked untrusted and cannot resolve an ask.

7. army-fanin, only once two or more agents have produced worktrees. Do not fabricate branches to demonstrate it.

RULES:
- Investigations may run immediately. Anything that changes the fleet goes through a plan I apply.
- Never invent agents, channels or accounts to make a screen look populated. An empty fleet is a valid state.
- Never write to policies, evals, gates or signed files, whatever an agent's allowlist says.
- Never show a credential value. Name its keychain item.
- If a vendor lane is exhausted, that is normal. Back off the lane, do not retry the agent.

DONE WHEN:
- The supervisor and workspace are both running against this project.
- At least one agent has completed a full ask -> answer -> resume cycle across a restart.
- Every contract has five clauses and disjoint write allowlists.
- You have told me exactly what you changed and what you left alone.
```

## What to expect

Steps 1 and 3 are real stops. What agents may do on your machine, and how your
answers are attributed, are decisions about trust; guessing them wrong is worse
than waiting.

Steps 6 and 7 are conditional on purpose. A reviewer with nothing to review and a
fan-in with one branch are demos, not verifications.

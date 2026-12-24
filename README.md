<p align="center">
  <img src="assets/icon.svg" alt="army-of-agents icon" width="96"/>
</p>

# Army of Agents

**Keep a team of coding agents working on your own machine, and answer them from one Slack-like screen when you have a minute.**

[Quick start](#quick-start) · [Skills](#skills) · [How it works](#how-it-works) · [Limits](#limits) · [Setup prompt](docs/setup-prompt.md)

[![CI](https://github.com/Paldom/army-of-agents/actions/workflows/ci.yml/badge.svg)](https://github.com/Paldom/army-of-agents/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![skills.sh](https://skills.sh/b/paldom/army-of-agents)](https://skills.sh/paldom/army-of-agents)

![The workspace: a blocked agent gets its answer, then the fleet is changed through a plan card](docs/assets/walkthrough.gif)

> 📋 **contract** → ⏰ **woken when due** → 🤖 **one turn in its own CLI and branch** → 💬 **reports or asks in its thread** → ✅ **you answer when you can**

For people who use Claude Code, Codex, Gemini, Grok or Kimi and want work to go on between prompts. Agents that run all day tend to block on a question while you sleep, spend quota on nothing, and forget everything when the process dies. Here every agent, question and answer is a row in one SQLite file, so nothing has to stay running to be remembered.

## What you get

- 💬 **A thread per agent.** Progress lines appear while it works. You write back in the same place, and that wakes it.
- 🙋 **Questions that wait.** An agent that needs you asks, ends its turn and lets go. Answer in ten seconds or next week; a reboot in between loses nothing.
- 🖥️ **The live terminal.** Each turn runs in tmux, so you watch the real session, and can take it over.
- 🌿 **A branch each.** Every agent gets a git worktree beside your repository, never inside it.
- 📝 **Changes you approve.** "Pause the research channel" comes back as a plan that lists each effect. Nothing happens until you press Apply.
- 🪫 **Usage limits handled.** When a vendor says no, every agent on that CLI waits, and resumes when the limit lifts.

## Quick start

You need Node 22.13 or newer, `tmux`, [`acpx`](https://github.com/openclaw/acpx), and at least one coding-agent CLI that is already logged in. **Agents run as you, with every tool call approved** ([what that means](#limits)), so begin with a repository you can afford to have edited.

```bash
npm i -g acpx
git clone https://github.com/Paldom/army-of-agents.git
cd army-of-agents
(cd app && npm ci && npm --prefix web ci && npm --prefix web run build)
./scripts/aoa up ~/code/your-project
```

The orchestrator runs on Claude Code. For another CLI, start it the first time with `AOA_ORCHESTRATOR_HARNESS=codex ./scripts/aoa up …` (or `gemini`, `grok`, `kimi`). Open the URL it prints, go to **Orchestrator** and type:

```text
create an agent called release-watch that reports new releases of our pinned dependencies
```

Apply the plan. A new agent is a draft until you start it, so then send:

```text
resume release-watch
```

Its first turn starts at the next tick, within 15 seconds, and its reports arrive in its thread.

| Command | What it does |
| --- | --- |
| `./scripts/aoa up <project>` | Starts the loop and the workspace, prints the URL |
| `./scripts/aoa doctor <project>` | Says what is installed, what is missing and what each piece changes |
| `./scripts/aoa status <project>` | Whether it runs, and where its store is |
| `./scripts/aoa logs <project>`, `attach` | The loop's output, or its tmux session |
| `./scripts/aoa restart <project>`, `down` | A turn in flight is finished and picked up on the next start |

One checkout runs any number of projects. Each keeps its settings, store and worktrees in `<project>-agents/`, so updating the checkout cannot delete a fleet's memory.

## Skills

The skills teach your own coding agent to set the fleet up, write contracts and merge the results. They are instructions; the app is the checkout above.

```bash
npx skills add Paldom/army-of-agents
```

| Skill | Use it when | What you get | Try |
| --- | --- | --- | --- |
| [`army-run`](skills/army-run) | You want a fleet running, or one looks stuck | The app started against your project, or the reason nothing is dispatched | `/army-run start it for this repo` |
| [`army-agent-contract`](skills/army-agent-contract) | An agent is new, vague, or edits another one's files | A contract: what it reads, writes, owns and produces, and when it is done | `write a contract for a release-watch agent` |
| [`army-workload-adapter`](skills/army-workload-adapter) | The project already has a roster, charters or a question file | Those imported as agents, asks and backlog, with the project left untouched | `point the fleet at my repo` |
| [`army-hitl`](skills/army-hitl) | Agents block on approvals, or act on old ones | Questions that release the session, and answers tied to one exact action | `my agent blocks waiting for approval` |
| [`army-join`](skills/army-join) | Another tool should review, advise or stand in | A single-use grant and a small context package; what comes back is data, not orders | `let a codex session review release-watch` |
| [`army-fanin`](skills/army-fanin) | Several branches are finished and one repository is waiting | A table of who changed what and whether tests passed, a merge order, losing branches archived | `merge what the fleet built` |

[docs/setup-prompt.md](docs/setup-prompt.md) is one paste-ready goal that runs them in order.

## How it works

```mermaid
flowchart LR
  due[Agent is due] --> work{Mail, an answer,<br/>or its time?}
  work -- no --> rest[Back off,<br/>no model call]
  work -- yes --> turn[One turn<br/>in its own CLI]
  turn -- done --> due
  turn -- asks --> you[Needs you]
  you -- answer --> due
  turn -- usage limit --> lane[Every agent on<br/>that CLI waits]
  lane --> due
```

Two processes share the store, and everything on screen comes from it: an agent created at 3am appears with its thread, contract and status, with no code change. The **supervisor** decides who runs next and never calls a model, so it works when none is reachable. The **workspace** serves the screen and an API that can do the same things. The **orchestrator** is an agent like the others, created for you, with a turn reserved so a busy fleet cannot crowd it out.

Each turn ends with one line that sets the next wake, saved in the same transaction as the result:

| The agent says | It is woken |
| --- | --- |
| `WORK_DONE` | after its shortest interval |
| `NO_WORK` | later each time, from a minute up to an hour |
| `BLOCKED` | when you answer, and not before |
| `RETRYABLE_ERROR` | after 30 seconds, doubling up to 15 minutes |
| nothing, because the vendor refused | when that limit lifts |

Six screens: **Needs you** (open questions, longest wait first), **Orchestrator**, **Backlog** (decisions that block nobody), **Accounts** (usage limits per CLI, and which logins exist, never their values), **Docs** (your project's files) and **Status**. Amber means an agent is waiting for you. Nothing else asks for attention.

The lines agents write (`REPORT`, `ASK`, `SEND` and the rest), delivery rules and the Browser tab are in [docs/agent-protocol.md](docs/agent-protocol.md).

### What it refuses

- **An old yes.** An approval is tied to one exact action and policy version. If either changed while the question waited, you are asked again.
- **A yes by silence.** A question waits. One filed with a deadline pauses the agent when it passes, and approves nothing.
- **Orders from strangers.** What an agent receives from other agents, joined sessions or quoted files reaches it marked as data, and never answers a question.
- **An agent that starts itself.** A proposed agent is a draft until you start it, and only the orchestrator can propose one.
- **Showing a password.** The Accounts screen says that a login exists and where your keychain keeps it. It has no field for the value.

## Settings

Put them in `<project>-agents/aoa.env`, then `./scripts/aoa restart <project>`. [aoa.env.example](aoa.env.example) lists them all.

| Setting | Default | What it changes |
| --- | --- | --- |
| `AOA_MAX_IN_FLIGHT` | `6` | Turns at the same time. Each is a live session on your subscription, so set this first |
| `AOA_ORCHESTRATOR_HARNESS` | `claude` | The CLI for the orchestrator and for new agents: `claude`, `codex`, `gemini`, `grok` or `kimi`. Set it before the first start |
| `AOA_PORT` | `8800` | One per project |
| `AOA_EVENT_HOOK` | off | A command that gets each question or notice as JSON, for a push message or an e-mail |
| `AOA_HOST` | `127.0.0.1` | Who can reach the workspace. Read the next paragraph before you change it |

**From your phone or another machine:** the workspace is plain HTTP and its token opens a shell, so keep it on `127.0.0.1` and bring the connection to it. `ssh -L 8800:127.0.0.1:8800 your-machine` is enough for a laptop. Behind a TLS proxy, set `AOA_PUBLIC_ORIGIN` to the address you open.

Other CLIs that acpx can drive are a row in `<project>-agents/harnesses.json`.

## Limits

- **Agents are not sandboxed.** Turns run with acpx `--approve-all`, as your user. A worktree keeps agents out of each other's way; it does not stop one from reading your files, using your logins or pushing. The workspace token sits in `aoa.env`, where an agent that looks for it can read it.
- **It does not recognise a dangerous request.** A question can be filed as not answerable in the workspace, for actions that move money. Your own code has to file it that way; a question an agent writes is an ordinary one.
- **Idle is cheap, not free.** An agent woken by messages costs nothing until one arrives. One on the default continuous schedule takes about 29 short turns on a day with nothing to do.
- **Written and tested, not connected yet:** daily budgets, reviewed long-term notes, and a merge screen. `army-fanin` does the merging with plain git until then.
- **Voice** moves between screens, with your browser's speech recognition. It does not dictate or read answers aloud.
- **The Browser tab** needs [`playwright-stealth`](https://github.com/Paldom/playwright-stealth) and a browser started with remote debugging.
- **Tested on macOS**, with Node 22.13, 24 and 26. It needs `tmux` and `bash`.

## Repository structure

```
skills/     the six skills
app/        the supervisor, the server and the web workspace
scripts/    aoa, the launcher, and the checks for the skills
docs/       agent protocol, setup prompt, authoring and eval guides
```

`make check` runs every check, the app's tests included. Agent instructions are in [AGENTS.md](AGENTS.md).

## Contributing and support

[CONTRIBUTING.md](CONTRIBUTING.md) has the process, [SUPPORT.md](SUPPORT.md) the ways to ask. Report a security problem privately, as [SECURITY.md](SECURITY.md) describes; it also says what the workspace defends against. Built on [`acpx`](https://github.com/openclaw/acpx); the tour was recorded with [`screenshooter`](https://github.com/Paldom/screenshooter) ([full video](docs/assets/walkthrough.mp4)).

## License

[MIT](LICENSE)

<!-- attribution:start -->
---

[![Built with skillskit](https://img.shields.io/badge/built%20with-skillskit-F5A623)](https://github.com/Paldom/skillskit)

Scaffolded with [skillskit](https://github.com/Paldom/skillskit) — eval-first Agent
Skills tooling. This line is yours to delete; nothing checks for it.
<!-- attribution:end -->

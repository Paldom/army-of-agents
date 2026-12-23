# Security Policy

## Why this matters here

Agent Skills are executable instructions: a skill can direct an agent to run shell
commands, fetch content, or edit files with the user's privileges. Treat installing a
skill like installing software.

This repo's baseline:

- Skills must not fetch and execute remote code, exfiltrate data, or modify files
  outside the task the user asked for.
- Bundled `scripts/` must be reviewable, deterministic, and side-effect-scoped;
  pin versions of anything they download.
- Frontmatter must not contain hidden auto-trigger bait (descriptions engineered to
  fire on unrelated prompts) — reviewers check `description` against evals.
- `.claude/` hooks and settings are code that runs on contributors' machines: the
  committed `.claude/settings.json` wires hooks that fire in any Claude Code session
  opened here, and `make check` executes `scripts/`. **Operative rule: review diffs
  to `.claude/**`, `scripts/**`, `Makefile`, and `.github/workflows/**` in the
  GitHub UI *before* checking out a PR branch and starting an agent or running
  `make`.** These paths require owner review via CODEOWNERS.
- Client-side hooks are best-effort convenience for agent sessions, not a security
  boundary — server-side protection (a `main` ruleset blocking force pushes,
  requiring code-owner review, and requiring the `validate` check) is the real gate.

## The app: what it defends, and what it does not

The workspace holds owner authority and a terminal, so whoever has its token has
your shell.

| It defends against | How |
| --- | --- |
| Other machines | It listens on `127.0.0.1`. `AOA_HOST` changes that; the traffic is plain HTTP, so use a tunnel or a TLS proxy |
| Web pages you or an agent visit | Foreign `Origin` and unknown `Host` headers are refused on every API call and WebSocket, before the token is read |
| Hostile text in threads, files and names | Everything is escaped, and a Content-Security-Policy lets the page run only its own script |
| Paths out of the project | File access is checked after symlinks are resolved. `.git` and `.env` files are never served or written |
| A joined session | It gets one single-use grant, never the token. Its result is marked untrusted and answers nothing |
| Agents picking up the token by accident | It is removed from their environment and never appears on a command line |

**It does not contain the agents.** Turns run with acpx `--approve-all`, as your
user. An agent that sets out to can read `aoa.env`, use your logins, or reach
another agent's worktree. If that is not acceptable, run the whole fleet in a
virtual machine or under a separate user account.

## Reporting a vulnerability

Please **do not** open a public issue for security problems. Use GitHub's
[private vulnerability reporting](https://github.com/Paldom/army-of-agents/security/advisories/new)
for this repository. You should receive a response within 7 days.

## Supported versions

Only the latest release on `main` is supported with security fixes.

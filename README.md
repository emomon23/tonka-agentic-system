# Tonka Agentic System

Stories in, shipped code out. Tonka Agentic System reads stories from your tracker, has AI agents plan, build and test each one on its own feature branch, opens a pull request (or merges), and deploys to staging. You promote to production when you're happy.

- **Trackers:** Azure DevOps, Jira, GitHub Issues, Google Drive
- **Code hosts:** GitHub, Azure DevOps Repos, GitLab
- **Stacks:** Node, Python, .NET, Java, Go, Ruby, PHP and more, with a toolchain check that runs missing build tools in containers
- **Standalone or team:** one machine does everything, or a team server plus developer laptops that each work the stories assigned to their person
- **Staging by default:** every merge deploys to staging; production is a deliberate promote, with automatic rollback if the new version is unhealthy
- **Talk to it from Claude:** an MCP connector to create projects and stories, check status, change triggers and promote

## Set it up

Open a coding agent that can run commands on your computer (Claude Code, Codex CLI, Gemini CLI) in an empty folder and say:

> review setup.tonkasourceagents.com

It reads the runbook ([site/SETUP.md](site/SETUP.md)), asks you a few questions, walks you through the tokens you need, and runs the installer. Secrets never go through the chat: the installer takes them in a hidden prompt or a one-time form on your own computer, and tests each one right away.

Or do it yourself. You need Docker (with Compose), git and Node.js 22.13 or newer:

```
mkdir agentic && cd agentic
curl -fsSLO https://github.com/emomon23/tonka-agentic-system/releases/latest/download/agentic.mjs
node agentic.mjs setup
```

## How it works

```
 tracker story (tagged autobuild)
        │  webhook or polling
        ▼
 ┌──────────────────────────── engine (agents container) ────────────────────────────┐
 │ queue ─► architect agent: story → tasks per tier (db, backend, frontend, qa)       │
 │       ─► developer agents per task, in a git worktree on story/<id>-<slug>         │
 │       ─► checks: install, build, test, migrate (fix loop, budget per story)         │
 │       ─► pull request, or merge (one at a time per repo)                           │
 │       ─► deploy to staging ─► promote to production (by hand)                      │
 │ progress: tags, comments and a summary on the story; dashboard; Claude connector   │
 └────────────────────────────────────────────────────────────────────────────────────┘
        │ host-runner (the only service with the Docker socket) builds and runs apps
        ▼
 traefik ─► https://<app>.<your domain>   (staging: <app>-staging.<your domain>)
```

- Each project has `.agents/project.yaml` in its repo: tiers, commands, hosting, merge mode. New projects get a starter; existing repos get an onboarding pull request.
- Agent packs (`agents/<name>/`: role, skills, allowed paths) and stacks (`stacks/<id>.yaml`: detection, toolchain, images) are plain files. Add your own in your install folder's `agents/` and `stacks/`; `/new-agent` in Claude Code writes one for you.
- Federated agents (global specialist agents in a private repo of yours, best-match assignment, hiring, editing on the dashboard), runbooks for the Claude connector, and dashboard access levels: [docs/AGENTS_AND_ACCESS.md](docs/AGENTS_AND_ACCESS.md).
- Team mode: [docs/TEAM_MODE.md](docs/TEAM_MODE.md). Staging and production: [docs/STAGING.md](docs/STAGING.md).

## Develop

```
git clone https://github.com/emomon23/tonka-agentic-system.git
cd tonka-agentic-system
npm ci
npm test               # vitest
npm run typecheck
node installer/agentic.ts setup   # in a checkout, images are built from this code
```

Releases: a `vX.Y.Z` tag builds the images (`ghcr.io/emomon23/tonka-agentic-system`, `…-host-runner`, amd64 and arm64) and attaches the installer (`agentic.mjs`) to a GitHub release.

## Security

Never commit `.env` or anything in `data/`. Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)

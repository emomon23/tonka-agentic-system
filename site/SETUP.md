# Tonka Agentic System setup

This page is written for a coding agent (Claude Code, Codex CLI, Gemini CLI, …) that a person has asked to "review setup" or "set this up". It is also readable by people.

**Agent: follow these steps in order. Ask the person one question at a time. Never ask them to paste a token, key or password into this chat:** the installer takes secrets itself, through a hidden prompt or a one-time form on their own computer. If they paste one anyway, tell them to revoke it and make a new one.

What gets installed: an engine that reads stories from the team's tracker (Azure DevOps, Jira, GitHub Issues or Google Drive), has AI agents plan, build and test them on a feature branch per story, opens a pull request or merges, and deploys to staging. It runs in Docker on the person's machine.

---

## 1. Check that you can run commands on their computer

You must be able to run shell commands on the person's own computer, not in a cloud sandbox. Run:

```
git --version
docker compose version
pwd
```

Ask the person to confirm the folder `pwd` printed is on their computer and is where they want the install (a new empty folder is best).

If you cannot run commands, stop and tell them which tool to use instead:

| They are using | Use instead |
|---|---|
| Claude Desktop | its **Code** tab |
| claude.ai in a browser | Claude Code: https://docs.claude.com/en/docs/claude-code/setup |
| ChatGPT | Codex CLI: https://developers.openai.com/codex/cli |
| Gemini | Gemini CLI: https://github.com/google-gemini/gemini-cli |
| Grok or anything else | one of the three above |

Also check `node --version` (22.13 or newer is needed).

If `git` is missing: https://git-scm.com/downloads. If `docker compose` is missing: Docker Desktop (Mac, Windows) https://docs.docker.com/desktop/ or Docker Engine (Linux) https://docs.docker.com/engine/install/. If Node.js is missing or older: https://nodejs.org.

## 2. Get the installer

Make an empty folder for the install and download the installer into it. The folder will hold the answers, the secrets (`.env`, never committed) and the team's own agent packs; it can become the team's own git repo.

```
mkdir agentic && cd agentic
curl -fsSLO https://github.com/emomon23/tonka-agentic-system/releases/latest/download/agentic.mjs
node agentic.mjs version
```

**Verify it before running it.** Every release is built by GitHub Actions in the public repo and carries a signed build-provenance attestation. If the GitHub CLI is installed:

```
gh attestation verify agentic.mjs --repo emomon23/tonka-agentic-system
```

It must report a verified attestation from `emomon23/tonka-agentic-system`'s release workflow. Without `gh`, compare `sha256sum agentic.mjs` (PowerShell: `Get-FileHash agentic.mjs`) with the SHA-256 in the release notes. Stop if either check fails. The installer pins the engine images by digest, so a re-pushed image tag can't change what runs.

On Windows PowerShell, use `curl.exe` instead of `curl`. The engine itself runs from published Docker images (`ghcr.io/emomon23/tonka-agentic-system`); nothing is built on their computer.

(Contributors working on the engine itself: `git clone https://github.com/emomon23/tonka-agentic-system.git`, `npm ci`, and run `node installer/agentic.ts` instead of `node agentic.mjs` in that checkout; images are then built from the code.)

## 3. Ask the setup questions

Ask these one at a time, in this order, and keep the answers for step 4. Skip a question when its condition does not hold. Defaults are in brackets.

1. **What is this machine?** `standalone` (everything runs here) [default], `server` (a team's central server: dashboard, connector, merge lock), or `worker` (a developer laptop that joins a team server).
   - worker: the **team server URL**, and a **name** for this worker.
   - *(not for workers)* **What do you want to call your system?** For example `BCBC`, which makes it the **BCBC Tonka Agentic System**. That name shows on the dashboard, in emails, on stories and in Claude. [none: "Tonka Agentic System"]
2. **Where are the stories?** `ado` (Azure DevOps), `jira`, `github-issues`, or `gdrive` (Google Drive).
   - ado (or ADO Repos below): the **organization** name, as in `dev.azure.com/<org>`.
   - jira: the **site URL** (`https://<site>.atlassian.net`) and the **account email** the API token will belong to.
   - worker: **their own name or email in the tracker** (the worker only takes stories assigned to it).
3. **Where does the code live?** `github` [default], `ado-repos` (Azure DevOps Repos) or `gitlab`, and the **owner**: GitHub user/org, GitLab group (and URL if self-hosted), or the ADO project that holds the repos.
4. *(not for workers)* **Owner's email**: who signs in to the dashboard and the Claude connector.
5. *(not for workers)* **How does work arrive?**
   - `webhooks`: instant, but needs a public HTTPS address and admin rights in the tracker. Then: **how does the internet reach this machine?** `cloudflared` (Cloudflare Tunnel, free, needs a domain on Cloudflare), `ngrok` (quickest), or `none` (they already have a domain and proxy). Ask for the **public URL** and a **domain for apps** hosted here (each app at `<app>.<domain>`).
   - `polling` [default]: checks every 60 seconds and works anywhere, even without a public address.
   - `manual`: no webhooks and no polling. Nothing starts on its own, even with the `autobuild` tag: a story starts when they tell Claude **"work on story N"** (or "execute / start / continue developing story N"). The orchestrator then sends it to the architect, or to the developers if it's already planned.
   - Team workers always poll.
6. **What starts the architect agent** (it turns a story into tasks)? `on-active` (the story is set Active) [default], `on-save` (a new story is saved), or `on-assignment` (assigned to anyone, or to a named person: ask who).
7. **What starts the developer agents?** `after-architect` (right after the architect saves the tasks) [default], or `on-active` (when someone sets the story Active).
8. **When a story's work is done:** `pr` (open a pull request for a person to merge) [default], or `auto` (merge to main when all checks pass). With `auto`, AI-written code reaches main and staging without a human review; a story that changes `.agents/`, CI or deploy files always opens a pull request instead. Recommend `pr` until they trust the results.
9. **When main changes:** `staging` (deploy to a staging site; production is promoted by hand from the dashboard or Claude) [default], or `none`.
10. **Which tech stacks** do their projects use? `node`, `python`, `dotnet`, `java`, `go`, `ruby`, `php`, or others (comma-separated).
11. **Spending limit per story** in US dollars [20].
12. **Which existing projects may the agents work on?** Project slugs, comma-separated [none]. Projects created later through Claude are always allowed. `*` allows every project in the tracker and is not recommended.

Tell them only stories with the `autobuild` tag are worked on, whatever the triggers.

## 4. Run the installer

Turn the answers into flags (`node agentic.mjs --help` lists all of them). Use `--web` so secrets go through a form in their browser rather than through you. For example:

```
node agentic.mjs setup --yes --web \
  --role standalone --system-name BCBC --tracker jira --jira-url https://acme.atlassian.net --jira-email dev@acme.io \
  --code-host gitlab --gitlab-namespace acme --owner-email owner@acme.io \
  --intake polling --tunnel none --architect on-active --build after-architect \
  --merge pr --deploy staging --stacks node,dotnet --budget 20
```

The installer prints a link like `http://127.0.0.1:PORT/?t=...`. **Ask the person to open it in their browser.** It lists each token they need, where to make it and which permissions to give, and it checks each one as they save. Point them to this table if they get stuck:

| Token | Where | Permissions |
|---|---|---|
| Azure DevOps PAT | `https://dev.azure.com/<org>/_usersSettings/tokens` | **This organization only.** Work Items: Read, write & manage; Project and Team: Read; Code: Read, write & manage (only for ADO Repos). Note the expiry date. |
| Jira API token | https://id.atlassian.com/manage-profile/security/api-tokens | the account whose email they gave. A normal user is fine: it must be an **Administrator of each space** the agents use (see "Jira spaces" below). Only a Jira admin account can also create spaces and webhooks itself. |
| GitHub | https://github.com/settings/personal-access-tokens/new (fine-grained) | Use a GitHub **account or organization just for the agents' repos**, never one that holds anything else. Resource owner: that account; Repository access: **All repositories** ("Only select repositories" can't push to the repos the agents create). Read and write: Contents, Pull requests, Workflows, Administration (it creates the repos), and Issues for GitHub Issues. |
| GitLab PAT | `<gitlab>/-/user_settings/personal_access_tokens` | `api`, `write_repository` |
| Anthropic API key | https://console.anthropic.com/settings/keys | also set a monthly spend limit there |
| Team join code (workers) | the team server's **Team** page, "Add worker" | — |
| Cloudflare tunnel token | Cloudflare dashboard › Zero Trust › Networks › Tunnels | route the public hostname to `http://agents:3000` and `*.<apps domain>` to `http://traefik:80` |
| ngrok authtoken | https://dashboard.ngrok.com/get-started/your-authtoken | a reserved domain keeps the URL stable |
| Owner password (optional) | — | 12+ characters; stored only as a hash. Lets the owner sign in without Google or Microsoft |

Wait for the installer to finish. It writes `agentic.yaml` (the answers, no secrets) and `.env` (secrets, readable only by them), reports on the toolchains, starts the containers, and runs its checks. They only read, and nothing is created or changed:
- each token is accepted (GitHub: and it can see the repo owner);
- the engine is healthy;
- the tracker lists its projects and a story can be read;
- the code host answers.

**Don't create a test project, repo or story yourself either.** A WARNING is not a failure: it names something to fix later. To also test writing a label, `node agentic.mjs verify --write` adds and removes one on a story in a project the agents work on.

If a check fails, read the message to the person and help fix it; then run `node agentic.mjs verify`.

## 5. Webhooks (only if they chose webhooks)

Register a webhook in the tracker pointing at the engine:

- **Azure DevOps:** Project settings › Service hooks › Web Hooks, events *Work item created* and *Work item updated*, URL `<public url>/webhook`, header `X-Webhook-Secret: <WEBHOOK_SECRET from .env>`. Have the person copy the secret from `.env` themselves.
- **Jira:** System › Webhooks, URL `<public url>/webhook/jira`, events *Issue created/updated*, secret = `WEBHOOK_SECRET`. This needs a Jira admin. Without one, keep polling: the agents find new stories within a minute.
- **GitHub Issues:** repo or org Settings › Webhooks, URL `<public url>/webhook/github`, content type JSON, secret = `WEBHOOK_SECRET`, events *Issues*.

## 6. Connect Claude (optional, not for workers)

In Claude: Settings › Connectors › Add custom connector, URL `<public url>/claude`. They sign in with the owner email (password, Google or Microsoft). From Claude they can then create projects and stories, see status, change triggers and promote staging to production.

**What the public URL exposes, and how it's protected:** `/webhook*` (needs the webhook secret or a valid signature), `/claude` (OAuth 2.1 with PKCE; only email addresses the owner registered can sign in, and sign-in codes are sent only to Claude's own addresses or localhost), and the dashboard (same sign-in, session cookie). Everything else stays on the Docker network.

**Who can steer the agents:** anyone who can write or edit a story tagged `autobuild` in an allowed project. The agents have a shell, but run as their own user: they can't read the engine's tokens, its database or project secrets, and they can write only the story they're working on. Stories that client accounts create, change or answer wait until the owner approves them (`approve_story` in Claude). Still, give tracker write access only to people you trust: story text steers what gets built.

### Jira spaces

Each project is a Jira space. When they ask Claude for a new project, `create_project` sets it up step by step:
1. **The space.** If the agents' Jira account is a Jira admin, the engine creates the space. If not, nothing is created yet: Claude creates a team-managed Kanban space in their browser with **Claude in Chrome** (playbook `jira-space`), adds the agents' account as a space Administrator, and calls `create_project` again.
2. **Then** the GitHub repo, the first story and the setup by the agents.

Calling it again always picks up where it stopped, for any staff user. Other cases:
- **A space that already exists but wasn't made by the agents:** Claude asks whether to convert it.
- **A space without the Labels field:** the agents start on stories tagged `autobuild`, and in Jira tags are labels, so every Story, Task and Bug layout needs Labels. Claude adds Labels in a team-managed space. In a company-managed space, a Jira admin adds it to the screens.
- **A space that's already set up:** Claude says it's ready for development, still being set up, or that setup failed (type "retry" to run it again).

**Claude in Chrome:**
- Install the extension from the Chrome Web Store, signed in with the same Claude account, and keep Chrome open.
- In Claude Code, type `/chrome` (or start with `claude --chrome`). In Claude Desktop, turn on Chrome in Settings.
- Allow the extension on the Atlassian site when it asks.

Spaces the agents use carry a hidden marker (space property `tonka.agentic`). If the agents' Jira account can't delete a space, `delete_project` removes it only from the agents. A space admin can move the space to the trash, but only a Jira admin can empty it; Jira deletes trashed spaces after 60 days.

## 7. Ready for the first project

When the checks pass, tell them: **"Your <name> Tonka Agentic System is set up and ready for its first project."** Don't create anything yourself. Then ask: **"Would you like to create a demo project now?"**

If yes, tell them how (they do it, in Claude):
1. Connect Claude to the system, if they haven't yet (step 6). Without a public URL, in Claude Code: `claude mcp add --transport http agentic http://localhost:3000/claude`, then `/mcp` to sign in.
2. Say **"build a demo project"**. Claude runs the demo playbook: a few questions, one at a time, a summary to confirm, and nothing is created before they say yes.
3. The agents set it up and report progress on the dashboard and on the first story. "Delete the demo project <name>" removes it completely afterwards.

For a real project, they say **"create a new project called <name>"**. Only stories tagged `autobuild` are worked on.

**Starting a story by hand, and the Claude Code skill.**
- Saying **"work on story N"**, "workon story N", "execute story N", "start story N" or "continue developing story N" (N a number, or a key like MEATA-1) sends that story to the system's orchestrator right away, whatever the triggers. With `manual` intake, that's how every story starts.
- The installer puts a Claude Code skill on this machine (`~/.claude/skills/tonka-agentic-stories/SKILL.md`), so Claude knows those phrases mean the agents build the story. Claude shouldn't code it itself. Check that the file is there, and if not, run `node agentic.mjs skill`.
- For other machines that should drive this system (developer laptops), download `agentic.mjs` there and run `node agentic.mjs skill --public-url <public url> --system-name <name>`. Then connect Claude to `<public url>/claude`.

## Changing or removing it

- Change answers: `node agentic.mjs setup --reconfigure` (keeps tokens unless they enter new ones).
- Check everything again: `node agentic.mjs verify`.
- Update: download the newest `agentic.mjs` and run `node agentic.mjs setup --reconfigure --yes`; it moves `ENGINE_VERSION` in `.env` and pulls the new images.
- Remove: `node agentic.mjs uninstall` stops the containers and deletes `.env`. The engine's data and the project clones stay in the Docker volumes `tonka-agents-data` and `tonka-projects` (delete them with `docker volume rm` if you want them gone). Then revoke the tokens at the pages above.

## Team mode in short

One machine runs as `server`; each developer's laptop runs as `worker` with a join code from the server's Team page. Workers poll the tracker with their own token, take only stories assigned to their person, and report progress to the server. A laptop that sleeps resumes the story from its last finished step on the same branch. Merges go through the server's lock one at a time. More: https://github.com/emomon23/tonka-agentic-system/blob/main/docs/TEAM_MODE.md

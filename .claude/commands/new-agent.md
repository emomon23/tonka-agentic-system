---
description: Create an agent pack (and its stack, if new) so the engine can work on another tech stack
argument-hint: "[agent name, e.g. webforms]"
---

# /new-agent

Create a new **agent pack** for the agentic system, for example an ASP.NET Web Forms developer. The engine blocks a story when a project's stack has no ready agent ("No ready agent pack for ASP.NET Web Forms: webforms. Create it with /new-agent webforms"). This command fixes that.

Requested name: $ARGUMENTS

Read `agents/README.md` and `stacks/README.md` first, plus one existing pack (`agents/backend/`) and one stack (`stacks/dotnet.yaml`) as examples.

## 1. Where the pack goes
- Look for the folder the engine reads team packs from: `EXTRA_AGENTS_DIRS` and `EXTRA_STACKS_DIRS` in the engine's `.env`, or a team repo with `agents/` and `stacks/` folders. New packs belong in the **team's own repo**, not the engine's built-in `agents/`, unless the user says they are contributing it upstream.
- If you can't tell, ask. Don't continue until you know the target `agents/` and `stacks/` folders.

## 2. Ask, one question at a time (confirm anything $ARGUMENTS already answers)
1. **Agent name:** lowercase, letters, digits and dashes (`webforms`). It is also the folder name.
2. **Stack:** an existing stack id from `stacks/`, or a new one. For a new stack, ask for:
   - how a repo using it is recognised (files such as `*.aspx`, `web.config`);
   - the build tool, e.g. MSBuild or the `dotnet` CLI;
   - a command that proves the tool is installed (`msbuild -version`);
   - a Docker image that has the tool, if one exists (Linux images only; .NET Framework 4.x has none);
   - install steps for when neither exists.
3. **What the agent does:** which tier it implements (backend, frontend, full-stack, a database or test tier), and which paths in a typical repo it may write (`src/**`, `*.aspx`, `App_Code/**`).
4. **Conventions:** language versions, frameworks, patterns to follow and things to avoid. Example repos or docs, if any.
5. **Commands:** install, build and test commands for a typical project. They go in the skill file as defaults; each project's `.agents/project.yaml` has the real ones.

## 3. Write the files
- `agents/<name>/agent.yaml`:
  ```yaml
  # Agent pack: see agents/README.md
  name: <name>
  description: "<one line>"
  version: 1.0.0
  status: draft          # becomes ready only after the trial run (step 5) and the user's OK
  stacks: [<stack id>]
  ```
- `agents/<name>/role.md`: the system prompt. Keep the rules every implementer has (copy them from `agents/backend/role.md`):
  - follow the story contract exactly;
  - write only inside its tier's paths;
  - check its own part, and fix code rather than tests;
  - report "blocked" instead of improvising;
  - never commit, push or print secrets.

  Then add the stack-specific guidance from step 2.
- `agents/<name>/skills/<stack>.md`: the stack's conventions, commands and pitfalls, as concrete as possible.
- **New stack only:** `stacks/<id>.yaml` in the format in `stacks/README.md`. List **every** agent a project in this stack needs in `agents:`, usually this one plus `qa`. Each must exist and be ready.

## 4. Validate
Run the checker from the engine repo, pointing it at the team folders:
```bash
EXTRA_AGENTS_DIRS=<team>/agents EXTRA_STACKS_DIRS=<team>/stacks npm run check:agents
```
Fix every `error:`. A `warning:` about this pack being a draft is expected until step 6.

## 5. Trial run (ask first: it spends Anthropic credit, $2 by default)
- Make a scratch copy of a small sample project in this stack (ask the user for one, or write a minimal one) **outside** any real repo.
- Run:
  ```bash
  EXTRA_AGENTS_DIRS=<team>/agents EXTRA_STACKS_DIRS=<team>/stacks node --env-file=.env scripts/try-agent.ts <name> <scratch folder> "<a small, realistic task>"
  ```
- Read the result and the transcript. If the agent struggled, improve `role.md` and the skill file, then try again. Show the user what changed.
- If the toolchain isn't installed on this machine, say so: the trial can still check the agent's code, and on the server the tool runs in its Docker image. A Windows-only stack needs a Windows worker; team mode adds those.

## 6. Mark ready and share
- With the user's OK, set `status: ready` and run `npm run check:agents` again.
- With the user's OK:
  - create a branch `new-agent/<name>` in the team repo;
  - commit the pack (and stack);
  - push and open a pull request describing the agent, its stack and the trial result.
- Never push to the default branch, never merge the PR yourself, and never put secrets in a pack.
- Once the PR is merged, servers and workers that read the team repo pick the pack up after they pull. Stories that were blocked for want of it can be retried (`retry_story`).

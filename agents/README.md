# Agent packs

Each folder is one agent. A project's `.agents/project.yaml` maps its tiers to agents by name (`tiers[].agent`) and adds the project's own skills from `.agents/skills/`.

```
agents/<name>/
  agent.yaml   # name, description, version, status (draft | ready), stacks, detect, toolchain
  role.md      # the agent's system prompt
  skills/*.md  # optional: appended to the prompt for every project
```

`agent.yaml` fields:

| Field | Meaning |
|---|---|
| `name` | Must match the folder name. |
| `description` | One line: what the agent does. |
| `version` | The pack's version, e.g. `1.2.0`. Raise it when the role or skills change; the dashboard's Agents page shows it next to a fingerprint of the files. |
| `status` | `ready` agents are used; `draft` agents are listed but not run. |
| `stacks` | Stacks it works with, e.g. `[aspnet-webforms]`; `any` for stack-neutral agents. |
| `detect`, `toolchain` | Old fields, still accepted but not used. How a stack is recognised and the tools it needs now live in `stacks/<id>.yaml` (see `stacks/README.md`). |

**Stacks need ready agents.** Before bootstrap and every story, the engine works out the project's stacks (from `stacks:` in `.agents/project.yaml`, or from its files). Every agent a stack lists must exist here with `status: ready`, and its tools must be available; otherwise the story is blocked with instructions. To add an agent for a new stack, run **`/new-agent`** in Claude Code. It writes the pack, validates it with `npm run check:agents`, tries it with `scripts/try-agent.ts` and opens a pull request.

**Where packs come from.** The engine searches `EXTRA_AGENTS_DIRS` (comma-separated; your team's own repo of packs) before the built-in `agents/` folder, so a team pack with the same name replaces the built-in one. A legacy `roles/<name>.md` file is still read when no pack has that name.

Every agent:
- works only inside its tier's `paths`; the orchestrator enforces this
- ends with a structured result: `{ "status": "ready" | "blocked", "summary": "...", "filesChanged": [...] }`
- stops and reports `blocked` with a reason, instead of guessing

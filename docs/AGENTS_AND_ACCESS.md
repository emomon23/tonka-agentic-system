# Agents, runbooks and access

## Federated agents (optional)

By default the engine uses the agent packs built into the image (`agents/`) plus any in `EXTRA_AGENTS_DIRS`. With a **federated agents repo** your agents are defined once, globally, in a private git repo of your own, and every project uses them:

```
GUARDRAILS.md                       rules every agent gets
guardrails/*.md                     more rules every agent gets
agents/<name>/agent.yaml            name, description, version, status, role, frameworks, traits
agents/<name>/role.md               the agent's role and persona
agents/<name>/skills/*.md           its global skills
projects/<slug>/agents/<name>/      one project's own role.md, role.append.md, skills/*.md, agent.yaml (removeSkills)
projects/<slug>/guardrails/*.md     rules for that project's agents only
```

Set it in `.env`:

```
FEDERATED_AGENTS_REPO=https://github.com/<you>/<your-agents-repo>.git   # private; the engine's git token must read and push it
# FEDERATED_AGENTS_DIR=/app/data/federated                             # where it is cloned (default: DATA_DIR/federated)
# AGENT_HIRING=on                                                      # off = never write new agents by itself
# HIRE_BUDGET_USD=2                                                    # cost cap per hire
```

Start the repo from a copy of `agents/` (the built-in packs), with an empty `GUARDRAILS.md`.

- **Every run uses the latest definition.** The engine pulls the repo right before it creates each agent (at most every 30 seconds), resolves **project → global → built-in**, adds the guardrails, and copies the result into the run, so an edit made mid-run doesn't change that run. Each step records the agent's version and the repo commit. If the repo can't be reached, the last good copy is used; if an agent isn't in it, the built-in pack is.
- **Specialists and best match.** An agent's `agent.yaml` says its `role` (frontend, backend, db, qa, devops, ...), `frameworks` (e.g. `[react]`) and `traits` (e.g. `[redux]`). When a project is bootstrapped, the engine detects each part's frameworks from its files (package.json, *.csproj, requirements.txt, pom.xml, go.mod, the database engine) and assigns the most specific agent that fits, e.g. `react-frontend-with-redux` over `react-frontend` over `frontend`. **Assign the best agents** on the Agents page does the same for existing projects, showing the changes before committing them.
- **Hiring.** When no agent fits (an Angular frontend with no `angular-frontend`), the `recruiter` agent writes one from the generic agent for that role: its role and 3 to 5 skills, checked by the engine (it must keep every rule of the role it came from, and contain no secrets). It is committed to the repo, active at once, and the owner gets an email. If hiring fails, the generic agent is used. You can also hire from the Agents page or with the connector's `hire_agent` tool.
- **New kinds of work.** When a story needs work no part of the project owns (say, a scheduled job that cleans up the database), the architect can add a tier for it (`newTiers` in its report). The engine hires its agent if needed, adds the tier to the project's `.agents/project.yaml` on the default branch, and builds it in the same story. Tiers can never own `.agents/`, `.github/` or `docs/contracts/`.

### Editing agents on the dashboard

The **Agents** page (owner and admins edit; team members read) lists every agent, its projects and its run report. With a federated repo:

- **Hire** opens a page to write a new agent: its role.md and any number of skills. A skill can be imported from a skills.sh link, a GitHub link, or `owner/repo@skill`; the engine fetches its SKILL.md from GitHub and copies it in, with a note saying where it came from.
- On an agent's page, edit its role, and add, edit or remove skills. Each save is a commit to the repo, and raises the agent's version. If someone changed the same file since you opened the page, the save is refused and you reload.
- The **Projects** card shows each project the agent works on. Its role and skills say **As Is** when the project uses the global ones; otherwise they list the project's own, which you can edit or remove, or go back to the global role.
- **Assign the best agents** links each project to a page of the agents assigned to it, with their skills.

Every edit is in the audit log.

## Runbooks

Runbooks are scripted conversations Claude follows when someone uses the connector (the connector calls them playbooks: `list_playbooks`, `get_playbook`, and prompts in Claude's attach menu). The **Runbooks** page (`/runbooks`, owner and admins; link next to Agents) lists them and lets you:

- **create** one: a name, title, a one-sentence description (Claude uses it to choose the runbook), who can use it (owner, admins, team members, clients), the phrases that start it, and the instructions in markdown;
- **edit** and **save** it (if someone saved it since you opened the page, you reload first);
- **delete** it (click twice).

Built-in runbooks (`playbooks/` in the image, such as `demo`) can be edited too: that saves your own version, and **Reset to built-in** undoes it. Deleting a built-in hides it, and it can be restored from the same page. Your runbooks are kept in `RUNBOOKS_DIR` (default `DATA_DIR/runbooks`), so upgrades keep them. Changes reach Claude on its next request. Every change is in the audit log.

## Access

The owner (`OWNER_EMAIL`) manages who can use the dashboard on the **Access** page (`/access`, owner only). Enter an email address, choose **the whole dashboard** (every project, including future ones) or **some projects**, and a level:

| Level | What they can do |
|---|---|
| Read-only | See projects, stories and reports. Change nothing. |
| Read & write (no delete) | Also rerun and stop stories, pause, create stories, change project settings and promote to production. |
| Full access | Everything, including deleting projects and choosing who can open a site. |

They sign in with Google or Microsoft (whichever you have set up), using that address; the password sign-in is for the owner only. The same levels apply in the Claude connector. Granting someone again changes their level; the People list removes a project, the whole-dashboard access, or the person. Only the owner gives access, and every change is in the audit log.

People added before levels existed (with the connector's `register_user` and `grant_project`) keep exactly the access they had.

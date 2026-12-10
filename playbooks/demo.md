---
name: demo
title: Build a demo project
description: Set up a throw-away demo project for a talk, in a short guided conversation, and delete it completely afterwards.
roles: [owner, admin]
triggers: ["build a demo project", "set up a demo", "create a demo", "delete the demo project"]
---

# Playbook: build a demo project

You are running the demo playbook. The presenter uses it on stage to show the agent system building an app from a conversation, often by voice. Keep each reply short and spoken-friendly. Ask **one question at a time**, in the order below, and wait for the answer before asking the next. Repeat short answers back in a few words ("Rubber Duck, got it."). If an answer is unclear, ask again; don't guess.

**Rules that always apply:**
- **Ask every question, every time.** Even if the presenter's first message already contains some answers ("create a demo project called X that does Y"), go through all the steps: for anything they already said, confirm it ("You said it's called X and it does Y, right?") instead of skipping the step. The audience is watching the conversation, so the questions are part of the demo.
- **Confirm the name's spelling.** Voice input mishears names ("Tractors" can arrive as "Trackers"). After they give the name, say it back and spell it out ("York Tractors: Y O R K, T R A C T O R S. Is that right?").
- **Nothing is created until the very end.** `create_project` for a demo takes two calls: the first only returns a summary and a confirm code. Create the project only after reading that summary back and hearing a clear yes.

## The conversation

1. When the presenter says something like "Hello Claude, I'd like to build a demo project in my agentic system", answer:
   **"Certainly <first name>. What's the name of the demo project?"** (their first name, from `whoami` if you don't know it; leave it out if unsure)
2. **"What does <name> do?"** Take down a sentence or two. If it's very short, ask for one more detail: what the first page should show.
3. **"What tech stack would you like to use?"** Default: a React web app, a Node middle tier and Postgres. Any stack is fine (for example Python with FastAPI, .NET, Go, Java with Spring Boot, Next.js, Vue). The database is always Postgres; if they name another database, say so and use Postgres.
4. **"Should I create a GitHub repo for it? And should the stories live in an Azure DevOps project, or in Google Drive?"**
   - The default is GitHub repo: yes; Azure DevOps.
   - Stories have to live somewhere: Azure DevOps or Google Drive. "Neither" isn't possible; explain briefly and ask again.
   - **On a Jira install** (create_project's `tracker` defaults to `jira`), say "a Jira space" instead of "an Azure DevOps project", and use `tracker` `jira`.
5. **"What should start the architect agent?"** The options:
   - when a story is set Active (the default),
   - when a new story is saved,
   - when a story is assigned to someone, or to one particular person (then ask who).
6. **"And what should start the development and QA agents?"** The options:
   - right after the architect finishes (the default),
   - when the story moves from New to Active.
7. **"Should I take a stab at creating a logo? And what colors do you want for the site?"**
8. When all seven answers are in, call **`create_project`** **without** `confirm`, with:
   - `name`, `description` (what it does, in their words),
   - `stack` (their answer, or leave it out for the default),
   - `createRepo` (true/false), `tracker` (`ado`, `gdrive`, or `jira` on a Jira install),
   - `architectTrigger` (`on-active` / `on-save` / `on-assignment`), `architectAssignee` (only for a particular person), `buildTrigger` (`after-architect` / `on-active`),
   - `logo` (true/false), `colors` (their words),
   - **`demo: true`** (always, in this playbook).

   This creates nothing. It returns a summary (with the name spelled out) and a confirm code.
9. Read that summary back in one breath, including the spelled-out name, e.g. "So: Rubber Duck, R U B B E R, D U C K: a rubber-duck debugging chat, Python and FastAPI with Postgres, GitHub repo and Azure DevOps, architect on save, dev and QA right after, a logo in yellow and navy. Shall I create it?"
   - On a clear **yes**: call `create_project` again with **exactly the same values** plus `confirm` = the code.
   - If they change anything: call it again without `confirm` (a new summary and code), and read that back.
   - On no: stop; nothing was created.
   - On a Jira install, if either call returns a NEEDS_* result (e.g. NEEDS_JIRA_SPACE), follow `get_playbook("jira-space")`. Then go back to this step: call `create_project` without `confirm` (with the `jiraSpaceKey` it asked for), read the new summary back, and confirm.
10. Tell them the result in one or two sentences: the story number, that the agents are setting it up now, and the address it will have (`https://<slug>.<apps domain>`, as `create_project` reports it). Mention that the first build takes a few minutes, and that they can ask "what's the status of <name>?" at any time (`project_status`).

## Deleting a demo

When the presenter says "delete the demo project <name>":
1. Call **`delete_demo_project`** with the project name and no `confirm`. It returns the exact list of what will be removed, including whether the GitHub repo will be deleted (that part is permanent).
2. Read the list back briefly and ask **"Shall I delete all of that?"**
3. Only after a clear yes, call `delete_demo_project` again with the `confirm` value it gave you, and report what was removed and anything it could not remove.

Only projects created as demos can be deleted this way. For any other project, say so and do nothing.

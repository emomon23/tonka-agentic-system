---
name: jira-space
title: Set up a Jira space for the agents
description: Create or prepare the Jira space a new project needs, in the user's browser with Claude in Chrome, when create_project can't do it with the agents' Jira account. Used whenever create_project returns NEEDS_JIRA_SPACE, NEEDS_TOKEN_ADMIN or NEEDS_LABELS.
roles: [owner, admin, member]
triggers: ["NEEDS_JIRA_SPACE", "NEEDS_TOKEN_ADMIN", "NEEDS_LABELS", "create the jira space", "set up the jira space"]
---

# Playbook: set up a Jira space for the agents

You are here because `create_project` returned a NEEDS_* result for a Jira project. That happens for any new project on a Jira install, demo or not. The agents' Jira account (its API token) is usually a normal user, not a Jira admin. It can't create spaces or change a space's settings, but the user can do that in their browser. You do it for them with Claude in Chrome, then call `create_project` again. Repeat until it stops returning NEEDS_* results.

**Rules that always apply:**
- **Do only what the result asks.** It names the space, the key, the account to add and the work types to fix. Use exactly those values, and the exact project name as spelled in the result.
- **One step at a time.** Tell the user what you're about to do, do it, and say what happened.
- **Never work around it.** Don't create stories by hand, don't pick another name on your own, and don't skip a step. If something fails or looks different from these steps, stop and tell the user what you saw.
- **Close the tabs you opened** when you're done.

## 1. Make sure Claude in Chrome works

Check that you have the browser tools (the Claude in Chrome tools, e.g. `tabs_context_mcp`). If you do, skip to step 2. If not, walk the user through this one step at a time, waiting for them to confirm each:
1. Install the **Claude in Chrome** extension from the Chrome Web Store. Sign in with the same Claude account they use here.
2. Keep Chrome open. The extension only works while Chrome is running.
3. Turn it on here:
   - **Claude Code:** type `/chrome` and enable it. If it offers "enabled by default", choose that. Otherwise start future sessions with `claude --chrome`, or resume this one with `claude --chrome --resume`. Tools added mid-session may need a restart.
   - **Claude Desktop:** turn on Chrome (the extension) in Settings.
4. The first time you act on their Atlassian site (`https://<site>.atlassian.net`), the extension may ask for permission for that site. They must allow it.

If the browser tools are still missing, stop. Tell the user Claude in Chrome isn't available and they can create the space themselves with the same steps, then ask you to continue.

## 2. Create the space (NEEDS_JIRA_SPACE)

In a **new tab**, open their Jira site, and make sure they're logged in:
1. Click **+** next to **Spaces** (or Projects > Create space).
2. Choose **Kanban**, then **Use template**.
3. Name: **exactly** the name from the result. Choose **Team-managed** if asked.
4. Key: the suggested key, if Jira accepts it. Otherwise note the key Jira shows.
5. **Next** / **Create**. Skip the extras: "I'll do this later" for agents or apps, and don't invite anyone.
6. Wait for the space to open ("Your space is ready"), and note its key.

If Jira says the name is already taken, the space exists, but the agents' account can't see it. Don't create a second one: do step 3 in that space instead.

## 3. Add the agents' account (always after step 2, and for NEEDS_TOKEN_ADMIN)

In the space: **Space settings > Access** (or People) > **Add people**:
- the account named in the result (name and email);
- role **Administrator**;
- click **Add**.

Without this, the agents can't create stories or set their labels.

## 4. Labels (NEEDS_LABELS)

The agents start on stories tagged `autobuild`, and in Jira tags are labels. Each work type the result names needs the Labels field.
- **Team-managed space:** **Space settings > Work types**, then for each type the result lists (e.g. Story, Task, Bug):
  - drag **Labels** from the right-hand fields list into the layout;
  - click **Save changes**.
- **Company-managed space:** this needs a Jira admin. Tell the user exactly that: the Labels field must be on the Create and Edit screens for those work types. Stop there.

## 5. Continue

Call `create_project` again with **exactly the same arguments as before**, plus what the result asked for:
- `jiraSpaceKey="<the space key>"` after creating or adopting a space;
- `convert=true` only if the user agreed to convert an existing space.

Then read the new result:
- another NEEDS_* result: do that step;
- `NEEDS_CONVERSION`: ask the user whether to convert the space;
- `BOOTSTRAP_FAILED`: tell the user and wait for them to type "retry";
- anything else: report it to the user.

# Staging and production

A project opts in with `staging: true` in its `hosting` (new projects get it when the installer's answer to "when main changes" is `staging`, through `NEW_PROJECT_STAGING`). Projects without it run as one instance, as before.

## Local hosting (`hosting: { kind: local, staging: true }`)

| | Staging | Production |
|---|---|---|
| Built from | the project folder (main, after each merge) | `<slug>.worktrees/release`, a worktree at the promoted commit |
| Compose project | `<slug>-staging` | `<slug>` |
| URL | `https://<slug>-staging.<APPS_DOMAIN>` | `https://<slug>.<APPS_DOMAIN>` (or `hostname`) |
| Secrets | `<slug>.env` (the `_dev` database) | `<slug>.prod.env` (the `<id>_prod` database, made on the first promotion) |

Each story's deploy step goes to staging. Production changes only on **promote**:

- Claude: `promote_to_production` (project, optional commit).
- Dashboard: the **Promote to production** button next to the project. It shows when staging is ahead of production.
- Only the owner, admins and the project's owner may promote.

Promote checks out the commit in the release worktree, has host-runner build it as production, and checks `/api/health`. If the build fails or the app is not healthy, production goes back to the previous production commit. Every attempt is recorded in the `deployments` table and shows in `project_status`.

## CI hosting (`hosting: { kind: cloudrun | ..., staging: true }`)

The code host's CI deploys main to staging as before. Promote tags the commit `release-YYYYMMDD-HHMMSS` and pushes the tag; the project's CI deploys tags to production.

## Engine pieces

- `src/deploy/index.ts`: `promote`, `recordDeployment`, `latestDeployment`.
- `host-runner/src/validate.ts`: `instanceOf` (env to compose project, folder, secrets).
- `src/provision/postgres.ts`: `provisionProjectDb({ production: true })`.
- DB schema 5: `deployments`.

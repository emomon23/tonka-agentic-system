# Team mode

One **team server** sets projects up and coordinates. Any number of **workers** (developers' laptops, spare machines) each work their own user's stories. `TEAM_ROLE` picks the role; the default, `standalone`, is one machine doing everything, as before.

| | standalone | server | worker |
|---|---|---|---|
| Sets projects up (bootstrap, create-repo) | yes | yes | no |
| Works stories | all | those no worker owns | its user's, and those reassigned to it |
| Team API, Team page (`/team`), merge lane | — | yes | uses the server's |
| Needs a public URL | for webhooks | yes (workers reach it) | no: outbound HTTPS only |

## Server
```env
TEAM_ROLE=server
ADMIN_TOKEN=...                        # admin calls to /api/team/*
TEAM_DATABASE_URL=postgres://...       # optional; empty = the engine's own SQLite
TEAM_MIN_WORKER_VERSION=0.4.0          # optional; default = the server's version
TEAM_HEARTBEAT_SEC=60                  # workers follow the server's value
```
For Postgres in the same compose project: `docker compose --profile team-db up -d team-db`, with `TEAM_DB_PASSWORD` set and `TEAM_DATABASE_URL=postgres://team:<password>@team-db:5432/team`.

The **Team page** (`/team`, for the owner and admins) shows:
- the workers, and whether each is online;
- every story in flight, with its worker, step, branch and cost;
- the merge lane and recent events.

From it you can create join codes, move a story to another worker and remove a worker.

## Worker
```env
TEAM_ROLE=worker
TEAM_SERVER_URL=https://agents.example.com
TEAM_TRACKER_USER=alex@example.com     # whose stories this worker works (tracker login, email or display name)
TEAM_WORKER_NAME=alex-laptop           # default: the hostname
TEAM_JOIN_CODE=join-...                # first start only; from the Team page
```
- **Tokens:** the worker uses its own tracker and code-host tokens (its user's PATs) and its own `ANTHROPIC_API_KEY`.
- **Joining:** on first start it joins with the code. It saves its identity in `data/team-worker.json` (mode 600), so the code isn't needed again.
- **Projects:** it copies the projects the server set up and clones their repos.
- **Polling:** it polls the tracker every `RECONCILE_INTERVAL_SEC`. It needs no webhooks and no tunnel.

## How a story moves
1. **Who works it.** A worker works a story when it is assigned to the worker's `TEAM_TRACKER_USER`. The server works stories assigned to nobody who has a worker.
2. **The lease.** Before running a story, the engine takes its lease from the server, so only one machine works a story at a time. A worker's heartbeat keeps its leases. The lease is given back when the story ships.
3. **Sleep and resume.**
   - A worker that misses three heartbeats shows as **offline**, and its stories as **paused**.
   - Its leases are **not** taken over automatically: when the laptop wakes, it notices the gap, polls at once, and the story continues from its last finished step on the same branch.
   - To move a story elsewhere, use **Move** on the Team page. The old worker drops it on its next heartbeat, and the new worker works it even if the story is still assigned to the old user.
4. **Merging.** The ship lane (bring in `main`, re-run checks, merge, deploy) holds a team-wide lock per project, so two machines never merge into the same repo at once. The lock is renewed while the lane runs and expires on its own if a machine dies.
5. **Versions.** The server refuses workers older than `TEAM_MIN_WORKER_VERSION` (at joining and at every heartbeat) and tells them to update.

## API (for scripts and the installer)
All paths are under `/api/team`. Admin calls use `Authorization: Bearer $ADMIN_TOKEN`; worker calls use the worker's token.
- `POST join-codes` (admin)
- `POST register`
- `POST heartbeat`
- `POST claim`, `POST release`
- `GET holder?story=`
- `POST locks/acquire`, `POST locks/release`
- `GET projects`
- `GET status` (admin)
- `POST reassign` (admin)
- `POST workers/:id/remove` (admin)

See `src/team/server.ts`.

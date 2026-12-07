# Security

## Reporting a vulnerability

Please report security problems privately through GitHub: **Security › Report a vulnerability** on this repository. Don't open a public issue. You'll get an answer within a few days.

## Keeping an install safe

- `.env` holds your tokens. The installer writes it readable only by you; never commit it. The install folder's `.gitignore` already excludes `.env`, `data/`, `logs/`, `runs/` and `routes/`.
- Give tokens the narrowest scope the setup page asks for, set expiry dates, and set a spend limit on your Anthropic key.
- Only `host-runner` has the Docker socket. It validates every app's compose file (no privileged containers, host networking, devices or extra capabilities) before running it.
- The dashboard and the Claude connector admit only registered users.
- If a token leaks, revoke it at the service first, then run `node agentic.mjs setup --reconfigure` with a new one.

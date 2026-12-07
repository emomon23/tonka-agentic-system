// A one-time web form on 127.0.0.1 for typing secrets, so they never pass through a chat
// with a coding agent: the agent runs the installer, the person opens the printed link.
// The link carries a random token; the form takes one submission and then the server stops.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { SecretSpec } from './lib.ts'

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const link = (s: string) => (/^https:\/\/[^\s"<>]+$/.test(s) ? `<a href="${esc(s)}" target="_blank" rel="noopener">${esc(s)}</a>` : esc(s))

export function formHtml(specs: SecretSpec[], token: string, errors: Record<string, string> = {}): string {
  const rows = specs
    .map(
      (s) =>
        `<fieldset><legend>${esc(s.label)}${s.optional ? ' <small>(optional)</small>' : ''}</legend>` +
        (s.page ? `<p>Make it at ${link(s.page)}</p>` : '') +
        `<p class="muted">${esc(s.scopes)}</p>` +
        (errors[s.name] ? `<p class="err">${esc(errors[s.name]!)}</p>` : '') +
        `<input type="password" name="${esc(s.name)}" autocomplete="off" spellcheck="false" aria-label="${esc(s.label)}"></fieldset>`,
    )
    .join('')
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agentic setup: secrets</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:44rem;margin:2rem auto;padding:0 1rem;color:#1d2433}fieldset{border:1px solid #d5dae3;border-radius:8px;margin:0 0 1rem;padding:.75rem 1rem}
legend{font-weight:600}input{width:100%;font:inherit;padding:.5rem;border:1px solid #b9c0cc;border-radius:6px;box-sizing:border-box}.muted{color:#566074;font-size:14px;margin:.25rem 0 .5rem}.err{color:#a4161a;font-weight:600}
button{font:inherit;padding:.6rem 1.2rem;border:0;border-radius:6px;background:#1d4ed8;color:#fff;cursor:pointer}</style></head><body>
<h1>Secrets for this install</h1><p>These go straight into the <code>.env</code> file on this computer (readable only by you). They are not sent to the coding agent.</p>
<form method="post" action="/submit?t=${esc(token)}">${rows}<button type="submit">Save</button></form></body></html>`
}

async function body(req: IncomingMessage): Promise<string> {
  let s = ''
  for await (const c of req) {
    s += c
    if (s.length > 64 * 1024) throw new Error('too large')
  }
  return s
}

// Serves the form until a submission passes `check`; resolves with the values.
// check returns errors per field; an empty object accepts.
export function collectSecretsViaWeb(
  specs: SecretSpec[],
  check: (values: Record<string, string>) => Promise<Record<string, string>>,
  onReady: (url: string) => void,
  o: { port?: number; timeoutMs?: number } = {},
): Promise<Record<string, string>> {
  const token = randomBytes(18).toString('base64url')
  const okToken = (t: string | null) => !!t && t.length === token.length && timingSafeEqual(Buffer.from(t), Buffer.from(token))
  return new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const send = (code: number, html: string) => {
        res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' })
        res.end(html)
      }
      if (!okToken(url.searchParams.get('t'))) return send(404, 'Not found')
      // Only this machine's browser, through the exact host we printed.
      if (req.headers.host !== `127.0.0.1:${(server.address() as { port: number }).port}`) return send(403, 'Forbidden')
      if (req.method === 'GET' && url.pathname === '/') return send(200, formHtml(specs, token))
      if (req.method === 'POST' && url.pathname === '/submit') {
        try {
          const values = Object.fromEntries([...new URLSearchParams(await body(req))].filter(([k]) => specs.some((s) => s.name === k)).map(([k, v]) => [k, v.trim()]))
          const errors = await check(values)
          if (Object.keys(errors).length) return send(400, formHtml(specs, token, errors))
          send(200, '<!doctype html><meta charset="utf-8"><title>Saved</title><p style="font:18px system-ui;margin:3rem">Saved. You can close this tab and go back to the setup.</p>')
          clearTimeout(timer)
          server.close()
          resolve(values)
        } catch (e) {
          send(400, esc((e as Error).message))
        }
        return
      }
      send(404, 'Not found')
    })
    const timer = setTimeout(() => {
      server.close()
      reject(new Error('nobody filled in the secrets form within 30 minutes'))
    }, o.timeoutMs ?? 30 * 60_000)
    server.listen(o.port ?? 0, '127.0.0.1', () => onReady(`http://127.0.0.1:${(server.address() as { port: number }).port}/?t=${token}`))
    server.on('error', reject)
  })
}

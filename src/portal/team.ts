import { escapeHtml } from '../util/html.js'

// The Team page (TEAM_ROLE=server): workers and whether they are online, the stories each
// one has in flight (paused when its worker is offline), the merge locks, recent team
// events, join codes for new workers, and reassigning a story to another worker.

export function teamPageHtml(product: string, allowed: boolean): string {
  const title = `${escapeHtml(product)}: team`
  if (!allowed) {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:system-ui,sans-serif;margin:3rem"><h1>Team</h1><p>Only the owner or an admin can see the team. <a href="/">Back to the portal</a></p></body></html>`
  }
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  :root { --ink:#1d2330; --mute:#5b6475; --line:#e3e6ec; --ok:#1f7a4d; --warn:#a15c00; --bad:#b42318; --bg:#f7f8fa }
  body { font-family: system-ui, sans-serif; color: var(--ink); background: var(--bg); margin: 0 }
  header { display:flex; align-items:center; gap:1rem; padding: .9rem 1.5rem; background:#fff; border-bottom:1px solid var(--line) }
  header h1 { font-size:1.15rem; margin:0 } header a { color: var(--mute); text-decoration:none; font-size:.9rem }
  main { max-width: 72rem; margin: 1.5rem auto; padding: 0 1.5rem }
  section { background:#fff; border:1px solid var(--line); border-radius:10px; padding:1rem 1.25rem; margin-bottom:1.25rem }
  h2 { font-size:1rem; margin:.1rem 0 .8rem } .mute { color: var(--mute); font-size:.85rem }
  table { width:100%; border-collapse: collapse; font-size:.9rem }
  th, td { text-align:left; padding:.45rem .5rem; border-top:1px solid var(--line); vertical-align: top }
  th { color: var(--mute); font-weight:600; border-top:0 }
  .pill { display:inline-block; padding:.05rem .5rem; border-radius:99px; font-size:.78rem; font-weight:600 }
  .on { background:#e3f4ea; color: var(--ok) } .off { background:#fdecea; color: var(--bad) } .paused { background:#fff3e0; color: var(--warn) }
  button, select, input { font: inherit; font-size:.85rem; padding:.3rem .6rem; border-radius:6px; border:1px solid #c9ced8; background:#fff }
  button { cursor:pointer } button.primary { background: var(--ink); color:#fff; border-color: var(--ink) }
  code { background:#f0f2f5; padding:.1rem .35rem; border-radius:4px }
  #msg { margin: 0 0 1rem; min-height:1.2rem; font-size:.9rem }
  .row { display:flex; gap:.5rem; align-items:center; flex-wrap: wrap }
</style></head>
<body>
<header><h1>Team</h1><a href="/">← Portal</a><span class="mute" id="ver"></span></header>
<main>
  <p id="msg" role="status"></p>
  <section>
    <h2>Workers</h2>
    <table><thead><tr><th>Worker</th><th>Works stories of</th><th>Status</th><th>Busy</th><th>Version</th><th>Last heartbeat</th><th></th></tr></thead><tbody id="workers"></tbody></table>
    <div class="row" style="margin-top:.9rem">
      <input id="note" placeholder="Who is it for? (optional)" maxlength="200">
      <button class="primary" id="join">New join code</button>
      <span class="mute">A new worker sets <code>TEAM_ROLE=worker</code>, <code>TEAM_SERVER_URL</code>, <code>TEAM_TRACKER_USER</code> and <code>TEAM_JOIN_CODE</code>.</span>
    </div>
    <p id="code"></p>
  </section>
  <section>
    <h2>Stories in flight</h2>
    <p class="mute">A story stays with its worker while that worker sleeps, and continues on the same branch when it wakes. Reassign it if it should move.</p>
    <table><thead><tr><th>Story</th><th>Worker</th><th>Status</th><th>Step</th><th>Branch</th><th>Cost</th><th>Reassign</th></tr></thead><tbody id="leases"></tbody></table>
  </section>
  <section>
    <h2>Merge lane</h2>
    <table><thead><tr><th>Lock</th><th>Held by</th><th>Until</th></tr></thead><tbody id="locks"></tbody></table>
  </section>
  <section>
    <h2>Recent team events</h2>
    <table><thead><tr><th>When</th><th>Event</th><th>Worker</th><th>Story</th><th>Detail</th></tr></thead><tbody id="events"></tbody></table>
  </section>
</main>
<script>
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 90 ? s + ' s ago' : s < 5400 ? Math.round(s / 60) + ' min ago' : s < 172800 ? Math.round(s / 3600) + ' h ago' : Math.round(s / 86400) + ' days ago' }
const when = (t) => new Date(t).toLocaleString()
const msg = (t, bad) => { const m = document.getElementById('msg'); m.textContent = t || ''; m.style.color = bad ? 'var(--bad)' : 'var(--ok)' }
async function post(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status))
  return j
}
let workers = []
async function load() {
  const r = await fetch('/api/team-view')
  if (r.status === 401) { location.href = '/'; return }
  const s = await r.json()
  workers = s.workers
  document.getElementById('ver').textContent = 'server v' + s.version + ' · workers need v' + s.minWorkerVersion + '+'
  document.getElementById('workers').innerHTML = s.workers.map((w) =>
    '<tr><td><b>' + esc(w.name) + '</b><div class="mute">' + esc(w.id) + '</div></td><td>' + (esc(w.tracker_user) || '<span class="mute">stories no worker owns</span>') + '</td>' +
    '<td><span class="pill ' + (w.online ? 'on">online' : 'off">offline') + '</span></td><td>' + (w.id === 'server' ? '' : w.busy + ' / ' + w.slots) + '</td><td>' + esc(w.version) + '</td>' +
    '<td>' + (w.id === 'server' ? '' : ago(w.last_seen)) + '</td><td>' + (w.id === 'server' ? '' : '<button data-remove="' + esc(w.id) + '">Remove</button>') + '</td></tr>').join('')
  document.getElementById('leases').innerHTML = s.leases.length ? s.leases.map((l) =>
    '<tr><td>' + esc(l.title || l.story) + '<div class="mute">' + esc(l.story) + '</div></td><td>' + esc(l.worker) + (l.paused ? ' <span class="pill paused">paused: worker offline</span>' : '') + '</td>' +
    '<td>' + esc(l.status) + '</td><td>' + esc(l.step) + '</td><td>' + (l.branch ? '<code>' + esc(l.branch) + '</code>' : '') + '</td><td>$' + Number(l.costUsd || 0).toFixed(2) + '</td>' +
    '<td><div class="row"><select data-story="' + esc(l.story) + '">' + workers.filter((w) => w.id !== l.workerId).map((w) => '<option value="' + esc(w.id) + '">' + esc(w.name) + '</option>').join('') + '</select>' +
    '<button data-reassign="' + esc(l.story) + '">Move</button></div></td></tr>').join('') : '<tr><td colspan="7" class="mute">Nothing in flight.</td></tr>'
  document.getElementById('locks').innerHTML = s.locks.length ? s.locks.map((k) => '<tr><td>' + esc(k.name) + '</td><td>' + esc(k.holder) + '</td><td>' + when(k.expires_at) + '</td></tr>').join('') : '<tr><td colspan="3" class="mute">No merges running.</td></tr>'
  const name = (id) => (workers.find((w) => w.id === id) || {}).name || id || ''
  document.getElementById('events').innerHTML = s.events.map((e) => '<tr><td>' + ago(e.at) + '</td><td>' + esc(e.kind) + '</td><td>' + esc(name(e.worker_id)) + '</td><td>' + esc(e.story) + '</td><td>' + esc(e.detail) + '</td></tr>').join('')
}
document.addEventListener('click', async (ev) => {
  const t = ev.target
  try {
    if (t.id === 'join') {
      const r = await post('/api/team-view/join-code', { note: document.getElementById('note').value })
      document.getElementById('code').innerHTML = 'Join code: <code>' + esc(r.code) + '</code> <span class="mute">' + esc(r.message) + '</span>'
    } else if (t.dataset.remove) {
      if (!window.confirm('Remove this worker? Its token stops working and its stories are freed.')) return
      msg((await post('/api/team-view/remove', { workerId: t.dataset.remove })).message)
    } else if (t.dataset.reassign) {
      const sel = document.querySelector('select[data-story="' + CSS.escape(t.dataset.reassign) + '"]')
      if (!sel || !sel.value) return msg('No other worker to move it to.', true)
      msg((await post('/api/team-view/reassign', { story: t.dataset.reassign, workerId: sel.value })).message)
    } else return
    await load()
  } catch (e) { msg(e.message, true) }
})
load().catch((e) => msg(e.message, true))
setInterval(() => load().catch(() => {}), 15000)
</script>
</body></html>`
}

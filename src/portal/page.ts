import { brand } from '../brand.js'
import { escapeHtml } from '../util/html.js'
// The portal's single page. Plain HTML/CSS/JS, no build step; it polls /api/state.
// (Client code avoids backticks and "${" so it can live in this String.raw template.)

export function portalHtml(): string {
  return PAGE.replaceAll('Tonka Source Agents', escapeHtml(brand.product))
}

const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tonka Source Agents</title>
<style>
:root{
  --bg:#f6f6f3;--card:#fff;--text:#1a1a1a;--muted:#646460;--line:#e3e3de;--soft:#f0f0ec;
  --accent:#1f4f8f;--ok:#1d7a46;--okbg:#e5f4ea;--warn:#8a5a00;--warnbg:#fbf0d9;--bad:#b42318;--badbg:#fde8e6;
  --run:#1f4f8f;--runbg:#e6eefa;--idle:#5f5f5a;--idlebg:#ecece8;
}
@media (prefers-color-scheme:dark){:root{
  --bg:#121212;--card:#1b1b1b;--text:#eeeeea;--muted:#a3a39d;--line:#303030;--soft:#232323;
  --accent:#8db4ee;--ok:#6fd39a;--okbg:#17301f;--warn:#f0c46a;--warnbg:#33290f;--bad:#ff8f84;--badbg:#3a1714;
  --run:#8db4ee;--runbg:#16253b;--idle:#b0b0aa;--idlebg:#2a2a2a;
}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:var(--accent)}
header{display:flex;align-items:center;gap:16px;flex-wrap:wrap;padding:14px 20px;border-bottom:1px solid var(--line);background:var(--card);position:sticky;top:0;z-index:5}
header h1{font-size:16px;margin:0;font-weight:650;letter-spacing:.01em}
header .sp{flex:1}
header .me{color:var(--muted)}
main{padding:16px 20px 60px;max-width:1500px;margin:0 auto}
button{font:inherit;cursor:pointer;border:1px solid var(--line);background:var(--card);color:var(--text);border-radius:7px;padding:5px 11px}
button:hover{border-color:var(--accent)}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--card)}
button.danger{color:var(--bad)}
button:disabled{opacity:.5;cursor:default}
input,select,textarea{font:inherit;color:var(--text);background:var(--card);border:1px solid var(--line);border-radius:7px;padding:6px 9px}
textarea{width:100%;min-height:70px;resize:vertical}
.bar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:4px 0 14px}
.bar input[type=search]{flex:1;min-width:220px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:14px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 12px}
.tile .k{color:var(--muted);font-size:12px}.tile .v{font-size:20px;font-weight:650;font-variant-numeric:tabular-nums}
.projects{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}
.proj{display:flex;align-items:center;gap:8px;background:var(--card);border:1px solid var(--line);border-radius:999px;padding:4px 6px 4px 12px}
.proj button{padding:2px 9px;border-radius:999px;font-size:12px}
.wrap{background:var(--card);border:1px solid var(--line);border-radius:10px;overflow-x:auto}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top;white-space:nowrap}
th{font-size:12px;color:var(--muted);font-weight:600;background:var(--soft);position:sticky;top:0}
td.title{white-space:normal;min-width:220px;max-width:420px}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
tr.row{cursor:pointer}
tr.row:hover td{background:var(--soft)}
tr.row.open td{background:var(--soft);border-bottom-color:transparent}
.badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:12px;font-weight:600}
.s-running,.s-queued{color:var(--run);background:var(--runbg)}
.s-shipped,.s-split{color:var(--ok);background:var(--okbg)}
.s-pr-open,.s-needs-info,.s-held,.s-interrupted,.s-waiting,.s-planned{color:var(--warn);background:var(--warnbg)}
.s-blocked,.s-deploy-failed,.s-failed{color:var(--bad);background:var(--badbg)}
.s-ok{color:var(--ok);background:var(--okbg)}
.s-demo{color:var(--run);background:var(--runbg)}
.muted{color:var(--muted)}
.err{color:var(--bad)}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--run);margin-right:6px;animation:pulse 1.4s infinite}
@keyframes pulse{50%{opacity:.25}}
@media (prefers-reduced-motion:reduce){.dot{animation:none}}
td.detail{padding:0 10px 16px;background:var(--soft);white-space:normal}
.panel{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px;display:grid;gap:14px}
.facts{display:flex;flex-wrap:wrap;gap:6px 22px}
.facts div{min-width:120px}.facts .k{color:var(--muted);font-size:12px}
.errbox{background:var(--badbg);color:var(--bad);border-radius:8px;padding:10px 12px;white-space:pre-wrap;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;max-height:260px;overflow:auto}
.panel h3{font-size:13px;margin:0 0 6px}
.panel table th{position:static}
.panel td{white-space:nowrap}
.panel td.e{white-space:pre-wrap;max-width:520px;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--bad)}
details summary{cursor:pointer;font-weight:600;font-size:13px}
details pre{white-space:pre-wrap;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;margin:6px 0 0}
.actions{display:grid;gap:8px}
.actions .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
#toast{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);background:var(--text);color:var(--bg);padding:9px 14px;border-radius:8px;max-width:90vw;display:none;z-index:10}
.empty{padding:40px;text-align:center;color:var(--muted)}
.trig{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin-bottom:14px;display:grid;gap:10px;max-width:640px}
.trig h3{font-size:14px;margin:0}
.trig label{display:grid;gap:4px;font-size:13px;font-weight:600}
.trig select,.trig input{max-width:100%}
.trig .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.proj .tt{color:var(--muted);font-size:12px}
.site a{white-space:nowrap}
.pbar{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:0 0 10px}
.pbar select{min-width:200px;font-weight:600}
.plinks{display:flex;gap:6px 14px;flex-wrap:wrap;align-items:center}
.plinks a{white-space:nowrap}
.pbar .sp{flex:1}
.pactions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.pactions button{padding:3px 10px;font-size:13px}
.gear{font-size:16px;line-height:1;padding:3px 9px}
.trig h4{font-size:13px;margin:6px 0 0}
.env{display:grid;grid-template-columns:minmax(90px,160px) 1fr auto;gap:6px;margin-bottom:6px}
.banner{background:var(--warnbg);color:var(--warn);border-radius:8px;padding:8px 12px;margin-bottom:12px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
@media (max-width:700px){header,main{padding-left:16px;padding-right:16px}.hide-sm{display:none}}
</style>
</head>
<body>
<header>
  <h1>Tonka Source Agents</h1>
  <span id="live" class="muted"></span>
  <span class="sp"></span>
  <a id="agentslink" href="/agents" hidden style="margin-right:.75rem">Agents</a>
  <a id="runbookslink" href="/runbooks" hidden style="margin-right:.75rem">Runbooks</a>
  <a id="teamlink" href="/team" hidden style="margin-right:.75rem">Team</a>
  <a id="accesslink" href="/access" hidden style="margin-right:.75rem">Access</a>
  <span class="me" id="me"></span>
  <form method="post" action="/logout" style="margin:0"><button type="submit">Sign out</button></form>
</header>
<main>
  <div id="banner"></div>
  <div class="tiles" id="tiles"></div>
  <div class="pbar">
    <select id="fproject" aria-label="Project"><option value="">All projects</option></select>
    <span id="plinks" class="plinks"></span>
    <span class="sp"></span>
    <span id="pactions" class="pactions"></span>
  </div>
  <div id="settings"></div>
  <div class="bar">
    <input type="search" id="q" placeholder="Search story number, title, project, person, agent or error" aria-label="Search">
    <select id="fstatus" aria-label="Status">
      <option value="">Any status</option>
      <option value="active">Running or queued</option>
      <option value="problem">Needs attention</option>
      <option value="planned">Planned (waiting for Active)</option>
      <option value="shipped">Shipped</option>
    </select>
  </div>
  <div class="wrap"><table>
    <thead><tr>
      <th>Story</th><th>Title</th><th>Project</th><th class="hide-sm">Created by</th><th>Assigned to</th><th>Status</th><th>Agent</th><th>Deployed</th>
      <th class="hide-sm">Created</th><th class="hide-sm">Started</th><th>Updated</th><th class="num cost">Cost</th>
    </tr></thead>
    <tbody id="rows"><tr><td colspan="12" class="empty">Loading...</td></tr></tbody>
  </table></div>
</main>
<div id="toast" role="status"></div>
<script>
(function () {
  var state = null, open = {}, details = {}, drafts = {}, lastRows = null;
  var $ = function (id) { return document.getElementById(id) };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c] }) };
  var key = function (s) { return s.projectId + ':' + s.workItemId + ':' + s.kind };
  var money = function (n) { return n == null ? '' : '$' + Number(n).toFixed(2) };
  var when = function (t) {
    if (!t) return '';
    var d = new Date(t); if (isNaN(d)) return '';
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  };
  var ago = function (t) {
    if (!t) return '';
    var s = Math.max(0, (Date.now() - new Date(t).getTime()) / 1000);
    if (s < 60) return Math.floor(s) + 's ago'; if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago'; return Math.floor(s / 86400) + 'd ago';
  };
  var dur = function (a, b) {
    if (!a) return '';
    var ms = (b ? new Date(b) : new Date()).getTime() - new Date(a).getTime();
    if (!(ms >= 0)) return '';
    var s = Math.round(ms / 1000);
    if (s < 60) return s + 's'; if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
    return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
  };
  var LABEL = { running: 'Running', queued: 'Queued', held: 'Held (paused)', interrupted: 'Interrupted', 'needs-info': 'Needs info',
    blocked: 'Blocked', 'deploy-failed': 'Deploy failed', shipped: 'Shipped', 'pr-open': 'PR open', waiting: 'Waiting', planned: 'Planned (waiting for Active)', split: 'Split', ok: 'OK', failed: 'Failed' };
  var badge = function (s) { return '<span class="badge s-' + esc(s) + '">' + esc(LABEL[s] || s) + '</span>' };
  var client = function () { return state && state.me.role === 'client' };
  var toast = function (msg) { var t = $('toast'); t.textContent = msg; t.style.display = 'block'; clearTimeout(toast.h); toast.h = setTimeout(function () { t.style.display = 'none' }, 5000) };

  function api(method, url, body) {
    return fetch(url, { method: method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' })
      .then(function (r) { return r.json().catch(function () { return {} }).then(function (j) { if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j }) });
  }

  function adoLink(s) {
    if (s.docUrl) return s.docUrl;
    if (!s.workItemId || !state) return '';
    // Jira, GitHub Issues and other trackers: the engine looks the story's page up.
    if (/^[a-z]+:/.test(s.projectId || '') || !state.org) return '/open/' + encodeURIComponent(s.projectId) + '/' + s.workItemId;
    return 'https://dev.azure.com/' + encodeURIComponent(state.org) + '/' + encodeURIComponent(s.project) + '/_workitems/edit/' + s.workItemId;
  }
  // The project's page in its tracker (Azure DevOps; other trackers have no project link here).
  function trackerUrl(p) {
    if (/^[a-z]+:/.test(p.id) || !state.org) return '';
    return 'https://dev.azure.com/' + encodeURIComponent(state.org) + '/' + encodeURIComponent(p.name);
  }
  var span = function (ms) {
    if (ms == null || !(ms >= 0)) return '';
    var s = Math.round(ms / 1000);
    if (s < 60) return s + 's'; if (s < 3600) return Math.floor(s / 60) + 'm';
    if (s < 86400) return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
    return Math.floor(s / 86400) + 'd ' + Math.floor((s % 86400) / 3600) + 'h';
  };
  var num = function (n) { return n ? Number(n).toLocaleString() : '0' };
  function deployCell(s) {
    if (s.deploy) {
      var ok = s.deploy.conclusion === 'success' || s.deploy.conclusion === 'no-workflow' || s.deploy.conclusion === 'skipped';
      var t = ok ? 'Yes' : esc(s.deploy.conclusion);
      return s.deploy.url ? '<a href="' + esc(s.deploy.url) + '" target="_blank" rel="noopener" class="' + (ok ? '' : 'err') + '" onclick="event.stopPropagation()">' + t + '</a>' : '<span class="' + (ok ? '' : 'err') + '">' + t + '</span>';
    }
    if (s.appUrl) return '<a href="' + esc(s.appUrl) + '" target="_blank" rel="noopener" onclick="event.stopPropagation()">Live</a>';
    if (s.prUrl) return '<a href="' + esc(s.prUrl) + '" target="_blank" rel="noopener" onclick="event.stopPropagation()">PR</a>';
    return '<span class="muted">No</span>';
  }
  function agentCell(s) {
    if (s.current) return '<span class="dot"></span>' + esc(s.current);
    if (s.lastStep) return '<span class="muted">' + esc(s.lastStep) + '</span>';
    return '<span class="muted">-</span>';
  }

  function matches(s) {
    var q = $('q').value.trim().toLowerCase(), fp = $('fproject').value, fs = $('fstatus').value;
    if (fp && s.projectId !== fp) return false;
    if (fs === 'active' && ['running', 'queued', 'held', 'interrupted', 'waiting'].indexOf(s.status) < 0) return false;
    if (fs === 'problem' && ['blocked', 'deploy-failed', 'needs-info', 'interrupted'].indexOf(s.status) < 0) return false;
    if (fs === 'shipped' && ['shipped', 'pr-open'].indexOf(s.status) < 0) return false;
    if (fs === 'planned' && s.status !== 'planned') return false;
    if (!q) return true;
    var hay = ['#' + s.workItemId, String(s.workItemId), s.title, s.project, s.createdBy, s.assignedTo, s.status, LABEL[s.status], s.current, s.lastStep, s.error, s.branch]
      .concat(s.steps.map(function (x) { return x.name + ' ' + (x.error || '') })).join(' ').toLowerCase();
    return q.split(/ +/).every(function (w) { return hay.indexOf(w) >= 0 });
  }

  function renderTop() {
    $('me').textContent = state.me.email + ' (' + (state.me.accessLabel || state.me.role) + ')';
    var all = state.stories, cost = 0, todayCost = 0, start = new Date(); start.setHours(0, 0, 0, 0);
    all.forEach(function (s) {
      cost += s.costUsd || 0;
      s.steps.forEach(function (x) { if (x.costUsd && new Date(x.startedAt) >= start) todayCost += x.costUsd });
    });
    var count = function (f) { return all.filter(f).length };
    var tiles = [
      ['Running now', count(function (s) { return s.status === 'running' }) + (state.workers ? ' of ' + state.workers.slots + ' slots' : '')],
      ['Waiting', count(function (s) { return s.status === 'waiting' })],
      ['Queued', count(function (s) { return s.status === 'queued' || s.status === 'held' })],
      ['Needs attention', count(function (s) { return ['blocked', 'deploy-failed', 'needs-info', 'interrupted'].indexOf(s.status) >= 0 })],
      ['Shipped', count(function (s) { return s.status === 'shipped' || s.status === 'pr-open' })]
    ];
    if (!client()) tiles.push(['Agent cost today', money(todayCost)], ['Agent cost (all shown)', money(cost)]);
    $('tiles').innerHTML = tiles.map(function (t) { return '<div class="tile"><div class="k">' + esc(t[0]) + '</div><div class="v">' + esc(t[1]) + '</div></div>' }).join('');

    var admin = state.me.role === 'owner' || state.me.role === 'admin';
    $('banner').innerHTML = (state.allPaused
      ? '<div class="banner"><b>All agents are paused.</b>' + (admin ? ' <button data-act="resume-all">Resume all</button>' : '') + '</div>'
      : '') + (state.workers && state.workers.draining
      ? '<div class="banner"><b>Draining:</b> running stories finish, nothing new starts (usually before a restart).' + (admin ? ' <button data-act="undrain">Stop draining</button>' : '') + '</div>'
      : '');
    $('teamlink').hidden = !(state.team && admin);
    $('agentslink').hidden = !state.agents;
    $('accesslink').hidden = state.me.role !== 'owner';
    $('runbookslink').hidden = !(state.runbooks && admin);
    var sel = $('fproject'), cur = sel.value;
    sel.innerHTML = '<option value="">All projects</option>' + state.projects.map(function (p) { return '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>' }).join('');
    sel.value = cur;
    if (sel.value !== cur) closeSettings();
    renderProjectBar();
    document.querySelectorAll('.cost').forEach(function (el) { el.style.display = client() ? 'none' : '' });
    var running = all.filter(function (s) { return s.status === 'running' });
    $('live').innerHTML = running.length ? '<span class="dot"></span>' + esc(running.map(function (s) { return '#' + s.workItemId + ' ' + (s.current || '') }).join(', ')) : 'Idle';
  }

  // Beside the project select: the chosen project's links (site, environments, repo,
  // tracker), its state, and its actions (pause, promote, settings).
  function projectOf(id) { return state && id ? state.projects.filter(function (x) { return x.id === id })[0] : null }
  function renderProjectBar() {
    var p = projectOf($('fproject').value), admin = state.me.role === 'owner' || state.me.role === 'admin';
    var links = [], acts = [];
    var a = function (href, text, title) { links.push('<a href="' + esc(href) + '" target="_blank" rel="noopener" title="' + esc(title || href) + '">' + esc(text) + ' \u2197</a>') };
    if (p) {
      if (p.siteUrl) a(p.siteUrl, 'Site');
      (p.links || []).forEach(function (l) { a(l.url, l.name) });
      if (p.repoUrl) a(p.repoUrl, 'Repo');
      if (trackerUrl(p)) a(trackerUrl(p), 'Azure DevOps');
      if (!links.length) links.push('<span class="muted">No links yet' + (p.canEditTriggers ? '. Add environments with \u2699' : '') + '</span>');
      if (p.demo) acts.push('<span class="badge s-demo">demo</span>');
      if (p.hostedHere && p.visibility === 'private') acts.push('<span class="badge s-held" title="Only people signed in to this dashboard with access to the project can open the site">private site</span>');
      if (p.hostedHere && p.visibility === 'unpublished') acts.push('<span class="badge s-failed" title="Nobody can open the site (404)">site unpublished</span>');
      if (p.status !== 'active') acts.push('<span class="badge s-' + (p.status === 'failed' ? 'failed' : 'running') + '">' + esc(p.status) + '</span>');
      if (p.envs && p.envs.staging) {
        var same = p.envs.production && p.envs.production.sha.indexOf(p.envs.staging.sha.slice(0, 7)) === 0;
        acts.push('<span class="muted" title="staging ' + esc(p.envs.staging.sha) + (p.envs.production ? ', production ' + esc(p.envs.production.sha) : '') + '">' +
          (same ? 'staging = production' : 'staging ' + esc(p.envs.staging.sha.slice(0, 8)) + (p.envs.production ? ', production ' + esc(p.envs.production.sha.slice(0, 8)) : ', nothing in production yet')) + '</span>');
        if (p.canEditTriggers && !same) acts.push('<button data-act="promote" data-p="' + esc(p.id) + '" data-sha="' + esc(p.envs.staging.sha) + '">Promote to production</button>');
      }
      if (p.access === 'read') acts.push(p.paused ? '<span class="badge s-held">paused</span>' : '');
      else acts.push(p.paused ? '<span class="badge s-held">paused</span><button data-act="resume" data-p="' + esc(p.id) + '">Resume</button>'
                         : '<button data-act="pause" data-p="' + esc(p.id) + '">Pause</button>');
      if (p.access === 'read') acts.push('<span class="muted">read-only</span>');
      if (p.canEditTriggers && p.status === 'active') acts.push('<button class="gear" data-act="settings" data-p="' + esc(p.id) + '" title="Project settings" aria-label="Settings for ' + esc(p.name) + '">\u2699</button>');
    } else if (admin && !state.allPaused && state.projects.length) {
      acts.push('<button data-act="pause-all" class="danger">Pause all</button>');
    }
    if (admin) acts.push('<a href="/api/report.csv" title="Every story with its times, cost, tokens, rework and size">Report (CSV)</a>');
    $('plinks').innerHTML = links.join('');
    $('pactions').innerHTML = acts.join('');
  }

  function renderRows() {
    var list = state.stories.filter(matches);
    if (!list.length) { lastRows = null; $('rows').innerHTML = '<tr><td colspan="12" class="empty">' + (state.stories.length ? 'No stories match.' : 'No stories yet.') + '</td></tr>'; return; }
    var html = list.map(function (s) {
      var k = key(s), isOpen = !!open[k];
      var row = '<tr class="row' + (isOpen ? ' open' : '') + '" data-k="' + esc(k) + '">' +
        '<td>' + (s.workItemId ? '<a href="' + esc(adoLink(s)) + '" target="_blank" rel="noopener" onclick="event.stopPropagation()">#' + s.workItemId + '</a>' : '-') + (s.kind === 'setup' ? ' <span class="muted">setup</span>' : '') + '</td>' +
        '<td class="title">' + (s.title ? esc(s.title) : '<span class="muted">Story #' + s.workItemId + '</span>') + (s.error && !isOpen ? '<div class="err" style="font-size:12px">' + esc(s.error.split('\n')[0].slice(0, 140)) + '</div>' : '') + '</td>' +
        '<td>' + esc(s.project) + '</td>' +
        '<td class="hide-sm">' + esc(s.createdBy || '') + '</td>' +
        '<td>' + (s.assignedTo ? esc(s.assignedTo) : '<span class="muted">-</span>') + '</td>' +
        '<td>' + badge(s.status) + (s.waiting && s.status !== 'queued' && s.status !== 'held' ? ' <span class="muted">+' + s.waiting + ' queued</span>' : '') + '</td>' +
        '<td>' + agentCell(s) + '</td>' +
        '<td>' + deployCell(s) + '</td>' +
        '<td class="hide-sm">' + esc(when(s.createdAt)) + '</td>' +
        '<td class="hide-sm">' + esc(when(s.startedAt)) + '</td>' +
        '<td title="' + esc(when(s.updatedAt)) + '" data-ago="' + s.updatedAt + '"></td>' +
        '<td class="num cost"' + (client() ? ' style="display:none"' : '') + '>' + money(s.costUsd) + '</td></tr>';
      return row + (isOpen ? '<tr><td colspan="12" class="detail">' + detailHtml(s, details[k]) + '</td></tr>' : '');
    }).join('');
    // Nothing changed: leave the table alone, so open sections, scroll and selection stay.
    if (html === lastRows) { updateAgo(); return; }
    lastRows = html;
    // Keep what the reader had open, scrolled and typed across the re-render.
    var openD = {}, scroll = {};
    document.querySelectorAll('#rows details[data-d]').forEach(function (d) { if (d.open) openD[d.getAttribute('data-d')] = true });
    document.querySelectorAll('#rows [data-scroll]').forEach(function (el) { if (el.scrollTop || el.scrollLeft) scroll[el.getAttribute('data-scroll')] = [el.scrollTop, el.scrollLeft] });
    document.querySelectorAll('textarea[data-k]').forEach(function (t) { drafts[t.getAttribute('data-k')] = t.value });
    $('rows').innerHTML = html;
    document.querySelectorAll('#rows details[data-d]').forEach(function (d) { if (openD[d.getAttribute('data-d')]) d.open = true });
    document.querySelectorAll('#rows [data-scroll]').forEach(function (el) { var p = scroll[el.getAttribute('data-scroll')]; if (p) { el.scrollTop = p[0]; el.scrollLeft = p[1] } });
    document.querySelectorAll('textarea[data-k]').forEach(function (t) { var d = drafts[t.getAttribute('data-k')]; if (d) t.value = d });
    updateAgo();
  }

  function updateAgo() {
    document.querySelectorAll('#rows [data-ago]').forEach(function (td) { td.textContent = ago(Number(td.getAttribute('data-ago'))) });
  }

  function detailHtml(s, d) {
    var k = key(s), facts = [];
    var f = function (label, v) { if (v) facts.push('<div><div class="k">' + esc(label) + '</div>' + v + '</div>') };
    f('Created', esc(when(s.createdAt)));
    f('Created by', esc(s.createdBy || ''));
    f('Assigned to', esc(s.assignedTo || ''));
    f('Agents started', esc(when(s.startedAt)));
    f('Last update', esc(when(s.updatedAt)));
    if (!client()) f('Total cost', money(s.costUsd));
    f('Fix rounds', s.fixRounds ? String(s.fixRounds) : '');
    f('Branch', s.branch ? '<code>' + esc(s.branch) + '</code>' : '');
    f('Merge', s.mergeSha ? '<code>' + esc(s.mergeSha.slice(0, 8)) + '</code>' : '');
    f('Deploy', s.deploy ? (s.deploy.url ? '<a href="' + esc(s.deploy.url) + '" target="_blank" rel="noopener">' + esc(s.deploy.conclusion) + '</a>' : esc(s.deploy.conclusion)) + (s.deploy.sha ? ' <code>' + esc(s.deploy.sha.slice(0, 8)) + '</code>' : '') : '');
    f('Pull request', s.prUrl ? '<a href="' + esc(s.prUrl) + '" target="_blank" rel="noopener">open</a>' : '');
    f('App', s.appUrl ? '<a href="' + esc(s.appUrl) + '" target="_blank" rel="noopener">' + esc(s.appUrl) + '</a>' : '');
    f('Commits', s.commits.length ? String(s.commits.length) : '');
    f('Story', s.workItemId ? '<a href="' + esc(adoLink(s)) + '" target="_blank" rel="noopener">' + (s.docUrl || /^[a-z]+:/.test(s.projectId || '') || !state.org ? '' : 'Azure DevOps ') + '#' + s.workItemId + '</a>' : '');

    var html = '<div class="panel"><div class="facts">' + facts.join('') + '</div>';
    if (s.error) html += '<div><h3>' + (s.status === 'needs-info' ? 'Waiting for information' : s.status === 'waiting' ? 'Waiting for other stories' : 'Error') + '</h3><div class="errbox">' + esc(s.error) + '</div></div>';

    var m = s.metrics;
    if (m) {
      var mf = [];
      var g = function (label, v) { if (v) mf.push('<div><div class="k">' + esc(label) + '</div>' + esc(v) + '</div>') };
      g('Lead time (created to shipped)', span(m.leadTimeMs));
      g('Waited in the queue', span(m.queueWaitMs));
      g('Waited on people', m.humanWaitMs ? span(m.humanWaitMs) : '');
      g('Architect', span(m.stageMs.architect)); g('Build', span(m.stageMs.build)); g('QA and fixes', span(m.stageMs.qa));
      g('Merge / PR', span(m.stageMs.ship)); g('Deploy', span(m.stageMs.deploy));
      g('Tokens in / out', m.tokens.input || m.tokens.output ? num(m.tokens.input) + ' / ' + num(m.tokens.output) : '');
      g('Cache read / write', m.tokens.cacheRead || m.tokens.cacheWrite ? num(m.tokens.cacheRead) + ' / ' + num(m.tokens.cacheWrite) : '');
      g('Models', Object.keys(m.models).map(function (k) { return k + ' ' + money(m.models[k].costUsd) }).join(', '));
      g('Runs / retries', m.runs ? m.runs + ' / ' + m.retries : '');
      g('Failed checks', m.qaFailures ? String(m.qaFailures) : '');
      g('Questions asked', m.needsInfo ? m.questions + ' (' + m.needsInfo + 'x)' : '');
      g('Code', m.code ? m.code.files + ' files, +' + num(m.code.added) + ' -' + num(m.code.removed) + ', ' + m.code.testFiles + ' test files' : '');
      if (mf.length || m.blocks.length) {
        html += '<details data-d="' + esc(k + '|metrics') + '"><summary>Metrics</summary><div class="facts" style="margin-top:8px">' + mf.join('') + '</div>' +
          (m.blocks.length ? '<div style="margin-top:8px"><div class="k muted">Stopped ' + m.blocks.length + 'x</div>' + m.blocks.map(function (b) { return '<div class="muted">' + esc(when(b.at)) + ': ' + esc(b.reason) + '</div>' }).join('') + '</div>' : '') +
          '</details>';
      }
    }

    if (s.steps.length) {
      html += '<div><h3>Agents and steps</h3><div style="overflow-x:auto" data-scroll="' + esc(k + '|steps') + '"><table><thead><tr><th>Step</th><th>Status</th><th>Started</th><th>Finished</th><th class="num">Duration</th>' +
        (client() ? '' : '<th class="num">Cost</th>') + '<th>Error</th></tr></thead><tbody>' +
        s.steps.map(function (x) {
          var st = x.status === 'running' ? (s.current === x.name ? 'running' : 'interrupted') : x.status;
          return '<tr><td>' + (st === 'running' ? '<span class="dot"></span>' : '') + esc(x.name) + '</td><td>' + badge(st) + '</td><td>' + esc(when(x.startedAt)) + '</td><td>' + esc(when(x.finishedAt)) +
            '</td><td class="num">' + esc(st === 'interrupted' ? '' : dur(x.startedAt, x.finishedAt)) + '</td>' + (client() ? '' : '<td class="num">' + (x.costUsd != null ? money(x.costUsd) : '') + '</td>') +
            '<td class="e">' + esc((x.error || '').slice(0, 600)) + '</td></tr>';
        }).join('') + '</tbody></table></div></div>';
    } else if (s.status !== 'queued' && s.status !== 'held') {
      html += '<div class="muted">No step timeline for this story (it ran before step tracking was added). Totals are shown above.</div>';
    }

    var sums = Object.keys(s.summaries || {});
    if (sums.length) html += '<div><h3>Agent summaries</h3>' + sums.map(function (n) { return '<details data-d="' + esc(k + '|sum:' + n) + '"><summary>' + esc(n) + '</summary><pre data-scroll="' + esc(k + '|pre:' + n) + '">' + esc(s.summaries[n]) + '</pre></details>' }).join('') + '</div>';

    if (d && d.events && d.events.length) {
      html += '<details data-d="' + esc(k + '|events') + '"><summary>Webhook events (' + d.events.length + ')</summary><div style="overflow-x:auto" data-scroll="' + esc(k + '|events') + '"><table><thead><tr><th>Received</th><th>Rev</th><th>Type</th><th>Status</th><th>Outcome</th></tr></thead><tbody>' +
        d.events.map(function (e) { return '<tr><td>' + esc(when(e.receivedAt)) + '</td><td>' + e.rev + '</td><td>' + esc(e.eventType) + '</td><td>' + esc(e.status) + '</td><td class="e" style="color:inherit">' + esc((e.outcome || e.error || '').slice(0, 300)) + '</td></tr>' }).join('') +
        '</tbody></table></div></details>';
    }

    var readOnly = state.projects.some(function (p) { return p.id === s.projectId && p.access === 'read' });
    if (s.workItemId && !readOnly) {
      var canRerun = ['blocked', 'deploy-failed', 'needs-info', 'interrupted'].indexOf(s.status) >= 0;
      var canStop = ['running', 'queued', 'held', 'interrupted', 'waiting'].indexOf(s.status) >= 0;
      html += '<div class="actions"><h3>Actions</h3>';
      if (canRerun) {
        html += '<textarea data-k="' + esc(k) + '" placeholder="Optional: what to change or answer. It is added to the story before the agents run again."></textarea>' +
          '<div class="row"><button class="primary" data-act="retry" data-k="' + esc(k) + '">' + (s.status === 'deploy-failed' ? 'Check the deploy again' : 'Update and rerun') + '</button>' +
          (canStop ? '<button class="danger" data-act="stop" data-k="' + esc(k) + '">Stop</button>' : '') + '</div>';
      } else if (canStop) {
        html += '<div class="row"><button class="danger" data-act="stop" data-k="' + esc(k) + '">Stop this story</button><span class="muted">The agents stop at their next step.</span></div>';
      } else {
        html += '<div class="muted">' + (s.status === 'shipped' ? 'Shipped. For more changes, create a new story.' : s.status === 'split' ? 'Split into smaller stories; see the Azure DevOps comment. It resolves when they have all shipped.' : 'Nothing to do right now.') + '</div>';
      }
      html += '</div>';
    }
    return html + '</div>';
  }

  function find(k) { return state.stories.filter(function (s) { return key(s) === k })[0] }

  function loadDetail(s) {
    var k = key(s);
    api('GET', '/api/story/' + encodeURIComponent(s.projectId) + '/' + s.workItemId).then(function (d) {
      var changed = JSON.stringify(d) !== JSON.stringify(details[k]);
      details[k] = d;
      if (open[k] && changed) renderRows();
    }).catch(function () {});
  }

  function refresh() {
    return api('GET', '/api/state').then(function (j) {
      state = j; renderTop(); renderRows();
      Object.keys(open).forEach(function (k) { var s = find(k); if (s && s.workItemId && !client()) loadDetail(s) });
    }).catch(function (e) {
      if (/Signed out/.test(e.message)) { location.reload(); return; }
      $('live').textContent = 'Connection problem: ' + e.message;
    });
  }

  // ---- project settings (\u2699; outside the auto-refreshed bar, so typing isn't lost) ----
  var setFor = null, setData = null;
  var ARCH = [['on-active', 'When the story is Active (default)'], ['on-save', 'When a new story is saved'], ['on-assignment', 'When the story is assigned']];
  var BUILD = [['after-architect', 'No gate: right after the architect (default)'], ['on-active', 'When the story is set Active (New \u2192 Active)']];
  var VIS = [['public', 'Public: anyone can open it'], ['private', 'Private: only people signed in to this dashboard with access to the project'], ['unpublished', 'Unpublished: nobody can open it (404); the app keeps running']];
  var PR = [['pr', 'On: open a pull request, a person merges it (default)'], ['auto', 'Off: merge and deploy by itself']];
  var opts = function (list, cur) { return list.map(function (o) { return '<option value="' + o[0] + '"' + (o[0] === cur ? ' selected' : '') + '>' + esc(o[1]) + '</option>' }).join('') };
  function closeSettings() { setFor = null; setData = null; $('settings').innerHTML = '' }
  function openSettings(id) {
    if (setFor === id) { closeSettings(); return; }
    setFor = id; setData = null;
    $('settings').innerHTML = '<div class="trig"><span class="muted">Loading settings...</span></div>';
    api('GET', '/api/project/' + encodeURIComponent(id) + '/settings').then(function (d) {
      if (setFor !== id) return;
      setData = d; setData.envs = (d.links || []).map(function (l) { return { name: l.name, url: l.url } });
      drawSettings();
    }, function (e) { closeSettings(); toast(e.message) });
  }
  function readEnvs() {
    if (!setData) return;
    document.querySelectorAll('#envs .env').forEach(function (row, i) {
      setData.envs[i] = { name: row.querySelector('[data-f=name]').value, url: row.querySelector('[data-f=url]').value };
    });
  }
  function envRows() {
    return setData.envs.length ? setData.envs.map(function (e, i) {
      return '<div class="env"><input data-f="name" placeholder="Dev, QA, Staging, Prod..." value="' + esc(e.name) + '" aria-label="Environment name">' +
        '<input data-f="url" type="url" placeholder="https://..." value="' + esc(e.url) + '" aria-label="Environment URL">' +
        '<button data-act="env-del" data-i="' + i + '" aria-label="Remove ' + esc(e.name || 'environment') + '">Remove</button></div>';
    }).join('') : '<div class="muted">None.</div>';
  }
  function drawSettings() {
    var p = projectOf(setFor), d = setData;
    if (!p || !d) { closeSettings(); return; }
    var t = d.triggers;
    $('settings').innerHTML = '<div class="trig"><h3>\u2699 ' + esc(p.name) + ' settings</h3>' +
      '<h4>Gates</h4><div class="muted">When the agents move a story forward. Only stories tagged <b>autobuild</b> are picked up.</div>' +
      '<label>Architect gate: when the architect starts<select id="t-arch">' + opts(ARCH, t.architect.on) + '</select></label>' +
      '<label id="t-who-l">Assigned to (empty = anyone)<input id="t-who" type="text" placeholder="e.g. Jane Doe or jane@example.com" value="' + esc(t.architect.assignee || '') + '"></label>' +
      '<label>Developer gate: when the developer and QA agents start<select id="t-build">' + opts(BUILD, t.build.on) + '</select></label>' +
      '<label>PR gate: before a finished story goes into the main branch<select id="t-pr"' + (d.mergeMode ? '' : ' disabled') + '>' + opts(PR, d.mergeMode || 'pr') + '</select></label>' +
      '<div class="muted">' + (d.mergeError ? 'The PR gate can\'t be read: ' + esc(d.mergeError) : 'The PR gate is saved in the repo (.agents/project.yaml), so it applies from the next story.') + '</div>' +
      '<h4>Site</h4>' + (d.hostedHere
        ? '<label>Who can see the site<select id="t-vis"' + (d.canSetVisibility ? '' : ' disabled') + '>' + opts(VIS, d.visibility || 'public') + '</select></label>' +
          '<div class="muted">' + (d.canSetVisibility ? 'Applies right away to the site on this machine' + (p.siteUrl ? ' (' + esc(p.siteUrl) + ')' : '') + '.' : 'Only the owner or an admin can change this.') + '</div>'
        : '<div class="muted">This project\'s site isn\'t hosted on this machine, so who can see it is set where it is hosted.</div>') +
      '<h4>Environments</h4><div class="muted">Links shown beside the project, e.g. Dev, QA, Staging, Prod.</div>' +
      '<div id="envs">' + envRows() + '</div><div class="row"><button data-act="env-add">+ Add environment</button></div>' +
      '<div class="row"><button class="primary" data-act="set-save" data-p="' + esc(p.id) + '">Save settings</button><button data-act="set-close">Cancel</button></div></div>';
    var sync = function () { $('t-who-l').style.display = $('t-arch').value === 'on-assignment' ? '' : 'none' };
    $('t-arch').addEventListener('change', sync); sync();
  }

  document.addEventListener('click', function (ev) {
    var b = ev.target.closest('button[data-act]');
    if (b) {
      ev.stopPropagation();
      var act = b.getAttribute('data-act'), k = b.getAttribute('data-k'), s = k ? find(k) : null, p;
      if (act === 'retry' && s) {
        var t = document.querySelector('textarea[data-k="' + CSS.escape(k) + '"]');
        p = api('POST', '/api/story/' + encodeURIComponent(s.projectId) + '/' + s.workItemId + '/retry', { text: t ? t.value : '' }).then(function (r) { drafts[k] = ''; if (t) t.value = ''; return r });
      } else if (act === 'stop' && s) {
        if (!window.confirm('Stop story #' + s.workItemId + '? The agents stop at their next step.')) return;
        p = api('POST', '/api/story/' + encodeURIComponent(s.projectId) + '/' + s.workItemId + '/stop', {});
      } else if (act === 'pause' || act === 'resume') {
        p = api('POST', '/api/project/' + encodeURIComponent(b.getAttribute('data-p')) + '/pause', { paused: act === 'pause' });
      } else if (act === 'promote') {
        if (!window.confirm('Put staging (' + b.getAttribute('data-sha').slice(0, 8) + ') into production?')) return;
        p = api('POST', '/api/project/' + encodeURIComponent(b.getAttribute('data-p')) + '/promote', { sha: b.getAttribute('data-sha') });
      } else if (act === 'settings') {
        openSettings(b.getAttribute('data-p')); return;
      } else if (act === 'set-close') {
        closeSettings(); return;
      } else if (act === 'env-add') {
        readEnvs(); setData.envs.push({ name: '', url: '' }); $('envs').innerHTML = envRows();
        var ins = document.querySelectorAll('#envs [data-f=name]'); if (ins.length) ins[ins.length - 1].focus();
        return;
      } else if (act === 'env-del') {
        readEnvs(); setData.envs.splice(Number(b.getAttribute('data-i')), 1); $('envs').innerHTML = envRows(); return;
      } else if (act === 'set-save') {
        readEnvs();
        var arch = $('t-arch').value, pr = $('t-pr').value;
        var body = {
          architect: arch, assignee: arch === 'on-assignment' ? $('t-who').value.trim() : '', build: $('t-build').value,
          links: setData.envs.filter(function (e) { return e.name.trim() || e.url.trim() }).map(function (e) { return { name: e.name.trim(), url: e.url.trim() } })
        };
        if (setData.mergeMode && pr !== setData.mergeMode) body.mergeMode = pr;
        var vis = $('t-vis');
        if (vis && !vis.disabled && vis.value !== (setData.visibility || 'public')) {
          if (vis.value === 'unpublished' && !window.confirm('Unpublish the site? Nobody, signed in or not, will be able to open it until you publish it again.')) return;
          body.visibility = vis.value;
        }
        p = api('POST', '/api/project/' + encodeURIComponent(b.getAttribute('data-p')) + '/settings', body)
          .then(function (r) { closeSettings(); return r });
      } else if (act === 'undrain') {
        p = api('POST', '/api/drain', { draining: false });
      } else if (act === 'pause-all' || act === 'resume-all') {
        if (act === 'pause-all' && !window.confirm('Pause the agents on every project?')) return;
        p = api('POST', '/api/pause-all', { paused: act === 'pause-all' });
      }
      if (p) { b.disabled = true; p.then(function (r) { toast(r.message || 'Done.') }, function (e) { toast(e.message) }).then(function () { b.disabled = false; refresh() }); }
      return;
    }
    var tr = ev.target.closest('tr.row');
    if (tr && !ev.target.closest('a')) {
      var k2 = tr.getAttribute('data-k');
      if (open[k2]) delete open[k2]; else { open[k2] = true; var s2 = find(k2); if (s2 && s2.workItemId && !client()) loadDetail(s2); }
      renderRows();
    }
  });
  ['q', 'fproject', 'fstatus'].forEach(function (id) { $(id).addEventListener('input', function () { if (state) renderRows() }) });
  $('fproject').addEventListener('input', function () { if (!state) return; if (setFor && setFor !== $('fproject').value) closeSettings(); renderProjectBar() });
  refresh();
  // Don't refresh while someone is typing or has text selected in the table.
  var selecting = function () {
    var sel = window.getSelection ? window.getSelection() : null;
    return !!sel && String(sel).length > 0 && !!sel.anchorNode && $('rows').contains(sel.anchorNode);
  };
  setInterval(function () { if (!document.hidden && !document.activeElement.matches('textarea') && !selecting()) refresh() }, 5000);
  setInterval(updateAgo, 15000);
})();
</script>
</body>
</html>`

// status: a status page with no page. Services are checked by OUTBOUND HTTP GET
// from this machine (nothing listens for inbound traffic). Outages and
// recoveries become drafts in the outbox; nothing auto-posts.
import { logAction, plain, plainAll, getSetting, setSetting, str, num, bool, obj, enumOf, queueDraft, owner, clip } from '../vendor/siteless-core/index.mjs';

export const SEVERITIES = ['minor', 'major', 'critical'];
export const STATES = ['investigating', 'identified', 'monitoring', 'resolved'];

const schema = `
CREATE TABLE IF NOT EXISTS status_services (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, url TEXT NOT NULL,
  expect_status INTEGER NOT NULL DEFAULT 200, keyword TEXT, timeout_ms INTEGER NOT NULL DEFAULT 10000,
  fail_threshold INTEGER NOT NULL DEFAULT 2, allow_private INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS status_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, service_id INTEGER NOT NULL REFERENCES status_services(id) ON DELETE CASCADE,
  at INTEGER NOT NULL, ok INTEGER NOT NULL, http_status INTEGER, latency_ms INTEGER, error TEXT
);
CREATE INDEX IF NOT EXISTS status_checks_svc ON status_checks(service_id, id);
CREATE TABLE IF NOT EXISTS status_incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT, service_id INTEGER REFERENCES status_services(id) ON DELETE SET NULL,
  title TEXT NOT NULL, severity TEXT NOT NULL, state TEXT NOT NULL, auto INTEGER NOT NULL DEFAULT 0,
  opened_at INTEGER NOT NULL, resolved_at INTEGER
);
CREATE TABLE IF NOT EXISTS status_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT, incident_id INTEGER NOT NULL REFERENCES status_incidents(id),
  at INTEGER NOT NULL, state TEXT NOT NULL, note TEXT NOT NULL
);
`;

// --- outbound URL safety (the bot could be talked into probing internal hosts) ---
function ipv4Private(h) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}
export function checkUrl(raw, allowPrivate = false) {
  let u;
  try { u = new URL(raw); } catch { throw new Error(`not a valid URL: ${raw}`); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('only http and https URLs can be checked');
  if (u.username || u.password) throw new Error('do not put credentials in a health-check URL');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const internal = host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local') || ipv4Private(host) || host.includes(':');
  if (internal && !allowPrivate) throw new Error(`${host} is a local/private address; pass allow_private: true only if the owner wants to monitor an internal host`);
  return u.toString();
}

function svc(ctx, name) {
  const s = plain(ctx.db.prepare('SELECT * FROM status_services WHERE name = ?').get(String(name)));
  if (!s) throw new Error(`no monitored service "${name}"`);
  return s;
}
function incident(ctx, id) {
  const i = plain(ctx.db.prepare('SELECT * FROM status_incidents WHERE id = ?').get(id));
  if (!i) throw new Error(`no incident #${id}`);
  return i;
}
const brand = (ctx) => getSetting(ctx.db, 'status_brand', 'Our service');
const statusLink = (ctx) => getSetting(ctx.db, 'status_link', '');

export function outageText(ctx, inc, serviceName) {
  const link = statusLink(ctx);
  return clip(`[${inc.severity.toUpperCase()}] ${serviceName || brand(ctx)}: ${inc.title}. We are investigating and will post updates here.${link ? ' ' + link : ''}`, 270);
}
export function resolvedText(ctx, inc, serviceName) {
  return clip(`[RESOLVED] ${serviceName || brand(ctx)}: ${inc.title}. Everything is working normally again. Thanks for your patience.`, 270);
}

function addUpdate(ctx, incId, state, note) {
  ctx.db.prepare('INSERT INTO status_updates (incident_id, at, state, note) VALUES (?, ?, ?, ?)').run(incId, ctx.now(), state, note);
}

function openIncident(ctx, { serviceId, serviceName, title, severity, auto }, actor) {
  const r = ctx.db.prepare('INSERT INTO status_incidents (service_id, title, severity, state, auto, opened_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(serviceId ?? null, title, severity, 'investigating', auto ? 1 : 0, ctx.now());
  const id = Number(r.lastInsertRowid);
  addUpdate(ctx, id, 'investigating', title);
  logAction(ctx.db, actor, 'status_open_incident', { id, serviceName, severity, auto }, ctx.now());
  const inc = incident(ctx, id);
  const draft = queueDraft(ctx, { service: 'status', kind: 'post', text: outageText(ctx, inc, serviceName), ref: `incident:${id}` }, actor);
  return { incident: inc, draft };
}

function resolveIncident(ctx, inc, note, actor) {
  ctx.db.prepare("UPDATE status_incidents SET state = 'resolved', resolved_at = ? WHERE id = ?").run(ctx.now(), inc.id);
  addUpdate(ctx, inc.id, 'resolved', note || 'Resolved');
  logAction(ctx.db, actor, 'status_resolve_incident', { id: inc.id }, ctx.now());
  const name = inc.service_id ? plain(ctx.db.prepare('SELECT name FROM status_services WHERE id = ?').get(inc.service_id))?.name : null;
  const draft = queueDraft(ctx, { service: 'status', kind: 'post', text: resolvedText(ctx, inc, name), ref: `incident:${inc.id}` }, actor);
  return { incident: incident(ctx, inc.id), draft };
}

async function probe(ctx, s) {
  const started = ctx.now();
  try {
    const res = await ctx.fetch(s.url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(s.timeout_ms), headers: { 'User-Agent': 'siteless-status/0.1 (health check)' } });
    const latency = Math.max(0, ctx.now() - started);
    let ok = res.status === s.expect_status;
    let error = ok ? null : `expected HTTP ${s.expect_status}, got ${res.status}`;
    if (ok && s.keyword) {
      const body = typeof res.text === 'function' ? (await res.text()).slice(0, 200000) : '';
      if (!body.includes(s.keyword)) { ok = false; error = 'keyword not found in response'; }
    }
    return { ok, http_status: res.status, latency_ms: latency, error };
  } catch (err) {
    return { ok: false, http_status: null, latency_ms: null, error: clip(err.name === 'TimeoutError' ? `timed out after ${s.timeout_ms} ms` : err.message, 200) };
  }
}

async function checkOne(ctx, s, actor) {
  const r = await probe(ctx, s);
  ctx.db.prepare('INSERT INTO status_checks (service_id, at, ok, http_status, latency_ms, error) VALUES (?, ?, ?, ?, ?, ?)')
    .run(s.id, ctx.now(), r.ok ? 1 : 0, r.http_status, r.latency_ms, r.error);
  const recent = ctx.db.prepare('SELECT ok FROM status_checks WHERE service_id = ? ORDER BY id DESC LIMIT ?').all(s.id, s.fail_threshold);
  const streakDown = recent.length >= s.fail_threshold && recent.every((x) => !x.ok);
  const open = plain(ctx.db.prepare("SELECT * FROM status_incidents WHERE service_id = ? AND state != 'resolved' ORDER BY id DESC LIMIT 1").get(s.id));
  const out = { service: s.name, ...r };
  if (!r.ok && streakDown && !open) {
    const { incident: inc, draft } = openIncident(ctx, { serviceId: s.id, serviceName: s.name, title: `${s.name} is not responding as expected (${r.error})`, severity: 'major', auto: true }, actor);
    out.openedIncident = inc.id; out.draft = draft.queued;
  } else if (r.ok && open?.auto) {
    const { draft } = resolveIncident(ctx, open, `Automatic check passed (HTTP ${r.http_status})`, actor);
    out.resolvedIncident = open.id; out.draft = draft.queued;
  } else if (r.ok && open) {
    out.note = `check passed, but manual incident #${open.id} is still open; resolve it with status_resolve_incident when you are sure`;
  }
  return out;
}

const commands = [
  {
    name: 'status_configure',
    description: 'Set the brand name used in posts and an optional public link (e.g. your X profile) appended to outage posts.',
    inputSchema: obj({ brand: str('name shown in posts'), link: str('optional https link added to outage posts') }),
    run(ctx, a) {
      if (a.brand) setSetting(ctx.db, 'status_brand', clip(a.brand, 60));
      if (a.link !== undefined) { if (a.link && !/^https:\/\//.test(a.link)) throw new Error('link must start with https://'); setSetting(ctx.db, 'status_link', a.link); }
      logAction(ctx.db, owner(ctx), 'status_configure', a, ctx.now());
      return { brand: brand(ctx), link: statusLink(ctx) || null };
    },
  },
  {
    name: 'status_add_service',
    description: 'Monitor a service by outbound HTTP GET. Private/local addresses are refused unless allow_private is true.',
    inputSchema: obj({
      name: str('short name, e.g. api'), url: str('http(s) URL to GET'),
      expect_status: num('expected HTTP status (default 200)'), keyword: str('optional text that must appear in the body'),
      timeout_ms: num('default 10000'), fail_threshold: num('consecutive failures before an incident opens (default 2)'),
      allow_private: bool('allow local/private hosts (default false)'),
    }, ['name', 'url']),
    run(ctx, a) {
      if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(a.name)) throw new Error('name must be 1-40 of a-z, 0-9, _ -');
      const url = checkUrl(a.url, a.allow_private);
      const timeout = Math.min(Math.max(a.timeout_ms ?? 10000, 500), 60000);
      const thr = Math.min(Math.max(a.fail_threshold ?? 2, 1), 10);
      ctx.db.prepare('INSERT INTO status_services (name, url, expect_status, keyword, timeout_ms, fail_threshold, allow_private, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(a.name, url, a.expect_status ?? 200, a.keyword ?? null, timeout, thr, a.allow_private ? 1 : 0, ctx.now());
      logAction(ctx.db, owner(ctx), 'status_add_service', { name: a.name, url }, ctx.now());
      return svc(ctx, a.name);
    },
  },
  {
    name: 'status_remove_service',
    description: 'Stop monitoring a service (its check history is deleted; incidents are kept).',
    inputSchema: obj({ name: str('service name') }, ['name']),
    run(ctx, a) {
      const s = svc(ctx, a.name);
      ctx.db.prepare('DELETE FROM status_services WHERE id = ?').run(s.id);
      logAction(ctx.db, owner(ctx), 'status_remove_service', { name: a.name }, ctx.now());
      return { removed: a.name };
    },
  },
  {
    name: 'status_list_services',
    description: 'List monitored services with their latest check result.',
    inputSchema: obj({}),
    run(ctx) {
      return plainAll(ctx.db.prepare('SELECT * FROM status_services ORDER BY name').all()).map((s) => {
        const last = plain(ctx.db.prepare('SELECT at, ok, http_status, latency_ms, error FROM status_checks WHERE service_id = ? ORDER BY id DESC LIMIT 1').get(s.id));
        return { ...s, last: last ? { ...last, ok: !!last.ok, at: new Date(last.at).toISOString() } : null };
      });
    },
  },
  {
    name: 'status_check',
    description: 'Run health checks now (all services, or one). A failure streak opens an incident and drafts an outage post; recovery resolves automatic incidents and drafts a resolved post. Drafts still need queue_approve.',
    inputSchema: obj({ name: str('optional single service') }),
    async run(ctx, a) {
      const list = a.name ? [svc(ctx, a.name)] : plainAll(ctx.db.prepare('SELECT * FROM status_services ORDER BY name').all());
      const results = [];
      for (const s of list) results.push(await checkOne(ctx, s, 'status-checker'));
      return { checked: results.length, results };
    },
  },
  {
    name: 'status_open_incident',
    description: 'Open an incident by hand (optionally tied to a monitored service) and draft an outage post for approval.',
    inputSchema: obj({ title: str('what is wrong, in plain words'), severity: enumOf(SEVERITIES, 'default major'), service: str('optional monitored service name') }, ['title']),
    run(ctx, a) {
      const s = a.service ? svc(ctx, a.service) : null;
      return openIncident(ctx, { serviceId: s?.id, serviceName: s?.name, title: clip(a.title, 160), severity: a.severity || 'major', auto: false }, owner(ctx));
    },
  },
  {
    name: 'status_update_incident',
    description: 'Add an update to an open incident (investigating, identified, monitoring). Optionally draft the update as an X post.',
    inputSchema: obj({ id: num('incident id'), state: enumOf(STATES.filter((s) => s !== 'resolved'), 'new state'), note: str('what changed'), draft_post: bool('also queue an X post (default false)') }, ['id', 'state', 'note']),
    run(ctx, a) {
      const inc = incident(ctx, a.id);
      if (inc.state === 'resolved') throw new Error(`incident #${a.id} is already resolved`);
      ctx.db.prepare('UPDATE status_incidents SET state = ? WHERE id = ?').run(a.state, a.id);
      addUpdate(ctx, a.id, a.state, clip(a.note, 500));
      logAction(ctx.db, owner(ctx), 'status_update_incident', { id: a.id, state: a.state }, ctx.now());
      const out = { incident: incident(ctx, a.id) };
      if (a.draft_post) out.draft = queueDraft(ctx, { service: 'status', kind: 'post', text: clip(`[UPDATE] ${inc.title}: ${a.note}`, 270), ref: `incident:${a.id}` }, owner(ctx));
      return out;
    },
  },
  {
    name: 'status_resolve_incident',
    description: 'Resolve an incident and draft a resolved post for approval.',
    inputSchema: obj({ id: num('incident id'), note: str('optional resolution note') }, ['id']),
    run(ctx, a) {
      const inc = incident(ctx, a.id);
      if (inc.state === 'resolved') throw new Error(`incident #${a.id} is already resolved`);
      return resolveIncident(ctx, inc, a.note, owner(ctx));
    },
  },
  {
    name: 'status_list_incidents',
    description: 'List incidents (open by default) with their updates.',
    inputSchema: obj({ all: bool('include resolved incidents') }),
    run(ctx, a) {
      const rows = plainAll(ctx.db.prepare(`SELECT * FROM status_incidents ${a.all ? '' : "WHERE state != 'resolved'"} ORDER BY id DESC`).all());
      return rows.map((i) => ({ ...i, updates: plainAll(ctx.db.prepare('SELECT at, state, note FROM status_updates WHERE incident_id = ? ORDER BY id').all(i.id)) }));
    },
  },
  {
    name: 'status_summary',
    description: 'One-line health of every service plus open incidents and 24h uptime from recorded checks.',
    inputSchema: obj({}),
    run(ctx) {
      const since = ctx.now() - 24 * 3600 * 1000;
      const services = plainAll(ctx.db.prepare('SELECT * FROM status_services ORDER BY name').all()).map((s) => {
        const last = ctx.db.prepare('SELECT ok FROM status_checks WHERE service_id = ? ORDER BY id DESC LIMIT 1').get(s.id);
        const agg = ctx.db.prepare('SELECT COUNT(*) AS n, SUM(ok) AS up FROM status_checks WHERE service_id = ? AND at >= ?').get(s.id, since);
        return { name: s.name, state: last ? (last.ok ? 'up' : 'down') : 'unchecked', uptime24h: agg.n ? Math.round((agg.up / agg.n) * 1000) / 10 : null, checks24h: agg.n };
      });
      const openIncidents = ctx.db.prepare("SELECT COUNT(*) AS n FROM status_incidents WHERE state != 'resolved'").get().n;
      return { overall: services.some((s) => s.state === 'down') || openIncidents ? 'degraded' : 'operational', services, openIncidents };
    },
  },
];

export default { name: 'status', schema, commands, instructions: 'status: health checks are outbound GETs only; never set allow_private unless the owner asks.' };

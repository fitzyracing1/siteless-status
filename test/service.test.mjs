import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testCtx, fakeFetch } from './helpers.mjs';
import { checkUrl } from '../src/service.mjs';

test('health-check URLs: http(s) only, no credentials, private hosts need allow_private', () => {
  assert.equal(checkUrl('https://api.example.com/health'), 'https://api.example.com/health');
  assert.throws(() => checkUrl('ftp://example.com'), /only http/);
  assert.throws(() => checkUrl('https://u:p@example.com'), /credentials/);
  for (const h of ['http://localhost:8080', 'http://127.0.0.1', 'http://10.1.2.3', 'http://192.168.1.1', 'http://172.20.0.1', 'http://169.254.169.254/latest', 'http://[::1]/', 'http://db.internal/']) assert.throws(() => checkUrl(h), /private/, h);
  assert.equal(checkUrl('http://localhost:8080/', true), 'http://localhost:8080/');
});

test('failure streak opens an incident + outage draft; recovery resolves it + resolved draft; nothing posts', async () => {
  let up = true;
  const f = fakeFetch([['api.example.com', () => (up ? { status: 200, text: 'OK healthy' } : { status: 503 })]]);
  const { run } = testCtx({ fetch: f });
  await run('status_configure', { brand: 'Acme' });
  await run('status_add_service', { name: 'api', url: 'https://api.example.com/health', keyword: 'healthy', fail_threshold: 2 });
  let r = await run('status_check', {});
  assert.equal(r.results[0].ok, true);
  up = false;
  r = await run('status_check', {});
  assert.equal(r.results[0].ok, false);
  assert.equal(r.results[0].openedIncident, undefined, 'one failure is below the threshold');
  r = await run('status_check', {});
  assert.ok(r.results[0].openedIncident);
  let q = await run('queue_list', { status: 'pending' });
  assert.equal(q.length, 1);
  assert.match(q[0].text, /^\[MAJOR\] api: api is not responding/);
  r = await run('status_check', {});
  assert.equal(r.results[0].openedIncident, undefined, 'no duplicate incident while one is open');
  assert.equal((await run('status_summary', {})).overall, 'degraded');
  up = true;
  r = await run('status_check', {});
  assert.ok(r.results[0].resolvedIncident);
  q = await run('queue_list', { status: 'pending' });
  assert.equal(q.length, 2);
  assert.match(q[1].text, /^\[RESOLVED\]/);
  const sum = await run('status_summary', {});
  assert.equal(sum.overall, 'operational');
  assert.equal(sum.services[0].checks24h, 5);
  assert.ok(f.calls.every((c) => c.init.method === 'GET' && c.init.redirect === 'manual'));
  const log = await run('siteless_audit_log', { prefix: 'status_' });
  assert.equal(log.verify.ok, true);
});

test('keyword missing and network errors count as failures', async () => {
  const f = fakeFetch([['a.example.com', { status: 200, text: 'maintenance' }], ['b.example.com', new Error('ECONNREFUSED')]]);
  const { run } = testCtx({ fetch: f });
  await run('status_add_service', { name: 'a', url: 'https://a.example.com', keyword: 'healthy', fail_threshold: 1 });
  await run('status_add_service', { name: 'b', url: 'https://b.example.com', fail_threshold: 1 });
  const r = await run('status_check', {});
  assert.match(r.results[0].error, /keyword/);
  assert.match(r.results[1].error, /ECONNREFUSED/);
  assert.equal((await run('status_list_incidents', {})).length, 2);
});

test('manual incidents: open, update with optional post, resolve; checks never auto-resolve a manual incident', async () => {
  const f = fakeFetch([['api.example.com', { status: 200 }]]);
  const { run } = testCtx({ fetch: f });
  await run('status_add_service', { name: 'api', url: 'https://api.example.com' });
  const { incident } = await run('status_open_incident', { title: 'Slow checkout', severity: 'minor', service: 'api' });
  await run('status_update_incident', { id: incident.id, state: 'identified', note: 'Database index rebuilt', draft_post: true });
  const r = await run('status_check', { name: 'api' });
  assert.match(r.results[0].note, /manual incident/);
  await run('status_resolve_incident', { id: incident.id, note: 'fixed' });
  await assert.rejects(run('status_resolve_incident', { id: incident.id }), /already resolved/);
  const [inc] = await run('status_list_incidents', { all: true });
  assert.deepEqual(inc.updates.map((u) => u.state), ['investigating', 'identified', 'resolved']);
  assert.equal((await run('queue_list', {})).length, 3);
});

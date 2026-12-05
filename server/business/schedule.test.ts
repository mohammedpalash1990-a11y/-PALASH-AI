import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { handleBusinessHooks, handleBusinessRoutes } from './http.ts';
import type { BusinessContext } from './http.ts';
import { parseScheduleInput } from './schedule.ts';

async function setup(ai = true) {
  const db = new PGlite();
  await db.exec(`CREATE TABLE agent_settings (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE activity_logs (id BIGSERIAL PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, details JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT now());`);
  const pool = { async query(t: string, p?: unknown[]) { const r = await db.query(t, p as any[]); return { rows: r.rows as any[], rowCount: r.affectedRows ?? r.rows.length }; } };
  const sent: any[] = [];
  const state = { stop: false, ai: '' };
  const ctx: BusinessContext = {
    pool,
    json: (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json' } }),
    getIntegrationConfig: async (p) => (p === 'whatsapp_business' ? { accessToken: 't', phoneNumberId: '1' } : null),
    isEmergencyStop: async () => state.stop,
    fetchImpl: (async (u: any, i: any) => { sent.push(JSON.parse(i.body)); return new Response('{}', { status: 200 }); }) as typeof fetch,
    generateText: ai ? async () => state.ai : undefined,
    now: () => new Date(),
    identity: { email: 'o@x', role: 'owner' },
  };
  const call = async (h: typeof handleBusinessHooks, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const url = new URL(`https://t.test${path}`);
    const res = await h(new Request(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), url, ctx);
    assert.ok(res);
    return { status: res.status, body: (await res.json()) as any };
  };
  return { ctx, call, sent, state };
}

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

test('schedule input validation', () => {
  const now = new Date();
  assert.equal(parseScheduleInput({ kind: 'reminder', runAt: inMinutes(5), body: 'Call supplier' }, now).ok, true);
  assert.equal(parseScheduleInput({ kind: 'reminder', runAt: inMinutes(-30), body: 'x' }, now).ok, false);
  assert.equal(parseScheduleInput({ kind: 'reminder', runAt: 'nonsense', body: 'x' }, now).ok, false);
  assert.equal(parseScheduleInput({ kind: 'reminder', runAt: inMinutes(5), body: ' ' }, now).ok, false);
  assert.equal(parseScheduleInput({ kind: 'message', runAt: inMinutes(5), body: 'hi', channel: 'whatsapp', recipient: '12' }, now).ok, false);
  assert.equal(parseScheduleInput({ kind: 'message', runAt: inMinutes(5), body: 'hi', channel: 'sms', recipient: '966500000000' }, now).ok, false);
  const ok = parseScheduleInput({ kind: 'message', runAt: inMinutes(5), body: 'hi', channel: 'whatsapp', recipient: '+966 50 000 0000' }, now);
  assert.equal(ok.ok && ok.value.recipient, '966500000000');
  assert.equal(parseScheduleInput({ kind: 'reminder', runAt: new Date(Date.now() + 400 * 86400000).toISOString(), body: 'x' }, now).ok, false);
});

test('due messages are sent once by the runner; future ones wait; runner needs the secret', async () => {
  const { ctx, call, sent } = await setup();
  const secret = (await call(handleBusinessRoutes, 'POST', '/api/business/ingest-secret/rotate')).body.secret;
  assert.equal((await call(handleBusinessHooks, 'POST', '/api/hooks/scheduler/run')).status, 401);
  const due = await call(handleBusinessRoutes, 'POST', '/api/schedules', { kind: 'message', runAt: inMinutes(5), body: 'Order ready', channel: 'whatsapp', recipient: '966500000000' });
  const later = await call(handleBusinessRoutes, 'POST', '/api/schedules', { kind: 'reminder', runAt: inMinutes(600), body: 'Later' });
  assert.equal(due.status, 201);
  assert.equal(later.status, 201);
  const h = { 'x-webhook-secret': secret };
  assert.equal((await call(handleBusinessHooks, 'POST', '/api/hooks/scheduler/run', undefined, h)).body.ran, 0);
  await ctx.pool.query(`UPDATE biz_schedules SET run_at = now() - interval '1 minute' WHERE id=$1`, [due.body.schedule.id]);
  const run = await call(handleBusinessHooks, 'POST', '/api/hooks/scheduler/run', undefined, h);
  assert.deepEqual([run.body.ran, run.body.sent], [1, 1]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, '966500000000');
  assert.equal((await call(handleBusinessHooks, 'POST', '/api/hooks/scheduler/run', undefined, h)).body.ran, 0);
  assert.equal(sent.length, 1);
  const list = (await call(handleBusinessRoutes, 'GET', '/api/schedules')).body.schedules;
  assert.deepEqual(list.map((s: any) => s.status).sort(), ['done', 'pending']);
});

test('emergency stop blocks the runner and keeps items pending; failures are recorded; cancel works', async () => {
  const { ctx, call, state } = await setup();
  const secret = (await call(handleBusinessRoutes, 'POST', '/api/business/ingest-secret/rotate')).body.secret;
  const h = { 'x-webhook-secret': secret };
  const a = await call(handleBusinessRoutes, 'POST', '/api/schedules', { kind: 'message', runAt: inMinutes(5), body: 'x', channel: 'facebook', recipient: 'PSID' });
  await ctx.pool.query(`UPDATE biz_schedules SET run_at = now() - interval '1 minute'`);
  state.stop = true;
  const blocked = await call(handleBusinessHooks, 'POST', '/api/hooks/scheduler/run', undefined, h);
  assert.deepEqual([blocked.body.ran, blocked.body.skippedForStop], [0, true]);
  state.stop = false;
  const run = await call(handleBusinessHooks, 'POST', '/api/hooks/scheduler/run', undefined, h);
  assert.equal(run.body.failed, 1); // Facebook is not connected in this fixture
  const item = (await call(handleBusinessRoutes, 'GET', '/api/schedules')).body.schedules[0];
  assert.equal(item.status, 'failed');
  assert.match(item.result, /not connected/);
  const b = await call(handleBusinessRoutes, 'POST', '/api/schedules', { kind: 'reminder', runAt: inMinutes(9), body: 'y' });
  assert.equal((await call(handleBusinessRoutes, 'POST', `/api/schedules/${b.body.schedule.id}/cancel`)).status, 200);
  assert.equal((await call(handleBusinessRoutes, 'POST', `/api/schedules/${b.body.schedule.id}/cancel`)).status, 404);
  void a;
});

test('natural-language parsing validates the AI output and never trusts it blindly', async () => {
  const { call, state } = await setup();
  state.ai = '```json\n' + JSON.stringify({ kind: 'reminder', runAt: inMinutes(30), channel: null, recipient: null, body: 'Call supplier' }) + '\n```';
  const good = await call(handleBusinessRoutes, 'POST', '/api/schedules/parse', { text: 'remind me in 30 min to call supplier' });
  assert.equal(good.status, 200);
  assert.equal(good.body.proposal.body, 'Call supplier');
  state.ai = JSON.stringify({ kind: 'message', runAt: inMinutes(-500), body: 'hi', channel: 'whatsapp', recipient: '966500000000' });
  assert.equal((await call(handleBusinessRoutes, 'POST', '/api/schedules/parse', { text: 'x' })).status, 422);
  state.ai = 'sorry I cannot';
  assert.equal((await call(handleBusinessRoutes, 'POST', '/api/schedules/parse', { text: 'x' })).status, 422);
  const { call: noAi } = await setup(false);
  assert.equal((await noAi(handleBusinessRoutes, 'POST', '/api/schedules/parse', { text: 'x' })).status, 503);
});

test('desk endpoint returns the whole Orders screen in one response', async () => {
  const { call } = await setup();
  await call(handleBusinessRoutes, 'POST', '/api/orders', { externalId: 'd1', customer: { name: 'A', contact: '', channel: 'none' }, items: [{ name: 'Tea', quantity: 1, price: 5 }] });
  await call(handleBusinessRoutes, 'POST', '/api/schedules', { kind: 'reminder', runAt: inMinutes(10), body: 'r' });
  const desk = await call(handleBusinessRoutes, 'GET', '/api/business/desk');
  assert.equal(desk.status, 200);
  assert.deepEqual(
    [desk.body.orders.length, desk.body.schedules.length, desk.body.inbox.length, desk.body.messages.length],
    [1, 1, 0, 0],
  );
  assert.equal(desk.body.settings.messaging.mode, 'draft');
  assert.equal(desk.body.meta.aiDraftsAvailable, true);
  assert.equal(desk.body.ingest.configured, false);
});

test('completing an order schedules one follow-up (only when enabled) that the runner sends', async () => {
  const { ctx, call, sent } = await setup();
  const secret = (await call(handleBusinessRoutes, 'POST', '/api/business/ingest-secret/rotate')).body.secret;
  const mk = async (id: string) => (await call(handleBusinessRoutes, 'POST', '/api/orders', { externalId: id, customer: { name: 'Ali', contact: '966500000000', channel: 'whatsapp' }, items: [{ name: 'Tea', quantity: 1, price: 5 }] })).body.order.id;
  const finish = async (id: number) => { for (const st of ['accepted', 'completed']) await call(handleBusinessRoutes, 'POST', `/api/orders/${id}/status`, { status: st }); };
  await finish(await mk('f1'));
  assert.equal((await call(handleBusinessRoutes, 'GET', '/api/schedules')).body.schedules.length, 0, 'disabled by default');
  await call(handleBusinessRoutes, 'PUT', '/api/business/settings', { businessName: 'Musafir', followUp: { enabled: true, delayMinutes: 30 } });
  await finish(await mk('f2'));
  const list = (await call(handleBusinessRoutes, 'GET', '/api/schedules')).body.schedules;
  assert.equal(list.length, 1);
  assert.match(list[0].body, /Ali/);
  assert.match(list[0].body, /Musafir/);
  await ctx.pool.query(`UPDATE biz_schedules SET run_at = now() - interval '1 minute'`);
  await call(handleBusinessHooks, 'POST', '/api/hooks/scheduler/run', undefined, { 'x-webhook-secret': secret });
  assert.equal(sent.filter((m) => m.to === '966500000000' && /thank you/i.test(m.text?.body ?? '')).length, 1);
});

test('daily summary is sent once per local day, after the set time, and respects stop and config', async () => {
  const { ctx, call, sent, state } = await setup();
  const secret = (await call(handleBusinessRoutes, 'POST', '/api/business/ingest-secret/rotate')).body.secret;
  const h = { 'x-webhook-secret': secret };
  const run = async () => (await call(handleBusinessHooks, 'POST', '/api/hooks/scheduler/run', undefined, h)).body.summary;
  assert.equal((await run()).reason, 'disabled');
  await call(handleBusinessRoutes, 'PUT', '/api/business/settings', { summary: { enabled: true, phone: '+966 55 111 2222', time: '00:00' } });
  await call(handleBusinessRoutes, 'POST', '/api/orders', { externalId: 's1', customer: { name: 'A', contact: '', channel: 'none' }, items: [{ name: 'Tea', quantity: 2, price: 5 }] });
  state.stop = true;
  assert.equal((await run()).reason, 'emergency stop');
  state.stop = false;
  assert.equal((await run()).sent, true);
  assert.equal((await run()).reason, 'already sent today');
  const mine = sent.filter((m) => m.to === '966551112222');
  assert.equal(mine.length, 1);
  assert.match(mine[0].text.body, /Orders: 1 \| Sales: 10\.00/);
  void ctx;
});

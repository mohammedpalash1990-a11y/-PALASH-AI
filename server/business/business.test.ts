import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import {
  canTransition,
  DEFAULT_SETTINGS,
  evaluateOrder,
  isWithinOpenHours,
  renderTemplate,
  sanitizeSettings,
} from './rules.ts';
import { handleBusinessHooks, handleBusinessRoutes } from './http.ts';
import type { BusinessContext } from './http.ts';
import { parseIncomingOrder } from './service.ts';

/* ---------- pure rules ---------- */

test('sanitizeSettings bounds values, drops unknown keys and keeps defaults', () => {
  const s = sanitizeSettings({
    businessName: '  Musafir  ',
    hacked: true,
    orders: { autoAccept: true, maxAutoTotal: -50, maxAutoItems: 99999, blockedItems: [' Shisha ', '', 'ALCOHOL'], openHours: { enabled: true, open: '25:99', close: '22:30', utcOffsetMinutes: 9999 } },
    messaging: { mode: 'auto', templates: { ready: 'Ready #{order}', bogus: 'x' } },
  });
  assert.equal(s.businessName, 'Musafir');
  assert.equal((s as any).hacked, undefined);
  assert.equal(s.orders.autoAccept, true);
  assert.equal(s.orders.maxAutoTotal, 0);
  assert.equal(s.orders.maxAutoItems, 500);
  assert.deepEqual(s.orders.blockedItems, ['shisha', 'alcohol']);
  assert.equal(s.orders.openHours.open, DEFAULT_SETTINGS.orders.openHours.open);
  assert.equal(s.orders.openHours.close, '22:30');
  assert.equal(s.orders.openHours.utcOffsetMinutes, 840);
  assert.equal(s.messaging.mode, 'auto');
  assert.equal(s.messaging.templates.ready, 'Ready #{order}');
  assert.equal(s.messaging.templates.accepted, DEFAULT_SETTINGS.messaging.templates.accepted);
  assert.equal(sanitizeSettings('garbage').businessName, DEFAULT_SETTINGS.businessName);
});

test('isWithinOpenHours handles normal and past-midnight windows and the UTC offset', () => {
  const day = { enabled: true, open: '08:00', close: '23:00', utcOffsetMinutes: 180 };
  assert.equal(isWithinOpenHours(day, new Date('2026-12-04T10:00:00Z')), true); // 13:00 local
  assert.equal(isWithinOpenHours(day, new Date('2026-12-04T21:00:00Z')), false); // 00:00 local
  const night = { enabled: true, open: '18:00', close: '02:00', utcOffsetMinutes: 180 };
  assert.equal(isWithinOpenHours(night, new Date('2026-12-04T20:00:00Z')), true); // 23:00 local
  assert.equal(isWithinOpenHours(night, new Date('2026-12-04T09:00:00Z')), false); // 12:00 local
  assert.equal(isWithinOpenHours({ ...day, enabled: false }, new Date('2026-12-04T21:00:00Z')), true);
});

test('evaluateOrder only auto-accepts when every rule matches and never auto-rejects', () => {
  const rules = sanitizeSettings({ orders: { autoAccept: true, maxAutoTotal: 100, maxAutoItems: 5, requireContact: true, blockedItems: ['special'], openHours: { enabled: true, open: '08:00', close: '23:00', utcOffsetMinutes: 180 } } });
  const noon = new Date('2026-12-04T09:00:00Z');
  const ok = { items: [{ name: 'Tea', quantity: 2, price: 5 }], total: 10, customerContact: '966500000000' };
  assert.equal(evaluateOrder(ok, rules, noon).decision, 'auto');
  assert.equal(evaluateOrder({ ...ok, total: 500 }, rules, noon).decision, 'owner');
  assert.equal(evaluateOrder({ ...ok, customerContact: null }, rules, noon).decision, 'owner');
  assert.equal(evaluateOrder({ ...ok, items: [{ name: 'Special tea', quantity: 1, price: 5 }] }, rules, noon).decision, 'owner');
  assert.equal(evaluateOrder({ ...ok, items: [{ name: 'Tea', quantity: 9, price: 1 }] }, rules, noon).decision, 'owner');
  assert.equal(evaluateOrder(ok, rules, new Date('2026-12-04T21:30:00Z')).decision, 'owner');
  assert.equal(evaluateOrder(ok, rules, noon, { emergencyStop: true }).decision, 'owner');
  assert.equal(evaluateOrder(ok, DEFAULT_SETTINGS, noon).decision, 'owner');
});

test('order status transitions only move forward', () => {
  assert.equal(canTransition('new', 'accepted'), true);
  assert.equal(canTransition('accepted', 'ready'), true);
  assert.equal(canTransition('ready', 'accepted'), false);
  assert.equal(canTransition('completed', 'cancelled'), false);
  assert.equal(canTransition('cancelled', 'accepted'), false);
});

test('renderTemplate fills known fields and blanks unknown ones', () => {
  assert.equal(renderTemplate('Hi {customer}, #{order} {nope}!', { customer: 'Ali', order: 7 }), 'Hi Ali, #7 !');
});

test('parseIncomingOrder validates input and computes the total server-side', () => {
  const ok = parseIncomingOrder({ externalId: 'A1', total: 1, customer: { name: 'Ali', contact: '+966 50 000 0000', channel: 'whatsapp' }, items: [{ name: 'Tea', quantity: 2, price: 4.5 }, { name: 'Cake', quantity: 1, price: 10 }] });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.order.total, 19);
    assert.equal(ok.order.customerContact, '966500000000');
    assert.equal(ok.order.customerChannel, 'whatsapp');
    assert.equal(ok.order.currency, 'SAR');
  }
  assert.equal(parseIncomingOrder({ items: [{ name: 'x', quantity: 1, price: 1 }] }).ok, false);
  assert.equal(parseIncomingOrder({ externalId: '1', items: [] }).ok, false);
  assert.equal(parseIncomingOrder({ externalId: '1', items: [{ name: 'x', quantity: 0, price: 1 }] }).ok, false);
  assert.equal(parseIncomingOrder({ externalId: '1', items: [{ name: 'x', quantity: 1, price: -1 }] }).ok, false);
  const bad = parseIncomingOrder({ externalId: '1', customerContact: '12', customerChannel: 'whatsapp', items: [{ name: 'x', quantity: 1, price: 1 }] });
  assert.equal(bad.ok && bad.order.customerChannel, 'none');
});

/* ---------- HTTP + database (real SQL via PGlite) ---------- */

async function setup() {
  const db = new PGlite();
  await db.exec(`CREATE TABLE agent_settings (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE activity_logs (id BIGSERIAL PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, details JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT now());`);
  const pool = {
    async query(text: string, params?: unknown[]) {
      const r = await db.query(text, params as any[]);
      return { rows: r.rows as any[], rowCount: r.affectedRows ?? r.rows.length };
    },
  };
  const sent: Array<{ url: string; init: any }> = [];
  const state = { stop: false, whatsapp: { accessToken: 'tok', phoneNumberId: '555' } as any, fetchOk: true };
  const ctx: BusinessContext = {
    pool,
    json: (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } }),
    getIntegrationConfig: async (provider) => (provider === 'whatsapp_business' ? state.whatsapp : null),
    isEmergencyStop: async () => state.stop,
    fetchImpl: (async (url: any, init: any) => {
      sent.push({ url: String(url), init });
      return state.fetchOk
        ? new Response(JSON.stringify({ messages: [{ id: 'wamid' }] }), { status: 200 })
        : new Response(JSON.stringify({ error: { message: 'Token expired' } }), { status: 401 });
    }) as typeof fetch,
    now: () => new Date('2026-12-04T09:00:00Z'),
    identity: { email: 'owner@palash.ai', role: 'owner' },
  };
  const call = async (handler: typeof handleBusinessRoutes, method: string, path: string, body?: unknown, headers: Record<string, string> = {}, context: BusinessContext = ctx) => {
    const url = new URL(`https://palash.test${path}`);
    const request = new Request(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const res = await handler(request, url, context);
    assert.ok(res, `no route for ${method} ${path}`);
    return { status: res.status, body: await res.json() as any };
  };
  return { ctx, call, sent, state };
}

const orderBody = (id: string, extra: Record<string, unknown> = {}) => ({
  externalId: id,
  source: 'musafir',
  customer: { name: 'Ali', contact: '+966500000000', channel: 'whatsapp' },
  items: [{ name: 'Tea', quantity: 2, price: 5 }],
  ...extra,
});

test('webhook rejects missing or wrong secret and unknown methods', async () => {
  const { call } = await setup();
  assert.equal((await call(handleBusinessHooks, 'POST', '/api/hooks/orders', orderBody('1'))).status, 401);
  const { body } = await call(handleBusinessRoutes, 'POST', '/api/business/ingest-secret/rotate');
  assert.match(body.secret, /^pai_/);
  assert.equal((await call(handleBusinessHooks, 'POST', '/api/hooks/orders', orderBody('1'), { 'x-webhook-secret': 'pai_wrong' })).status, 401);
  assert.equal((await call(handleBusinessHooks, 'GET', '/api/hooks/orders')).status, 405);
});

test('orders are held for the owner by default, accepted automatically when rules match, and ingest is idempotent', async () => {
  const { call } = await setup();
  const { body: rot } = await call(handleBusinessRoutes, 'POST', '/api/business/ingest-secret/rotate');
  const hdr = { 'x-webhook-secret': rot.secret };

  const held = await call(handleBusinessHooks, 'POST', '/api/hooks/orders', orderBody('A'), hdr);
  assert.equal(held.status, 201);
  assert.equal(held.body.status, 'new');
  assert.equal(held.body.decision, 'owner');

  await call(handleBusinessRoutes, 'PUT', '/api/business/settings', { businessName: 'Musafir', orders: { autoAccept: true, maxAutoTotal: 100 } });
  const auto = await call(handleBusinessHooks, 'POST', '/api/hooks/orders', orderBody('B'), hdr);
  assert.equal(auto.body.status, 'accepted');
  assert.equal(auto.body.decision, 'auto');

  const again = await call(handleBusinessHooks, 'POST', '/api/hooks/orders', orderBody('B'), hdr);
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal(again.body.orderId, auto.body.orderId);

  const big = await call(handleBusinessHooks, 'POST', '/api/hooks/orders', orderBody('C', { items: [{ name: 'Feast', quantity: 1, price: 900 }] }), hdr);
  assert.equal(big.body.status, 'new');
  assert.match(big.body.reasons[0], /above the auto-accept limit/);

  const list = await call(handleBusinessRoutes, 'GET', '/api/orders');
  assert.equal(list.body.orders.length, 3);
});

test('customer updates are drafts until the owner sends them, and are sent only once', async () => {
  const { call, sent } = await setup();
  const created = await call(handleBusinessRoutes, 'POST', '/api/orders', orderBody('M1'));
  assert.equal(created.status, 201);
  const id = created.body.order.id;
  assert.equal(created.body.messages[0].status, 'draft');
  assert.equal(sent.length, 0);

  const accepted = await call(handleBusinessRoutes, 'POST', `/api/orders/${id}/status`, { status: 'accepted' });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.order.status, 'accepted');

  const outbox = await call(handleBusinessRoutes, 'GET', '/api/outbox?status=draft');
  assert.equal(outbox.body.messages.length, 2);
  const msgId = outbox.body.messages[0].id;

  const delivered = await call(handleBusinessRoutes, 'POST', `/api/outbox/${msgId}/send`);
  assert.equal(delivered.status, 200);
  assert.equal(delivered.body.message.status, 'sent');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://graph.facebook.com/v24.0/555/messages');
  const payload = JSON.parse(sent[0].init.body);
  assert.equal(payload.to, '966500000000');
  assert.equal(payload.type, 'text');
  assert.equal(sent[0].init.headers.authorization, 'Bearer tok');

  assert.equal((await call(handleBusinessRoutes, 'POST', `/api/outbox/${msgId}/send`)).status, 404);
  assert.equal(sent.length, 1);

  const cancelled = await call(handleBusinessRoutes, 'POST', `/api/outbox/${outbox.body.messages[1].id}/cancel`);
  assert.equal(cancelled.body.message.status, 'cancelled');
});

test('auto messaging mode sends status updates immediately and records provider failures', async () => {
  const { call, sent, state } = await setup();
  const { body: rot } = await call(handleBusinessRoutes, 'POST', '/api/business/ingest-secret/rotate');
  await call(handleBusinessRoutes, 'PUT', '/api/business/settings', { orders: { autoAccept: true }, messaging: { mode: 'auto' } });
  const res = await call(handleBusinessHooks, 'POST', '/api/hooks/orders', orderBody('P1'), { 'x-webhook-secret': rot.secret });
  assert.equal(res.body.status, 'accepted');
  assert.equal(sent.length, 1);

  const statusRes = await call(handleBusinessHooks, 'POST', '/api/hooks/orders/status', { source: 'musafir', externalId: 'P1', status: 'ready' }, { 'x-webhook-secret': rot.secret });
  assert.equal(statusRes.body.status, 'ready');
  assert.equal(sent.length, 2);
  assert.match(JSON.parse(sent[1].init.body).text.body, /ready/i);

  state.fetchOk = false;
  const failed = await call(handleBusinessHooks, 'POST', '/api/hooks/orders/status', { source: 'musafir', externalId: 'P1', status: 'completed' }, { 'x-webhook-secret': rot.secret });
  assert.equal(failed.body.status, 'completed');
  const outbox = await call(handleBusinessRoutes, 'GET', '/api/outbox?status=failed');
  assert.equal(outbox.body.messages.length, 1);
  assert.match(outbox.body.messages[0].error, /Token expired/);
});

test('missing provider connection fails safely and invalid transitions are rejected', async () => {
  const { call, state } = await setup();
  state.whatsapp = null;
  const created = await call(handleBusinessRoutes, 'POST', '/api/orders', orderBody('N1'));
  const msg = created.body.messages[0];
  const sent = await call(handleBusinessRoutes, 'POST', `/api/outbox/${msg.id}/send`);
  assert.equal(sent.status, 502);
  assert.match(sent.body.message.error, /not connected/);

  const id = created.body.order.id;
  assert.equal((await call(handleBusinessRoutes, 'POST', `/api/orders/${id}/status`, { status: 'completed' })).status, 409);
  assert.equal((await call(handleBusinessRoutes, 'POST', `/api/orders/${id}/status`, { status: 'weird' })).status, 400);
  assert.equal((await call(handleBusinessRoutes, 'POST', '/api/orders/9999/status', { status: 'accepted' })).status, 404);
});

test('emergency stop holds orders for the owner and blocks sending', async () => {
  const { call, sent, state } = await setup();
  const { body: rot } = await call(handleBusinessRoutes, 'POST', '/api/business/ingest-secret/rotate');
  await call(handleBusinessRoutes, 'PUT', '/api/business/settings', { orders: { autoAccept: true }, messaging: { mode: 'auto' } });
  state.stop = true;
  const res = await call(handleBusinessHooks, 'POST', '/api/hooks/orders', orderBody('E1'), { 'x-webhook-secret': rot.secret });
  assert.equal(res.body.status, 'new');
  assert.match(res.body.reasons.join(' '), /Emergency stop/);
  assert.equal(sent.length, 0);
  const outbox = await call(handleBusinessRoutes, 'GET', '/api/outbox');
  assert.equal(outbox.body.messages[0].status, 'draft');
  assert.equal((await call(handleBusinessRoutes, 'POST', `/api/outbox/${outbox.body.messages[0].id}/send`)).status, 423);
});

test('non-owner roles, oversized and malformed bodies are rejected', async () => {
  const { ctx, call } = await setup();
  const auditor = { ...ctx, identity: { email: 'a@b.c', role: 'auditor' } };
  assert.equal((await call(handleBusinessRoutes, 'GET', '/api/orders', undefined, {}, auditor)).status, 403);
  assert.equal((await call(handleBusinessRoutes, 'PUT', '/api/business/settings', '{not json')).status, 400);
  assert.equal((await call(handleBusinessRoutes, 'PUT', '/api/business/settings', JSON.stringify({ businessName: 'x'.repeat(70_000) }))).status, 413);
  const url = new URL('https://palash.test/api/other');
  assert.equal(await handleBusinessRoutes(new Request(url), url, ctx), null);
  assert.equal(await handleBusinessHooks(new Request(url), url, ctx), null);
});

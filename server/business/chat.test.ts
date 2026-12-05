import test from 'node:test';
import assert from 'node:assert/strict';
import { handleBusinessRoutes } from './http.ts';
import type { BusinessContext } from './http.ts';
import { buildChatPrompt } from './chat.ts';

const sse = (chunks: string[]) =>
  new Response(new ReadableStream({ start(c) { const e = new TextEncoder(); for (const x of chunks) c.enqueue(e.encode(x)); c.close(); } }), { status: 200 });

function ctxWith(fetchImpl: typeof fetch, stop = false, env: Record<string, string> = { GEMINI_API_KEY: 'k' }): BusinessContext {
  return {
    pool: { query: async () => ({ rows: [] }) },
    json: (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json' } }),
    getIntegrationConfig: async () => null,
    isEmergencyStop: async () => stop,
    fetchImpl,
    env,
    identity: { email: 'o@x', role: 'owner' },
  };
}
const post = (ctx: BusinessContext, body: unknown) => {
  const url = new URL('https://t.test/api/chat/stream');
  return handleBusinessRoutes(new Request(url, { method: 'POST', body: JSON.stringify(body) }), url, ctx);
};

test('chat stream relays text chunks split across network packets, then DONE', async () => {
  const calls: string[] = [];
  const f = (async (u: any) => {
    calls.push(String(u));
    return sse([
      'data: {"candidates":[{"content":{"parts":[{"text":"Hel"}]}}]}\n\nda',
      'ta: {"candidates":[{"content":{"parts":[{"text":"lo"}]}}]}\n\n',
    ]);
  }) as typeof fetch;
  const res = await post(ctxWith(f), { message: 'hi', history: [{ role: 'user', content: 'x' }] });
  assert.ok(res);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /event-stream/);
  const text = await res.text();
  assert.match(text, /"t":"Hel"/);
  assert.match(text, /"t":"lo"/);
  assert.match(text, /\[DONE\]/);
  assert.match(calls[0], /streamGenerateContent/);
});

test('chat stream falls through bad models, blocks on emergency stop and validates input', async () => {
  let n = 0;
  const f = (async () => (++n < 3 ? new Response(JSON.stringify({ error: { message: 'model not found' } }), { status: 404 }) : sse(['data: {"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}\n\n']))) as typeof fetch;
  const ok = await post(ctxWith(f), { message: 'hi' });
  assert.equal(ok!.status, 200);
  assert.equal((await post(ctxWith(f, true), { message: 'hi' }))!.status, 423);
  assert.equal((await post(ctxWith(f), { message: '  ' }))!.status, 400);
  assert.equal((await post(ctxWith(f, false, {}), { message: 'hi' }))!.status, 503);
  const bad = await post(ctxWith((async () => new Response('{"error":{"message":"bad key"}}', { status: 403 })) as typeof fetch), { message: 'hi' });
  assert.equal(bad!.status, 502);
});

test('prompt keeps history short and marks roles', () => {
  const p = buildChatPrompt('now', Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' as const : 'user' as const, content: `m${i}` })), 'Agent');
  assert.ok(!p.includes('m0\n'));
  assert.match(p, /Assistant: m29/);
  assert.match(p, /Owner: now$/);
});

test('conversation is stored on the server and the next prompt contains earlier turns and real business data', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  await db.exec(`CREATE TABLE agent_settings (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE activity_logs (id BIGSERIAL PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, details JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT now());`);
  const pool = { async query(t: string, p?: unknown[]) { const r = await db.query(t, p as any[]); return { rows: r.rows as any[], rowCount: r.affectedRows ?? r.rows.length }; } };
  const bodies: string[] = [];
  const f = (async (_u: any, init: any) => {
    bodies.push(JSON.parse(init.body).contents[0].parts[0].text);
    return sse(['data: {"candidates":[{"content":{"parts":[{"text":"Noted, tea costs 5."}]}}]}\n\n']);
  }) as typeof fetch;
  const ctx: BusinessContext = { ...ctxWith(f), pool };
  const call = async (path: string, method: string, body?: unknown) => {
    const url = new URL(`https://t.test${path}`);
    return handleBusinessRoutes(new Request(url, { method, body: body === undefined ? undefined : JSON.stringify(body) }), url, ctx);
  };
  await call('/api/orders', 'POST', { externalId: 'c1', customer: { name: 'Ali', contact: '', channel: 'none' }, items: [{ name: 'Tea', quantity: 1, price: 5 }] });
  const first = await call('/api/chat/stream', 'POST', { message: 'Remember tea costs 5' });
  await first!.text();
  const second = await call('/api/chat/stream', 'POST', { message: 'What did I just tell you?' });
  await second!.text();
  assert.match(bodies[1], /Remember tea costs 5/);
  assert.match(bodies[1], /Noted, tea costs 5\./);
  assert.match(bodies[1], /Orders waiting for the owner: #1 Ali/);
  const hist = await (await call('/api/chat/history', 'GET'))!.json() as any;
  assert.deepEqual(hist.messages.map((m: any) => m.role), ['user', 'assistant', 'user', 'assistant']);
  await call('/api/chat/clear', 'POST');
  assert.equal(((await (await call('/api/chat/history', 'GET'))!.json()) as any).messages.length, 0);
});

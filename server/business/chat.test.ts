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

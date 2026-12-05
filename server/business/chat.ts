/**
 * Streaming chat: relays Gemini's server-sent events so the first words appear in about a second
 * instead of after the whole answer is generated. Text only; no tools, so it cannot change anything.
 */

import type { Queryable } from './service.ts';
import type { BusinessSettings } from './rules.ts';

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export function buildChatPrompt(message: string, history: ChatTurn[], agentName: string, context = ''): string {
  const past = history
    .slice(-12)
    .map((m) => `${m.role === 'assistant' ? 'Assistant' : 'Owner'}: ${String(m.content).slice(0, 2000)}`)
    .join('\n');
  return [
    `You are ${agentName}, the owner's assistant inside the private PALASH AI command center for a small business.`,
    'Reply directly and briefly, in the language and script the owner uses (Bengali when they write Bengali).',
    'Use the real business data and the conversation so far; never ask the owner to repeat something already said. Do not claim external actions, code changes, deployments, messages sent or database writes unless they were actually executed by a connected tool. You have no tools in this chat.',
    context ? `What is happening in the business right now (real data, trust it):\n${context}` : '',
    past ? `Conversation so far:\n${past}` : '',
    `Owner: ${message}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function chatModels(env: Record<string, string | undefined>): string[] {
  return [...new Set([env.GEMINI_MODEL?.trim(), 'gemini-3.7-flash', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'].filter(Boolean) as string[])];
}

/** Opens the first Gemini model that accepts the request; returns its SSE body or an error. */
export async function openGeminiStream(
  prompt: string,
  env: Record<string, string | undefined>,
  doFetch: typeof fetch,
): Promise<{ ok: true; body: ReadableStream<Uint8Array>; model: string } | { ok: false; error: string; status: number }> {
  const key = env.GEMINI_API_KEY?.trim();
  if (!key) return { ok: false, error: 'GEMINI_API_KEY is not configured', status: 503 };
  let lastError = 'No AI response';
  for (const model of chatModels(env)) {
    for (const fast of [true, false]) {
      try {
        const response = await doFetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              ...(fast ? { generationConfig: { thinkingConfig: { thinkingBudget: 0 } } } : {}),
            }),
            signal: AbortSignal.timeout(15000),
          },
        );
        if (response.ok && response.body) return { ok: true, body: response.body, model };
        const data: any = await response.json().catch(() => ({}));
        lastError = String(data?.error?.message || `Gemini request failed (${response.status})`).slice(0, 200);
        if (response.status === 401 || response.status === 403) return { ok: false, error: lastError, status: 502 };
        if (response.status !== 400) break; // 400 may mean "thinking setting unsupported": retry once without it
      } catch (error) {
        lastError = (error as Error)?.name === 'TimeoutError' ? 'Gemini did not answer in time' : String((error as Error)?.message || error).slice(0, 200);
        break;
      }
    }
  }
  return { ok: false, error: lastError, status: 502 };
}

/** Converts Gemini SSE into our own compact SSE: `data: {"t":"..."}` chunks, then `data: [DONE]`. */
export function relayGeminiStream(source: ReadableStream<Uint8Array>, onComplete?: (text: string) => Promise<void> | void): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  let full = '';
  const emit = (controller: ReadableStreamDefaultController<Uint8Array>, line: string) => {
    if (!line.startsWith('data:')) return;
    const raw = line.slice(5).trim();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      const text = (parsed?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p?.text ?? '').join('');
      if (text) full += text;
      if (text) controller.enqueue(encoder.encode(`data: ${JSON.stringify({ t: text })}\n\n`));
    } catch {
      // Ignore a malformed keep-alive chunk.
    }
  };
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = source.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) emit(controller, line.trim());
        }
        if (buffer.trim()) emit(controller, buffer.trim());
        if (onComplete && full.trim()) await Promise.resolve(onComplete(full)).catch(() => undefined);
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      } catch {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: 'The AI stream was interrupted' })}\n\n`));
      } finally {
        controller.close();
      }
    },
  });
}

/* ---------- persistent conversation + live business context ---------- */

export interface ChatRecord {
  id: number;
  role: 'user' | 'assistant';
  agentName: string;
  content: string;
  createdAt: string;
}

export async function ensureChatSchema(pool: Queryable): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS biz_chat (
    id BIGSERIAL PRIMARY KEY,
    role TEXT NOT NULL,
    agent_name TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
}

const toChat = (row: any): ChatRecord => ({
  id: Number(row.id),
  role: row.role,
  agentName: row.agent_name,
  content: row.content,
  createdAt: new Date(row.created_at).toISOString(),
});

export async function saveChat(pool: Queryable, role: 'user' | 'assistant', content: string, agentName = ''): Promise<void> {
  const text = content.trim().slice(0, 8000);
  if (!text) return;
  await pool.query('INSERT INTO biz_chat(role,agent_name,content) VALUES($1,$2,$3)', [role, agentName.slice(0, 60), text]);
  // Keep the table small: only the latest 500 messages are retained.
  await pool.query('DELETE FROM biz_chat WHERE id <= (SELECT COALESCE(max(id),0) - 500 FROM biz_chat)');
}

/** Latest messages, oldest first. */
export async function loadChat(pool: Queryable, limit = 60): Promise<ChatRecord[]> {
  const result = await pool.query('SELECT * FROM (SELECT * FROM biz_chat ORDER BY id DESC LIMIT $1) t ORDER BY id ASC', [Math.min(Math.max(limit, 1), 200)]);
  return result.rows.map(toChat);
}

export async function clearChat(pool: Queryable): Promise<void> {
  await pool.query('DELETE FROM biz_chat');
}

/** A short factual summary so the assistant knows what is going on and what was done recently. */
export async function businessSnapshot(pool: Queryable, settings: BusinessSettings): Promise<string> {
  const lines: string[] = [`Business: ${settings.businessName}. Auto-accept orders: ${settings.orders.autoAccept ? 'on' : 'off'}. Customer messages mode: ${settings.messaging.mode}.`];
  try {
    const o = await pool.query(`SELECT status, count(*)::int AS n FROM biz_orders WHERE created_at > now() - interval '1 day' GROUP BY status`);
    lines.push(`Orders in the last 24h by status: ${o.rows.map((r) => `${r.status} ${r.n}`).join(', ') || 'none'}.`);
    const waiting = await pool.query(`SELECT id, customer_name, total, currency FROM biz_orders WHERE status='new' ORDER BY id DESC LIMIT 5`);
    if (waiting.rows.length) lines.push(`Orders waiting for the owner: ${waiting.rows.map((r) => `#${r.id} ${r.customer_name || 'customer'} ${r.total} ${r.currency}`).join('; ')}.`);
    const outbox = await pool.query(`SELECT status, count(*)::int AS n FROM biz_outbox WHERE status IN ('draft','failed') GROUP BY status`);
    if (outbox.rows.length) lines.push(`Customer messages not sent yet: ${outbox.rows.map((r) => `${r.status} ${r.n}`).join(', ')}.`);
    const inbox = await pool.query(`SELECT count(*)::int AS n FROM biz_inbox WHERE status IN ('new','drafted')`).catch(() => ({ rows: [{ n: 0 }] }));
    if (inbox.rows[0].n) lines.push(`Customer chats awaiting a reply: ${inbox.rows[0].n}.`);
    const sched = await pool.query(`SELECT run_at, kind, body FROM biz_schedules WHERE status='pending' ORDER BY run_at LIMIT 5`).catch(() => ({ rows: [] as any[] }));
    if (sched.rows.length) lines.push(`Upcoming scheduled items: ${sched.rows.map((r) => `${new Date(r.run_at).toISOString()} ${r.kind}: ${String(r.body).slice(0, 60)}`).join('; ')}.`);
    const log = await pool.query(`SELECT actor, action, created_at FROM activity_logs ORDER BY id DESC LIMIT 8`);
    if (log.rows.length) lines.push(`Recent actions by the system: ${log.rows.map((r) => `${r.action} (${r.actor})`).join('; ')}.`);
  } catch {
    // Context is best effort; chat must still work without it.
  }
  return lines.join('\n');
}

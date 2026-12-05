import {
  cancelMessage,
  changeOrderStatus,
  deliverMessage,
  ensureSchema,
  findOrderByExternal,
  getOrder,
  getSettings,
  ingestOrder,
  ingestSecretStatus,
  listOrders,
  listOutbox,
  logActivity,
  parseIncomingOrder,
  rotateIngestSecret,
  saveSettings,
  verifyIngestSecret,
} from './service.ts';
import {
  dismissInbox,
  draftReply,
  ensureInboxSchema,
  getInboxItem,
  listInbox,
  parseMetaPayload,
  queueBusyMessage,
  queueManualReply,
  storeInbound,
  verifyMetaSignature,
} from './inbox.ts';
import type { GenerateText } from './inbox.ts';
import { buildChatPrompt, businessSnapshot, clearChat, ensureChatSchema, loadChat, openGeminiStream, relayGeminiStream, saveChat } from './chat.ts';
import {
  cancelSchedule,
  createSchedule,
  ensureScheduleSchema,
  listSchedules,
  parseScheduleInput,
  proposeSchedule,
  runDailySummary,
  runDueSchedules,
} from './schedule.ts';
import type { DeliveryDeps, OutboxRecord, Queryable } from './service.ts';

export interface BusinessContext {
  pool: Queryable;
  json: (data: unknown, status?: number) => Response;
  getIntegrationConfig: DeliveryDeps['getIntegrationConfig'];
  /** Resolves true while the owner's Emergency Stop is active. Errors count as "stopped" (fail closed). */
  isEmergencyStop: () => Promise<boolean>;
  fetchImpl?: typeof fetch;
  /** Gemini text generation; when absent, inbound messages are stored without an AI draft. */
  generateText?: GenerateText;
  /** Environment holding META_APP_SECRET and META_VERIFY_TOKEN. */
  env?: Record<string, string | undefined>;
  now?: () => Date;
  identity?: { email: string; role?: string } | null;
}

const MAX_BODY_BYTES = 64 * 1024;

async function emergencyStopped(ctx: BusinessContext): Promise<boolean> {
  try {
    return await ctx.isEmergencyStop();
  } catch {
    return true;
  }
}

async function readBody(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return { ok: false, status: 413, error: 'Request body is too large' };
  if (!raw.trim()) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, status: 400, error: 'Body must be valid JSON' };
  }
}

/** In "auto" messaging mode, customer updates go out immediately; otherwise they wait as drafts for the owner. */
async function autoDeliver(messages: OutboxRecord[], mode: 'draft' | 'auto', ctx: BusinessContext): Promise<OutboxRecord[]> {
  if (mode !== 'auto' || messages.length === 0 || (await emergencyStopped(ctx))) return messages;
  const out: OutboxRecord[] = [];
  for (const message of messages) {
    const sent = await deliverMessage(ctx.pool, message.id, { getIntegrationConfig: ctx.getIntegrationConfig, fetchImpl: ctx.fetchImpl });
    out.push(sent ?? message);
  }
  return out;
}

/** Everything time-based: due scheduled commands plus the optional daily summary. */
async function runBackground(ctx: BusinessContext) {
  const stopped = await emergencyStopped(ctx);
  const deps = { getIntegrationConfig: ctx.getIntegrationConfig, fetchImpl: ctx.fetchImpl };
  const schedules = await runDueSchedules(ctx.pool, deps, { emergencyStop: stopped });
  let summary: { sent: boolean; reason?: string } = { sent: false, reason: 'skipped' };
  try {
    const now = (ctx.now ?? (() => new Date()))();
    summary = await runDailySummary(ctx.pool, deps, await getSettings(ctx.pool), now, { emergencyStop: stopped });
  } catch (error) {
    console.error('PALASH_SUMMARY_ERROR', String((error as Error)?.message || error).slice(0, 200));
  }
  return { ...schedules, summary };
}

const idFrom = (value: string) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

/** Owner-authenticated routes. Returns null when the path is not a business route. */
export async function handleBusinessRoutes(request: Request, url: URL, ctx: BusinessContext): Promise<Response | null> {
  const path = url.pathname;
  const isBusinessPath = path.startsWith('/api/business/') || path === '/api/orders' || path.startsWith('/api/orders/') || path.startsWith('/api/outbox') || path.startsWith('/api/inbox') || path.startsWith('/api/schedules') || path === '/api/chat/stream' || path.startsWith('/api/chat/');
  if (!isBusinessPath) return null;
  const { json, pool } = ctx;

  try {
    if (ctx.identity && ctx.identity.role && ctx.identity.role !== 'owner') return json({ error: 'Owner access required' }, 403);
    await ensureSchema(pool);
    await ensureInboxSchema(pool);
    await ensureScheduleSchema(pool);
    await ensureChatSchema(pool);
    const actor = ctx.identity?.email ?? 'owner';
    const now = (ctx.now ?? (() => new Date()))();

    if (path === '/api/business/settings' && request.method === 'GET') {
      return json({ settings: await getSettings(pool), ingest: await ingestSecretStatus(pool) });
    }
    if (path === '/api/business/settings' && request.method === 'PUT') {
      const body = await readBody(request);
      if (!body.ok) return json({ error: body.error }, body.status);
      const settings = await saveSettings(pool, body.value);
      await logActivity(pool, actor, 'Business settings updated');
      return json({ settings });
    }
    if (path === '/api/business/ingest-secret/rotate' && request.method === 'POST') {
      const secret = await rotateIngestSecret(pool);
      await logActivity(pool, actor, 'Order webhook secret rotated');
      return json({ secret, note: 'Copy this secret now. It cannot be shown again.' }, 201);
    }

    if (path === '/api/chat/history' && request.method === 'GET') {
      return json({ messages: await loadChat(pool, Number(url.searchParams.get('limit')) || 60) });
    }
    if (path === '/api/chat/history' && request.method === 'POST') {
      // Used by the command path, whose replies are produced elsewhere, to keep one shared conversation.
      const body = await readBody(request);
      if (!body.ok) return json({ error: body.error }, body.status);
      const list = Array.isArray((body.value as any)?.messages) ? (body.value as any).messages.slice(0, 4) : [];
      for (const m of list) {
        if (m && (m.role === 'user' || m.role === 'assistant')) await saveChat(pool, m.role, String(m.content ?? ''), String(m.agentName ?? ''));
      }
      return json({ saved: list.length }, 201);
    }
    if (path === '/api/chat/clear' && request.method === 'POST') {
      await clearChat(pool);
      return json({ cleared: true });
    }
    if (path === '/api/chat/stream' && request.method === 'POST') {
      if (await emergencyStopped(ctx)) return json({ error: 'Emergency Stop is active' }, 423);
      const body = await readBody(request);
      if (!body.ok) return json({ error: body.error }, body.status);
      const input = (body.value ?? {}) as Record<string, any>;
      const message = String(input.message ?? '').trim();
      if (!message) return json({ error: 'Chat message cannot be empty' }, 400);
      if (message.length > 6000) return json({ error: 'Message exceeds 6000 characters' }, 413);
      // The server keeps the conversation, so a reload, another device or another screen never loses it.
      const history = (await loadChat(pool, 12)).map((m) => ({ role: m.role, content: m.content }));
      const agentName = String(input.agentName || 'PALASH AI Chief Agent').slice(0, 60);
      const context = await businessSnapshot(pool, await getSettings(pool));
      const opened = await openGeminiStream(buildChatPrompt(message, history, agentName, context), ctx.env ?? {}, ctx.fetchImpl ?? fetch);
      if (!opened.ok) return json({ error: opened.error }, opened.status);
      await saveChat(pool, 'user', message);
      return new Response(relayGeminiStream(opened.body, (text) => saveChat(pool, 'assistant', text, agentName)), {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
      });
    }
    if (path === '/api/business/desk' && request.method === 'GET') {
      // One round trip for the whole Orders screen: all reads run in parallel on one warm connection pool.
      await runBackground(ctx);
      const [orders, messages, settings, ingest, inbox, schedules] = await Promise.all([
        listOrders(pool, undefined, 100),
        listOutbox(pool, undefined, 100),
        getSettings(pool),
        ingestSecretStatus(pool),
        listInbox(pool, 100),
        listSchedules(pool, 100),
      ]);
      return json({
        orders,
        messages,
        settings,
        ingest,
        inbox,
        schedules,
        meta: {
          appSecretConfigured: Boolean(ctx.env?.META_APP_SECRET),
          verifyTokenConfigured: Boolean(ctx.env?.META_VERIFY_TOKEN),
          aiDraftsAvailable: Boolean(ctx.generateText),
        },
      });
    }
    if (path === '/api/business/meta-status' && request.method === 'GET') {
      return json({
        appSecretConfigured: Boolean(ctx.env?.META_APP_SECRET),
        verifyTokenConfigured: Boolean(ctx.env?.META_VERIFY_TOKEN),
        aiDraftsAvailable: Boolean(ctx.generateText),
      });
    }
    if (path === '/api/schedules' && request.method === 'GET') {
      // Opening the app also runs anything overdue, so schedules do not depend only on the cron job.
      const summary = await runDueSchedules(pool, { getIntegrationConfig: ctx.getIntegrationConfig, fetchImpl: ctx.fetchImpl }, { emergencyStop: await emergencyStopped(ctx) });
      return json({ schedules: await listSchedules(pool), ranNow: summary });
    }
    if (path === '/api/schedules' && request.method === 'POST') {
      const body = await readBody(request);
      if (!body.ok) return json({ error: body.error }, body.status);
      const checked = parseScheduleInput(body.value, now);
      if (!checked.ok) return json({ error: checked.error }, 400);
      const schedule = await createSchedule(pool, checked.value);
      await logActivity(pool, actor, 'Scheduled command created', { scheduleId: schedule.id, kind: schedule.kind, runAt: schedule.runAt });
      return json({ schedule }, 201);
    }
    if (path === '/api/schedules/parse' && request.method === 'POST') {
      if (!ctx.generateText) return json({ error: 'AI is not available' }, 503);
      const body = await readBody(request);
      if (!body.ok) return json({ error: body.error }, body.status);
      const text = String((body.value as any)?.text ?? '').trim();
      if (!text) return json({ error: 'Write what to schedule' }, 400);
      try {
        const settings = await getSettings(pool);
        const result = await proposeSchedule(text, now, settings.orders.openHours.utcOffsetMinutes, ctx.generateText);
        return result.ok ? json({ proposal: result.proposal }) : json({ error: result.error }, 422);
      } catch (error) {
        return json({ error: `AI failed: ${String((error as Error)?.message || error).slice(0, 200)}` }, 502);
      }
    }
    const scheduleCancel = path.match(/^\/api\/schedules\/(\d+)\/cancel$/);
    if (scheduleCancel && request.method === 'POST') {
      const cancelled = await cancelSchedule(pool, Number(scheduleCancel[1]));
      return cancelled ? json({ schedule: cancelled }) : json({ error: 'Schedule not found or already started' }, 404);
    }

    if (path === '/api/inbox' && request.method === 'GET') {
      return json({ messages: await listInbox(pool, Number(url.searchParams.get('limit')) || 100) });
    }
    const inboxMatch = path.match(/^\/api\/inbox\/(\d+)\/(dismiss|redraft|reply)$/);
    if (inboxMatch && request.method === 'POST') {
      const item = await getInboxItem(pool, Number(inboxMatch[1]));
      if (!item) return json({ error: 'Message not found' }, 404);
      if (inboxMatch[2] === 'dismiss') {
        const dismissed = await dismissInbox(pool, item.id);
        return dismissed ? json({ message: dismissed }) : json({ error: 'Message already handled' }, 409);
      }
      if (inboxMatch[2] === 'redraft') {
        if (!ctx.generateText) return json({ error: 'AI drafting is not available' }, 503);
        if (await emergencyStopped(ctx)) return json({ error: 'Emergency Stop is active' }, 423);
        try {
          const draft = await draftReply(pool, item, await getSettings(pool), ctx.generateText);
          return draft ? json({ draft }, 201) : json({ error: 'The AI returned an empty reply' }, 502);
        } catch (error) {
          return json({ error: `AI drafting failed: ${String((error as Error)?.message || error).slice(0, 200)}` }, 502);
        }
      }
      const body = await readBody(request);
      if (!body.ok) return json({ error: body.error }, body.status);
      const draft = await queueManualReply(pool, item, String((body.value as any)?.text ?? ''));
      if (!draft) return json({ error: 'Reply text is required' }, 400);
      await logActivity(pool, actor, 'Reply drafted', { inboxId: item.id });
      return json({ draft }, 201);
    }

    if (path === '/api/orders' && request.method === 'GET') {
      const orders = await listOrders(pool, url.searchParams.get('status') ?? undefined, Number(url.searchParams.get('limit')) || 100);
      return json({ orders });
    }
    if (path === '/api/orders' && request.method === 'POST') {
      const body = await readBody(request);
      if (!body.ok) return json({ error: body.error }, body.status);
      const parsed = parseIncomingOrder({ source: 'manual', ...(body.value as object) });
      if (!parsed.ok) return json({ error: parsed.error }, 400);
      const settings = await getSettings(pool);
      const result = await ingestOrder(pool, parsed.order, settings, now, { emergencyStop: await emergencyStopped(ctx) });
      const messages = await autoDeliver(result.messages, settings.messaging.mode, ctx);
      await logActivity(pool, actor, 'Order created manually', { orderId: result.order.id });
      return json({ order: result.order, duplicate: result.duplicate, messages }, result.duplicate ? 200 : 201);
    }

    const orderMatch = path.match(/^\/api\/orders\/(\d+)$/);
    if (orderMatch && request.method === 'GET') {
      const order = await getOrder(pool, Number(orderMatch[1]));
      return order ? json({ order }) : json({ error: 'Order not found' }, 404);
    }
    const statusMatch = path.match(/^\/api\/orders\/(\d+)\/status$/);
    if (statusMatch && request.method === 'POST') {
      const body = await readBody(request);
      if (!body.ok) return json({ error: body.error }, body.status);
      const settings = await getSettings(pool);
      const change = await changeOrderStatus(pool, Number(statusMatch[1]), String((body.value as any)?.status ?? ''), settings);
      if (!change.ok) return json({ error: change.error }, change.code);
      const messages = await autoDeliver(change.messages, settings.messaging.mode, ctx);
      await logActivity(pool, actor, `Order ${change.order.status}`, { orderId: change.order.id });
      return json({ order: change.order, messages });
    }

    if (path === '/api/outbox' && request.method === 'GET') {
      return json({ messages: await listOutbox(pool, url.searchParams.get('status') ?? undefined, Number(url.searchParams.get('limit')) || 100) });
    }
    const sendMatch = path.match(/^\/api\/outbox\/(\d+)\/send$/);
    if (sendMatch && request.method === 'POST') {
      if (await emergencyStopped(ctx)) return json({ error: 'Emergency Stop is active; messages are blocked' }, 423);
      const id = idFrom(sendMatch[1]);
      const sent = id ? await deliverMessage(pool, id, { getIntegrationConfig: ctx.getIntegrationConfig, fetchImpl: ctx.fetchImpl }) : null;
      if (!sent) return json({ error: 'Message not found or already sent' }, 404);
      await logActivity(pool, actor, `Message ${sent.status}`, { messageId: sent.id, channel: sent.channel });
      return json({ message: sent }, sent.status === 'sent' ? 200 : 502);
    }
    const cancelMatch = path.match(/^\/api\/outbox\/(\d+)\/cancel$/);
    if (cancelMatch && request.method === 'POST') {
      const id = idFrom(cancelMatch[1]);
      const cancelled = id ? await cancelMessage(pool, id) : null;
      return cancelled ? json({ message: cancelled }) : json({ error: 'Message not found or already sent' }, 404);
    }

    return json({ error: 'Not found' }, 404);
  } catch (error) {
    console.error('PALASH_BUSINESS_ERROR', error);
    return json({ error: 'Business module error' }, 500);
  }
}

/** Public, secret-protected webhooks (POS or QR menu pushing orders). Returns null when not a hook path. */
export async function handleBusinessHooks(request: Request, url: URL, ctx: BusinessContext): Promise<Response | null> {
  const path = url.pathname;
  if (path === '/api/hooks/meta') return handleMetaHook(request, ctx);
  if (path === '/api/hooks/missed-call') return handleMissedCall(request, ctx);
  if (path === '/api/hooks/scheduler/run') return handleSchedulerRun(request, ctx);
  if (path !== '/api/hooks/orders' && path !== '/api/hooks/orders/status') return null;
  const { json, pool } = ctx;
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  try {
    await ensureSchema(pool);
    if (!(await verifyIngestSecret(pool, request.headers.get('x-webhook-secret')))) {
      return json({ error: 'Invalid webhook secret' }, 401);
    }
    const body = await readBody(request);
    if (!body.ok) return json({ error: body.error }, body.status);
    const settings = await getSettings(pool);
    const now = (ctx.now ?? (() => new Date()))();

    if (path === '/api/hooks/orders') {
      const parsed = parseIncomingOrder(body.value);
      if (!parsed.ok) return json({ error: parsed.error }, 400);
      const result = await ingestOrder(pool, parsed.order, settings, now, { emergencyStop: await emergencyStopped(ctx) });
      await autoDeliver(result.messages, settings.messaging.mode, ctx);
      if (!result.duplicate) {
        await logActivity(pool, 'order-webhook', result.order.decision === 'auto' ? 'Order auto-accepted' : 'Order held for owner', {
          orderId: result.order.id,
          reasons: result.order.decisionReasons,
        });
      }
      return json(
        { orderId: result.order.id, status: result.order.status, decision: result.order.decision, reasons: result.order.decisionReasons, duplicate: result.duplicate },
        result.duplicate ? 200 : 201,
      );
    }

    const input = (body.value ?? {}) as Record<string, unknown>;
    const source = String(input.source ?? 'api').trim().slice(0, 40) || 'api';
    const externalId = String(input.externalId ?? '').trim().slice(0, 80);
    if (!externalId) return json({ error: 'externalId is required' }, 400);
    const existing = await findOrderByExternal(pool, source, externalId);
    if (!existing) return json({ error: 'Order not found' }, 404);
    const change = await changeOrderStatus(pool, existing.id, String(input.status ?? ''), settings);
    if (!change.ok) return json({ error: change.error }, change.code);
    await autoDeliver(change.messages, settings.messaging.mode, ctx);
    await logActivity(pool, 'order-webhook', `Order ${change.order.status}`, { orderId: change.order.id });
    return json({ orderId: change.order.id, status: change.order.status });
  } catch (error) {
    console.error('PALASH_BUSINESS_HOOK_ERROR', error);
    return json({ error: 'Business module error' }, 500);
  }
}

/** Facebook Messenger / WhatsApp Cloud API webhook: verification handshake and inbound messages. */
async function handleMetaHook(request: Request, ctx: BusinessContext): Promise<Response> {
  const { json, pool } = ctx;
  const appSecret = ctx.env?.META_APP_SECRET ?? '';
  const verifyToken = ctx.env?.META_VERIFY_TOKEN ?? '';

  if (request.method === 'GET') {
    const params = new URL(request.url).searchParams;
    if (verifyToken && params.get('hub.mode') === 'subscribe' && params.get('hub.verify_token') === verifyToken) {
      return new Response(params.get('hub.challenge') ?? '', { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    return json({ error: 'Verification failed' }, 403);
  }
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  if (!appSecret) return json({ error: 'META_APP_SECRET is not configured' }, 503);

  try {
    const raw = await request.text();
    if (raw.length > 512 * 1024) return json({ error: 'Request body is too large' }, 413);
    if (!verifyMetaSignature(raw, request.headers.get('x-hub-signature-256'), appSecret)) return json({ error: 'Invalid signature' }, 401);
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return json({ error: 'Body must be valid JSON' }, 400);
    }
    await ensureSchema(pool);
    await ensureInboxSchema(pool);
    const settings = await getSettings(pool);
    const stopped = await emergencyStopped(ctx);
    let stored = 0;
    let drafted = 0;
    for (const message of parseMetaPayload(payload)) {
      const item = await storeInbound(pool, message);
      if (!item) continue;
      stored += 1;
      if (stopped || !ctx.generateText) continue;
      try {
        const draft = await draftReply(pool, item, settings, ctx.generateText);
        if (draft) {
          drafted += 1;
          await autoDeliver([draft], settings.messaging.mode, ctx);
        }
      } catch (error) {
        console.error('PALASH_REPLY_DRAFT_ERROR', String((error as Error)?.message || error).slice(0, 200));
      }
    }
    if (stored) await logActivity(pool, 'meta-webhook', 'Customer messages received', { stored, drafted });
    // Always 200 once the signature is valid so Meta does not retry-storm on a slow AI call.
    return json({ received: stored, drafted });
  } catch (error) {
    console.error('PALASH_META_HOOK_ERROR', error);
    return json({ error: 'Business module error' }, 500);
  }
}

/** Phone automation (e.g. MacroDroid) calls this when the owner misses a call. */
async function handleMissedCall(request: Request, ctx: BusinessContext): Promise<Response> {
  const { json, pool } = ctx;
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  try {
    await ensureSchema(pool);
    if (!(await verifyIngestSecret(pool, request.headers.get('x-webhook-secret')))) return json({ error: 'Invalid webhook secret' }, 401);
    const body = await readBody(request);
    if (!body.ok) return json({ error: body.error }, body.status);
    const input = (body.value ?? {}) as Record<string, unknown>;
    const settings = await getSettings(pool);
    const result = await queueBusyMessage(pool, String(input.phone ?? ''), String(input.name ?? '').slice(0, 80), settings);
    if (!result.queued) return json({ queued: false, reason: result.reason }, result.reason === 'invalid phone number' ? 400 : 200);
    const [delivered] = (await emergencyStopped(ctx)) ? [result.queued] : await autoDeliver([result.queued], settings.messaging.mode, ctx);
    await logActivity(pool, 'missed-call-webhook', 'Busy message prepared', { messageId: delivered.id, status: delivered.status });
    return json({ queued: true, messageId: delivered.id, status: delivered.status }, 201);
  } catch (error) {
    console.error('PALASH_MISSED_CALL_ERROR', error);
    return json({ error: 'Business module error' }, 500);
  }
}

/** Called by the cron job (GitHub Actions) every few minutes with the webhook secret. */
async function handleSchedulerRun(request: Request, ctx: BusinessContext): Promise<Response> {
  const { json, pool } = ctx;
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  try {
    await ensureSchema(pool);
    if (!(await verifyIngestSecret(pool, request.headers.get('x-webhook-secret')))) return json({ error: 'Invalid webhook secret' }, 401);
    await ensureScheduleSchema(pool);
    const summary = await runBackground(ctx);
    if (summary.ran || summary.summary.sent) await logActivity(pool, 'scheduler', 'Scheduled commands ran', { ...summary });
    return json(summary);
  } catch (error) {
    console.error('PALASH_SCHEDULER_ERROR', error);
    return json({ error: 'Business module error' }, 500);
  }
}

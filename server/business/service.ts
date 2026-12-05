import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  canTransition,
  CONTACT_CHANNELS,
  DEFAULT_SETTINGS,
  evaluateOrder,
  normalizePhone,
  ORDER_STATUSES,
  renderTemplate,
  sanitizeSettings,
} from './rules.ts';
import type { BusinessSettings, ContactChannel, OrderItem, OrderStatus } from './rules.ts';

export interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export interface OrderRecord {
  id: number;
  source: string;
  externalId: string;
  customerName: string;
  customerContact: string | null;
  customerChannel: ContactChannel;
  items: OrderItem[];
  total: number;
  currency: string;
  note: string;
  status: OrderStatus;
  decision: 'auto' | 'owner';
  decisionReasons: string[];
  createdAt: string;
  updatedAt: string;
}

export type OutboxStatus = 'draft' | 'sending' | 'sent' | 'failed' | 'cancelled';

export interface OutboxRecord {
  id: number;
  orderId: number | null;
  channel: ContactChannel;
  recipient: string;
  kind: string;
  body: string;
  status: OutboxStatus;
  error: string | null;
  createdAt: string;
  sentAt: string | null;
}

export interface DeliveryDeps {
  getIntegrationConfig: (provider: string) => Promise<Record<string, any> | null>;
  fetchImpl?: typeof fetch;
}

const schemaCache = new WeakMap<Queryable, Promise<void>>();

export function ensureSchema(pool: Queryable): Promise<void> {
  let ready = schemaCache.get(pool);
  if (!ready) {
    ready = (async () => {
      const statements = [
        `CREATE TABLE IF NOT EXISTS biz_orders (
          id BIGSERIAL PRIMARY KEY,
          source TEXT NOT NULL,
          external_id TEXT NOT NULL,
          customer_name TEXT NOT NULL DEFAULT '',
          customer_contact TEXT,
          customer_channel TEXT NOT NULL DEFAULT 'none',
          items JSONB NOT NULL DEFAULT '[]'::jsonb,
          total NUMERIC(12,2) NOT NULL DEFAULT 0,
          currency TEXT NOT NULL DEFAULT 'SAR',
          note TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'new',
          decision TEXT NOT NULL DEFAULT 'owner',
          decision_reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          UNIQUE (source, external_id)
        )`,
        `CREATE TABLE IF NOT EXISTS biz_outbox (
          id BIGSERIAL PRIMARY KEY,
          order_id BIGINT REFERENCES biz_orders(id) ON DELETE SET NULL,
          channel TEXT NOT NULL,
          recipient TEXT NOT NULL,
          kind TEXT NOT NULL,
          body TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'draft',
          error TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          sent_at TIMESTAMPTZ
        )`,
        `CREATE TABLE IF NOT EXISTS biz_schedules (
          id BIGSERIAL PRIMARY KEY,
          kind TEXT NOT NULL,
          run_at TIMESTAMPTZ NOT NULL,
          channel TEXT,
          recipient TEXT,
          body TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          result TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )`,
        'CREATE INDEX IF NOT EXISTS biz_orders_status_idx ON biz_orders (status, created_at DESC)',
        'CREATE INDEX IF NOT EXISTS biz_outbox_status_idx ON biz_outbox (status, created_at DESC)',
      ];
      for (const statement of statements) await pool.query(statement);
    })().catch((error) => {
      schemaCache.delete(pool);
      throw error;
    });
    schemaCache.set(pool, ready);
  }
  return ready;
}

export function toOrder(row: any): OrderRecord {
  return {
    id: Number(row.id),
    source: row.source,
    externalId: row.external_id,
    customerName: row.customer_name,
    customerContact: row.customer_contact,
    customerChannel: row.customer_channel,
    items: Array.isArray(row.items) ? row.items : [],
    total: Number(row.total),
    currency: row.currency,
    note: row.note,
    status: row.status,
    decision: row.decision,
    decisionReasons: Array.isArray(row.decision_reasons) ? row.decision_reasons : [],
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export function toOutbox(row: any): OutboxRecord {
  return {
    id: Number(row.id),
    orderId: row.order_id === null || row.order_id === undefined ? null : Number(row.order_id),
    channel: row.channel,
    recipient: row.recipient,
    kind: row.kind,
    body: row.body,
    status: row.status,
    error: row.error,
    createdAt: new Date(row.created_at).toISOString(),
    sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
  };
}

export async function logActivity(pool: Queryable, actor: string, action: string, details: Record<string, unknown> = {}) {
  try {
    await pool.query('INSERT INTO activity_logs(actor,action,details) VALUES($1,$2,$3::jsonb)', [
      actor,
      action,
      JSON.stringify(details),
    ]);
  } catch {
    // Audit logging must never break the business flow.
  }
}

/* ---------- settings ---------- */

export async function getSettings(pool: Queryable): Promise<BusinessSettings> {
  const result = await pool.query("SELECT value FROM agent_settings WHERE key='business_settings'");
  if (!result.rows.length) return DEFAULT_SETTINGS;
  const raw = result.rows[0].value;
  return sanitizeSettings(typeof raw === 'string' ? JSON.parse(raw) : raw);
}

export async function saveSettings(pool: Queryable, input: unknown): Promise<BusinessSettings> {
  const current = await getSettings(pool);
  const next = sanitizeSettings(input, current);
  await pool.query(
    `INSERT INTO agent_settings(key,value) VALUES('business_settings',$1::jsonb)
     ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
    [JSON.stringify(next)],
  );
  return next;
}

/* ---------- ingest secret ---------- */

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export async function rotateIngestSecret(pool: Queryable): Promise<string> {
  const secret = `pai_${randomBytes(24).toString('base64url')}`;
  await pool.query(
    `INSERT INTO agent_settings(key,value) VALUES('business_ingest_secret',$1::jsonb)
     ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
    [JSON.stringify({ hash: sha256(secret), rotatedAt: new Date().toISOString() })],
  );
  return secret;
}

export async function ingestSecretStatus(pool: Queryable): Promise<{ configured: boolean; rotatedAt: string | null }> {
  const result = await pool.query("SELECT value FROM agent_settings WHERE key='business_ingest_secret'");
  if (!result.rows.length) return { configured: false, rotatedAt: null };
  const raw = result.rows[0].value;
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return { configured: Boolean(value?.hash), rotatedAt: value?.rotatedAt ?? null };
}

export async function verifyIngestSecret(pool: Queryable, provided: string | null): Promise<boolean> {
  if (!provided) return false;
  const result = await pool.query("SELECT value FROM agent_settings WHERE key='business_ingest_secret'");
  if (!result.rows.length) return false;
  const raw = result.rows[0].value;
  const stored = (typeof raw === 'string' ? JSON.parse(raw) : raw)?.hash;
  if (typeof stored !== 'string') return false;
  const a = Buffer.from(sha256(provided), 'hex');
  const b = Buffer.from(stored, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/* ---------- order parsing ---------- */

export interface ParsedOrder {
  source: string;
  externalId: string;
  customerName: string;
  customerContact: string | null;
  customerChannel: ContactChannel;
  items: OrderItem[];
  total: number;
  currency: string;
  note: string;
}

export function parseIncomingOrder(body: unknown): { ok: true; order: ParsedOrder } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') return { ok: false, error: 'Order body must be a JSON object' };
  const input = body as Record<string, any>;
  const customer = (input.customer && typeof input.customer === 'object' ? input.customer : {}) as Record<string, any>;

  const externalId = String(input.externalId ?? input.id ?? '').trim().slice(0, 80);
  if (!externalId) return { ok: false, error: 'externalId is required' };

  if (!Array.isArray(input.items) || input.items.length === 0) return { ok: false, error: 'items must be a non-empty array' };
  if (input.items.length > 100) return { ok: false, error: 'items cannot exceed 100 lines' };

  const items: OrderItem[] = [];
  for (const raw of input.items) {
    const name = String(raw?.name ?? '').trim().slice(0, 120);
    const quantity = Number(raw?.quantity ?? 1);
    const price = Number(raw?.price ?? 0);
    if (!name) return { ok: false, error: 'Every item needs a name' };
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) return { ok: false, error: `Invalid quantity for "${name}"` };
    if (!Number.isFinite(price) || price < 0 || price > 1_000_000) return { ok: false, error: `Invalid price for "${name}"` };
    items.push({ name, quantity, price });
  }

  const total = Math.round(items.reduce((sum, item) => sum + item.quantity * item.price, 0) * 100) / 100;

  let channel = String(customer.channel ?? input.customerChannel ?? 'none').toLowerCase() as ContactChannel;
  if (!CONTACT_CHANNELS.includes(channel)) channel = 'none';
  let contact: string | null = String(customer.contact ?? input.customerContact ?? '').trim().slice(0, 80) || null;
  if (contact && channel === 'whatsapp') {
    contact = normalizePhone(contact);
    if (contact.length < 7 || contact.length > 15) {
      contact = null;
      channel = 'none';
    }
  }
  if (!contact) channel = 'none';

  const currency = /^[A-Za-z]{3}$/.test(String(input.currency ?? '')) ? String(input.currency).toUpperCase() : 'SAR';

  return {
    ok: true,
    order: {
      source: String(input.source ?? 'api').trim().slice(0, 40) || 'api',
      externalId,
      customerName: String(customer.name ?? input.customerName ?? '').trim().slice(0, 80),
      customerContact: contact,
      customerChannel: channel,
      items,
      total,
      currency,
      note: String(input.note ?? '').trim().slice(0, 500),
    },
  };
}

/* ---------- outbox ---------- */

export async function queueOrderMessage(
  pool: Queryable,
  order: OrderRecord,
  templateKey: keyof BusinessSettings['messaging']['templates'],
  settings: BusinessSettings,
): Promise<OutboxRecord | null> {
  if (order.customerChannel === 'none' || !order.customerContact) return null;
  const template = settings.messaging.templates[templateKey];
  if (!template) return null;
  const body = renderTemplate(template, {
    customer: order.customerName || 'customer',
    business: settings.businessName,
    order: order.id,
    total: order.total,
    currency: order.currency,
    status: order.status,
  });
  if (!body) return null;
  const result = await pool.query(
    `INSERT INTO biz_outbox(order_id,channel,recipient,kind,body,status)
     VALUES($1,$2,$3,$4,$5,'draft') RETURNING *`,
    [order.id, order.customerChannel, order.customerContact, `order_${templateKey}`, body],
  );
  return toOutbox(result.rows[0]);
}

async function readJson(response: Response): Promise<any> {
  return response.json().catch(() => ({}));
}

/** Sends one outbox message through the connected provider. Claims the row first so it can never double-send. */
export async function deliverMessage(pool: Queryable, id: number, deps: DeliveryDeps): Promise<OutboxRecord | null> {
  const claim = await pool.query(
    `UPDATE biz_outbox SET status='sending', error=NULL WHERE id=$1 AND status IN ('draft','failed') RETURNING *`,
    [id],
  );
  if (!claim.rows.length) return null;
  const message = toOutbox(claim.rows[0]);
  const doFetch = deps.fetchImpl ?? fetch;

  const finish = async (status: 'sent' | 'failed', error: string | null) => {
    const updated = await pool.query(
      `UPDATE biz_outbox SET status=$1, error=$2, sent_at=CASE WHEN $1='sent' THEN now() ELSE sent_at END
       WHERE id=$3 RETURNING *`,
      [status, error, id],
    );
    return toOutbox(updated.rows[0]);
  };

  try {
    if (message.channel === 'whatsapp') {
      const cfg = await deps.getIntegrationConfig('whatsapp_business');
      if (!cfg?.accessToken || !cfg?.phoneNumberId) return finish('failed', 'WhatsApp Business is not connected');
      const response = await doFetch(`https://graph.facebook.com/v24.0/${encodeURIComponent(cfg.phoneNumberId)}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: message.recipient, type: 'text', text: { body: message.body } }),
      });
      const data = await readJson(response);
      if (!response.ok || data.error) return finish('failed', String(data.error?.message || `WhatsApp request failed (${response.status})`).slice(0, 300));
      return finish('sent', null);
    }
    if (message.channel === 'facebook') {
      const cfg = await deps.getIntegrationConfig('facebook_page');
      if (!cfg?.accessToken || !cfg?.pageId) return finish('failed', 'Facebook Page is not connected');
      const response = await doFetch(`https://graph.facebook.com/v24.0/${encodeURIComponent(cfg.pageId)}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ recipient: { id: message.recipient }, messaging_type: 'RESPONSE', message: { text: message.body } }),
      });
      const data = await readJson(response);
      if (!response.ok || data.error) return finish('failed', String(data.error?.message || `Facebook request failed (${response.status})`).slice(0, 300));
      return finish('sent', null);
    }
    return finish('failed', 'No delivery channel for this message');
  } catch (error) {
    return finish('failed', String((error as Error)?.message || error).slice(0, 300));
  }
}

export async function cancelMessage(pool: Queryable, id: number): Promise<OutboxRecord | null> {
  const result = await pool.query(
    `UPDATE biz_outbox SET status='cancelled' WHERE id=$1 AND status IN ('draft','failed') RETURNING *`,
    [id],
  );
  return result.rows.length ? toOutbox(result.rows[0]) : null;
}

export async function listOutbox(pool: Queryable, status?: string, limit = 100): Promise<OutboxRecord[]> {
  const bounded = Math.min(Math.max(Math.trunc(limit) || 100, 1), 200);
  const result = status
    ? await pool.query('SELECT * FROM biz_outbox WHERE status=$1 ORDER BY id DESC LIMIT $2', [status, bounded])
    : await pool.query('SELECT * FROM biz_outbox ORDER BY id DESC LIMIT $1', [bounded]);
  return result.rows.map(toOutbox);
}

/* ---------- orders ---------- */

export interface IngestResult {
  order: OrderRecord;
  duplicate: boolean;
  messages: OutboxRecord[];
}

export async function ingestOrder(
  pool: Queryable,
  parsed: ParsedOrder,
  settings: BusinessSettings,
  now: Date,
  options: { emergencyStop?: boolean } = {},
): Promise<IngestResult> {
  const decision = evaluateOrder(
    { items: parsed.items, total: parsed.total, customerContact: parsed.customerContact },
    settings,
    now,
    options,
  );
  const status: OrderStatus = decision.decision === 'auto' ? 'accepted' : 'new';

  const inserted = await pool.query(
    `INSERT INTO biz_orders(source,external_id,customer_name,customer_contact,customer_channel,items,total,currency,note,status,decision,decision_reasons)
     VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12::jsonb)
     ON CONFLICT (source, external_id) DO NOTHING RETURNING *`,
    [
      parsed.source,
      parsed.externalId,
      parsed.customerName,
      parsed.customerContact,
      parsed.customerChannel,
      JSON.stringify(parsed.items),
      parsed.total,
      parsed.currency,
      parsed.note,
      status,
      decision.decision,
      JSON.stringify(decision.reasons),
    ],
  );

  if (!inserted.rows.length) {
    const existing = await pool.query('SELECT * FROM biz_orders WHERE source=$1 AND external_id=$2', [parsed.source, parsed.externalId]);
    return { order: toOrder(existing.rows[0]), duplicate: true, messages: [] };
  }

  const order = toOrder(inserted.rows[0]);
  const message = await queueOrderMessage(pool, order, decision.decision === 'auto' ? 'accepted' : 'needs_owner', settings);
  return { order, duplicate: false, messages: message ? [message] : [] };
}

export async function getOrder(pool: Queryable, id: number): Promise<OrderRecord | null> {
  const result = await pool.query('SELECT * FROM biz_orders WHERE id=$1', [id]);
  return result.rows.length ? toOrder(result.rows[0]) : null;
}

export async function findOrderByExternal(pool: Queryable, source: string, externalId: string): Promise<OrderRecord | null> {
  const result = await pool.query('SELECT * FROM biz_orders WHERE source=$1 AND external_id=$2', [source, externalId]);
  return result.rows.length ? toOrder(result.rows[0]) : null;
}

export async function listOrders(pool: Queryable, status?: string, limit = 100): Promise<OrderRecord[]> {
  const bounded = Math.min(Math.max(Math.trunc(limit) || 100, 1), 200);
  const result =
    status && ORDER_STATUSES.includes(status as OrderStatus)
      ? await pool.query('SELECT * FROM biz_orders WHERE status=$1 ORDER BY id DESC LIMIT $2', [status, bounded])
      : await pool.query('SELECT * FROM biz_orders ORDER BY id DESC LIMIT $1', [bounded]);
  return result.rows.map(toOrder);
}

export type StatusChange =
  | { ok: true; order: OrderRecord; messages: OutboxRecord[] }
  | { ok: false; code: 404 | 409 | 400; error: string };

export async function changeOrderStatus(
  pool: Queryable,
  id: number,
  next: string,
  settings: BusinessSettings,
): Promise<StatusChange> {
  if (!ORDER_STATUSES.includes(next as OrderStatus)) return { ok: false, code: 400, error: 'Invalid status' };
  const target = next as OrderStatus;
  const current = await getOrder(pool, id);
  if (!current) return { ok: false, code: 404, error: 'Order not found' };
  if (current.status === target) return { ok: true, order: current, messages: [] };
  if (!canTransition(current.status, target)) {
    return { ok: false, code: 409, error: `Cannot move an order from ${current.status} to ${target}` };
  }
  const updated = await pool.query(
    `UPDATE biz_orders SET status=$1, updated_at=now() WHERE id=$2 AND status=$3 RETURNING *`,
    [target, id, current.status],
  );
  if (!updated.rows.length) return { ok: false, code: 409, error: 'Order was changed by someone else. Reload and try again.' };
  const order = toOrder(updated.rows[0]);
  const templateKey = target === 'new' ? null : (target as keyof BusinessSettings['messaging']['templates']);
  const message = templateKey ? await queueOrderMessage(pool, order, templateKey, settings) : null;
  if (target === 'completed') await scheduleFollowUp(pool, order, settings);
  return { ok: true, order, messages: message ? [message] : [] };
}

/** Queues the optional thank-you message for a completed order (sent later by the scheduler). */
async function scheduleFollowUp(pool: Queryable, order: OrderRecord, settings: BusinessSettings): Promise<void> {
  if (!settings.followUp.enabled || order.customerChannel === 'none' || !order.customerContact) return;
  const body = renderTemplate(settings.followUp.message, {
    customer: order.customerName || 'there',
    business: settings.businessName,
    order: order.id,
    total: order.total,
    currency: order.currency,
  });
  if (!body) return;
  try {
    await pool.query(
      `INSERT INTO biz_schedules(kind,run_at,channel,recipient,body) VALUES('message', now() + ($1 || ' minutes')::interval, $2, $3, $4)`,
      [String(settings.followUp.delayMinutes), order.customerChannel, order.customerContact, body],
    );
  } catch {
    // A failed follow-up must never undo the order status change.
  }
}

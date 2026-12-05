/**
 * Pure business rules for the PALASH AI order desk: settings validation, the auto-accept
 * decision and message templating. No I/O here so everything is unit-testable.
 */

export type OrderStatus = 'new' | 'accepted' | 'preparing' | 'ready' | 'completed' | 'cancelled';
export type MessagingMode = 'draft' | 'auto';
export type ContactChannel = 'whatsapp' | 'facebook' | 'none';

export const ORDER_STATUSES: OrderStatus[] = ['new', 'accepted', 'preparing', 'ready', 'completed', 'cancelled'];
export const CONTACT_CHANNELS: ContactChannel[] = ['whatsapp', 'facebook', 'none'];

const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  new: ['accepted', 'cancelled'],
  accepted: ['preparing', 'ready', 'completed', 'cancelled'],
  preparing: ['ready', 'completed', 'cancelled'],
  ready: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export interface OrderItem {
  name: string;
  quantity: number;
  price: number;
}

export interface BusinessSettings {
  businessName: string;
  orders: {
    autoAccept: boolean;
    maxAutoTotal: number;
    maxAutoItems: number;
    requireContact: boolean;
    blockedItems: string[];
    openHours: { enabled: boolean; open: string; close: string; utcOffsetMinutes: number };
  };
  messaging: {
    mode: MessagingMode;
    templates: Record<'accepted' | 'preparing' | 'ready' | 'completed' | 'cancelled' | 'needs_owner', string>;
  };
  busy: { message: string };
  /** Optional thank-you / feedback message sent some time after an order is completed. */
  followUp: { enabled: boolean; delayMinutes: number; message: string };
  /** Optional end-of-day summary sent to the owner's own WhatsApp number. */
  summary: { enabled: boolean; phone: string; time: string };
}

export const DEFAULT_SETTINGS: BusinessSettings = {
  businessName: 'Our shop',
  orders: {
    autoAccept: false,
    maxAutoTotal: 200,
    maxAutoItems: 20,
    requireContact: false,
    blockedItems: [],
    openHours: { enabled: false, open: '08:00', close: '23:00', utcOffsetMinutes: 180 },
  },
  messaging: {
    mode: 'draft',
    templates: {
      accepted: 'Hello {customer}, {business} has accepted your order #{order}. Total: {total} {currency}.',
      preparing: 'Your order #{order} is now being prepared.',
      ready: 'Good news {customer}, your order #{order} is ready.',
      completed: 'Thank you {customer}! Order #{order} is complete. We hope to see you again.',
      cancelled: 'Sorry {customer}, your order #{order} was cancelled. Please contact {business} for help.',
      needs_owner: 'Hello {customer}, we received your order #{order} and will confirm it shortly.',
    },
  },
  busy: { message: 'Hello, {business} is busy right now and will get back to you as soon as possible.' },
  followUp: { enabled: false, delayMinutes: 60, message: 'Hi {customer}, thank you for ordering from {business}. How was everything? Reply and tell us, we love feedback.' },
  summary: { enabled: false, phone: '', time: '22:00' },
};

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

function text(value: unknown, fallback: string, max: number): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : fallback;
}

function num(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/** Merges untrusted input onto defaults; unknown keys are dropped and every value is bounded. */
export function sanitizeSettings(input: unknown, base: BusinessSettings = DEFAULT_SETTINGS): BusinessSettings {
  const src = (input && typeof input === 'object' ? input : {}) as Record<string, any>;
  const orders = (src.orders && typeof src.orders === 'object' ? src.orders : {}) as Record<string, any>;
  const hours = (orders.openHours && typeof orders.openHours === 'object' ? orders.openHours : {}) as Record<string, any>;
  const messaging = (src.messaging && typeof src.messaging === 'object' ? src.messaging : {}) as Record<string, any>;
  const templates = (messaging.templates && typeof messaging.templates === 'object' ? messaging.templates : {}) as Record<string, any>;
  const followUp = (src.followUp && typeof src.followUp === 'object' ? src.followUp : {}) as Record<string, any>;
  const summary = (src.summary && typeof src.summary === 'object' ? src.summary : {}) as Record<string, any>;
  const busy = (src.busy && typeof src.busy === 'object' ? src.busy : {}) as Record<string, any>;

  const blocked = Array.isArray(orders.blockedItems)
    ? orders.blockedItems.map((x: unknown) => String(x).trim().toLowerCase()).filter(Boolean).slice(0, 100)
    : base.orders.blockedItems;

  const outTemplates = { ...base.messaging.templates };
  for (const key of Object.keys(outTemplates) as Array<keyof typeof outTemplates>) {
    if (key in templates) {
      outTemplates[key] = typeof templates[key] === 'string' ? templates[key].trim().slice(0, 600) : outTemplates[key];
    }
  }

  return {
    businessName: text(src.businessName, base.businessName, 80),
    orders: {
      autoAccept: typeof orders.autoAccept === 'boolean' ? orders.autoAccept : base.orders.autoAccept,
      maxAutoTotal: num(orders.maxAutoTotal, base.orders.maxAutoTotal, 0, 1_000_000),
      maxAutoItems: Math.round(num(orders.maxAutoItems, base.orders.maxAutoItems, 1, 500)),
      requireContact: typeof orders.requireContact === 'boolean' ? orders.requireContact : base.orders.requireContact,
      blockedItems: blocked,
      openHours: {
        enabled: typeof hours.enabled === 'boolean' ? hours.enabled : base.orders.openHours.enabled,
        open: typeof hours.open === 'string' && HHMM.test(hours.open) ? hours.open : base.orders.openHours.open,
        close: typeof hours.close === 'string' && HHMM.test(hours.close) ? hours.close : base.orders.openHours.close,
        utcOffsetMinutes: Math.round(num(hours.utcOffsetMinutes, base.orders.openHours.utcOffsetMinutes, -720, 840)),
      },
    },
    messaging: {
      mode: messaging.mode === 'auto' || messaging.mode === 'draft' ? messaging.mode : base.messaging.mode,
      templates: outTemplates,
    },
    busy: { message: text(busy.message, base.busy.message, 600) },
    followUp: {
      enabled: typeof followUp.enabled === 'boolean' ? followUp.enabled : base.followUp.enabled,
      delayMinutes: Math.round(num(followUp.delayMinutes, base.followUp.delayMinutes, 5, 1440)),
      message: text(followUp.message, base.followUp.message, 600),
    },
    summary: {
      enabled: typeof summary.enabled === 'boolean' ? summary.enabled : base.summary.enabled,
      phone: typeof summary.phone === 'string' ? normalizePhone(summary.phone).slice(0, 15) : base.summary.phone,
      time: typeof summary.time === 'string' && HHMM.test(summary.time) ? summary.time : base.summary.time,
    },
  };
}

function minutesOfDay(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** True when `now` falls inside the configured opening window (supports windows past midnight). */
export function isWithinOpenHours(hours: BusinessSettings['orders']['openHours'], now: Date): boolean {
  if (!hours.enabled) return true;
  const local = new Date(now.getTime() + hours.utcOffsetMinutes * 60_000);
  const current = local.getUTCHours() * 60 + local.getUTCMinutes();
  const open = minutesOfDay(hours.open);
  const close = minutesOfDay(hours.close);
  if (open === close) return true;
  return open < close ? current >= open && current < close : current >= open || current < close;
}

export interface OrderDraft {
  items: OrderItem[];
  total: number;
  customerContact?: string | null;
}

export interface OrderDecision {
  decision: 'auto' | 'owner';
  reasons: string[];
}

/**
 * Decides whether an incoming order may be accepted automatically. The agent never auto-rejects:
 * anything outside the rules is held for the owner.
 */
export function evaluateOrder(
  order: OrderDraft,
  settings: BusinessSettings,
  now: Date,
  options: { emergencyStop?: boolean } = {},
): OrderDecision {
  const reasons: string[] = [];
  const rules = settings.orders;

  if (options.emergencyStop) reasons.push('Emergency stop is active');
  if (!rules.autoAccept) reasons.push('Auto-accept is turned off');
  if (rules.autoAccept) {
    if (!isWithinOpenHours(rules.openHours, now)) reasons.push('Outside opening hours');
    if (order.total > rules.maxAutoTotal) reasons.push(`Total ${order.total} is above the auto-accept limit ${rules.maxAutoTotal}`);
    const count = order.items.reduce((n, item) => n + item.quantity, 0);
    if (count > rules.maxAutoItems) reasons.push(`${count} items is above the auto-accept limit ${rules.maxAutoItems}`);
    if (rules.requireContact && !order.customerContact) reasons.push('Customer contact is missing');
    const blocked = order.items.find((item) =>
      rules.blockedItems.some((word) => item.name.toLowerCase().includes(word)),
    );
    if (blocked) reasons.push(`Item "${blocked.name}" needs owner approval`);
    if (order.items.length === 0) reasons.push('Order has no items');
  }

  return reasons.length ? { decision: 'owner', reasons } : { decision: 'auto', reasons: ['Matched all auto-accept rules'] };
}

export function renderTemplate(template: string, values: Record<string, string | number>): string {
  return template
    .replace(/\{(\w+)\}/g, (_m, key: string) => (key in values ? String(values[key]) : ''))
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** Keeps digits only, which is what the WhatsApp Cloud API expects for a recipient. */
export function normalizePhone(value: string): string {
  return value.replace(/\D/g, '');
}

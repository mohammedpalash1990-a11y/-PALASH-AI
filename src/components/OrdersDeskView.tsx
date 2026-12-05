import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, KeyRound, RefreshCw, Send, X } from 'lucide-react';

type OrderStatus = 'new' | 'accepted' | 'preparing' | 'ready' | 'completed' | 'cancelled';

interface OrderRecord {
  id: number;
  source: string;
  externalId: string;
  customerName: string;
  customerContact: string | null;
  customerChannel: 'whatsapp' | 'facebook' | 'none';
  items: Array<{ name: string; quantity: number; price: number }>;
  total: number;
  currency: string;
  note: string;
  status: OrderStatus;
  decision: 'auto' | 'owner';
  decisionReasons: string[];
  createdAt: string;
}

interface OutboxRecord {
  id: number;
  orderId: number | null;
  channel: string;
  recipient: string;
  kind: string;
  body: string;
  status: 'draft' | 'sending' | 'sent' | 'failed' | 'cancelled';
  error: string | null;
  createdAt: string;
}

interface Settings {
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
    mode: 'draft' | 'auto';
    templates: Record<'accepted' | 'preparing' | 'ready' | 'completed' | 'cancelled' | 'needs_owner', string>;
  };
  busy: { message: string };
  followUp: { enabled: boolean; delayMinutes: number; message: string };
  summary: { enabled: boolean; phone: string; time: string };
}

interface OrdersDeskViewProps {
  token: string;
  emergencyStop: boolean;
}

type Tab = 'orders' | 'inbox' | 'schedule' | 'messages' | 'rules';

interface ScheduleRecord {
  id: number;
  kind: 'message' | 'reminder';
  runAt: string;
  channel: 'whatsapp' | 'facebook' | null;
  recipient: string | null;
  body: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'cancelled';
  result: string | null;
}

interface ScheduleProposal {
  kind: 'message' | 'reminder';
  runAt: string;
  channel: 'whatsapp' | 'facebook' | null;
  recipient: string | null;
  body: string;
}

interface InboxRecord {
  id: number;
  channel: 'whatsapp' | 'facebook';
  senderId: string;
  senderName: string;
  text: string;
  status: 'new' | 'drafted' | 'replied' | 'dismissed';
  outboxId: number | null;
  createdAt: string;
}

interface MetaStatus {
  appSecretConfigured: boolean;
  verifyTokenConfigured: boolean;
  aiDraftsAvailable: boolean;
}

const STATUS_LABEL: Record<OrderStatus, string> = {
  new: 'New',
  accepted: 'Accepted',
  preparing: 'Preparing',
  ready: 'Ready',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

const STATUS_STYLE: Record<OrderStatus, string> = {
  new: 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300',
  accepted: 'bg-teal-100 text-teal-800 dark:bg-teal-500/15 dark:text-teal-300',
  preparing: 'bg-teal-100 text-teal-800 dark:bg-teal-500/15 dark:text-teal-300',
  ready: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300',
  completed: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
  cancelled: 'bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-300',
};

const NEXT_ACTIONS: Record<OrderStatus, Array<{ to: OrderStatus; label: string; primary?: boolean }>> = {
  new: [{ to: 'accepted', label: 'Accept', primary: true }, { to: 'cancelled', label: 'Cancel' }],
  accepted: [{ to: 'preparing', label: 'Preparing', primary: true }, { to: 'ready', label: 'Ready' }, { to: 'cancelled', label: 'Cancel' }],
  preparing: [{ to: 'ready', label: 'Ready', primary: true }, { to: 'cancelled', label: 'Cancel' }],
  ready: [{ to: 'completed', label: 'Complete', primary: true }, { to: 'cancelled', label: 'Cancel' }],
  completed: [],
  cancelled: [],
};

const TEMPLATE_LABEL: Record<keyof Settings['messaging']['templates'], string> = {
  needs_owner: 'Order received (waiting for owner)',
  accepted: 'Order accepted',
  preparing: 'Preparing',
  ready: 'Ready',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

/** Older backends may not send the newer sections; never let a missing one blank the screen. */
const withDefaults = (value: Settings): Settings => ({
  ...value,
  followUp: value.followUp ?? { enabled: false, delayMinutes: 60, message: '' },
  summary: value.summary ?? { enabled: false, phone: '', time: '22:00' },
});

const inputClass =
  'w-full min-h-[42px] rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus:border-teal-600 focus:outline-hidden dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100';
const btnPrimary =
  'inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg bg-teal-700 px-3.5 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50';
const btnGhost =
  'inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800';

export const OrdersDeskView: React.FC<OrdersDeskViewProps> = ({ token, emergencyStop }) => {
  const settingsLoaded = useRef(false);
  const [tab, setTab] = useState<Tab>('orders');
  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [messages, setMessages] = useState<OutboxRecord[]>([]);
  const [inbox, setInbox] = useState<InboxRecord[]>([]);
  const [schedules, setSchedules] = useState<ScheduleRecord[]>([]);
  const [scheduleText, setScheduleText] = useState('');
  const [proposal, setProposal] = useState<ScheduleProposal | null>(null);
  const [meta, setMeta] = useState<MetaStatus | null>(null);
  const [replyText, setReplyText] = useState<Record<number, string>>({});
  const [settings, setSettings] = useState<Settings | null>(null);
  const [ingest, setIngest] = useState<{ configured: boolean; rotatedAt: string | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [filter, setFilter] = useState<'open' | 'all'>('open');
  const [secret, setSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [blockedText, setBlockedText] = useState('');
  const [test, setTest] = useState({ name: '', phone: '', item: '', quantity: '1', price: '' });

  const request = useCallback(
    async (path: string, init: RequestInit = {}) => {
      const res = await fetch(path, {
        ...init,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers || {}) },
      });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data };
    },
    [token],
  );

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true);
      try {
        const d = await request('/api/business/desk');
        if (d.ok) {
          setOrders(d.data.orders || []);
          setMessages(d.data.messages || []);
          setInbox(d.data.inbox || []);
          setSchedules(d.data.schedules || []);
          setMeta(d.data.meta || null);
          setIngest(d.data.ingest);
          // Background refreshes must not overwrite rules the owner is still editing.
          if (!quiet || !settingsLoaded.current) {
            settingsLoaded.current = true;
            setSettings(withDefaults(d.data.settings));
            setBlockedText((d.data.settings.orders.blockedItems || []).join(', '));
          }
        } else if (!quiet) {
          setNotice({ kind: 'error', text: d.data.error || 'Could not load orders.' });
        }
      } finally {
        if (!quiet) setLoading(false);
      }
    },
    [request],
  );

  useEffect(() => {
    load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') load(true);
    }, 20000);
    return () => window.clearInterval(timer);
  }, [load]);

  const visibleOrders = useMemo(
    () => (filter === 'all' ? orders : orders.filter((o) => o.status !== 'completed' && o.status !== 'cancelled')),
    [orders, filter],
  );
  const todayOrders = useMemo(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    return orders.filter((o) => new Date(o.createdAt) >= start && o.status !== 'cancelled');
  }, [orders]);
  const todaySales = todayOrders.reduce((sum, o) => sum + o.total, 0);
  const newCount = orders.filter((o) => o.status === 'new').length;
  const inboxCount = inbox.filter((m) => m.status === 'new' || m.status === 'drafted').length;
  const draftCount = messages.filter((m) => m.status === 'draft' || m.status === 'failed').length;

  const run = async (key: string, task: () => Promise<void>) => {
    setBusy(key);
    setNotice(null);
    try {
      await task();
    } catch {
      setNotice({ kind: 'error', text: 'Network error. Please try again.' });
    } finally {
      setBusy(null);
    }
  };

  const changeStatus = (order: OrderRecord, to: OrderStatus) =>
    run(`order-${order.id}`, async () => {
      const r = await request(`/api/orders/${order.id}/status`, { method: 'POST', body: JSON.stringify({ status: to }) });
      if (!r.ok) setNotice({ kind: 'error', text: r.data.error || 'Status change failed.' });
      await load(true);
    });

  const sendMessage = (m: OutboxRecord) =>
    run(`msg-${m.id}`, async () => {
      const r = await request(`/api/outbox/${m.id}/send`, { method: 'POST' });
      setNotice(r.ok ? { kind: 'info', text: 'Message sent.' } : { kind: 'error', text: r.data.message?.error || r.data.error || 'Sending failed.' });
      await load(true);
    });

  const cancelMessage = (m: OutboxRecord) =>
    run(`msg-${m.id}`, async () => {
      const r = await request(`/api/outbox/${m.id}/cancel`, { method: 'POST' });
      if (!r.ok) setNotice({ kind: 'error', text: r.data.error || 'Could not cancel.' });
      await load(true);
    });

  const inboxAction = (item: InboxRecord, action: 'dismiss' | 'redraft' | 'reply') =>
    run(`inbox-${item.id}`, async () => {
      const text = (replyText[item.id] || '').trim();
      if (action === 'reply' && !text) {
        setNotice({ kind: 'error', text: 'Write a reply first.' });
        return;
      }
      const r = await request(`/api/inbox/${item.id}/${action}`, {
        method: 'POST',
        body: action === 'reply' ? JSON.stringify({ text }) : undefined,
      });
      if (r.ok) {
        if (action === 'reply') setReplyText((t) => ({ ...t, [item.id]: '' }));
        if (action !== 'dismiss') setNotice({ kind: 'info', text: 'Reply is ready in Customer messages. Review and send it there.' });
      } else {
        setNotice({ kind: 'error', text: r.data.error || 'Action failed.' });
      }
      await load(true);
    });

  const parseSchedule = () =>
    run('schedule-parse', async () => {
      const r = await request('/api/schedules/parse', { method: 'POST', body: JSON.stringify({ text: scheduleText }) });
      if (r.ok) setProposal(r.data.proposal);
      else setNotice({ kind: 'error', text: r.data.error || 'Could not understand that.' });
    });

  const confirmSchedule = () =>
    run('schedule-save', async () => {
      if (!proposal) return;
      const r = await request('/api/schedules', { method: 'POST', body: JSON.stringify(proposal) });
      if (r.ok) {
        setProposal(null);
        setScheduleText('');
        setNotice({ kind: 'info', text: 'Scheduled.' });
        await load(true);
      } else {
        setNotice({ kind: 'error', text: r.data.error || 'Could not schedule.' });
      }
    });

  const cancelSchedule = (id: number) =>
    run(`schedule-${id}`, async () => {
      const r = await request(`/api/schedules/${id}/cancel`, { method: 'POST' });
      if (!r.ok) setNotice({ kind: 'error', text: r.data.error || 'Could not cancel.' });
      await load(true);
    });

  const saveSettings = () =>
    run('settings', async () => {
      if (!settings) return;
      const payload = {
        ...settings,
        orders: { ...settings.orders, blockedItems: blockedText.split(',').map((x) => x.trim()).filter(Boolean) },
      };
      const r = await request('/api/business/settings', { method: 'PUT', body: JSON.stringify(payload) });
      if (r.ok) {
        setSettings(r.data.settings);
        setNotice({ kind: 'info', text: 'Rules saved.' });
      } else {
        setNotice({ kind: 'error', text: r.data.error || 'Could not save rules.' });
      }
    });

  const rotateSecret = () => {
    if (ingest?.configured && !window.confirm('Create a new secret? The old one will stop working immediately.')) return;
    run('secret', async () => {
      const r = await request('/api/business/ingest-secret/rotate', { method: 'POST' });
      if (r.ok) {
        setSecret(r.data.secret);
        setCopied(false);
        await load(true);
      } else {
        setNotice({ kind: 'error', text: r.data.error || 'Could not create a secret.' });
      }
    });
  };

  const createTestOrder = (e: React.FormEvent) => {
    e.preventDefault();
    run('test-order', async () => {
      const r = await request('/api/orders', {
        method: 'POST',
        body: JSON.stringify({
          externalId: `manual-${Date.now()}`,
          customer: { name: test.name, contact: test.phone, channel: test.phone ? 'whatsapp' : 'none' },
          items: [{ name: test.item, quantity: Number(test.quantity) || 1, price: Number(test.price) || 0 }],
        }),
      });
      if (r.ok) {
        setTest({ name: '', phone: '', item: '', quantity: '1', price: '' });
        setNotice({ kind: 'info', text: r.data.order.status === 'accepted' ? 'Order accepted automatically.' : 'Order added and waiting for you.' });
        await load(true);
      } else {
        setNotice({ kind: 'error', text: r.data.error || 'Could not create the order.' });
      }
    });
  };

  const copySecret = async () => {
    if (!secret) return;
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
    } catch {
      setNotice({ kind: 'error', text: 'Copy failed. Select the secret and copy it manually.' });
    }
  };

  const setOrderRule = (patch: Partial<Settings['orders']>) =>
    setSettings((s) => (s ? { ...s, orders: { ...s.orders, ...patch } } : s));

  const webhookUrl = `${window.location.origin}/api/hooks/orders`;

  const tabButton = (id: Tab, label: string, badge?: number) => (
    <button
      key={id}
      type="button"
      onClick={() => setTab(id)}
      className={`inline-flex min-h-[40px] shrink-0 items-center gap-2 whitespace-nowrap rounded-lg px-4 text-sm font-semibold ${
        tab === id ? 'bg-teal-700 text-white' : 'border border-slate-200 bg-white text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200'
      }`}
    >
      {label}
      {badge ? <span className="rounded-full bg-amber-400 px-1.5 text-[11px] font-bold text-amber-950">{badge}</span> : null}
    </button>
  );

  if (loading) return <div className="py-16 text-center text-sm text-slate-500">Loading orders...</div>;

  return (
    <div className="space-y-5">
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="-mx-1 flex min-w-0 flex-1 gap-2 overflow-x-auto px-1 pb-1">
          {tabButton('orders', 'Orders', newCount)}
          {tabButton('schedule', 'Schedule')}
          {tabButton('messages', 'Messages', draftCount + inboxCount)}
          {tabButton('rules', 'Settings')}
        </div>
        <button type="button" onClick={() => load(true)} className={btnGhost} aria-label="Refresh">
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> <span className="hidden sm:inline">Refresh</span>
        </button>
      </section>

      {emergencyStop && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300">
          Emergency Stop is active. New orders wait for you and messages are blocked until you resume.
        </div>
      )}
      {notice && (
        <div
          role={notice.kind === 'error' ? 'alert' : 'status'}
          className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs font-medium ${
            notice.kind === 'error'
              ? 'border-red-200 bg-red-50 text-red-800 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300'
              : 'border-teal-200 bg-teal-50 text-teal-900 dark:border-teal-900/50 dark:bg-teal-950/30 dark:text-teal-200'
          }`}
        >
          <span>{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss" className="p-1"><X className="h-3.5 w-3.5" /></button>
        </div>
      )}

      {tab === 'orders' && (
        <>
          <section className="grid grid-cols-2 gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-4 dark:border-slate-800 dark:bg-slate-900" aria-label="Today">
            {[
              ['Orders today', String(todayOrders.length)],
              ['Waiting for you', String(newCount)],
              ['Sales today', `${todaySales.toFixed(2)}`],
              ['Messages to review', String(draftCount + inboxCount)],
            ].map(([label, value]) => (
              <div key={label}>
                <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{label}</p>
                <p className="mt-1 font-display text-2xl font-bold tabular-nums text-slate-900 dark:text-white">{value}</p>
              </div>
            ))}
          </section>
          <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-white">Incoming orders</h2>
              <div className="flex gap-2">
                {(['open', 'all'] as const).map((f) => (
                  <button key={f} type="button" onClick={() => setFilter(f)} className={`${btnGhost} ${filter === f ? 'border-teal-600 text-teal-800 dark:text-teal-300' : ''}`}>
                    {f === 'open' ? 'Open' : 'All'}
                  </button>
                ))}
              </div>
            </div>
            {visibleOrders.length === 0 ? (
              <p className="py-8 text-center text-sm text-slate-500 dark:text-slate-400">No orders yet. Orders pushed by your POS appear here.</p>
            ) : (
              <ul className="space-y-3">
                {visibleOrders.map((order) => (
                  <li key={order.id} className="rounded-xl border border-slate-200 p-4 dark:border-slate-800">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-bold text-slate-900 dark:text-white">
                          #{order.id} · {order.customerName || 'Customer'}
                          <span className="ml-2 text-xs font-medium text-slate-500">{order.source}</span>
                        </p>
                        <p className="mt-1 text-xs text-slate-600 dark:text-slate-300">
                          {order.items.map((i) => `${i.quantity}× ${i.name}`).join(', ')}
                        </p>
                        {order.note && <p className="mt-1 text-xs italic text-slate-500">“{order.note}”</p>}
                        <p className="mt-1 text-[11px] text-slate-500">
                          {order.customerContact ? `${order.customerChannel}: ${order.customerContact}` : 'No contact for updates'} ·{' '}
                          {new Date(order.createdAt).toLocaleString()}
                        </p>
                      </div>
                      <div className="ml-auto text-right">
                        <p className="text-base font-bold tabular-nums text-slate-900 dark:text-white">{order.total.toFixed(2)} {order.currency}</p>
                        <span className={`mt-1 inline-block rounded-full px-2.5 py-0.5 text-[11px] font-bold ${STATUS_STYLE[order.status]}`}>{STATUS_LABEL[order.status]}</span>
                      </div>
                    </div>
                    {order.status === 'new' && order.decisionReasons.length > 0 && (
                      <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
                        Waiting for you: {order.decisionReasons.join('; ')}
                      </p>
                    )}
                    {order.decision === 'auto' && order.status !== 'new' && (
                      <p className="mt-2 text-[11px] font-medium text-teal-700 dark:text-teal-300">Accepted automatically by your rules</p>
                    )}
                    {NEXT_ACTIONS[order.status].length > 0 && (
                      <div className="mt-3 flex flex-wrap gap-2">
                        {NEXT_ACTIONS[order.status].map((a) => (
                          <button key={a.to} type="button" disabled={busy === `order-${order.id}`} onClick={() => changeStatus(order, a.to)} className={a.primary ? btnPrimary : btnGhost}>
                            {a.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <details>
            <summary className="cursor-pointer text-sm font-semibold text-slate-700 dark:text-slate-200">Try a test order</summary>
            <form onSubmit={createTestOrder} className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <input className={inputClass} placeholder="Customer name" value={test.name} onChange={(e) => setTest({ ...test, name: e.target.value })} aria-label="Customer name" />
              <input className={inputClass} placeholder="WhatsApp number (optional)" inputMode="tel" value={test.phone} onChange={(e) => setTest({ ...test, phone: e.target.value })} aria-label="WhatsApp number" />
              <input className={inputClass} placeholder="Item" required value={test.item} onChange={(e) => setTest({ ...test, item: e.target.value })} aria-label="Item" />
              <input className={inputClass} placeholder="Qty" type="number" min="1" value={test.quantity} onChange={(e) => setTest({ ...test, quantity: e.target.value })} aria-label="Quantity" />
              <input className={inputClass} placeholder="Price" type="number" min="0" step="0.01" required value={test.price} onChange={(e) => setTest({ ...test, price: e.target.value })} aria-label="Price" />
              <button type="submit" disabled={busy === 'test-order'} className={`${btnPrimary} sm:col-span-2 lg:col-span-5`}>Add test order</button>
            </form>
            </details>
          </section>
        </>
      )}

      {tab === 'messages' && (
        <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-white">Customer inbox</h2>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Facebook and WhatsApp messages from customers. {meta?.aiDraftsAvailable ? 'The AI prepares a reply for each one; you approve it in Customer messages.' : 'AI drafting is unavailable right now; you can write replies yourself.'}
          </p>
          {meta && (!meta.appSecretConfigured || !meta.verifyTokenConfigured) && (
            <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
              Not connected yet: add META_APP_SECRET and META_VERIFY_TOKEN to the backend, then open Rules &amp; connection for the steps.
            </p>
          )}
          {inbox.length === 0 ? (
            <p className="py-8 text-center text-sm text-slate-500 dark:text-slate-400">No customer messages yet.</p>
          ) : (
            <ul className="mt-4 space-y-3">
              {inbox.map((item) => (
                <li key={item.id} className="rounded-xl border border-slate-200 p-4 dark:border-slate-800">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                      {item.channel} · {item.senderName || item.senderId} · {new Date(item.createdAt).toLocaleString()}
                    </p>
                    <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-bold text-slate-600 dark:bg-slate-800 dark:text-slate-300">{item.status}</span>
                  </div>
                  <p className="mt-2 whitespace-pre-wrap text-sm text-slate-800 dark:text-slate-100">{item.text}</p>
                  {(item.status === 'new' || item.status === 'drafted') && (
                    <div className="mt-3 space-y-2">
                      <textarea
                        rows={2}
                        className={`${inputClass} py-2`}
                        placeholder="Write your own reply"
                        aria-label="Your reply"
                        value={replyText[item.id] || ''}
                        onChange={(e) => setReplyText((t) => ({ ...t, [item.id]: e.target.value }))}
                      />
                      <div className="flex flex-wrap gap-2">
                        <button type="button" disabled={busy === `inbox-${item.id}`} onClick={() => inboxAction(item, 'reply')} className={btnPrimary}>Prepare my reply</button>
                        {meta?.aiDraftsAvailable && (
                          <button type="button" disabled={busy === `inbox-${item.id}` || emergencyStop} onClick={() => inboxAction(item, 'redraft')} className={btnGhost}>
                            {item.status === 'drafted' ? 'New AI draft' : 'AI draft'}
                          </button>
                        )}
                        <button type="button" disabled={busy === `inbox-${item.id}`} onClick={() => inboxAction(item, 'dismiss')} className={btnGhost}>Dismiss</button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {tab === 'schedule' && (
        <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-white">Scheduled commands</h2>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Say it in your own words, for example “remind me at 5pm to call the supplier” or “at 2pm tell 966500000000 the order is ready”. You confirm before anything is saved.
          </p>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <input className={inputClass} placeholder="What should happen, and when?" aria-label="Scheduled command" value={scheduleText} onChange={(e) => { setScheduleText(e.target.value); setProposal(null); }} />
            <button type="button" disabled={busy === 'schedule-parse' || !scheduleText.trim() || !meta?.aiDraftsAvailable} onClick={parseSchedule} className={btnPrimary}>Understand</button>
          </div>
          {proposal && (
            <div className="mt-3 rounded-lg border border-teal-200 bg-teal-50 p-3 text-sm text-slate-900 dark:border-teal-900/50 dark:bg-teal-950/30 dark:text-slate-100">
              <p className="font-semibold">{proposal.kind === 'message' ? `Send ${proposal.channel} message to ${proposal.recipient}` : 'Reminder'}</p>
              <p className="mt-1">“{proposal.body}”</p>
              <p className="mt-1 text-xs text-slate-600 dark:text-slate-300">At {new Date(proposal.runAt).toLocaleString()}</p>
              <div className="mt-3 flex gap-2">
                <button type="button" disabled={busy === 'schedule-save'} onClick={confirmSchedule} className={btnPrimary}>Confirm</button>
                <button type="button" onClick={() => setProposal(null)} className={btnGhost}>Change</button>
              </div>
            </div>
          )}
          {schedules.length === 0 ? (
            <p className="py-8 text-center text-sm text-slate-500 dark:text-slate-400">Nothing scheduled.</p>
          ) : (
            <ul className="mt-4 space-y-3">
              {schedules.map((item) => (
                <li key={item.id} className="rounded-xl border border-slate-200 p-4 dark:border-slate-800">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                      {new Date(item.runAt).toLocaleString()} · {item.kind === 'message' ? `${item.channel} → ${item.recipient}` : 'Reminder'}
                    </p>
                    <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${item.status === 'done' ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300' : item.status === 'failed' ? 'bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-300' : 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300'}`}>{item.status}</span>
                  </div>
                  <p className="mt-2 text-sm text-slate-800 dark:text-slate-100">{item.body}</p>
                  {item.result && <p className="mt-1 text-xs text-slate-500">{item.result}</p>}
                  {item.status === 'pending' && (
                    <button type="button" disabled={busy === `schedule-${item.id}`} onClick={() => cancelSchedule(item.id)} className={`${btnGhost} mt-3`}>Cancel</button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {tab === 'messages' && (
        <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-white">Customer messages</h2>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {settings?.messaging.mode === 'auto'
              ? 'Auto mode: updates are sent as soon as an order changes. Failed ones can be retried here.'
              : 'Draft mode: updates wait here until you press Send.'}
          </p>
          {messages.length === 0 ? (
            <p className="py-8 text-center text-sm text-slate-500 dark:text-slate-400">No messages yet.</p>
          ) : (
            <ul className="mt-4 space-y-3">
              {messages.map((m) => (
                <li key={m.id} className="rounded-xl border border-slate-200 p-4 dark:border-slate-800">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                      {m.channel} · {m.recipient}{m.orderId ? ` · order #${m.orderId}` : ''}
                    </p>
                    <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${m.status === 'sent' ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300' : m.status === 'failed' ? 'bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-300' : m.status === 'cancelled' ? 'bg-slate-100 text-slate-500 dark:bg-slate-800' : 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300'}`}>{m.status}</span>
                  </div>
                  <p className="mt-2 whitespace-pre-wrap text-sm text-slate-800 dark:text-slate-100">{m.body}</p>
                  {m.error && <p className="mt-2 text-xs text-red-700 dark:text-red-300">Error: {m.error}</p>}
                  {(m.status === 'draft' || m.status === 'failed') && (
                    <div className="mt-3 flex gap-2">
                      <button type="button" disabled={busy === `msg-${m.id}` || emergencyStop} onClick={() => sendMessage(m)} className={btnPrimary}>
                        <Send className="h-3.5 w-3.5" aria-hidden="true" /> {m.status === 'failed' ? 'Retry' : 'Send'}
                      </button>
                      <button type="button" disabled={busy === `msg-${m.id}`} onClick={() => cancelMessage(m)} className={btnGhost}>Discard</button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {tab === 'rules' && settings && (
        <>
          <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-white">Order rules</h2>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              The agent accepts an order by itself only when every rule below matches. Anything else waits for you. It never rejects an order on its own.
            </p>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                Business name
                <input className={`${inputClass} mt-1`} value={settings.businessName} onChange={(e) => setSettings({ ...settings, businessName: e.target.value })} />
              </label>
              <label className="flex min-h-[42px] items-center gap-3 self-end text-sm font-semibold text-slate-800 dark:text-slate-100">
                <input type="checkbox" className="h-5 w-5 accent-teal-700" checked={settings.orders.autoAccept} onChange={(e) => setOrderRule({ autoAccept: e.target.checked })} />
                Accept matching orders automatically
              </label>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                Highest total to auto-accept
                <input type="number" min="0" className={`${inputClass} mt-1`} value={settings.orders.maxAutoTotal} onChange={(e) => setOrderRule({ maxAutoTotal: Number(e.target.value) })} />
              </label>
              <details className="sm:col-span-2">
              <summary className="cursor-pointer text-sm font-semibold text-slate-700 dark:text-slate-200">More rules</summary>
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                Most items to auto-accept
                <input type="number" min="1" className={`${inputClass} mt-1`} value={settings.orders.maxAutoItems} onChange={(e) => setOrderRule({ maxAutoItems: Number(e.target.value) })} />
              </label>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 sm:col-span-2">
                Items that always need you (separate with commas)
                <input className={`${inputClass} mt-1`} value={blockedText} onChange={(e) => setBlockedText(e.target.value)} placeholder="e.g. catering, custom cake" />
              </label>
              <label className="flex min-h-[42px] items-center gap-3 text-sm font-semibold text-slate-800 dark:text-slate-100 sm:col-span-2">
                <input type="checkbox" className="h-5 w-5 accent-teal-700" checked={settings.orders.requireContact} onChange={(e) => setOrderRule({ requireContact: e.target.checked })} />
                Only auto-accept when the customer left a contact number
              </label>
              <label className="flex min-h-[42px] items-center gap-3 text-sm font-semibold text-slate-800 dark:text-slate-100 sm:col-span-2">
                <input type="checkbox" className="h-5 w-5 accent-teal-700" checked={settings.orders.openHours.enabled} onChange={(e) => setOrderRule({ openHours: { ...settings.orders.openHours, enabled: e.target.checked } })} />
                Only auto-accept during opening hours
              </label>
              {settings.orders.openHours.enabled && (
                <div className="grid grid-cols-3 gap-3 sm:col-span-2">
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">Opens
                    <input type="time" className={`${inputClass} mt-1`} value={settings.orders.openHours.open} onChange={(e) => setOrderRule({ openHours: { ...settings.orders.openHours, open: e.target.value } })} />
                  </label>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">Closes
                    <input type="time" className={`${inputClass} mt-1`} value={settings.orders.openHours.close} onChange={(e) => setOrderRule({ openHours: { ...settings.orders.openHours, close: e.target.value } })} />
                  </label>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">UTC offset (min)
                    <input type="number" className={`${inputClass} mt-1`} value={settings.orders.openHours.utcOffsetMinutes} onChange={(e) => setOrderRule({ openHours: { ...settings.orders.openHours, utcOffsetMinutes: Number(e.target.value) } })} />
                  </label>
                </div>
              )}
              </div>
              </details>
            </div>
          </section>

          <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-white">Customer updates</h2>
            <label className="mt-3 block text-xs font-semibold text-slate-700 dark:text-slate-200">
              How updates are sent
              <select className={`${inputClass} mt-1`} value={settings.messaging.mode} onChange={(e) => setSettings({ ...settings, messaging: { ...settings.messaging, mode: e.target.value as 'draft' | 'auto' } })}>
                <option value="draft">Draft: I press Send myself (safer)</option>
                <option value="auto">Auto: send immediately when an order changes</option>
              </select>
            </label>
            <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
              Messages need WhatsApp Business or Facebook connected under Integrations. You can use {'{customer}'}, {'{order}'}, {'{total}'}, {'{currency}'} and {'{business}'}.
            </p>
            <details className="mt-4">
            <summary className="cursor-pointer text-sm font-semibold text-slate-700 dark:text-slate-200">Edit the message texts</summary>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              {(Object.keys(TEMPLATE_LABEL) as Array<keyof Settings['messaging']['templates']>).map((key) => (
                <label key={key} className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {TEMPLATE_LABEL[key]}
                  <textarea rows={3} className={`${inputClass} mt-1 py-2`} value={settings.messaging.templates[key]} onChange={(e) => setSettings({ ...settings, messaging: { ...settings.messaging, templates: { ...settings.messaging.templates, [key]: e.target.value } } })} />
                </label>
              ))}
            </div>
            </details>
          </section>

          <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-white">Automatic extras</h2>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">These send by themselves once switched on. Emergency Stop pauses them.</p>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <label className="flex min-h-[42px] items-center gap-3 text-sm font-semibold text-slate-800 dark:text-slate-100 sm:col-span-2">
                <input type="checkbox" className="h-5 w-5 accent-teal-700" checked={settings.followUp.enabled} onChange={(e) => setSettings({ ...settings, followUp: { ...settings.followUp, enabled: e.target.checked } })} />
                Thank the customer after an order is completed
              </label>
              {settings.followUp.enabled && (
                <>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                    Send after (minutes)
                    <input type="number" min="5" max="1440" className={`${inputClass} mt-1`} value={settings.followUp.delayMinutes} onChange={(e) => setSettings({ ...settings, followUp: { ...settings.followUp, delayMinutes: Number(e.target.value) } })} />
                  </label>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                    Message
                    <textarea rows={3} className={`${inputClass} mt-1 py-2`} value={settings.followUp.message} onChange={(e) => setSettings({ ...settings, followUp: { ...settings.followUp, message: e.target.value } })} />
                  </label>
                </>
              )}
              <label className="flex min-h-[42px] items-center gap-3 text-sm font-semibold text-slate-800 dark:text-slate-100 sm:col-span-2">
                <input type="checkbox" className="h-5 w-5 accent-teal-700" checked={settings.summary.enabled} onChange={(e) => setSettings({ ...settings, summary: { ...settings.summary, enabled: e.target.checked } })} />
                Send me a summary every day on WhatsApp
              </label>
              {settings.summary.enabled && (
                <>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                    My WhatsApp number (with country code)
                    <input inputMode="tel" className={`${inputClass} mt-1`} value={settings.summary.phone} onChange={(e) => setSettings({ ...settings, summary: { ...settings.summary, phone: e.target.value } })} />
                  </label>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                    Time
                    <input type="time" className={`${inputClass} mt-1`} value={settings.summary.time} onChange={(e) => setSettings({ ...settings, summary: { ...settings.summary, time: e.target.value } })} />
                  </label>
                  <p className="text-xs text-slate-500 dark:text-slate-400 sm:col-span-2">WhatsApp only delivers this if you have messaged your business number in the last 24 hours.</p>
                </>
              )}
            </div>
            <button type="button" disabled={busy === 'settings'} onClick={saveSettings} className={`${btnPrimary} mt-5 w-full sm:w-auto`}>Save settings</button>
          </section>

          <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-white">POS connection</h2>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Your POS sends each new order to this address with the secret in an <code className="font-mono">x-webhook-secret</code> header. Send status changes to the same address plus <code className="font-mono">/status</code>.
              Keep the secret on a server, never inside a public web page.
            </p>
            <p className="mt-3 break-all rounded-lg bg-slate-100 px-3 py-2 font-mono text-xs text-slate-800 dark:bg-slate-950 dark:text-slate-200">{webhookUrl}</p>
            <p className="mt-2 text-xs text-slate-600 dark:text-slate-300">
              Secret: {ingest?.configured ? `created${ingest.rotatedAt ? ` on ${new Date(ingest.rotatedAt).toLocaleDateString()}` : ''}` : 'not created yet'}
            </p>
            {secret && (
              <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 dark:border-amber-500/40 dark:bg-amber-500/10">
                <p className="text-xs font-semibold text-amber-900 dark:text-amber-200">Copy this now. It will not be shown again.</p>
                <p className="mt-2 break-all font-mono text-xs text-slate-900 dark:text-slate-100">{secret}</p>
                <button type="button" onClick={copySecret} className={`${btnGhost} mt-2`}>
                  {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />} {copied ? 'Copied' : 'Copy secret'}
                </button>
              </div>
            )}
            <p className="mt-4 text-xs text-slate-500 dark:text-slate-400">
              Missed calls: have a phone automation app send <code className="font-mono">POST {window.location.origin}/api/hooks/missed-call</code> with the same secret header and a body like <code className="font-mono">{'{"phone":"+9665…"}'}</code>. The caller then gets your busy message (WhatsApp may only deliver it if the customer messaged you in the last 24 hours).
            </p>
            <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
              Facebook and WhatsApp messages: in your Meta app, set the callback URL to <code className="font-mono">{window.location.origin}/api/hooks/meta</code>, use your own verify token, and put the same token and your app secret in the backend as META_VERIFY_TOKEN and META_APP_SECRET.
            </p>
            <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
              Timed commands: add this same secret to GitHub (repository Settings, Secrets and variables, Actions) as <code className="font-mono">PALASH_WEBHOOK_SECRET</code>. The scheduler then runs every 5 minutes, and also whenever you open this screen.
            </p>
            <button type="button" disabled={busy === 'secret'} onClick={rotateSecret} className={`${btnPrimary} mt-4`}>
              <KeyRound className="h-3.5 w-3.5" aria-hidden="true" /> {ingest?.configured ? 'Create a new secret' : 'Create secret'}
            </button>
          </section>
        </>
      )}
    </div>
  );
};

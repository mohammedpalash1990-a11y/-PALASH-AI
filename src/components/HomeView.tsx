import React, { useCallback, useEffect, useState } from 'react';
import { Bot, ClipboardList, MessageSquare, ShieldCheck } from 'lucide-react';
import type { NavSection } from '../types';

interface DeskOrder {
  id: number;
  customerName: string;
  items: Array<{ name: string; quantity: number }>;
  total: number;
  currency: string;
  status: string;
  createdAt: string;
}

interface HomeViewProps {
  token: string;
  pendingApprovals: number;
  onNavigate: (section: NavSection) => void;
}

const tile =
  'flex min-h-[112px] flex-col justify-between rounded-2xl border border-slate-200 bg-white p-4 text-left shadow-sm hover:shadow-md dark:border-slate-800 dark:bg-slate-900';

export const HomeView: React.FC<HomeViewProps> = ({ token, pendingApprovals, onNavigate }) => {
  const [orders, setOrders] = useState<DeskOrder[]>([]);
  const [toReview, setToReview] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/business/desk', { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) return;
      const data = await res.json();
      setOrders(data.orders || []);
      const drafts = (data.messages || []).filter((m: { status: string }) => m.status === 'draft' || m.status === 'failed').length;
      const chats = (data.inbox || []).filter((m: { status: string }) => m.status === 'new' || m.status === 'drafted').length;
      setToReview(drafts + chats);
    } finally {
      setLoaded(true);
    }
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  const act = async (id: number, status: 'accepted' | 'cancelled') => {
    setBusy(id);
    setError(null);
    try {
      const res = await fetch(`/api/orders/${id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) setError((await res.json().catch(() => ({}))).error || 'Could not update the order.');
      await load();
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setBusy(null);
    }
  };

  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const today = orders.filter((o) => new Date(o.createdAt) >= start && o.status !== 'cancelled');
  const sales = today.reduce((sum, o) => sum + o.total, 0);
  const waiting = orders.filter((o) => o.status === 'new');

  return (
    <div className="space-y-5">
      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <button type="button" className={tile} onClick={() => onNavigate('orders')}>
          <ClipboardList className="h-5 w-5 text-teal-700 dark:text-teal-300" aria-hidden="true" />
          <span>
            <span className="block font-display text-3xl font-bold tabular-nums text-slate-900 dark:text-white">{loaded ? waiting.length : '–'}</span>
            <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">Orders waiting</span>
          </span>
        </button>
        <button type="button" className={tile} onClick={() => onNavigate('orders')}>
          <MessageSquare className="h-5 w-5 text-teal-700 dark:text-teal-300" aria-hidden="true" />
          <span>
            <span className="block font-display text-3xl font-bold tabular-nums text-slate-900 dark:text-white">{loaded ? toReview : '–'}</span>
            <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">Messages to answer</span>
          </span>
        </button>
        <div className={tile}>
          <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">Today</span>
          <span>
            <span className="block font-display text-3xl font-bold tabular-nums text-slate-900 dark:text-white">{loaded ? sales.toFixed(2) : '–'}</span>
            <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">{loaded ? today.length : 0} orders · sales</span>
          </span>
        </div>
        <button type="button" className={tile} onClick={() => onNavigate('agents')}>
          <Bot className="h-5 w-5 text-teal-700 dark:text-teal-300" aria-hidden="true" />
          <span>
            <span className="block font-display text-lg font-bold text-slate-900 dark:text-white">Ask the assistant</span>
            <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">Chat</span>
          </span>
        </button>
      </section>

      {pendingApprovals > 0 && (
        <button
          type="button"
          onClick={() => onNavigate('approvals')}
          className="flex w-full min-h-[48px] items-center gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 text-left text-sm font-semibold text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200"
        >
          <ShieldCheck className="h-5 w-5 shrink-0" aria-hidden="true" />
          {pendingApprovals} {pendingApprovals === 1 ? 'request needs' : 'requests need'} your approval
        </button>
      )}

      <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-white">Waiting for you</h2>
        {error && <p role="alert" className="mt-2 text-xs font-medium text-red-700 dark:text-red-300">{error}</p>}
        {!loaded ? (
          <p className="py-6 text-center text-sm text-slate-500">Loading...</p>
        ) : waiting.length === 0 ? (
          <p className="py-6 text-center text-sm text-slate-500 dark:text-slate-400">Nothing waiting. New orders appear here.</p>
        ) : (
          <ul className="mt-3 space-y-3">
            {waiting.slice(0, 5).map((o) => (
              <li key={o.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 p-3 dark:border-slate-800">
                <div className="min-w-0">
                  <p className="text-sm font-bold text-slate-900 dark:text-white">#{o.id} · {o.customerName || 'Customer'}</p>
                  <p className="truncate text-xs text-slate-600 dark:text-slate-300">{o.items.map((i) => `${i.quantity}× ${i.name}`).join(', ')}</p>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-bold tabular-nums text-slate-900 dark:text-white">{o.total.toFixed(2)} {o.currency}</span>
                  <button type="button" disabled={busy === o.id} onClick={() => act(o.id, 'accepted')} className="min-h-[40px] rounded-lg bg-teal-700 px-3.5 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50">Accept</button>
                  <button type="button" disabled={busy === o.id} onClick={() => act(o.id, 'cancelled')} className="min-h-[40px] rounded-lg border border-slate-200 bg-white px-3.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200">Cancel</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
};

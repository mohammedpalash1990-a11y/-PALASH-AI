/**
 * Connector registry — the single place where outside business systems are plugged into PALASH AI.
 *
 * Musafir POS is intentionally listed as "not_connected". When the owner is ready, only this
 * entry (and a matching adapter implementing `BusinessConnector`) needs to be filled in; the
 * rest of the app reads connectors from here and never talks to a POS directly.
 */

export type ConnectorStatus = 'connected' | 'not_connected';

export interface BusinessOrder {
  id: string;
  customerName?: string;
  customerContact?: string;
  items: Array<{ name: string; quantity: number; price: number }>;
  total: number;
  currency: string;
  status: 'new' | 'accepted' | 'preparing' | 'ready' | 'completed' | 'cancelled';
  createdAt: string;
}

export interface BusinessConnector {
  id: string;
  name: string;
  kind: 'pos' | 'messaging' | 'social';
  status: ConnectorStatus;
  /** Reads new orders from the business system. */
  fetchNewOrders?: () => Promise<BusinessOrder[]>;
  /** Writes an order status change back to the business system. */
  updateOrderStatus?: (orderId: string, status: BusinessOrder['status']) => Promise<void>;
}

export const CONNECTORS: BusinessConnector[] = [
  { id: 'musafir-pos', name: 'Musafir POS', kind: 'pos', status: 'not_connected' },
  { id: 'facebook-page', name: 'Facebook Page', kind: 'social', status: 'not_connected' },
  { id: 'whatsapp-business', name: 'WhatsApp Business', kind: 'messaging', status: 'not_connected' },
];

export function getConnector(id: string): BusinessConnector | undefined {
  return CONNECTORS.find((connector) => connector.id === id);
}

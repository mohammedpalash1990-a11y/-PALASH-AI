# PALASH AI business agent

Open **Orders & Customers** in the app. Everything below is owner-only.

## Orders
- A POS or QR menu sends each order to `POST /api/hooks/orders` with header `x-webhook-secret`. Status changes go to `/api/hooks/orders/status` (`{source, externalId, status}`).
- Rules (Rules & connection tab) decide: accept automatically only if every rule matches, otherwise the order waits for you. The agent never rejects an order by itself.
- Create the secret once in Rules & connection. Keep it on a server, never in a public web page.
- Musafir POS is not connected yet; its slot is `src/integrations/registry.ts`.

## Customer updates
- Each status change prepares a message from your templates. **Draft** mode waits for your Send; **Auto** mode sends at once.
- Needs WhatsApp Business or Facebook Page connected under Integrations. Emergency Stop blocks all sending.
- WhatsApp only delivers free-form text within 24 hours of the customer's last message; otherwise a Meta-approved template is required (not built yet).

## Facebook / WhatsApp inbox
- In your Meta app set the callback URL to `https://<your-site>/api/hooks/meta`.
- Add `META_VERIFY_TOKEN` (any text you choose, same as in Meta) and `META_APP_SECRET` to the Neon function environment.
- Incoming messages appear in the Inbox; Gemini drafts a reply that never invents prices or hours. Approve it in Customer messages (or use Auto mode).

## Missed calls
- A phone automation app (for example MacroDroid) sends `POST /api/hooks/missed-call` with the secret header and `{"phone":"+966..."}`. The caller gets your busy message once per 10 minutes. Edit the text in settings (`busy.message`).
- IMO has no public API, so it cannot be automated.

## Scheduled commands
- Type "remind me at 5pm to call the supplier" or "at 2pm tell 9665... the order is ready"; confirm the preview.
- Add GitHub secret `PALASH_WEBHOOK_SECRET` (same secret) so `.github/workflows/scheduler.yml` runs due items every 5 minutes. Opening the Schedule tab also runs overdue items.

## Automatic extras (Rules & connection)
- **Thank-you message:** after an order is completed, a message is scheduled (default 60 minutes later) and sent by the scheduler.
- **Daily summary:** once per local day after the chosen time, orders, sales, cancellations and waiting items are sent to your own WhatsApp number (it needs you to have messaged the business number within 24 hours).
- Both run from the scheduler (every 5 minutes, and whenever the Orders screen is opened) and stop during Emergency Stop.

## Settings that live in GitHub, not in Neon
The Neon function's environment is rewritten by every deploy (`build-neon-function.yml`), so set values there as GitHub Actions secrets: `META_APP_SECRET`, `META_VERIFY_TOKEN` (optional, for Facebook/WhatsApp), `PALASH_WEBHOOK_SECRET` (for the scheduler). The AI model is fixed in that workflow (`gemini-3.7-flash`).

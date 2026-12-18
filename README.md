# Moniilog — WhatsApp Bot

A WhatsApp chatbot for **Moniilog** that lets users **log, query, and edit** transactions by chat. It reads and writes directly into the unified Supabase PostgreSQL database, so transactions logged on WhatsApp sync immediately to the mobile and web apps.

```
WhatsApp ──▶ provider (Meta / Twilio) ──▶ this bot service ──▶ Supabase PostgreSQL
                                                                     │
                                                 mobile (Drift) + web (Dexie) ◀┘ (outbox sync)
```

- **Stack:** Node 20 + Express + TypeScript, Supabase JS Client (`@supabase/supabase-js`), Gemini AI API.
- **Provider-agnostic:** ships with **Meta WhatsApp Cloud API** (default) and a **Twilio** adapter; switch with one env var.
- **Intelligent NLU:** Gemini model parsing for natural transaction extraction.
- **Instant Phone Auto-Linking:** Senders whose phone number matches an authenticated account in `public.profiles (phone_number)` are recognized immediately.
- **Fallback Code Linking:** Unlinked users can connect their number by messaging `LINK <6-digit-code>` generated in the app.

---

## Task Registry & Roadmap

All active, completed, and proposed roadmap tasks for the WhatsApp bot are managed in [**TODO.md**](./TODO.md).

---

## Running Locally

1. Install dependencies:
   ```bash
   npm install
   ```

2. Configure environment:
   Copy `.env.example` to `.env` and fill in `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and Meta credentials.

3. Start server:
   ```bash
   npm run dev
   ```

4. Tunnel webhook:
   ```bash
   npm run tunnel
   ```

---

## Deploying 24/7 for free (Supabase Edge Function)

The bot runs as the `whatsapp-webhook` Edge Function in the same Supabase project as the apps (free plan: 500k calls a month, no sleeping). The function entry is [`supabase/functions/whatsapp-webhook/index.ts`](./supabase/functions/whatsapp-webhook/index.ts); it reuses everything in `src/`, so the Node server (`npm run dev`) and the function behave the same.

1. **Database:** apply Moniilog-Platform migration `0006_whatsapp_pending_confirmations.sql` (SQL editor or `supabase db push` from that repo). Unconfirmed transactions wait there for YES/NO.
2. **Sign in and link** (once): `npx supabase login`, then `npx supabase link --project-ref hvtoqnhfqwftbwqxgcbd`.
3. **Secrets** (`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided to the function automatically):
   ```bash
   npx supabase secrets set \
     META_VERIFY_TOKEN=<any string you choose> \
     META_APP_SECRET=<Meta app secret> \
     META_ACCESS_TOKEN=<permanent System User token> \
     META_PHONE_NUMBER_ID=<phone number id> \
     GEMINI_API_KEY=<key from aistudio.google.com/apikey>
   ```
   Use a permanent System User token: the 24-hour test token stops replies the next day.
4. **Deploy:** `npm run deploy` (runs `supabase functions deploy whatsapp-webhook --no-verify-jwt`; Meta sends no Supabase JWT, requests are checked with the Meta signature instead).
5. **Point Meta at it:** in the Meta app, WhatsApp → Configuration → Webhook, set the callback URL to
   `https://hvtoqnhfqwftbwqxgcbd.supabase.co/functions/v1/whatsapp-webhook`, the verify token from step 3, and subscribe to `messages`.
6. **Check:** open the URL in a browser (should show `{"status":"ok"}`), send "balance" on WhatsApp, and watch logs under Supabase → Edge Functions → whatsapp-webhook → Logs.

The old Railway config (`railway.json`) is kept only for reference.

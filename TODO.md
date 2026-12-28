# Moniilog WhatsApp Bot — Task Registry & Roadmap

> [!IMPORTANT]
> **Workflow Protocol:** Tasks specific to the WhatsApp bot service are tracked here. When completed, tasks are struck through (`~~[x] ...~~`). Proposed tasks must be approved by the project owner before implementation.

---

## 1. Completed Bot Milestones
- ~~[x] **BOT-001:** Setup Node.js 20 + Express + TypeScript service architecture~~
- ~~[x] **BOT-002:** Implement provider-agnostic adapter architecture supporting Meta WhatsApp Cloud API and Twilio~~
- ~~[x] **BOT-003:** Connect bot directly to Supabase PostgreSQL database using service role client~~
- ~~[x] **BOT-004:** Integrate Gemini NLP model for intelligent transaction parsing from free-form text messages~~
- ~~[x] **BOT-005:** Implement instant phone auto-linking for senders matching `profiles.phone_number`~~
- ~~[x] **BOT-006:** Implement 6-digit code pairing (`LINK <code>`) for linking non-phone authenticated users~~
- ~~[x] **BOT-007:** Implement conversational balance and monthly spending summary query handlers~~
- ~~[x] **BOT-008:** Multi-Line Transaction Parsing & Interactive Confirmation: Parse 1 or more lines in a single WhatsApp message into individual transactions, calculate additions/totals, present a review prompt, and require user confirmation (Yes/No) before saving to the database~~
- ~~[x] **BOT-013:** Reply clearly when a `LINK <code>` targets a number already linked to another account (`phone_in_use`, needs Platform migration `0005`)~~
- ~~[x] **BOT-015:** Tappable Yes/No reply buttons on every confirmation (typed YES/NO still works)~~
- ~~[x] **BOT-016:** Voice notes: download the audio from Meta, transcribe it with Gemini, show what was heard, and confirm before saving~~
- ~~[x] **BOT-014:** Receipt photos: download the photo from Meta, read the total, shop and date with Gemini, and confirm before saving~~
- ~~[x] **BOT-017:** Follow-up changes: while an entry waits for YES, or within an hour of saving it, "use my savings account", "it was yesterday" or "add description: lunch" (typed or spoken) changes that entry; the account is shown on every confirmation~~
- ~~[x] **BOT-018:** Mobile Money SMS: read pasted or forwarded MTN MoMo and Orange Money messages with our own rules (never Gemini), confirm before saving, keep the fee apart, record withdrawals and deposits as moves between accounts, and use the transaction ID so a payment is never saved twice~~

---

## 2. Current / In-Progress Tasks
- [ ] **BOT-009: End-to-End WhatsApp-to-App Sync Test**: Verify transaction logged in WhatsApp chat immediately triggers realtime sync to Mobile and Web.
- [ ] **BOT-010: Automated Daily Evening Digest**: Configure scheduled cron script to send daily spending summary to opted-in WhatsApp users.

---

## 3. Proposed Upcoming Tasks (Pending Approval)
- [ ] **BOT-011: 24/7 Cloud Deployment**: Run the bot as a free Supabase Edge Function (`whatsapp-webhook`) with pending confirmations stored in Supabase (Platform migration 0006). Code done; deploy steps in README.
- [ ] **BOT-013: Gemini Free-Form Messages**: Send every non-command message to Gemini so sentences like "500 francs for transport, received 5,000 for business" become separate entries, confirmed with YES/NO before saving. Falls back to the rule parser when Gemini is off.
- [ ] **BOT-012: Multi-Currency Message Parsing**: Detect and parse multiple currency symbols/codes in incoming messages.

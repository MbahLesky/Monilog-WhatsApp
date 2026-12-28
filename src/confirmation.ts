import { config } from "./config.ts";
import { supabase } from "./supabase.ts";
import { formatDateLabel, formatMoney, normalizeText } from "./format.ts";
import { categoryNameFor, resolveAccount, resolveCategoryId } from "./ledger.ts";
import type { LogCommand, ReplyButton, TransactionType } from "./types.ts";

export interface StagedTransaction {
  type: TransactionType;
  amount: number;
  accountId: string;
  accountName?: string;
  /** The account the user asked for, when they have none like it. */
  unknownAccount?: string;
  categoryId: string | null;
  categoryName: string;
  description: string;
  transactionDate: string;
  /** Ledger ID of a Mobile Money payment (see momoLedgerId). */
  momoId?: string;
  /** This entry is the fee of a Mobile Money payment. */
  momoFee?: boolean;
}

/** Cash taken out of, or put into, a Mobile Money account: the user still has the money. */
export interface StagedTransfer {
  momoId: string;
  amount: number;
  fee: number;
  fromAccountId: string;
  fromAccountName: string;
  toAccountId: string;
  toAccountName: string;
  description: string;
  date: string;
  /** A deposit may also be money someone else sent through an agent. */
  maybeIncome?: boolean;
}

/** An entry already in the ledger. */
export interface SavedEntry extends StagedTransaction {
  id: string;
}

export interface PendingConfirmation {
  /** Entries waiting for YES; empty once they are saved. */
  transactions: StagedTransaction[];
  /** Withdrawals and deposits waiting for the same YES. */
  transfers?: StagedTransfer[];
  /** What the last YES saved, so "use my savings account" still works after it. */
  saved?: SavedEntry[];
  currency: string;
  createdAt: number;
}

const CONFIRMATION_TTL_MS = 15 * 60 * 1000; // 15 minutes TTL
const SAVED_TTL_MS = 60 * 60 * 1000; // saved entries stay changeable by chat for an hour
const PENDING_TABLE = "whatsapp_pending_confirmations";
const memoryStore = new Map<string, PendingConfirmation>();

function useDatabase(): boolean {
  return config.pendingStore === "supabase";
}

function isExpired(session: PendingConfirmation): boolean {
  return Date.now() - session.createdAt > (session.saved ? SAVED_TTL_MS : CONFIRMATION_TTL_MS);
}

/**
 * Unconfirmed transactions are kept in Supabase (table from migration 0006) so a
 * YES still works after a restart or on a different serverless instance. The
 * in-memory map is only used when no database is configured (tests, local dev).
 */
export async function getPendingConfirmation(uid: string): Promise<PendingConfirmation | null> {
  const session = await loadSession(uid);
  return session?.saved ? null : session;
}

/** The entries saved by the last YES, while they can still be changed by chat. */
export async function getRecentlySaved(uid: string): Promise<SavedEntry[]> {
  return (await loadSession(uid))?.saved ?? [];
}

/** Never throws: the entries are already saved, so forgetting them is harmless. */
export async function rememberSaved(uid: string, currency: string, saved: SavedEntry[]): Promise<void> {
  try {
    await setPendingConfirmation(uid, { transactions: [], saved, currency, createdAt: Date.now() });
  } catch (error) {
    console.error("rememberSaved failed:", error);
  }
}

async function loadSession(uid: string): Promise<PendingConfirmation | null> {
  let session: PendingConfirmation | null = null;

  if (useDatabase()) {
    const { data, error } = await supabase
      .from(PENDING_TABLE)
      .select("payload")
      .eq("user_id", uid)
      .maybeSingle();
    if (error) {
      console.error("getPendingConfirmation failed:", error);
      return null;
    }
    session = (data?.payload as PendingConfirmation | undefined) ?? null;
  } else {
    session = memoryStore.get(uid) ?? null;
  }

  if (!session) return null;
  if (isExpired(session)) {
    await clearPendingConfirmation(uid);
    return null;
  }
  return session;
}

export async function setPendingConfirmation(uid: string, session: PendingConfirmation): Promise<void> {
  if (!useDatabase()) {
    memoryStore.set(uid, session);
    return;
  }
  const { error } = await supabase
    .from(PENDING_TABLE)
    .upsert({ user_id: uid, payload: session, created_at: new Date(session.createdAt).toISOString() });
  if (error) {
    console.error("setPendingConfirmation failed:", error);
    throw error;
  }
}

export async function clearPendingConfirmation(uid: string): Promise<void> {
  if (!useDatabase()) {
    memoryStore.delete(uid);
    return;
  }
  const { error } = await supabase.from(PENDING_TABLE).delete().eq("user_id", uid);
  if (error) console.error("clearPendingConfirmation failed:", error);
}

export function resetPendingStore(): void {
  memoryStore.clear();
}

const CONFIRM_TOKENS = new Set([
  "yes",
  "y",
  "oui",
  "o",
  "ok",
  "okay",
  "confirm",
  "confirmer",
  "confirme",
  "confirme",
  "confirmé",
  "save",
  "1",
  "enregistrer",
  "valider",
  "yes please"
]);

const CANCEL_TOKENS = new Set([
  "no",
  "n",
  "non",
  "cancel",
  "annuler",
  "annule",
  "annule",
  "annulé",
  "discard",
  "0",
  "stop",
  "rejet",
  "rejeter"
]);

export function isConfirmToken(text: string): boolean {
  const norm = normalizeText(text.replace(/[!.,?]/g, "")).trim();
  return CONFIRM_TOKENS.has(norm);
}

export function isCancelToken(text: string): boolean {
  const norm = normalizeText(text.replace(/[!.,?]/g, "")).trim();
  return CANCEL_TOKENS.has(norm);
}

export const pendingCount = (session: PendingConfirmation): number =>
  session.transactions.length + (session.transfers?.length ?? 0);

/** True when the bot has asked whether a deposit came from someone else. */
export const asksAboutDeposit = (session: PendingConfirmation): boolean =>
  !!session.transfers?.some((transfer) => transfer.maybeIncome);

/** Yes/No buttons tied to one pending entry through its creation time. */
export function yesNoButtons(session: PendingConfirmation): ReplyButton[] {
  return [
    { id: `confirm:yes:${session.createdAt}`, title: "✅ Yes, save" },
    ...(asksAboutDeposit(session)
      ? [{ id: `confirm:received:${session.createdAt}`, title: "🎁 Someone sent it" }]
      : []),
    { id: `confirm:no:${session.createdAt}`, title: "❌ No, discard" }
  ];
}

export type Decision = "yes" | "no" | "received";

export function parseDecisionButton(id: string): { decision: Decision; createdAt: number } | null {
  const match = id.match(/^confirm:(yes|no|received):(\d+)$/);
  if (!match) return null;
  return { decision: match[1] as Decision, createdAt: Number(match[2]) };
}

export async function stageTransactions(
  uid: string,
  currency: string,
  commands: LogCommand[]
): Promise<StagedTransaction[]> {
  const staged: StagedTransaction[] = [];

  for (const cmd of commands) {
    const account = await resolveAccount(uid, cmd.accountHint);
    const categoryId = await resolveCategoryId(uid, {
      categoryId: cmd.categoryId,
      categoryToken: cmd.categoryToken,
      type: cmd.type
    });

    const categoryName = await categoryNameFor(uid, categoryId);
    const description = cmd.description || (categoryId ? categoryName : "");

    staged.push({
      type: cmd.type,
      amount: cmd.amount,
      accountId: account.id,
      accountName: account.name,
      ...(!account.matched && cmd.accountHint ? { unknownAccount: cmd.accountHint } : {}),
      categoryId,
      categoryName: categoryName || (cmd.type === "income" ? "Income" : "Expense"),
      description,
      transactionDate: cmd.transactionDate
    });
  }

  return staged;
}

/** One line per entry, then the account (or the account on each line when they differ). */
export function formatEntries(transactions: StagedTransaction[], currency: string): string {
  const count = transactions.length;
  const accounts = new Set(transactions.map((tx) => tx.accountName ?? ""));
  const lines = transactions.map((tx, idx) => {
    const icon = tx.type === "income" ? "🟢" : "🔴";
    const sign = tx.type === "income" ? "+" : "-";
    const amountStr = `${sign}${formatMoney(tx.amount, currency)}`;
    const note =
      tx.description && tx.description.toLowerCase() !== tx.categoryName.toLowerCase()
        ? ` (${tx.description})`
        : "";
    const isToday = formatDateLabel(tx.transactionDate) === "today";
    const dateSuffix = isToday ? "" : ` · 🗓 ${formatDateLabel(tx.transactionDate)}`;

    const accountSuffix = accounts.size > 1 && tx.accountName ? ` · 👛 ${tx.accountName}` : "";

    return count > 1
      ? `${idx + 1}. ${icon} ${amountStr} · ${tx.categoryName}${note}${dateSuffix}${accountSuffix}`
      : `${icon} ${amountStr} · ${tx.categoryName}${note}${dateSuffix}${accountSuffix}`;
  });

  const shared = accounts.size === 1 ? transactions[0]?.accountName : undefined;
  if (shared) lines.push(`👛 Account: *${shared}*`);
  const unknown = new Set(transactions.flatMap((tx) => (tx.unknownAccount ? [tx.unknownAccount] : [])));
  for (const name of unknown) lines.push(`⚠️ I couldn't find an account called "${name}", so I used your main one.`);
  return lines.join("\n");
}

function formatTransfers(transfers: StagedTransfer[], currency: string): string {
  return transfers
    .map((transfer) => {
      const day = formatDateLabel(transfer.date);
      return (
        `🔁 ${formatMoney(transfer.amount, currency)} · *${transfer.fromAccountName}* to *${transfer.toAccountName}*` +
        (transfer.fee > 0 ? `\n🔴 -${formatMoney(transfer.fee, currency)} · Fee` : "") +
        (day === "today" ? "" : `\n🗓 ${day}`)
      );
    })
    .join("\n");
}

export function formatConfirmationPrompt(
  transactions: StagedTransaction[],
  currency: string,
  options?: { replaced?: boolean; transfers?: StagedTransfer[] }
): string {
  const transfers = options?.transfers ?? [];
  const count = transactions.length;
  let totalIncome = 0;
  let totalExpense = 0;

  for (const tx of transactions) {
    if (tx.type === "income") {
      totalIncome += tx.amount;
    } else {
      totalExpense += tx.amount;
    }
  }

  let additionsSummary = "";
  if (count > 1) {
    const rows: string[] = [];
    if (totalIncome > 0) {
      rows.push(`➕ *Total Income:* +${formatMoney(totalIncome, currency)}`);
    }
    if (totalExpense > 0) {
      rows.push(`➖ *Total Expenses:* -${formatMoney(totalExpense, currency)}`);
    }
    if (totalIncome > 0 && totalExpense > 0) {
      const net = totalIncome - totalExpense;
      const netSign = net >= 0 ? "+" : "-";
      rows.push(`📊 *Net Total:* ${netSign}${formatMoney(Math.abs(net), currency)}`);
    }
    additionsSummary = `\n━━━━━━━━━━━━━━━\n${rows.join("\n")}\n━━━━━━━━━━━━━━━`;
  } else if (transactions[0]) {
    const tx = transactions[0];
    const label = tx.type === "income" ? "➕ Total Income" : "➖ Total Expense";
    const sign = tx.type === "income" ? "+" : "-";
    additionsSummary = `\n━━━━━━━━━━━━━━━\n${label}: *${sign}${formatMoney(tx.amount, currency)}*\n━━━━━━━━━━━━━━━`;
  }

  const total = count + transfers.length;
  const title =
    total > 1 ? `📋 *Confirm ${total} Transactions*` : `📋 *Confirm Transaction*`;
  const replacedNotice = options?.replaced ? `\n_(Replaced previous unconfirmed entry)_\n` : `\n`;

  return (
    `${title}${replacedNotice}\n` +
    [formatEntries(transactions, currency), formatTransfers(transfers, currency)].filter(Boolean).join("\n") +
    `\n` +
    additionsSummary +
    `\n\nReply *YES* (or *1*) to save.` +
    `\nReply *NO* (or *cancel*) to discard.` +
    (count === 0
      ? ""
      : transactions.some((tx) => tx.momoId)
        ? `\n\n✏️ What was it for? Just tell me, like "it was for food".`
        : `\n\n✏️ Something to change? Just tell me, like "use my savings account" or "it was yesterday".`)
  );
}

export function formatExecutedSummary(
  transactions: StagedTransaction[],
  currency: string,
  newBalance: number,
  transfers: StagedTransfer[] = []
): string {
  const count = transactions.length + transfers.length;
  const heading =
    count > 1 ? `✅ *${count} Transactions Saved!*` : `✅ *Transaction Saved!*`;

  return (
    `${heading}\n\n` +
    [formatEntries(transactions, currency), formatTransfers(transfers, currency)].filter(Boolean).join("\n") +
    `\n\n💰 *Updated Balance:* ${formatMoney(newBalance, currency)}`
  );
}

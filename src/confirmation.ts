import { config } from "./config.ts";
import { supabase } from "./supabase.ts";
import { formatDateLabel, formatMoney, normalizeText } from "./format.ts";
import { categoryNameFor, resolveAccountId, resolveCategoryId } from "./ledger.ts";
import type { LogCommand, ReplyButton, TransactionType } from "./types.ts";

export interface StagedTransaction {
  type: TransactionType;
  amount: number;
  accountId: string;
  categoryId: string | null;
  categoryName: string;
  description: string;
  transactionDate: string;
}

export interface PendingConfirmation {
  transactions: StagedTransaction[];
  currency: string;
  createdAt: number;
}

const CONFIRMATION_TTL_MS = 15 * 60 * 1000; // 15 minutes TTL
const PENDING_TABLE = "whatsapp_pending_confirmations";
const memoryStore = new Map<string, PendingConfirmation>();

function useDatabase(): boolean {
  return config.pendingStore === "supabase";
}

function isExpired(session: PendingConfirmation): boolean {
  return Date.now() - session.createdAt > CONFIRMATION_TTL_MS;
}

/**
 * Unconfirmed transactions are kept in Supabase (table from migration 0006) so a
 * YES still works after a restart or on a different serverless instance. The
 * in-memory map is only used when no database is configured (tests, local dev).
 */
export async function getPendingConfirmation(uid: string): Promise<PendingConfirmation | null> {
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

/** Yes/No buttons tied to one pending entry through its creation time. */
export function yesNoButtons(session: PendingConfirmation): ReplyButton[] {
  return [
    { id: `confirm:yes:${session.createdAt}`, title: "✅ Yes, save" },
    { id: `confirm:no:${session.createdAt}`, title: "❌ No, discard" }
  ];
}

export function parseDecisionButton(id: string): { decision: "yes" | "no"; createdAt: number } | null {
  const match = id.match(/^confirm:(yes|no):(\d+)$/);
  if (!match) return null;
  return { decision: match[1] as "yes" | "no", createdAt: Number(match[2]) };
}

export async function stageTransactions(
  uid: string,
  currency: string,
  commands: LogCommand[]
): Promise<StagedTransaction[]> {
  const staged: StagedTransaction[] = [];

  for (const cmd of commands) {
    const accountId = await resolveAccountId(uid, cmd.accountHint);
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
      accountId,
      categoryId,
      categoryName: categoryName || (cmd.type === "income" ? "Income" : "Expense"),
      description,
      transactionDate: cmd.transactionDate
    });
  }

  return staged;
}

export function formatConfirmationPrompt(
  transactions: StagedTransaction[],
  currency: string,
  options?: { replaced?: boolean }
): string {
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

    return count > 1
      ? `${idx + 1}. ${icon} ${amountStr} · ${tx.categoryName}${note}${dateSuffix}`
      : `${icon} ${amountStr} · ${tx.categoryName}${note}${dateSuffix}`;
  });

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

  const title =
    count > 1 ? `📋 *Confirm ${count} Transactions*` : `📋 *Confirm Transaction*`;
  const replacedNotice = options?.replaced ? `\n_(Replaced previous unconfirmed entry)_\n` : `\n`;

  return (
    `${title}${replacedNotice}\n` +
    lines.join("\n") +
    `\n` +
    additionsSummary +
    `\n\nReply *YES* (or *1*) to save.` +
    `\nReply *NO* (or *cancel*) to discard.`
  );
}

export function formatExecutedSummary(
  transactions: StagedTransaction[],
  currency: string,
  newBalance: number
): string {
  const count = transactions.length;
  const heading =
    count > 1 ? `✅ *${count} Transactions Saved!*` : `✅ *Transaction Saved!*`;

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

    return count > 1
      ? `${idx + 1}. ${icon} ${amountStr} · ${tx.categoryName}${note}${dateSuffix}`
      : `${icon} ${amountStr} · ${tx.categoryName}${note}${dateSuffix}`;
  });

  return (
    `${heading}\n\n` +
    lines.join("\n") +
    `\n\n💰 *Updated Balance:* ${formatMoney(newBalance, currency)}`
  );
}

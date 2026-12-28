import type { PendingConfirmation, StagedTransaction, StagedTransfer } from "./confirmation.ts";
import { categoryNameFor, findSavedIds, getAccounts, resolveAccount, resolveCategoryId } from "./ledger.ts";
import { MOMO_NAMES, momoLedgerId, type MomoMessage, type MomoOperator, type MomoReading } from "./momo.ts";
import type { AccountDoc } from "./types.ts";

const OPERATOR_WORDS: Record<MomoOperator, RegExp> = { mtn: /\b(mtn|momo)\b/i, orange: /\b(orange|om)\b/i };

/** The user's account for this operator, or null when they have none. */
export function findMomoAccount(accounts: AccountDoc[], operator: MomoOperator): AccountDoc | null {
  const other = OPERATOR_WORDS[operator === "mtn" ? "orange" : "mtn"];
  return (
    accounts.find((account) => OPERATOR_WORDS[operator].test(account.name)) ??
    accounts.find((account) => account.type === "mobile_money" && !other.test(account.name)) ??
    null
  );
}

export interface StagedMomo {
  transactions: StagedTransaction[];
  transfers: StagedTransfer[];
  /** Things to tell the user, one line each. */
  notes: string[];
  /** True when these belong with the Mobile Money entries already waiting for YES. */
  addToPending: boolean;
}

/** Turn SMS into entries that wait for YES, leaving out what is already saved. */
export async function stageMomo(
  uid: string,
  readings: MomoReading[],
  pending: PendingConfirmation | null
): Promise<StagedMomo> {
  const transactions: StagedTransaction[] = [];
  const transfers: StagedTransfer[] = [];
  const notes = new Set<string>();

  // Anything else waiting is replaced, as with every new entry.
  const addToPending = !!pending && pending.transactions.every((entry) => entry.momoId);
  const waiting = new Set(
    addToPending ? [...pending.transactions, ...(pending.transfers ?? [])].flatMap((entry) => entry.momoId ?? []) : []
  );

  const messages: MomoMessage[] = [];
  for (const reading of readings) {
    if (reading.status === "ok") messages.push(reading.message);
    else notes.add(NOTES[reading.status]);
  }

  const ids = messages.map(momoLedgerId);
  const saved =
    ids.length > 0 ? await findSavedIds(uid, ids.flatMap((id) => [id, `${id}-fee`])) : new Set<string>();
  const accounts = ids.length > 0 ? await getAccounts(uid) : [];
  const main = ids.length > 0 ? await resolveAccount(uid, null) : { id: "", name: "" };

  for (const message of messages) {
    const id = momoLedgerId(message);
    const isCash = message.kind === "cash_out" || message.kind === "cash_in";
    if (saved.has(id) || (isCash && saved.has(`${id}-fee`))) {
      notes.add("✅ You already saved this payment, so I did not add it again.");
      continue;
    }
    if (waiting.has(id) || waiting.has(`${id}-fee`)) {
      notes.add("👍 This payment is already waiting for your *YES*.");
      continue;
    }
    waiting.add(id);

    const label = MOMO_NAMES[message.operator];
    const own = findMomoAccount(accounts, message.operator);
    const account = own ?? main;
    const date = message.date ?? new Date().toISOString();
    const base = {
      accountId: account.id,
      accountName: account.name,
      transactionDate: date,
      ...(own ? {} : { unknownAccount: label })
    };
    const fee = async (): Promise<StagedTransaction[]> => {
      if (message.fee <= 0) return [];
      const categoryId = await resolveCategoryId(uid, {
        categoryId: "cat-exp-bills",
        categoryToken: null,
        type: "expense"
      });
      return [
        {
          ...base,
          type: "expense",
          amount: message.fee,
          categoryId,
          categoryName: categoryId ? await categoryNameFor(uid, categoryId) : "Expense",
          description: `${label} fee`,
          momoId: `${id}-fee`,
          momoFee: true
        }
      ];
    };

    if (isCash) {
      const cash =
        accounts.find((item) => item.type === "cash" && item.isDefault) ?? accounts.find((item) => item.type === "cash");
      if (own && cash && cash.id !== own.id) {
        const [from, to] = message.kind === "cash_out" ? [own, cash] : [cash, own];
        transfers.push({
          momoId: id,
          amount: message.amount,
          fee: message.fee,
          fromAccountId: from.id,
          fromAccountName: from.name,
          toAccountId: to.id,
          toAccountName: to.name,
          description: message.who || label,
          date,
          ...(message.kind === "cash_in" ? { maybeIncome: true } : {})
        });
        continue;
      }
      if (message.kind === "cash_out") {
        // Cash and Mobile Money share one account here, so only the fee is spent.
        notes.add(
          `💵 You took out cash, so you still have that money${message.fee > 0 ? " and I only count the fee" : " and there is nothing to record"}. ` +
            `To follow ${label} apart from your cash, add an account called "${label}" in the app.`
        );
        transactions.push(...(await fee()));
        continue;
      }
      notes.add("💵 This is a deposit. If it was your own cash, tap *No*: you already have it in your records.");
    }

    const type = message.kind === "out" ? "expense" : "income";
    const categoryId = message.airtime
      ? await resolveCategoryId(uid, { categoryId: "cat-exp-airtime", categoryToken: null, type: "expense" })
      : null;
    transactions.push(
      {
        ...base,
        type,
        amount: message.amount,
        categoryId,
        categoryName: categoryId ? await categoryNameFor(uid, categoryId) : type === "income" ? "Income" : "Expense",
        description: message.who || label,
        momoId: id
      },
      ...(await fee())
    );
  }

  return { transactions, transfers, notes: [...notes], addToPending };
}

const NOTES: Record<Exclude<MomoReading["status"], "ok">, string> = {
  code: "🔒 That looks like a secret code. Please never share it, not even with me. I did not save anything from it.",
  failed: "🚫 That payment did not go through, so there is nothing to save.",
  info: "ℹ️ That message is only a notice, so I saved nothing. If a longer SMS about the payment follows, send me that one.",
  unknown:
    '🤔 This looks like a Mobile Money message, but I can\'t read this kind yet. Just tell me about it, like "I spent 2,000 on food".'
};

/** "Someone sent it": the deposits waiting for YES become money received. */
export function depositsToIncome(
  pending: PendingConfirmation
): Pick<PendingConfirmation, "transactions" | "transfers"> {
  const deposits = (pending.transfers ?? []).filter((transfer) => transfer.maybeIncome);
  return {
    transactions: [
      ...pending.transactions,
      ...deposits.map(
        (deposit): StagedTransaction => ({
          type: "income",
          amount: deposit.amount,
          accountId: deposit.toAccountId,
          accountName: deposit.toAccountName,
          categoryId: null,
          categoryName: "Income",
          description: deposit.description,
          transactionDate: deposit.date,
          momoId: deposit.momoId
        })
      )
    ],
    transfers: (pending.transfers ?? []).filter((transfer) => !transfer.maybeIncome)
  };
}

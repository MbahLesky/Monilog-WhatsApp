import type { StagedTransaction } from "./confirmation.ts";
import { formatDateLabel, formatMoney, normalizeText, parseAmountToken, parseDateToken } from "./format.ts";
import { parseFollowUp, type EntryChange, type ParsedFollowUp } from "./gemini.ts";
import { categoryNameFor, findAccount, findCategoryId, getAccounts, getCategories } from "./ledger.ts";
import { parseSingleLine } from "./parser.ts";
import type { AccountDoc } from "./types.ts";

/** Work out what a message means for the entries the bot has just shown; null when unclear. */
export async function readFollowUp(
  uid: string,
  text: string,
  entries: StagedTransaction[],
  saved: boolean
): Promise<ParsedFollowUp | null> {
  const [accounts, categories] = await Promise.all([getAccounts(uid), getCategories(uid)]);
  const answer = await parseFollowUp(text, {
    saved,
    entries: entries.map((tx) => ({
      type: tx.type,
      amount: tx.amount,
      account: tx.accountName ?? "",
      category: tx.categoryName,
      // Names from a Mobile Money SMS stay out of what is sent to Gemini.
      note: tx.momoId ? "" : tx.description,
      date: tx.transactionDate.slice(0, 10)
    })),
    accounts: accounts.map((account) => account.name),
    categories: categories.map((category) => category.name)
  });
  if (answer) return answer;

  // Without Gemini, only entries still waiting for YES are changed on a simple match.
  const change = saved ? null : matchSimpleChange(text, accounts);
  return change && { intent: "change", changes: [change], transactions: [] };
}

/** Plain corrections that need no AI: "use my savings account", "yesterday", "description: lunch". */
export function matchSimpleChange(text: string, accounts: AccountDoc[], now = new Date()): EntryChange | null {
  const note = /^(?:please\s+)?(?:add\s+)?(?:the\s+|a\s+)?(?:description|note)\s*(?::|to\b|is\b)?\s*(.+)$/i.exec(text.trim());
  if (note?.[1]) return { entry: null, note: note[1].slice(0, 120) };

  const command = parseSingleLine(text, now);
  if (command.kind === "edit_last") {
    if (command.field === "note") return { entry: null, note: command.value.slice(0, 120) };
    if (command.field === "category") return { entry: null, category: command.value };
    const amount = parseAmountToken(normalizeText(command.value))?.amount;
    return amount ? { entry: null, amount } : null;
  }

  const words = normalizeText(text).split(/[^\p{L}\p{N}/]+/u).filter(Boolean);
  // A number is more likely a new entry ("2000 taxi from savings") than a correction.
  if (words.some((word) => parseAmountToken(word))) return null;

  const change: EntryChange = { entry: null };
  const account = findAccount(accounts, text);
  if (account) change.account = account.name;
  const date = words.map((word) => parseDateToken(word, now)).find(Boolean);
  if (date && date.slice(0, 10) <= now.toISOString().slice(0, 10)) change.date = date.slice(0, 10);
  return change.account || change.date ? change : null;
}

export interface ChangeResult {
  entries: StagedTransaction[];
  /** What changed, by position in entries, in words ("Account: Cash → Savings"). */
  changed: { index: number; text: string }[];
  /** What could not be done, in words for the user. */
  problems: string[];
}

/** Apply corrections to copies of the entries. Nothing is saved here. */
export async function applyChanges(
  uid: string,
  currency: string,
  original: StagedTransaction[],
  changes: EntryChange[]
): Promise<ChangeResult> {
  const entries = original.map((tx) => ({ ...tx }));
  const problems = new Set<string>();
  const accounts = changes.some((change) => change.account) ? await getAccounts(uid) : [];
  const today = new Date().toISOString().slice(0, 10);

  for (const change of changes) {
    const targets = change.entry === null ? entries : entries.slice(change.entry - 1, change.entry);
    // "It was for food" is about the payment, not about its Mobile Money fee.
    const payments = targets.filter((tx) => !tx.momoFee);
    const main = change.entry === null && payments.length > 0 ? payments : targets;
    const account = change.account ? findAccount(accounts, change.account) : null;
    if (change.account && !account) {
      const names = accounts.map((item) => `*${item.name}*`).join(", ");
      problems.add(`I couldn't find an account called "${change.account}". Your accounts are: ${names}.`);
    }
    // One amount for several entries is never what the user means.
    const amount = main.length === 1 ? change.amount : undefined;
    if (change.amount !== undefined && amount === undefined) {
      problems.add('Which entry has the new amount? Tell me its number, like "number 2 is 6,000".');
    }

    for (const tx of targets) {
      const oldCategory = tx.categoryName;
      if (account) {
        tx.accountId = account.id;
        tx.accountName = account.name;
        delete tx.unknownAccount;
      }
      if (change.date && change.date !== tx.transactionDate.slice(0, 10)) {
        tx.transactionDate = change.date === today ? new Date().toISOString() : `${change.date}T12:00:00.000Z`;
      }
      if (!main.includes(tx)) continue;
      if (amount !== undefined) tx.amount = amount;
      if (change.type && change.type !== tx.type) {
        // Categories belong to one type, so the old one no longer fits.
        tx.type = change.type;
        tx.categoryId = null;
        tx.categoryName = change.type === "income" ? "Income" : "Expense";
      }
      if (change.category) {
        const categoryId = await findCategoryId(uid, change.category, tx.type);
        if (categoryId) {
          tx.categoryId = categoryId;
          tx.categoryName = await categoryNameFor(uid, categoryId);
        } else {
          problems.add(`I couldn't find a category called "${change.category}".`);
        }
      }
      // An entry without its own description carries its category's name.
      if (tx.description === oldCategory) tx.description = tx.categoryName;
      if (change.note) tx.description = change.note;
    }
  }

  const changed = entries.flatMap((tx, index) => {
    const before = original[index]!;
    const number = entries.length > 1 ? `${index + 1}. ` : "";
    const rows: [string, string, string][] = [
      ["Type", before.type, tx.type],
      ["Amount", formatMoney(before.amount, currency), formatMoney(tx.amount, currency)],
      ["Account", before.accountName ?? "", tx.accountName ?? ""],
      ["Category", before.categoryName, tx.categoryName],
      ["Date", formatDateLabel(before.transactionDate), formatDateLabel(tx.transactionDate)]
    ];
    if (tx.description !== tx.categoryName) rows.push(["Description", before.description, tx.description]);
    return rows
      .filter(([, from, to]) => from !== to)
      .map(([label, from, to]) => ({ index, text: `${number}${label}: ${from ? `${from} → ` : ""}*${to}*` }));
  });

  return { entries, changed, problems: [...problems] };
}

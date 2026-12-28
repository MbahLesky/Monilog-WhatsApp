import { formatDateLabel, formatMoney, normalizeText, parseAmountToken, periodBounds } from "./format.ts";
import {
  categoryNameFor,
  computeBalance,
  computeSpending,
  computeSummary,
  createTransaction,
  getCategories,
  getLastMomoTransfer,
  getLastTransaction,
  getRecentTransactions,
  resolveAccountId,
  resolveCategoryId,
  softDeleteTransaction,
  softDeleteTransfer,
  updateTransaction
} from "./ledger.ts";
import { smallTalkReply } from "./smalltalk.ts";
import { categorySeedName, matchCategorySeed } from "./vocab.ts";
import type {
  Command,
  EditLastCommand,
  LogCommand,
  RecentCommand,
  SpentCommand,
  SummaryCommand,
  TransactionDoc
} from "./types.ts";

function signOf(type: TransactionDoc["type"]): string {
  return type === "income" ? "+" : "-";
}

export async function executeCommand(
  uid: string,
  currency: string,
  command: Command
): Promise<string> {
  switch (command.kind) {
    case "help":
      return helpText();
    case "chat":
      return smallTalkReply(command.topic);
    case "log":
      return handleLog(uid, currency, command);
    case "batch_log":
      return handleBatchLog(uid, currency, command.commands);
    case "balance":
      return handleBalance(uid, currency);
    case "spent":
      return handleSpent(uid, currency, command);
    case "summary":
      return handleSummary(uid, currency, command);
    case "recent":
      return handleRecent(uid, currency, command);
    case "delete_last":
      return handleDeleteLast(uid, currency);
    case "edit_last":
      return handleEditLast(uid, currency, command);
    case "unknown":
    default:
      return unknownText();
  }
}

async function handleLog(uid: string, currency: string, command: LogCommand): Promise<string> {
  const accountId = await resolveAccountId(uid, command.accountHint);
  const categoryId = await resolveCategoryId(uid, {
    categoryId: command.categoryId,
    categoryToken: command.categoryToken,
    type: command.type
  });

  const categoryName = await categoryNameFor(uid, categoryId);
  const description = command.description || (categoryId ? categoryName : "");

  await createTransaction(uid, {
    type: command.type,
    amount: command.amount,
    accountId,
    categoryId,
    description,
    transactionDate: command.transactionDate
  });

  const balance = await computeBalance(uid);
  const heading = command.type === "income" ? "✅ Income logged" : "✅ Expense logged";
  const noteLine =
    description && description.toLowerCase() !== categoryName.toLowerCase()
      ? `\n📝 ${description}`
      : "";

  return (
    `${heading}\n` +
    `${signOf(command.type)}${formatMoney(command.amount, currency)} · ${categoryName}` +
    noteLine +
    `\n🗓 ${formatDateLabel(command.transactionDate)}` +
    `\n💰 Balance: ${formatMoney(balance, currency)}`
  );
}

async function handleBatchLog(
  uid: string,
  currency: string,
  commands: LogCommand[]
): Promise<string> {
  const lines: string[] = [];
  for (const command of commands) {
    const accountId = await resolveAccountId(uid, command.accountHint);
    const categoryId = await resolveCategoryId(uid, {
      categoryId: command.categoryId,
      categoryToken: command.categoryToken,
      type: command.type
    });
    const categoryName = await categoryNameFor(uid, categoryId);
    const description = command.description || (categoryId ? categoryName : "");

    await createTransaction(uid, {
      type: command.type,
      amount: command.amount,
      accountId,
      categoryId,
      description,
      transactionDate: command.transactionDate
    });

    const icon = command.type === "income" ? "🟢" : "🔴";
    const sign = command.type === "income" ? "+" : "-";
    const note =
      description && description.toLowerCase() !== categoryName.toLowerCase()
        ? ` (${description})`
        : "";
    lines.push(`${icon} ${sign}${formatMoney(command.amount, currency)} · ${categoryName}${note}`);
  }

  const balance = await computeBalance(uid);
  return (
    `✅ *${commands.length} Transactions Saved!*\n\n` +
    lines.map((l, i) => `${i + 1}. ${l}`).join("\n") +
    `\n\n💰 Balance: ${formatMoney(balance, currency)}`
  );
}

async function handleBalance(uid: string, currency: string): Promise<string> {
  const balance = await computeBalance(uid);
  return `💰 Your balance is ${formatMoney(balance, currency)}.`;
}

async function handleSpent(uid: string, currency: string, command: SpentCommand): Promise<string> {
  const amount = await computeSpending(uid, {
    categoryId: command.categoryId,
    period: command.period,
    type: "expense"
  });
  const { label } = periodBounds(command.period);
  const categoryName = command.categoryId ? await categoryNameFor(uid, command.categoryId) : null;
  const scope = categoryName ? ` on ${categoryName}` : "";
  return `📉 You spent ${formatMoney(amount, currency)}${scope} ${label}.`;
}

async function handleSummary(
  uid: string,
  currency: string,
  command: SummaryCommand
): Promise<string> {
  const summary = await computeSummary(uid, command.period);
  const { label } = periodBounds(command.period);
  return (
    `📊 Summary (${label})\n` +
    `📈 Income: ${formatMoney(summary.income, currency)}\n` +
    `📉 Expenses: ${formatMoney(summary.expense, currency)}\n` +
    `➖ Net: ${formatMoney(summary.net, currency)}\n` +
    `💰 Balance: ${formatMoney(summary.balance, currency)}`
  );
}

async function handleRecent(uid: string, currency: string, command: RecentCommand): Promise<string> {
  const [transactions, categories] = await Promise.all([
    getRecentTransactions(uid, command.count),
    getCategories(uid)
  ]);
  if (transactions.length === 0) return "🧾 No transactions yet.";

  const nameById = new Map(categories.map((category) => [category.id, category.name]));
  const lines = transactions.map((transaction) => {
    const { categoryId } = transaction;
    // User categories first, then the shared default name, then a safe fallback.
    const categoryName = categoryId
      ? nameById.get(categoryId) ?? categorySeedName(categoryId) ?? "Uncategorized"
      : "Uncategorized";
    return (
      `${signOf(transaction.type)}${formatMoney(transaction.amount, currency)} · ` +
      `${categoryName} · ${formatDateLabel(transaction.transactionDate)}`
    );
  });

  return `🧾 Last ${transactions.length}:\n${lines.join("\n")}`;
}

async function handleDeleteLast(uid: string, currency: string): Promise<string> {
  const [last, transfer] = await Promise.all([getLastTransaction(uid), getLastMomoTransfer(uid)]);
  if (transfer && (!last || Date.parse(transfer.createdAt) > Date.parse(last.createdAt))) {
    await softDeleteTransfer(uid, transfer.id);
    const balance = await computeBalance(uid);
    return (
      `↩️ Removed the move of ${formatMoney(transfer.amount, currency)} between your accounts.\n` +
      `💰 Balance: ${formatMoney(balance, currency)}`
    );
  }
  if (!last) return "🤷 Nothing to undo.";

  await softDeleteTransaction(uid, last.id);
  // A Mobile Money payment goes together with its fee.
  if (last.id.startsWith("momo-")) await softDeleteTransaction(uid, `${last.id}-fee`);
  const categoryName = await categoryNameFor(uid, last.categoryId);
  const balance = await computeBalance(uid);
  return (
    `↩️ Removed ${signOf(last.type)}${formatMoney(last.amount, currency)} · ${categoryName}.\n` +
    `💰 Balance: ${formatMoney(balance, currency)}`
  );
}

async function handleEditLast(
  uid: string,
  currency: string,
  command: EditLastCommand
): Promise<string> {
  const last = await getLastTransaction(uid);
  if (!last) return "🤷 Nothing to edit.";

  if (command.field === "amount") {
    const parsed = parseAmountToken(normalizeText(command.value));
    if (!parsed || parsed.amount <= 0) return "⚠️ I couldn't read that amount. Try `edit amount 6000`.";
    await updateTransaction(uid, last.id, { amount: parsed.amount });
    const balance = await computeBalance(uid);
    return (
      `✏️ Updated amount to ${signOf(last.type)}${formatMoney(parsed.amount, currency)}.\n` +
      `💰 Balance: ${formatMoney(balance, currency)}`
    );
  }

  if (command.field === "category") {
    const seed = matchCategorySeed(normalizeText(command.value));
    const categoryId = await resolveCategoryId(uid, {
      categoryId: seed?.id ?? null,
      categoryToken: command.value,
      type: last.type
    });
    if (!categoryId) {
      return `⚠️ I don't know the category "${command.value}". Try food, transport, bills…`;
    }
    await updateTransaction(uid, last.id, { categoryId });
    const categoryName = await categoryNameFor(uid, categoryId);
    return `✏️ Moved last entry to ${categoryName}.`;
  }

  // note
  await updateTransaction(uid, last.id, { description: command.value });
  return `✏️ Updated note to "${command.value}".`;
}

function helpText(): string {
  return (
    "👋 I am *Moniilog*, your money assistant. I help you keep track of your money.\n\n" +
    "Just talk to me like you would to a friend. You can type, send a voice note, send a photo of a receipt, or paste an MTN MoMo or Orange Money SMS.\n\n" +
    "*Tell me what you spent or received:*\n" +
    "• \"I spent 2,000 on taxi and 5,000 on food\"\n" +
    "• \"I received 50,000 for my salary\"\n\n" +
    "I'll show you what I understood, and I only save it when you say *Yes*.\n\n" +
    "*Something to change or add?* Just tell me, before or after you save:\n" +
    "• \"Use my savings account\"\n" +
    "• \"It was yesterday\"\n" +
    "• \"Add the description: lunch with Paul\"\n\n" +
    "*Ask me about your money:*\n" +
    "• \"What is my balance?\"\n" +
    "• \"How much did I spend on food this month?\"\n\n" +
    "*Made a mistake?*\n" +
    "Type *undo* to remove your last entry, or *edit amount 6000* to correct it.\n\n" +
    "Need this again? Just type *help*."
  );
}

function unknownText(): string {
  return (
    "🤔 Sorry, I didn't understand that. Could you try again?\n\n" +
    "You can say \"I spent 2,000 on taxi\" or ask \"What is my balance?\". Type *help* to see what I can do."
  );
}

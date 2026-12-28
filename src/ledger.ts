import { supabase } from "./supabase.ts";
import { config } from "./config.ts";
import { normalizeText, nowIso, periodBounds } from "./format.ts";
import { categorySeedName, matchAccountHint, matchCategorySeed } from "./vocab.ts";
import type {
  AccountDoc,
  CategoryDoc,
  Period,
  TransactionDoc,
  TransactionType
} from "./types.ts";

export async function getCurrency(uid: string): Promise<string> {
  const { data, error } = await supabase
    .from("profiles")
    .select("preferred_currency")
    .eq("id", uid)
    .maybeSingle();

  if (error || !data) {
    return config.defaultCurrency;
  }

  return data.preferred_currency ?? config.defaultCurrency;
}

export async function getAccounts(uid: string): Promise<AccountDoc[]> {
  const { data, error } = await supabase
    .from("accounts")
    .select("id, name, type, opening_balance_minor, is_default, display_order, deleted_at")
    .eq("user_id", uid)
    .is("deleted_at", null)
    .order("display_order", { ascending: true });

  if (error || !data) return [];

  return data.map((row) => ({
    id: row.id,
    name: row.name,
    type: row.type,
    openingBalance: Number(row.opening_balance_minor || 0) / 100,
    isDefault: row.is_default,
    displayOrder: row.display_order,
    deletedAt: row.deleted_at
  }));
}

export async function getCategories(uid: string): Promise<CategoryDoc[]> {
  const { data, error } = await supabase
    .from("categories")
    .select("id, name, type, is_default, deleted_at")
    .eq("user_id", uid)
    .is("deleted_at", null);

  if (error || !data) return [];

  return data.map((row) => ({
    id: row.id,
    name: row.name,
    type: row.type,
    isDefault: row.is_default,
    deletedAt: row.deleted_at
  }));
}

/** "My savings account" and "Savings Account" both become "savings". */
function accountKey(name: string): string {
  const plain = normalizeText(name).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const words = plain.split(" ").filter((word) => !/^(my|the|account|acct|mon|ma|le|la|compte)$/.test(word));
  return words.join(" ") || plain;
}

/** The account a user means by "savings", "my MoMo account"…, or null when none fits. */
export function findAccount(accounts: AccountDoc[], hint: string): AccountDoc | null {
  const key = accountKey(hint);
  if (!key) return null;
  const has = (text: string, part: string) => !!part && ` ${text} `.includes(` ${part} `);

  const byName =
    accounts.find((account) => accountKey(account.name) === key) ??
    accounts.find((account) => ` ${normalizeText(account.name)}`.includes(` ${key}`)) ??
    accounts.find((account) => has(key, accountKey(account.name)));
  if (byName) return byName;

  for (const word of key.split(" ")) {
    const type = matchAccountHint(word)?.accountType;
    const byType = type && accounts.find((account) => account.type === type);
    if (byType) return byType;
  }
  return null;
}

export interface ResolvedAccount {
  id: string;
  name: string;
  /** False when a hint was given but no account fits it, so the default is used. */
  matched: boolean;
}

export async function resolveAccountId(uid: string, hint: string | null): Promise<string> {
  return (await resolveAccount(uid, hint)).id;
}

export async function resolveAccount(uid: string, hint: string | null): Promise<ResolvedAccount> {
  const accounts = await getAccounts(uid);

  const named = hint ? findAccount(accounts, hint) : null;
  if (named) return { id: named.id, name: named.name, matched: true };
  const matched = !hint;

  const preferred = accounts.find((account) => account.isDefault) ?? accounts[0];
  if (preferred) return { id: preferred.id, name: preferred.name, matched };

  // Fallback: create default cash account if none exists
  const { data: newAccount } = await supabase
    .from("accounts")
    .insert({
      user_id: uid,
      preset_key: "cash",
      name: "Cash",
      type: "cash",
      opening_balance_minor: 0,
      currency_code: config.defaultCurrency,
      is_default: true,
      display_order: 0
    })
    .select("id")
    .single();

  return { id: newAccount?.id ?? "", name: "Cash", matched };
}

export async function resolveCategoryId(
  uid: string,
  input: { categoryId: string | null; categoryToken: string | null; type: TransactionType }
): Promise<string | null> {
  const categories = await getCategories(uid);

  if (input.categoryToken) {
    const token = normalizeText(input.categoryToken);
    const match = categories.find(
      (category) => category.type === input.type && normalizeText(category.name).includes(token)
    );
    if (match) return match.id;
  }

  if (input.categoryId) {
    const match = categories.find((c) => c.id === input.categoryId);
    if (match) return match.id;
  }

  return null;
}

/** The user's category for a word such as "food" or "taxi", or null when none fits. */
export async function findCategoryId(uid: string, word: string, type: TransactionType): Promise<string | null> {
  const seed = matchCategorySeed(normalizeText(word));
  return resolveCategoryId(uid, {
    categoryId: seed?.type === type ? seed.id : null,
    categoryToken: word,
    type
  });
}

export interface CreateTransactionInput {
  /** Set for Mobile Money payments, so the same SMS is never saved twice. */
  id?: string;
  type: TransactionType;
  amount: number;
  accountId: string;
  categoryId: string | null;
  description: string;
  transactionDate: string;
}

export async function createTransaction(
  uid: string,
  input: CreateTransactionInput
): Promise<TransactionDoc> {
  const amountMinor = Math.round(input.amount * 100);

  // A payment deleted earlier keeps its ID, so saving it again brings it back.
  const row = {
    user_id: uid,
    account_id: input.accountId,
    category_id: input.categoryId || null,
    type: input.type,
    amount_minor: amountMinor,
    description: input.description,
    affects_account_balance: true,
    transaction_date: input.transactionDate
  };
  const table = supabase.from("transactions");

  const { data, error } = await (input.id
    ? table.upsert({ ...row, id: input.id, deleted_at: null, created_at: nowIso() }, { onConflict: "id,user_id" })
    : table.insert(row))
    .select()
    .single();

  if (error || !data) {
    throw new Error(`Failed to create transaction: ${error?.message}`);
  }

  return {
    id: data.id,
    userId: data.user_id,
    accountId: data.account_id,
    categoryId: data.category_id,
    type: data.type,
    amount: Number(data.amount_minor) / 100,
    description: data.description,
    affectsAccountBalance: data.affects_account_balance,
    transactionDate: data.transaction_date,
    createdAt: data.created_at,
    updatedAt: data.updated_at,
    deletedAt: data.deleted_at
  };
}

export interface CreateTransferInput {
  id: string;
  fromAccountId: string;
  toAccountId: string;
  amount: number;
  fee: number;
  description: string;
  date: string;
}

/** Move money between two of the user's accounts; the fee leaves the first one. */
export async function createTransfer(uid: string, input: CreateTransferInput): Promise<void> {
  const { error } = await supabase.from("transfers").upsert(
    {
      id: input.id,
      user_id: uid,
      from_account_id: input.fromAccountId,
      to_account_id: input.toAccountId,
      amount_minor: Math.round(input.amount * 100),
      source_fee_minor: Math.round(input.fee * 100),
      description: input.description,
      transfer_date: input.date,
      created_at: nowIso(),
      deleted_at: null
    },
    { onConflict: "id,user_id" }
  );
  if (error) throw new Error(`Failed to create transfer: ${error.message}`);
}

/** Which of these Mobile Money IDs are already in the user's records. */
export async function findSavedIds(uid: string, ids: string[]): Promise<Set<string>> {
  const results = await Promise.all(
    ["transactions", "transfers"].map((table) =>
      supabase.from(table).select("id").eq("user_id", uid).in("id", ids).is("deleted_at", null)
    )
  );
  const failed = results.find((result) => result.error);
  if (failed) throw new Error(`Failed to look up saved payments: ${failed.error?.message}`);
  return new Set(results.flatMap((result) => (result.data ?? []).map((row) => row.id as string)));
}

/** The last withdrawal or deposit saved from a Mobile Money SMS. */
export async function getLastMomoTransfer(
  uid: string
): Promise<{ id: string; amount: number; createdAt: string } | null> {
  const { data, error } = await supabase
    .from("transfers")
    .select("id, amount_minor, created_at")
    .eq("user_id", uid)
    .like("id", "momo-%")
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  return { id: data.id, amount: Number(data.amount_minor) / 100, createdAt: data.created_at };
}

export async function softDeleteTransfer(uid: string, id: string): Promise<void> {
  const { error } = await supabase
    .from("transfers")
    .update({ deleted_at: nowIso() })
    .eq("id", id)
    .eq("user_id", uid);
  if (error) throw new Error(`Failed to delete transfer: ${error.message}`);
}

export async function getLastTransaction(uid: string): Promise<TransactionDoc | null> {
  const { data, error } = await supabase
    .from("transactions")
    .select("*")
    .eq("user_id", uid)
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error || !data) return null;

  return {
    id: data.id,
    userId: data.user_id,
    accountId: data.account_id,
    categoryId: data.category_id,
    type: data.type,
    amount: Number(data.amount_minor) / 100,
    description: data.description,
    affectsAccountBalance: data.affects_account_balance,
    transactionDate: data.transaction_date,
    createdAt: data.created_at,
    updatedAt: data.updated_at,
    deletedAt: data.deleted_at
  };
}

export async function getRecentTransactions(uid: string, count: number): Promise<TransactionDoc[]> {
  const { data, error } = await supabase
    .from("transactions")
    .select("*")
    .eq("user_id", uid)
    .is("deleted_at", null)
    .order("transaction_date", { ascending: false })
    .limit(count);

  if (error || !data) return [];

  return data.map((t) => ({
    id: t.id,
    userId: t.user_id,
    accountId: t.account_id,
    categoryId: t.category_id,
    type: t.type,
    amount: Number(t.amount_minor) / 100,
    description: t.description,
    affectsAccountBalance: t.affects_account_balance,
    transactionDate: t.transaction_date,
    createdAt: t.created_at,
    updatedAt: t.updated_at,
    deletedAt: t.deleted_at
  }));
}

export async function softDeleteTransaction(uid: string, id: string): Promise<void> {
  const timestamp = nowIso();
  const { error } = await supabase
    .from("transactions")
    .update({ deleted_at: timestamp, updated_at: timestamp })
    .eq("id", id)
    .eq("user_id", uid);

  if (error) {
    throw new Error(`Failed to delete transaction: ${error.message}`);
  }
}

/** Returns false when the entry no longer exists (for example after an undo). */
export async function updateTransaction(
  uid: string,
  id: string,
  patch: Partial<
    Pick<TransactionDoc, "type" | "amount" | "accountId" | "categoryId" | "description" | "transactionDate">
  >
): Promise<boolean> {
  const updatePayload: Record<string, unknown> = { updated_at: nowIso() };
  if (patch.amount !== undefined) updatePayload.amount_minor = Math.round(patch.amount * 100);
  if (patch.categoryId !== undefined) updatePayload.category_id = patch.categoryId;
  if (patch.description !== undefined) updatePayload.description = patch.description;

  if (patch.type !== undefined) updatePayload.type = patch.type;
  if (patch.accountId !== undefined) updatePayload.account_id = patch.accountId;
  if (patch.transactionDate !== undefined) updatePayload.transaction_date = patch.transactionDate;

  const { data, error } = await supabase
    .from("transactions")
    .update(updatePayload)
    .eq("id", id)
    .eq("user_id", uid)
    .is("deleted_at", null)
    .select("id");

  if (error) {
    throw new Error(`Failed to update transaction: ${error.message}`);
  }
  return (data ?? []).length > 0;
}

export async function computeBalance(uid: string): Promise<number> {
  const [accountsRes, txRes, transfersRes] = await Promise.all([
    supabase
      .from("accounts")
      .select("opening_balance_minor")
      .eq("user_id", uid)
      .is("deleted_at", null),
    supabase
      .from("transactions")
      .select("type, amount_minor, affects_account_balance")
      .eq("user_id", uid)
      .is("deleted_at", null),
    supabase
      .from("transfers")
      .select("source_fee_minor, destination_fee_minor")
      .eq("user_id", uid)
      .is("deleted_at", null)
  ]);

  const openingMinor = (accountsRes.data ?? []).reduce(
    (sum, acc) => sum + BigInt(acc.opening_balance_minor || 0),
    0n
  );

  const txMovementMinor = (txRes.data ?? []).reduce((sum, tx) => {
    if (tx.affects_account_balance === false) return sum;
    const amt = BigInt(tx.amount_minor || 0);
    return tx.type === "income" ? sum + amt : sum - amt;
  }, 0n);

  const feesMinor = (transfersRes.data ?? []).reduce(
    (sum, t) => sum + BigInt(t.source_fee_minor || 0) + BigInt(t.destination_fee_minor || 0),
    0n
  );

  const totalMinor = openingMinor + txMovementMinor - feesMinor;
  return Number(totalMinor) / 100;
}

export interface SpendingQuery {
  categoryId: string | null;
  period: Period;
  type?: TransactionType;
}

export async function computeSpending(uid: string, query: SpendingQuery): Promise<number> {
  const { start, end } = periodBounds(query.period);
  let q = supabase
    .from("transactions")
    .select("amount_minor")
    .eq("user_id", uid)
    .eq("type", query.type ?? "expense")
    .is("deleted_at", null)
    .gte("transaction_date", start.toISOString())
    .lte("transaction_date", end.toISOString());

  if (query.categoryId) {
    q = q.eq("category_id", query.categoryId);
  }

  const { data, error } = await q;
  if (error || !data) return 0;

  const sumMinor = data.reduce((acc, row) => acc + BigInt(row.amount_minor || 0), 0n);
  return Number(sumMinor) / 100;
}

export interface PeriodSummary {
  income: number;
  expense: number;
  net: number;
  balance: number;
}

export async function computeSummary(uid: string, period: Period): Promise<PeriodSummary> {
  const { start, end } = periodBounds(period);
  const [txRes, balance] = await Promise.all([
    supabase
      .from("transactions")
      .select("type, amount_minor")
      .eq("user_id", uid)
      .is("deleted_at", null)
      .gte("transaction_date", start.toISOString())
      .lte("transaction_date", end.toISOString()),
    computeBalance(uid)
  ]);

  let incomeMinor = 0n;
  let expenseMinor = 0n;

  for (const row of txRes.data ?? []) {
    const amt = BigInt(row.amount_minor || 0);
    if (row.type === "income") incomeMinor += amt;
    else if (row.type === "expense") expenseMinor += amt;
  }

  const income = Number(incomeMinor) / 100;
  const expense = Number(expenseMinor) / 100;
  return { income, expense, net: income - expense, balance };
}

export async function categoryNameFor(uid: string, categoryId: string | null): Promise<string> {
  if (!categoryId) return "Uncategorized";
  const categories = await getCategories(uid);
  const match = categories.find((category) => category.id === categoryId);
  if (match) return match.name;
  return categorySeedName(categoryId) ?? "Uncategorized";
}

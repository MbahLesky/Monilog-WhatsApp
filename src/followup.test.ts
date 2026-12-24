import { Buffer } from "node:buffer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetPendingStore } from "./confirmation.ts";
import { matchSimpleChange } from "./followup.ts";
import { parseFollowUp, parseReceiptPhoto, parseTextTransactions, parseVoiceNote, sanitizeFollowUp } from "./gemini.ts";
import { handleMessage } from "./handler.ts";
import { createTransaction, findAccount, updateTransaction } from "./ledger.ts";
import type { AccountDoc } from "./types.ts";

vi.mock("./identity.ts", () => ({
  toE164: (phone: string) => phone,
  resolveUid: vi.fn(async () => "mock-user-1"),
  linkPhoneNumberWithCode: vi.fn()
}));

const accounts = [
  { id: "acc-cash", name: "Cash", type: "cash", isDefault: true },
  { id: "acc-momo", name: "MTN MoMo", type: "mobile_money", isDefault: false },
  { id: "acc-sav", name: "Savings Account", type: "savings", isDefault: false }
] as AccountDoc[];

vi.mock("./ledger.ts", async (importOriginal) => {
  const { findAccount } = await importOriginal<typeof import("./ledger.ts")>();
  let next = 0;
  return {
    findAccount,
    getCurrency: vi.fn(async () => "XAF"),
    getAccounts: vi.fn(async () => accounts),
    getCategories: vi.fn(async () => []),
    resolveAccount: vi.fn(async (_uid: string, hint: string | null) => {
      const found = hint ? findAccount(accounts, hint) : null;
      return { id: (found ?? accounts[0]!).id, name: (found ?? accounts[0]!).name, matched: !hint || !!found };
    }),
    resolveCategoryId: vi.fn(async (_uid: string, input: { categoryId: string | null }) => input.categoryId),
    findCategoryId: vi.fn(async (_uid: string, word: string) => (word === "Transport" ? "cat-exp-transport" : null)),
    categoryNameFor: vi.fn(async (_uid: string, id: string) => (id === "cat-exp-transport" ? "Transport" : "Food")),
    createTransaction: vi.fn(async () => ({ id: `tx-${++next}` })),
    updateTransaction: vi.fn(async () => true),
    computeBalance: vi.fn(async () => 98000)
  };
});

vi.mock("./gemini.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gemini.ts")>()),
  parseTextTransactions: vi.fn(),
  parseReceiptPhoto: vi.fn(),
  parseVoiceNote: vi.fn(),
  parseFollowUp: vi.fn()
}));

const from = "+237699999999";
const say = (text: string) => handleMessage({ from, text });
const entry = (amount: number, extra = {}) => ({
  type: "expense" as const,
  amount,
  categoryId: "cat-exp-food",
  categoryWord: "food",
  note: "",
  date: null,
  ...extra
});
const change = (...changes: object[]) =>
  vi.mocked(parseFollowUp).mockResolvedValueOnce({ intent: "change", changes: changes as never, transactions: [] });
const sendReceipt = () => {
  vi.mocked(parseReceiptPhoto).mockResolvedValue({
    transactions: [entry(12500, { note: "Carrefour" })],
    currency: "XAF"
  });
  return handleMessage({ from, photo: { mimeType: "image/jpeg", caption: "", load: async () => Buffer.from("x") } });
};

beforeEach(() => {
  resetPendingStore();
  vi.clearAllMocks();
  vi.mocked(parseFollowUp).mockReset().mockResolvedValue(null);
  vi.mocked(parseTextTransactions).mockReset().mockResolvedValue([]);
});

describe("changing an entry before saving it", () => {
  it("moves a receipt to the savings account, and only then saves it there", async () => {
    const asked = await sendReceipt();
    expect(asked.text).toContain("Account: *Cash*");

    change({ entry: null, account: "Savings Account" });
    const again = await say("add it to my savings account instead");
    expect(again.text).toContain("Account: *Savings Account*");
    expect(again.text).toContain("-12,500 FCFA");
    expect(again.buttons).toHaveLength(2);
    expect(createTransaction).not.toHaveBeenCalled();

    await say("yes");
    expect(createTransaction).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createTransaction).mock.calls[0]![1]).toMatchObject({ accountId: "acc-sav", amount: 12500 });
  });

  it("changes the date and description together", async () => {
    await sendReceipt();
    change({ entry: null, date: "2026-12-01", note: "Party food" });
    await say("it was on 1 December, for the party");
    await say("yes");
    expect(vi.mocked(createTransaction).mock.calls[0]![1]).toMatchObject({
      transactionDate: "2026-12-01T12:00:00.000Z",
      description: "Party food"
    });
  });

  it("works without Gemini for simple corrections", async () => {
    await sendReceipt();
    expect((await say("use my savings account")).text).toContain("Account: *Savings Account*");
    expect((await say("edit amount 6000")).text).toContain("-6,000 FCFA");
    expect(updateTransaction).not.toHaveBeenCalled();
  });

  it("lists the accounts when the one named doesn't exist", async () => {
    await sendReceipt();
    change({ entry: null, account: "Ecobank" });
    const reply = await say("use Ecobank");
    expect(reply.text).toContain('couldn\'t find an account called "Ecobank"');
    expect(reply.text).toContain("*MTN MoMo*");
    expect(reply.buttons).toHaveLength(2);
  });

  it("changes one entry of several, and adds another without dropping them", async () => {
    vi.mocked(parseTextTransactions).mockResolvedValueOnce([entry(500), entry(2000)]);
    await say("500 for food and 2000 for food");
    change({ entry: 2, account: "MTN MoMo", category: "Transport" });
    expect((await say("the second is transport from momo")).text).toContain("2. 🔴 -2,000 FCFA · Transport · 👛 MTN MoMo");

    vi.mocked(parseFollowUp).mockResolvedValueOnce({ intent: "add", changes: [], transactions: [entry(300)] });
    expect((await say("also 300 for food")).text).toContain("Confirm 3 Transactions");

    change({ entry: null, amount: 900 });
    const unclear = await say("the amount is 900");
    expect(unclear.text).toContain("Which entry");
    expect(unclear.text).toContain("-500 FCFA");
  });

  it("deactivates the buttons of the version before the change", async () => {
    const now = vi.spyOn(Date, "now");
    const base = Date.now();
    now.mockReturnValue(base);
    const { buttons } = await sendReceipt();
    now.mockReturnValue(base + 5000);
    change({ entry: null, account: "Savings Account" });
    await say("use savings");
    expect((await handleMessage({ from, buttonId: buttons![0]!.id })).text).toContain("no longer active");
    now.mockRestore();
    expect(createTransaction).not.toHaveBeenCalled();
  });

  it("understands a spoken change", async () => {
    await sendReceipt();
    vi.mocked(parseVoiceNote).mockResolvedValue({ transcript: "Use my savings account", command: null, transactions: [] });
    change({ entry: null, account: "Savings Account" });
    const reply = await handleMessage({ from, voice: { mimeType: "audio/ogg", load: async () => Buffer.from("x") } });
    expect(reply.text).toContain('I heard: "Use my savings account"');
    expect(reply.text).toContain("Account: *Savings Account*");
  });

  it("uses an account named in the first message", async () => {
    vi.mocked(parseTextTransactions).mockResolvedValueOnce([entry(500, { account: "savings" })]);
    expect((await say("500 food from my savings")).text).toContain("Account: *Savings Account*");
  });
});

describe("changing an entry after saving it", () => {
  const saveReceipt = async () => {
    await sendReceipt();
    await say("yes");
  };

  it("updates only what changed on the saved entry, without a second entry", async () => {
    await saveReceipt();
    change({ entry: null, account: "Savings Account" });
    const reply = await say("put it in my savings account");
    expect(updateTransaction).toHaveBeenCalledTimes(1);
    expect(vi.mocked(updateTransaction).mock.calls[0]!.slice(1)).toEqual([expect.any(String), { accountId: "acc-sav" }]);
    expect(createTransaction).toHaveBeenCalledTimes(1);
    expect(reply.text).toContain("Account: Cash → *Savings Account*");
    expect(reply.buttons).toBeUndefined();
  });

  it("does not save again on a second yes, and asks before saving something new", async () => {
    await saveReceipt();
    await say("yes");
    vi.mocked(parseFollowUp).mockResolvedValueOnce({ intent: "new", changes: [], transactions: [entry(2000)] });
    const reply = await say("I spent 2000 on food");
    expect(reply.text).toContain("Confirm Transaction");
    expect(reply.text).not.toContain("Replaced");
    expect(createTransaction).toHaveBeenCalledTimes(1);
    expect(updateTransaction).not.toHaveBeenCalled();
  });

  it("says so when the entry was removed meanwhile", async () => {
    await saveReceipt();
    vi.mocked(updateTransaction).mockResolvedValueOnce(false);
    change({ entry: null, account: "Savings Account" });
    expect((await say("use savings")).text).toContain("no longer in your records");
  });

  it("forgets the entry after an hour", async () => {
    await saveReceipt();
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61 * 60 * 1000);
    await say("use savings");
    now.mockRestore();
    expect(parseFollowUp).not.toHaveBeenCalled();
  });
});

describe("matching", () => {
  it("finds accounts by name, partial name or type", () => {
    const id = (hint: string) => findAccount(accounts, hint)?.id;
    expect(id("my savings account")).toBe("acc-sav");
    expect(id("épargne")).toBe("acc-sav");
    expect(id("momo")).toBe("acc-momo");
    expect(id("CASH")).toBe("acc-cash");
    expect(id("Ecobank")).toBeUndefined();
  });

  it("reads simple corrections but not new entries", () => {
    const now = new Date("2026-12-24T10:00:00Z");
    expect(matchSimpleChange("it was yesterday", accounts, now)).toEqual({ entry: null, date: "2026-12-23" });
    expect(matchSimpleChange("add description: lunch with Paul", accounts, now)).toEqual({ entry: null, note: "lunch with Paul" });
    expect(matchSimpleChange("change amount to 6000", accounts, now)).toEqual({ entry: null, amount: 6000 });
    expect(matchSimpleChange("2000 taxi from savings", accounts, now)).toBeNull();
    expect(matchSimpleChange("blue elephants", accounts, now)).toBeNull();
  });

  it("drops invalid Gemini changes", () => {
    const now = new Date("2026-12-24T10:00:00Z");
    const read = (item: object) => sanitizeFollowUp({ intent: "change", changes: [item] }, 2, now);
    expect(read({ entry: 5, account: "Cash" })?.intent).toBe("other");
    expect(read({ entry: 1, date: "2027-01-01" })?.intent).toBe("other");
    expect(read({ entry: 1, amount: -4 })?.intent).toBe("other");
    expect(read({ account: "Cash" })?.changes).toEqual([{ entry: null, account: "Cash" }]);
    expect(sanitizeFollowUp(undefined, 1)).toBeNull();
  });
});

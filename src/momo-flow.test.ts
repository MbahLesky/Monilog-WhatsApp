import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getPendingConfirmation, resetPendingStore } from "./confirmation.ts";
import { parseFollowUp, parseTextTransactions } from "./gemini.ts";
import { handleMessage } from "./handler.ts";
import {
  createTransaction,
  createTransfer,
  findSavedIds,
  getAccounts,
  getLastMomoTransfer,
  getLastTransaction,
  softDeleteTransaction,
  softDeleteTransfer
} from "./ledger.ts";
import { findMomoAccount } from "./momo-staging.ts";
import type { AccountDoc } from "./types.ts";

vi.mock("./identity.ts", () => ({
  toE164: (phone: string) => phone,
  resolveUid: vi.fn(async () => "mock-user-1"),
  linkPhoneNumberWithCode: vi.fn()
}));

const cash = { id: "acc-cash", name: "Cash", type: "cash", isDefault: true } as AccountDoc;
const momo = { id: "acc-momo", name: "Mobile Money", type: "mobile_money", isDefault: false } as AccountDoc;
const names: Record<string, string> = { "cat-exp-bills": "Bills", "cat-exp-airtime": "Airtime", "cat-exp-food": "Food" };

vi.mock("./ledger.ts", async (importOriginal) => {
  const { findAccount } = await importOriginal<typeof import("./ledger.ts")>();
  return {
    findAccount,
    getCurrency: vi.fn(async () => "XAF"),
    getAccounts: vi.fn(),
    getCategories: vi.fn(async () => []),
    resolveAccount: vi.fn(async () => ({ id: "acc-cash", name: "Cash", matched: true })),
    resolveCategoryId: vi.fn(async (_uid: string, input: { categoryId: string | null }) => input.categoryId),
    findCategoryId: vi.fn(async () => "cat-exp-food"),
    categoryNameFor: vi.fn(async (_uid: string, id: string) => names[id]),
    createTransaction: vi.fn(async (_uid: string, input: { id?: string }) => ({ id: input.id })),
    createTransfer: vi.fn(),
    findSavedIds: vi.fn(),
    getLastTransaction: vi.fn(),
    getLastMomoTransfer: vi.fn(),
    softDeleteTransaction: vi.fn(),
    softDeleteTransfer: vi.fn(),
    updateTransaction: vi.fn(async () => true),
    computeBalance: vi.fn(async () => 98000)
  };
});

vi.mock("./gemini.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gemini.ts")>()),
  parseTextTransactions: vi.fn(),
  parseFollowUp: vi.fn()
}));

const fixtures: { name: string; text: string }[] = JSON.parse(
  readFileSync(new URL("../test/fixtures/momo_messages.json", import.meta.url), "utf8")
);
const sms = (name: string) => fixtures.find((fixture) => fixture.name === name)!.text;
const say = (text: string) => handleMessage({ from: "+237699999999", text });
const tap = (buttonId: string) => handleMessage({ from: "+237699999999", buttonId });

beforeEach(() => {
  resetPendingStore();
  vi.clearAllMocks();
  vi.mocked(getAccounts).mockResolvedValue([cash, momo]);
  vi.mocked(findSavedIds).mockResolvedValue(new Set());
});

describe("Mobile Money SMS on WhatsApp", () => {
  it("asks first, then saves the payment and its fee apart, without Gemini", async () => {
    const reply = await say(sms("MTN transfer sent, English"));
    expect(reply.text).toContain("-5,100 FCFA · Expense (Irene Mbu Test)");
    expect(reply.text).toContain("-64 FCFA · Bills (MTN MoMo fee)");
    expect(reply.text).toContain("Account: *Mobile Money*");
    expect(reply.text).not.toContain("237670000001");
    expect(createTransaction).not.toHaveBeenCalled();

    expect((await say("yes")).text).toContain("2 Transactions Saved");
    expect(vi.mocked(createTransaction).mock.calls.map(([, input]) => input)).toMatchObject([
      { id: "momo-mtn-14560000001-fee", amount: 64, type: "expense", accountId: "acc-momo" },
      { id: "momo-mtn-14560000001", amount: 5100, type: "expense", transactionDate: "2026-11-03T14:45:04.000Z" }
    ]);
    expect(parseTextTransactions).not.toHaveBeenCalled();
    expect(parseFollowUp).not.toHaveBeenCalled();
  });

  it("does not add a payment that is already saved", async () => {
    vi.mocked(findSavedIds).mockResolvedValue(new Set(["momo-mtn-14560000001"]));
    const reply = await say(sms("MTN transfer sent, English"));
    expect(reply.text).toContain("already saved");
    expect(reply.buttons).toBeUndefined();
    expect(await getPendingConfirmation("mock-user-1")).toBeNull();
  });

  it("keeps SMS forwarded one after the other together, once each", async () => {
    await say(sms("MTN airtime"));
    await say(sms("Orange merchant payment"));
    expect((await say(sms("MTN airtime"))).text).toContain("already waiting");
    const pending = await getPendingConfirmation("mock-user-1");
    expect(pending?.transactions.map((tx) => tx.momoId)).toEqual([
      "momo-mtn-16230000007",
      "momo-orange-MP261218.1859.C89813"
    ]);
  });

  it("replaces an ordinary entry that was waiting", async () => {
    vi.mocked(parseTextTransactions).mockResolvedValueOnce([
      { type: "expense", amount: 500, categoryId: null, categoryWord: null, note: "taxi", date: null, account: null } as never
    ]);
    await say("I spent 500 on taxi");
    expect((await say(sms("MTN airtime"))).text).toContain("Replaced previous");
    expect((await getPendingConfirmation("mock-user-1"))?.transactions).toHaveLength(1);
  });

  it("records a withdrawal as a move to cash with its fee", async () => {
    const reply = await say(sms("MTN cash withdrawal, French"));
    expect(reply.text).toContain("25,000 FCFA · *Mobile Money* to *Cash*");
    expect(reply.text).toContain("-500 FCFA · Fee");
    await tap(reply.buttons![0]!.id);
    expect(createTransaction).not.toHaveBeenCalled();
    expect(vi.mocked(createTransfer).mock.calls[0]![1]).toMatchObject({
      id: "momo-mtn-8960000009",
      amount: 25000,
      fee: 500,
      fromAccountId: "acc-momo",
      toAccountId: "acc-cash"
    });
  });

  it("counts only the withdrawal fee when there is no Mobile Money account", async () => {
    vi.mocked(getAccounts).mockResolvedValue([cash]);
    const reply = await say(sms("MTN cash withdrawal, French"));
    expect(reply.text).toContain("I only count the fee");
    await say("yes");
    expect(createTransfer).not.toHaveBeenCalled();
    expect(vi.mocked(createTransaction).mock.calls.map(([, input]) => input.amount)).toEqual([500]);
  });

  it("says so when the SMS does not show the withdrawal fee", async () => {
    const reply = await say(sms("MTN cash withdrawal, no fee shown"));
    expect(reply.text).toContain("6,000 FCFA · *Mobile Money* to *Cash*");
    expect(reply.text).toContain("does not say what the withdrawal cost");
  });

  it("moves money to and from a MoMo card account", async () => {
    const card = { id: "acc-card", name: "MoMo Virtual Card", type: "other", isDefault: false } as AccountDoc;
    vi.mocked(getAccounts).mockResolvedValue([cash, card, momo]);
    await say(sms("MTN virtual card top up after an advert"));
    await say(sms("MTN virtual card money back"));
    await say("yes");
    expect(createTransaction).not.toHaveBeenCalled();
    expect(vi.mocked(createTransfer).mock.calls.map(([, input]) => [input.fromAccountId, input.toAccountId])).toEqual([
      ["acc-momo", "acc-card"],
      ["acc-card", "acc-momo"]
    ]);
  });

  it("explains MoMo card payments when there is no card account", async () => {
    const reply = await say(sms("MTN virtual card top up after an advert"));
    expect(reply.text).toContain('called "Virtual Card"');
    expect(reply.text).toContain("-4,200 FCFA");
  });

  it("lets a deposit be money someone else sent", async () => {
    const reply = await say(sms("Orange cash deposit"));
    expect(reply.buttons).toHaveLength(3);
    expect(reply.buttons!.every((button) => [...button.title].length <= 20)).toBe(true);
    await tap(reply.buttons![1]!.id);
    expect(createTransfer).not.toHaveBeenCalled();
    expect(createTransaction).toHaveBeenCalledWith(
      "mock-user-1",
      expect.objectContaining({ type: "income", amount: 115000, accountId: "acc-momo" })
    );
  });

  it("changes the payment, not the fee, and keeps names from Gemini", async () => {
    await say(sms("MTN transfer sent, English"));
    vi.mocked(parseFollowUp).mockResolvedValueOnce({
      intent: "change",
      changes: [{ entry: null, category: "Food", amount: 5000 }],
      transactions: []
    });
    await say("it was 5000 for food");
    const pending = await getPendingConfirmation("mock-user-1");
    expect(pending?.transactions.map((tx) => [tx.amount, tx.categoryName])).toEqual([
      [5000, "Food"],
      [64, "Bills"]
    ]);
    expect(JSON.stringify(vi.mocked(parseFollowUp).mock.calls)).not.toContain("Irene");
  });

  it("keeps a waiting withdrawal when another entry is corrected", async () => {
    await say(sms("MTN cash withdrawal, French"));
    await say(sms("MTN airtime"));
    vi.mocked(parseFollowUp).mockResolvedValueOnce({
      intent: "change",
      changes: [{ entry: 1, category: "Food" }],
      transactions: []
    });
    expect((await say("the airtime was for food")).text).toContain("*Mobile Money* to *Cash*");
    expect((await getPendingConfirmation("mock-user-1"))?.transfers).toHaveLength(1);
  });

  it.each([
    ["Login code", "never share"],
    ["Failed payment", "did not go through"],
    ["Unknown wording", "can't read this kind"],
    ["Airtime received is not money", "only a notice"],
    ["MTN short notice before the full SMS", "only a notice"]
  ])("%s: explains and keeps it from Gemini", async (name, words) => {
    expect((await say(sms(name))).text).toContain(words);
    expect(parseTextTransactions).not.toHaveBeenCalled();
    expect(createTransaction).not.toHaveBeenCalled();
  });

  it("undoes a payment with its fee, or the last withdrawal", async () => {
    const last = { id: "momo-mtn-1", type: "expense", amount: 10, categoryId: "cat-exp-food", createdAt: "2026-12-01T10:00:00Z" };
    vi.mocked(getLastTransaction).mockResolvedValue(last as never);
    vi.mocked(getLastMomoTransfer).mockResolvedValue(null);
    await say("undo");
    expect(vi.mocked(softDeleteTransaction).mock.calls.map(([, id]) => id)).toEqual(["momo-mtn-1", "momo-mtn-1-fee"]);

    vi.mocked(getLastMomoTransfer).mockResolvedValue({ id: "momo-mtn-2", amount: 2000, createdAt: "2026-12-02T10:00:00Z" });
    expect((await say("undo")).text).toContain("2,000 FCFA between your accounts");
    expect(softDeleteTransfer).toHaveBeenCalledWith("mock-user-1", "momo-mtn-2");
  });
});

it("never puts an MTN payment in the Orange Money account", () => {
  const orange = { ...momo, id: "acc-om", name: "Orange Money" };
  expect(findMomoAccount([cash, orange], "mtn")).toBeNull();
  expect(findMomoAccount([cash, orange, momo], "mtn")?.id).toBe("acc-momo");
  expect(findMomoAccount([cash, momo, orange], "orange")?.id).toBe("acc-om");
});

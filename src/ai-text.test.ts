import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetPendingStore } from "./confirmation.ts";
import { sanitizeTextTransactions } from "./gemini.ts";
import { handleMessage } from "./handler.ts";

const saved: any[] = [];

vi.mock("./identity.ts", () => ({
  toE164: (phone: string) => phone,
  resolveUid: vi.fn(async () => "mock-user-1"),
  linkPhoneNumberWithCode: vi.fn()
}));

vi.mock("./ledger.ts", () => ({
  getCurrency: vi.fn(async () => "XAF"),
  resolveAccount: vi.fn(async () => ({ id: "acc-cash", name: "Cash", matched: true })),
  getAccounts: vi.fn(async () => []),
  getCategories: vi.fn(async () => []),
  findAccount: vi.fn(() => null),
  resolveCategoryId: vi.fn(async (_uid: string, input: { categoryId: string | null }) => input.categoryId),
  categoryNameFor: vi.fn(async (_uid: string, id: string | null) =>
    id === "cat-exp-transport" ? "Transport" : id === "cat-inc-business" ? "Business" : "Other"
  ),
  createTransaction: vi.fn(async (_uid: string, input: unknown) => {
    saved.push(input);
    return input;
  }),
  computeBalance: vi.fn(async () => 104500)
}));

// Stand-in for Gemini: the real call is network-bound; here we check what the
// bot does with Gemini's answer.
vi.mock("./gemini.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./gemini.ts")>();
  return {
    ...actual,
    parseTextTransactions: vi.fn(async (text: string) => {
      if (/transport/i.test(text)) {
        return [
          { type: "expense", amount: 500, categoryId: "cat-exp-transport", categoryWord: "transport", note: "", date: null },
          { type: "income", amount: 5000, categoryId: "cat-inc-business", categoryWord: "business", note: "", date: null }
        ];
      }
      return [];
    })
  };
});

describe("Gemini free-form messages", () => {
  beforeEach(() => {
    resetPendingStore();
    saved.length = 0;
  });

  it("splits a natural sentence into entries and waits for YES before saving", async () => {
    const from = "+237699999999";
    const { text: prompt } = await handleMessage({
      from,
      text: "500 francs for transport, received 5,000 for business"
    });

    expect(saved).toHaveLength(0);
    expect(prompt).toContain("Confirm 2 Transactions");
    expect(prompt).toContain("-500 FCFA · Transport");
    expect(prompt).toContain("+5,000 FCFA · Business");

    const { text: done } = await handleMessage({ from, text: "yes" });
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({ type: "expense", amount: 500, categoryId: "cat-exp-transport" });
    expect(saved[1]).toMatchObject({ type: "income", amount: 5000, categoryId: "cat-inc-business" });
    expect(done).toContain("2 Transactions Saved");
  });

  it("still answers plain commands without Gemini", async () => {
    const { text: reply } = await handleMessage({ from: "+237699999999", text: "balance" });
    expect(reply).toContain("104,500");
  });
});

describe("sanitizeTextTransactions", () => {
  it("drops malformed entries and unknown category ids", () => {
    const out = sanitizeTextTransactions({
      transactions: [
        { type: "expense", amount: "1500", categoryId: "made-up", note: "taxi", date: "yesterday" },
        { type: "refund", amount: 100 },
        { type: "income", amount: -5 },
        { type: "income", amount: 2000, categoryId: "cat-inc-gift", categoryWord: "gift", date: "2026-12-17" }
      ]
    });
    expect(out).toEqual([
      { type: "expense", amount: 1500, categoryId: null, categoryWord: null, note: "taxi", date: null },
      { type: "income", amount: 2000, categoryId: "cat-inc-gift", categoryWord: "gift", note: "", date: "2026-12-17" }
    ]);
  });

  it("returns nothing for a non-object answer", () => {
    expect(sanitizeTextTransactions("hello")).toEqual([]);
  });
});

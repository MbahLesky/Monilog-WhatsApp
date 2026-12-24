import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetPendingStore } from "./confirmation.ts";
import { handleMessage } from "./handler.ts";

vi.mock("./identity.ts", () => ({
  toE164: (phone: string) => phone,
  resolveUid: vi.fn(async (phone: string) => {
    if (phone === "+237699999999") return "mock-user-1";
    return null;
  }),
  linkPhoneNumberWithCode: vi.fn(async () => ({ success: true, message: "Linked!" }))
}));

const mockTransactions: any[] = [];
let mockBalance = 100000;

vi.mock("./ledger.ts", () => ({
  getCurrency: vi.fn(async () => "XAF"),
  resolveAccount: vi.fn(async () => ({ id: "acc-cash", name: "Cash", matched: true })),
  getAccounts: vi.fn(async () => []),
  getCategories: vi.fn(async () => []),
  findAccount: vi.fn(() => null),
  resolveCategoryId: vi.fn(async (_uid, input) => {
    if (input.categoryToken === "food" || input.categoryId === "cat-exp-food") return "cat-food";
    if (input.categoryToken === "taxi" || input.categoryId === "cat-exp-transport") return "cat-taxi";
    if (input.categoryToken === "salary" || input.categoryId === "cat-inc-salary") return "cat-salary";
    return null;
  }),
  categoryNameFor: vi.fn(async (_uid, categoryId) => {
    if (categoryId === "cat-food") return "Food & Dining";
    if (categoryId === "cat-taxi") return "Transportation";
    if (categoryId === "cat-salary") return "Salary";
    return "Uncategorized";
  }),
  createTransaction: vi.fn(async (_uid, input) => {
    mockTransactions.push(input);
    if (input.type === "income") mockBalance += input.amount;
    else mockBalance -= input.amount;
    return { id: "tx-new", ...input };
  }),
  computeBalance: vi.fn(async () => mockBalance),
  computeSpending: vi.fn(async () => 5000),
  computeSummary: vi.fn(async () => ({
    income: 50000,
    expense: 7000,
    net: 43000,
    balance: mockBalance
  })),
  getLastTransaction: vi.fn(async () => null)
}));

describe("WhatsApp Handler Multi-Line & Confirmation Workflow", () => {
  beforeEach(() => {
    resetPendingStore();
    mockTransactions.length = 0;
    mockBalance = 100000;
  });

  it("stages a multi-line message and asks for confirmation with calculated additions", async () => {
    const inbound = {
      from: "+237699999999",
      text: "-5000 food lunch\n-2000 taxi\n+50000 salary"
    };

    const { text: reply } = await handleMessage(inbound);

    // Should NOT have created transactions in DB yet
    expect(mockTransactions).toHaveLength(0);

    // Should ask for confirmation and show itemized breakdown + additions
    expect(reply).toContain("📋 *Confirm 3 Transactions*");
    expect(reply).toContain("1. 🔴 -5,000 FCFA · Food & Dining (lunch)");
    expect(reply).toContain("2. 🔴 -2,000 FCFA · Transportation");
    expect(reply).toContain("3. 🟢 +50,000 FCFA · Salary");
    expect(reply).toContain("➕ *Total Income:* +50,000 FCFA");
    expect(reply).toContain("➖ *Total Expenses:* -7,000 FCFA");
    expect(reply).toContain("📊 *Net Total:* +43,000 FCFA");
    expect(reply).toContain("Reply *YES* (or *1*) to save.");
  });

  it("saves all transactions and displays new balance when user confirms with YES or 1", async () => {
    const sender = "+237699999999";

    // 1. Send transactions
    await handleMessage({
      from: sender,
      text: "-5000 food\n-2000 taxi"
    });
    expect(mockTransactions).toHaveLength(0);

    // 2. Reply 1 to confirm
    const { text: confirmReply } = await handleMessage({
      from: sender,
      text: "1"
    });

    // Transactions must now be written to the ledger
    expect(mockTransactions).toHaveLength(2);
    expect(mockTransactions[0].amount).toBe(5000);
    expect(mockTransactions[1].amount).toBe(2000);

    // Confirmation message returned
    expect(confirmReply).toContain("✅ *2 Transactions Saved!*");
    expect(confirmReply).toContain("🔴 -5,000 FCFA · Food & Dining");
    expect(confirmReply).toContain("🔴 -2,000 FCFA · Transportation");
    expect(confirmReply).toContain("💰 *Updated Balance:* 93,000 FCFA");
  });

  it("discards staged transactions when user replies NO or cancel", async () => {
    const sender = "+237699999999";

    // 1. Send transactions
    await handleMessage({
      from: sender,
      text: "-5000 food"
    });
    expect(mockTransactions).toHaveLength(0);

    // 2. Reply cancel
    const { text: cancelReply } = await handleMessage({
      from: sender,
      text: "cancel"
    });

    expect(mockTransactions).toHaveLength(0);
    expect(cancelReply).toContain("❌ *Transaction cancelled.* Nothing was saved.");
  });

  it("answers query commands during confirmation and reminds user of pending entries", async () => {
    const sender = "+237699999999";

    await handleMessage({
      from: sender,
      text: "-5000 food"
    });

    const { text: balanceReply } = await handleMessage({
      from: sender,
      text: "balance"
    });

    expect(balanceReply).toContain("💰 Your balance is 100,000 FCFA.");
    expect(balanceReply).toContain("📌 *Pending Confirmation:*");
    expect(balanceReply).toContain("Reply *YES* (or *1*) to save");
  });

  it("returns line-specific error when a multi-line message has an invalid line", async () => {
    const sender = "+237699999999";

    const { text: reply } = await handleMessage({
      from: sender,
      text: "-5000 food\njust walking outside\n-2000 taxi"
    });

    expect(mockTransactions).toHaveLength(0);
    expect(reply).toContain("⚠️ Could not parse all transaction lines:");
    expect(reply).toContain("Line 2");
    expect(reply).toContain("just walking outside");
  });

  it("treats WhatsApp command-menu text like /balance as the plain command", async () => {
    const { text: reply } = await handleMessage({ from: "+237699999999", text: "/balance" });
    expect(reply).toContain("Your balance is 100,000 FCFA.");
  });

  describe("Yes/No buttons", () => {
    const from = "+237699999999";
    const tap = (buttonId: string) => handleMessage({ from, text: "✅ Yes, save", buttonId });

    it("saves on a Yes tap, and a second tap saves nothing more", async () => {
      const { buttons } = await handleMessage({ from, text: "-5000 food" });
      expect(buttons).toHaveLength(2);

      expect((await tap(buttons![0]!.id)).text).toContain("Transaction Saved");
      expect(mockTransactions).toHaveLength(1);

      expect((await tap(buttons![0]!.id)).text).toContain("no longer active");
      expect(mockTransactions).toHaveLength(1);
    });

    it("discards on a No tap", async () => {
      const { buttons } = await handleMessage({ from, text: "-5000 food" });
      expect((await tap(buttons![1]!.id)).text).toContain("Transaction cancelled");
      expect(mockTransactions).toHaveLength(0);
    });

    it("ignores buttons of an entry that was replaced, keeping the new one pending", async () => {
      const now = vi.spyOn(Date, "now");
      const base = Date.parse("2026-12-23T10:00:00Z");
      now.mockReturnValue(base);
      const old = await handleMessage({ from, text: "-5000 food" });
      now.mockReturnValue(base + 5000);
      await handleMessage({ from, text: "-2000 taxi" });

      expect((await tap(old.buttons![0]!.id)).text).toContain("no longer active");
      expect(mockTransactions).toHaveLength(0);

      await handleMessage({ from, text: "yes" });
      expect(mockTransactions).toHaveLength(1);
      expect(mockTransactions[0].amount).toBe(2000);
      now.mockRestore();
    });

    it("offers the buttons again on the pending reminder, not on plain answers", async () => {
      expect((await handleMessage({ from, text: "balance" })).buttons).toBeUndefined();
      await handleMessage({ from, text: "-5000 food" });
      expect((await handleMessage({ from, text: "balance" })).buttons).toHaveLength(2);
    });
  });
});

describe("help message", () => {
  const from = "+237699999999";

  beforeEach(() => resetPendingStore());

  it("greets back, and asks to try again when it doesn't understand", async () => {
    expect((await handleMessage({ from, text: "Hi" })).text).toContain("I am *Moniilog*, your money assistant");
    expect((await handleMessage({ from, text: "blue elephants" })).text).toContain("didn't understand that. Could you try again?");
  });

  it("chats while an entry waits, without dropping or saving it", async () => {
    await handleMessage({ from, text: "-5000 food" });
    const reply = await handleMessage({ from, text: "thank you" });
    expect(reply.text).toContain("You're welcome");
    expect(reply.buttons).toHaveLength(2);
  });

  it("explains the bot in plain sentences, without sign-and-amount commands", async () => {
    const { text } = await handleMessage({ from: "+237699999999", text: "help" });
    expect(text).toContain("voice note");
    expect(text).toContain("I spent 2,000 on taxi and 5,000 on food");
    expect(text).not.toMatch(/[-+]\d/);
  });
});

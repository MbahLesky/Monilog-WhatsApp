import { Buffer } from "node:buffer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetPendingStore } from "./confirmation.ts";
import { parseReceiptPhoto, sanitizeReceipt } from "./gemini.ts";
import { handleMessage } from "./handler.ts";
import { resolveUid } from "./identity.ts";
import { createTransaction } from "./ledger.ts";
import { metaProvider } from "./providers/meta.ts";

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
  categoryNameFor: vi.fn(async () => "Food"),
  createTransaction: vi.fn(async () => ({ id: "tx-1" })),
  computeBalance: vi.fn(async () => 98000)
}));

vi.mock("./gemini.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gemini.ts")>()),
  parseTextTransactions: vi.fn(async () => null),
  parseReceiptPhoto: vi.fn()
}));

const from = "+237699999999";
const groceries = {
  type: "expense" as const,
  amount: 12500,
  categoryId: "cat-exp-food",
  categoryWord: "food",
  note: "Carrefour groceries",
  date: "2026-12-05"
};

function send(
  receipt: Awaited<ReturnType<typeof parseReceiptPhoto>>,
  { caption = "", image = Buffer.from("jpg") as Buffer | null } = {}
) {
  vi.mocked(parseReceiptPhoto).mockResolvedValue(receipt);
  const load = vi.fn(async () => image);
  return { load, reply: handleMessage({ from, photo: { mimeType: "image/jpeg", caption, load } }) };
}

beforeEach(() => {
  resetPendingStore();
  vi.mocked(createTransaction).mockClear();
  vi.mocked(parseReceiptPhoto).mockReset();
});

describe("receipt photos", () => {
  it("shows what was read and saves it, on the receipt's date, only after yes", async () => {
    const asked = await send({ transactions: [groceries], currency: "XAF" }).reply;
    expect(asked.text).toContain("-12,500 FCFA");
    expect(asked.text).toContain("Carrefour groceries");
    expect(asked.text).not.toContain("⚠️");
    expect(asked.buttons).toHaveLength(2);
    expect(createTransaction).not.toHaveBeenCalled();

    await handleMessage({ from, text: "yes" });
    expect(createTransaction).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createTransaction).mock.calls[0]![1]).toMatchObject({
      amount: 12500,
      transactionDate: "2026-12-05T12:00:00.000Z"
    });
  });

  it("says when a second photo replaces an entry still waiting", async () => {
    await send({ transactions: [groceries], currency: null }).reply;
    expect((await send({ transactions: [groceries], currency: null }).reply).text).toContain("Replaced previous");
  });

  it("warns when the receipt is in another currency", async () => {
    const reply = await send({ transactions: [groceries], currency: "USD" }).reply;
    expect(reply.text).toContain("in USD, but your account uses XAF");
  });

  it("uses the caption when the photo has no total", async () => {
    const reply = await send({ transactions: [], currency: null }, { caption: "-2000 taxi" }).reply;
    expect(reply.text).toContain("-2,000 FCFA");
  });

  it("explains when there is no total or the photo can't be opened", async () => {
    expect((await send({ transactions: [], currency: null }).reply).text).toContain("couldn't find a total");
    expect((await send(null).reply).text).toContain("couldn't open");
    expect((await send(null, { image: null }).reply).text).toContain("couldn't open");
  });

  it("doesn't download photos from unlinked numbers", async () => {
    vi.mocked(resolveUid).mockResolvedValueOnce(null);
    const { load, reply } = send(null);
    expect((await reply).text).toContain("not connected");
    expect(load).not.toHaveBeenCalled();
  });
});

describe("sanitizeReceipt", () => {
  const now = new Date("2026-12-23T10:00:00Z");
  const dateOf = (date: string) =>
    sanitizeReceipt({ transactions: [{ ...groceries, date }] }, now)?.transactions[0]?.date;

  it("keeps past dates and drops future or impossible ones", () => {
    expect(dateOf("2026-12-05")).toBe("2026-12-05");
    expect(dateOf("2027-01-01")).toBeNull();
    expect(dateOf("2026-13-45")).toBeNull();
  });

  it("rejects unusable answers", () => {
    expect(sanitizeReceipt(undefined)).toBeNull();
    expect(sanitizeReceipt({ transactions: [{ type: "expense", amount: 0 }], currency: "francs" })).toEqual({
      transactions: [],
      currency: null
    });
  });
});

describe("Meta photo messages", () => {
  const parse = (message: object) =>
    metaProvider.parseInbound({
      rawBody: "",
      body: { entry: [{ changes: [{ value: { messages: [{ from: "237699999999", ...message }] } }] }] }
    });

  it("reads photos, with captions, and photos sent as documents", () => {
    expect(parse({ type: "image", image: { id: "m1", mime_type: "image/jpeg", caption: " lunch " } })[0]).toMatchObject({
      photo: { mimeType: "image/jpeg", caption: "lunch" }
    });
    expect(parse({ type: "document", document: { id: "m2", mime_type: "image/png" } })[0]).toMatchObject({
      photo: { mimeType: "image/png", caption: "" }
    });
  });

  it("ignores other documents", () => {
    expect(parse({ type: "document", document: { id: "m3", mime_type: "application/pdf" } })).toEqual([]);
    expect(parse({ type: "document", document: { id: "m4" } })).toEqual([]);
  });
});

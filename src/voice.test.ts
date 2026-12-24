import { Buffer } from "node:buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "./config.ts";
import { resetPendingStore } from "./confirmation.ts";
import { parseVoiceNote, sanitizeVoiceNote } from "./gemini.ts";
import { handleMessage } from "./handler.ts";
import { resolveUid } from "./identity.ts";
import { createTransaction } from "./ledger.ts";
import { downloadMedia, metaProvider } from "./providers/meta.ts";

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
  categoryNameFor: vi.fn(async () => "Transport"),
  createTransaction: vi.fn(async () => ({ id: "tx-1" })),
  computeBalance: vi.fn(async () => 98000)
}));

vi.mock("./gemini.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gemini.ts")>()),
  parseTextTransactions: vi.fn(async () => []),
  parseVoiceNote: vi.fn()
}));

const from = "+237699999999";
const taxi = {
  type: "expense" as const,
  amount: 2000,
  categoryId: "cat-exp-transport",
  categoryWord: "taxi",
  note: "",
  date: null
};

function speak(note: Awaited<ReturnType<typeof parseVoiceNote>>, audio: Buffer | null = Buffer.from("ogg")) {
  vi.mocked(parseVoiceNote).mockResolvedValue(note);
  const load = vi.fn(async () => audio);
  return { load, reply: handleMessage({ from, voice: { mimeType: "audio/ogg", load } }) };
}

beforeEach(() => {
  resetPendingStore();
  vi.mocked(createTransaction).mockClear();
  vi.mocked(parseVoiceNote).mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe("voice notes", () => {
  it("shows what was heard, asks with buttons, and saves only after a spoken yes", async () => {
    const asked = await speak({ transcript: "I spent 2000 on taxi", command: null, transactions: [taxi] }).reply;
    expect(asked.text).toContain('I heard: "I spent 2000 on taxi"');
    expect(asked.text).toContain("-2,000 FCFA");
    expect(asked.buttons).toHaveLength(2);
    expect(createTransaction).not.toHaveBeenCalled();

    const saved = await speak({ transcript: "Oui", command: "yes", transactions: [] }).reply;
    expect(createTransaction).toHaveBeenCalledTimes(1);
    expect(saved.text).toContain("Transaction Saved");
  });

  it("answers a spoken question", async () => {
    const reply = await speak({ transcript: "What is my balance?", command: "balance", transactions: [] }).reply;
    expect(reply.text).toContain("98,000");
  });

  it("never edits or deletes saved entries by voice", async () => {
    const reply = await speak({ transcript: "undo", command: "undo", transactions: [] }).reply;
    expect(reply.text).toContain("please type it");
  });

  it("says so when nothing is waiting for a spoken yes", async () => {
    const reply = await speak({ transcript: "yes", command: "yes", transactions: [] }).reply;
    expect(reply.text).toContain("nothing waiting");
  });

  it("explains when the audio can't be fetched, read or heard", async () => {
    expect((await speak(null, null).reply).text).toContain("couldn't listen");
    expect((await speak(null).reply).text).toContain("couldn't listen");
    expect((await speak({ transcript: "", command: null, transactions: [] }).reply).text).toContain("couldn't hear");
  });

  it("doesn't download audio from unlinked numbers", async () => {
    vi.mocked(resolveUid).mockResolvedValueOnce(null);
    const { load, reply } = speak(null);
    expect((await reply).text).toContain("not connected");
    expect(load).not.toHaveBeenCalled();
  });
});

describe("sanitizeVoiceNote", () => {
  it("ignores a command when the note also logs money", () => {
    const out = sanitizeVoiceNote({ transcript: "yes, 2000 taxi", command: "yes", transactions: [taxi] });
    expect(out).toMatchObject({ command: null, transactions: [{ amount: 2000 }] });
  });

  it("accepts only known commands", () => {
    const command = (c: string) => sanitizeVoiceNote({ transcript: "x", command: c })?.command;
    expect(command("Spent food this week")).toBe("spent food this week");
    expect(command("summary today")).toBe("summary today");
    expect(command("link 123456")).toBeNull();
  });

  it("drops entries when nothing was transcribed", () => {
    expect(sanitizeVoiceNote({ transcript: "", transactions: [taxi] })?.transactions).toEqual([]);
    expect(sanitizeVoiceNote(undefined)).toBeNull();
  });
});

describe("Meta audio messages", () => {
  const webhook = {
    entry: [
      {
        changes: [
          {
            value: {
              messages: [
                { from: "237699999999", type: "audio", audio: { id: "m1", mime_type: "audio/ogg; codecs=opus", voice: true } }
              ]
            }
          }
        ]
      }
    ]
  };

  it("reads a voice note from the webhook", () => {
    const [message] = metaProvider.parseInbound({ rawBody: "", body: webhook });
    expect(message).toMatchObject({ from: "237699999999", voice: { mimeType: "audio/ogg" } });
  });

  it("downloads in two authorised steps", async () => {
    (config.meta as { accessToken?: string }).accessToken = "token";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ url: "https://lookaside.fbsbx.com/x", file_size: 3 }))
      .mockResolvedValueOnce(new Response("ogg"));
    vi.stubGlobal("fetch", fetchMock);

    expect((await downloadMedia("m1"))?.toString()).toBe("ogg");
    expect(fetchMock.mock.calls[0]![0]).toMatch(/graph\.facebook\.com\/v[\d.]+\/m1$/);
    for (const call of fetchMock.mock.calls) expect(call[1].headers.Authorization).toBe("Bearer token");
  });

  it("refuses oversized files and survives failures", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ url: "https://x", file_size: 16_000_000 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await downloadMedia("m1")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(new Response("gone", { status: 404 }));
    expect(await downloadMedia("m1")).toBeNull();
  });
});

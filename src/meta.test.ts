import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "./config.ts";
import { metaProvider } from "./providers/meta.ts";

const buttons = [
  { id: "confirm:yes:1", title: "✅ Yes, save" },
  { id: "confirm:no:1", title: "❌ No, discard" }
];

function inbound(message: Record<string, unknown>) {
  const body = { entry: [{ changes: [{ value: { messages: [{ from: "237699999999", ...message }] } }] }] };
  return metaProvider.parseInbound({ rawBody: "", body });
}

describe("Meta inbound messages", () => {
  it("reads a button tap", () => {
    const interactive = { type: "button_reply", button_reply: buttons[0] };
    expect(inbound({ type: "interactive", interactive })).toEqual([
      { from: "237699999999", text: "✅ Yes, save", buttonId: "confirm:yes:1" }
    ]);
  });

  it("still reads typed text", () => {
    expect(inbound({ type: "text", text: { body: "yes" } })).toEqual([{ from: "237699999999", text: "yes" }]);
  });
});

describe("Meta outbound replies", () => {
  const fetchMock = vi.fn();
  const sent = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", fetchMock.mockReset().mockImplementation(async () => new Response("{}")));
    vi.spyOn(config, "meta", "get").mockReturnValue({ ...config.meta, accessToken: "t", phoneNumberId: "1" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sends the question and buttons in one message", async () => {
    await metaProvider.sendReplies([{ to: "237", text: "Save?", buttons }]);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: "Save?" },
        action: { buttons: [{ type: "reply", reply: buttons[0] }, { type: "reply", reply: buttons[1] }] }
      }
    });
  });

  it("splits a list too long for a button message", async () => {
    await metaProvider.sendReplies([{ to: "237", text: "x".repeat(1025), buttons }]);
    expect(sent().map((m) => m.type)).toEqual(["text", "interactive"]);
  });

  it("falls back to plain text when the button message is refused", async () => {
    fetchMock.mockImplementationOnce(async () => new Response("bad", { status: 400 }));
    await metaProvider.sendReplies([{ to: "237", text: "Save?", buttons }]);
    expect(sent().map((m) => m.type)).toEqual(["interactive", "text"]);
  });
});

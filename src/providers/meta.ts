import { createHmac, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import { config } from "../config.ts";
import type { InboundMessage } from "../handler.ts";
import type { ReplyButton } from "../types.ts";
import type {
  HttpReply,
  OutboundReply,
  ParseInput,
  SignatureInput,
  WhatsAppProvider
} from "./types.ts";

const GRAPH_API_VERSION = "v21.0";
/** WhatsApp rejects button messages whose body is longer than this. */
const MAX_BUTTON_BODY = 1024;

function headerValue(headers: SignatureInput["headers"], name: string): string {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] ?? "" : value ?? "";
}

interface MetaWebhookBody {
  entry?: Array<{
    changes?: Array<{
      value?: {
        messages?: Array<{
          from?: string;
          type?: string;
          text?: { body?: string };
          interactive?: { type?: string; button_reply?: { id?: string; title?: string } };
        }>;
      };
    }>;
  }>;
}

/**
 * Meta WhatsApp Cloud API adapter. GET requests are verify challenges; POST
 * webhooks carry JSON, authenticated with X-Hub-Signature-256 (HMAC-SHA256 over
 * the raw body). Replies are sent out-of-band via the Graph API.
 */
export const metaProvider: WhatsAppProvider = {
  name: "meta",

  handleVerification(query: Record<string, unknown>): string | null {
    const mode = query["hub.mode"];
    const token = query["hub.verify_token"];
    const challenge = query["hub.challenge"];
    if (mode === "subscribe" && token === config.meta.verifyToken && typeof challenge === "string") {
      return challenge;
    }
    return null;
  },

  verifySignature({ rawBody, headers }: SignatureInput): boolean {
    const appSecret = config.meta.appSecret;
    if (!appSecret) {
      console.error("META_APP_SECRET is not set; cannot verify signatures.");
      return false;
    }

    const header = headerValue(headers, "x-hub-signature-256");
    if (!header.startsWith("sha256=")) return false;
    const provided = header.slice("sha256=".length);

    const expected = createHmac("sha256", appSecret).update(Buffer.from(rawBody, "utf8")).digest("hex");
    const expectedBuffer = Buffer.from(expected);
    const providedBuffer = Buffer.from(provided);
    if (expectedBuffer.length !== providedBuffer.length) return false;
    return timingSafeEqual(expectedBuffer, providedBuffer);
  },

  parseInbound({ body }: ParseInput): InboundMessage[] {
    const payload = (body ?? {}) as MetaWebhookBody;
    const messages: InboundMessage[] = [];

    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        for (const message of change.value?.messages ?? []) {
          const from = (message.from ?? "").trim();
          const button = message.type === "interactive" ? message.interactive?.button_reply : undefined;
          if (from && button?.id) {
            messages.push({ from, text: button.title ?? "", buttonId: button.id });
            continue;
          }
          if (message.type !== "text") continue;
          const text = (message.text?.body ?? "").trim();
          if (from && text) messages.push({ from, text });
        }
      }
    }

    return messages;
  },

  async sendReplies(replies: OutboundReply[]): Promise<HttpReply> {
    const { accessToken, phoneNumberId } = config.meta;
    if (!accessToken || !phoneNumberId) {
      console.error("META_ACCESS_TOKEN / META_PHONE_NUMBER_ID not set; cannot send replies.");
      return { status: 200, body: "" };
    }

    for (const reply of replies) {
      const { buttons } = reply;
      if (!buttons?.length) {
        await sendMessage(reply.to, textContent(reply.text));
        continue;
      }

      // Button messages hold less text than plain ones, so a long list goes
      // first as normal text and the buttons follow under a short question.
      let body = reply.text;
      if (body.length > MAX_BUTTON_BODY) {
        if (!(await sendMessage(reply.to, textContent(body)))) continue;
        body = "Save the entries above?";
      }
      const sent = await sendMessage(reply.to, buttonContent(body, buttons));
      // The text also explains the typed YES/NO, so it works without buttons.
      if (!sent && body === reply.text) await sendMessage(reply.to, textContent(body));
    }

    return { status: 200, body: "" };
  }
};

function textContent(body: string) {
  return { type: "text", text: { body } };
}

function buttonContent(body: string, buttons: ReplyButton[]) {
  return {
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: body },
      action: { buttons: buttons.map(({ id, title }) => ({ type: "reply", reply: { id, title } })) }
    }
  };
}

/** Send one message through the Graph API. Returns false (and logs) on failure. */
async function sendMessage(to: string, content: Record<string, unknown>): Promise<boolean> {
  const { accessToken, phoneNumberId } = config.meta;
  try {
    const response = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ messaging_product: "whatsapp", to, ...content })
    });
    if (!response.ok) {
      console.error(`Meta send failed (${response.status}): ${await response.text()}`);
    }
    return response.ok;
  } catch (error) {
    console.error("Meta send request threw", error);
    return false;
  }
}

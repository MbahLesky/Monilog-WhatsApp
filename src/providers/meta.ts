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
          audio?: { id?: string; mime_type?: string };
          image?: { id?: string; mime_type?: string; caption?: string };
          document?: { id?: string; mime_type?: string; caption?: string };
        }>;
      };
    }>;
  }>;
}

/** Any WhatsApp photo or several minutes of voice; keeps the Gemini request under its 20 MB limit. */
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;

/**
 * Download a media file a user sent: look up its short-lived URL by media id,
 * then fetch the bytes. Both calls need the access token. Returns null on failure.
 */
export async function downloadMedia(mediaId: string): Promise<Buffer | null> {
  const { accessToken } = config.meta;
  if (!accessToken) {
    console.error("META_ACCESS_TOKEN not set; cannot download media.");
    return null;
  }
  const headers = { Authorization: `Bearer ${accessToken}` };

  try {
    const lookup = await fetch(
      `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(mediaId)}`,
      { headers }
    );
    if (!lookup.ok) {
      console.error(`Meta media lookup failed (${lookup.status}): ${await lookup.text()}`);
      return null;
    }
    const { url, file_size: size } = (await lookup.json()) as { url?: string; file_size?: number | string };
    if (!url || Number(size ?? 0) > MAX_MEDIA_BYTES) {
      console.error(`Meta media not usable (has url: ${!!url}, size: ${size}).`);
      return null;
    }

    const file = await fetch(url, { headers });
    if (!file.ok) {
      console.error(`Meta media download failed (${file.status}).`);
      return null;
    }
    const bytes = Buffer.from(await file.arrayBuffer());
    return bytes.length > 0 && bytes.length <= MAX_MEDIA_BYTES ? bytes : null;
  } catch (error) {
    console.error("Meta media download threw", error);
    return null;
  }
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
          const audioId = message.type === "audio" ? message.audio?.id : undefined;
          if (from && audioId) {
            // Downloaded only once the sender is known to have a linked account.
            // Gemini wants the bare type, without WhatsApp's "; codecs=opus".
            const mimeType = (message.audio?.mime_type ?? "audio/ogg").split(";")[0]!.trim();
            messages.push({ from, voice: { mimeType, load: () => downloadMedia(audioId) } });
            continue;
          }
          // Photos sent in full quality arrive as documents.
          const image =
            message.type === "image" ? message.image : message.type === "document" ? message.document : undefined;
          const imageId = image?.id;
          const imageType = (image?.mime_type ?? (message.type === "image" ? "image/jpeg" : "")).split(";")[0]!.trim();
          if (from && imageId && imageType.startsWith("image/")) {
            messages.push({
              from,
              photo: { mimeType: imageType, caption: (image.caption ?? "").trim(), load: () => downloadMedia(imageId) }
            });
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

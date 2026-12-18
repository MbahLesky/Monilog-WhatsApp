// Supabase Edge Function entry for the Moniilog WhatsApp bot.
// Runs the same handler/provider code as the Node server (src/server.ts), so
// the bot needs no always-on machine: Meta calls this URL for each message.
import { config } from "../../../src/config.ts";
import { handleMessage } from "../../../src/handler.ts";
import { selectProvider } from "../../../src/providers/index.ts";
import type { OutboundReply } from "../../../src/providers/types.ts";

declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void } | undefined;

const provider = selectProvider();

function parseBody(rawBody: string, contentType: string): unknown {
  if (contentType.includes("application/json")) {
    try {
      return JSON.parse(rawBody);
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(rawBody));
}

async function processMessages(rawBody: string, body: unknown) {
  const messages = provider.parseInbound({ rawBody, body });
  const replies: OutboundReply[] = [];
  for (const message of messages) {
    replies.push({ to: message.from, text: await handleMessage(message) });
  }
  return provider.sendReplies(replies);
}

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);

  if (req.method === "GET") {
    // Meta webhook verification handshake.
    if (url.searchParams.has("hub.mode")) {
      const challenge = provider.handleVerification(Object.fromEntries(url.searchParams));
      return challenge
        ? new Response(challenge, { status: 200 })
        : new Response("Forbidden", { status: 403 });
    }
    return Response.json({ status: "ok", provider: provider.name });
  }

  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const rawBody = await req.text();
  const contentType = req.headers.get("content-type") ?? "";
  const body = parseBody(rawBody, contentType);

  if (!config.skipSignatureCheck) {
    const headers = Object.fromEntries(
      [...req.headers.entries()].map(([key, value]) => [key.toLowerCase(), value])
    );
    const valid = provider.verifySignature({
      rawBody,
      headers,
      // Twilio signs the exact public URL; set PUBLIC_URL to this function's URL.
      url: config.publicUrl ? `${config.publicUrl}${url.search}` : req.url,
      params: body && typeof body === "object" ? (body as Record<string, string>) : {}
    });
    if (!valid) {
      console.warn("Rejected webhook with invalid signature.");
      return new Response("Forbidden", { status: 403 });
    }
  }

  // Meta only needs a quick 200 (it retries slow calls); replies go out through
  // the Graph API, so finish the Gemini + database work in the background.
  if (provider.name === "meta" && typeof EdgeRuntime !== "undefined") {
    EdgeRuntime.waitUntil(
      processMessages(rawBody, body).catch((error) => console.error("Webhook processing failed", error))
    );
    return new Response("ok", { status: 200 });
  }

  // Twilio expects the replies as TwiML in this same response.
  const reply = await processMessages(rawBody, body);
  return new Response(reply.body, {
    status: reply.status,
    headers: reply.contentType ? { "Content-Type": reply.contentType } : undefined
  });
});

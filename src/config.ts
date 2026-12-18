import process from "node:process";

// Works on Node (process.env, loaded from .env by server.ts) and on Supabase
// Edge Functions / Deno (Deno.env), so the same modules run in both places.
declare const Deno: { env: { get(name: string): string | undefined } } | undefined;

function readEnv(name: string): string | undefined {
  if (typeof Deno !== "undefined") return Deno.env.get(name);
  return process.env[name];
}

function optional(name: string): string | undefined {
  const value = readEnv(name);
  return value && value.trim().length > 0 ? value.trim() : undefined;
}

function boolean(name: string, fallback = false): boolean {
  const value = optional(name);
  if (value === undefined) return fallback;
  return value.toLowerCase() === "true" || value === "1";
}

export type ProviderName = "twilio" | "meta";

// Meta's Cloud API is the default: it has no platform fee, and replies to
// user-initiated messages fall inside WhatsApp's free 24h service window — which
// is every message this bot sends. Twilio is kept as an optional adapter.
function providerName(): ProviderName {
  const value = (optional("WHATSAPP_PROVIDER") ?? "meta").toLowerCase();
  if (value !== "twilio" && value !== "meta") {
    throw new Error(`WHATSAPP_PROVIDER must be "twilio" or "meta", got "${value}".`);
  }
  return value;
}

export const config = {
  port: Number(optional("PORT") ?? 3001),
  publicUrl: optional("PUBLIC_URL"),
  skipSignatureCheck: boolean("SKIP_SIGNATURE_CHECK", false),
  provider: providerName(),
  defaultCurrency: optional("DEFAULT_CURRENCY") ?? "XAF",
  geminiApiKey: optional("GEMINI_API_KEY"),
  geminiModel: optional("GEMINI_MODEL") ?? "gemini-2.5-flash",
  // Where unconfirmed transactions wait for YES/NO. "supabase" survives restarts
  // and serverless cold starts (needs migration 0006); "memory" is for tests.
  pendingStore: (optional("PENDING_STORE") ?? (optional("SUPABASE_URL") ? "supabase" : "memory")) as
    | "supabase"
    | "memory",
  supabase: {
    url: optional("SUPABASE_URL") ?? "",
    serviceRoleKey: optional("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  },
  twilio: {
    authToken: optional("TWILIO_AUTH_TOKEN"),
    from: optional("TWILIO_WHATSAPP_FROM")
  },
  meta: {
    verifyToken: optional("META_VERIFY_TOKEN"),
    appSecret: optional("META_APP_SECRET"),
    accessToken: optional("META_ACCESS_TOKEN"),
    phoneNumberId: optional("META_PHONE_NUMBER_ID")
  }
} as const;

export type AppConfig = typeof config;

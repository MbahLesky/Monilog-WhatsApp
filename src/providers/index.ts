import { config } from "../config.ts";
import { metaProvider } from "./meta.ts";
import { twilioProvider } from "./twilio.ts";
import type { WhatsAppProvider } from "./types.ts";

export function selectProvider(): WhatsAppProvider {
  return config.provider === "meta" ? metaProvider : twilioProvider;
}

export type { WhatsAppProvider } from "./types.ts";

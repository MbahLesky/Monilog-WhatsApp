import { createClient } from "@supabase/supabase-js";
import { config } from "./config.ts";

export const supabase = createClient(
  // Placeholder keeps module import from throwing in tests without env vars.
  config.supabase.url || "http://localhost:54321",
  config.supabase.serviceRoleKey || "missing-service-role-key",
  {
    auth: {
      autoRefreshToken: false,
      persistSession: false
    }
  }
);

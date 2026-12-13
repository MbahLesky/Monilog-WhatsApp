import { describe, expect, it, vi, beforeEach } from "vitest";

const rpc = vi.fn();
vi.mock("./supabase", () => ({ supabase: { rpc: (...args: unknown[]) => rpc(...args) } }));

import { linkPhoneNumberWithCode } from "./identity";

describe("linkPhoneNumberWithCode", () => {
  beforeEach(() => rpc.mockReset());

  it("passes the trimmed code and E.164 number to the RPC", async () => {
    rpc.mockResolvedValue({ data: { status: "ok" }, error: null });
    const result = await linkPhoneNumberWithCode(" 123456 ", "+237677000001");
    expect(rpc).toHaveBeenCalledWith("redeem_phone_link_code", {
      p_code: "123456",
      p_phone_number: "+237677000001"
    });
    expect(result.success).toBe(true);
  });

  it.each([
    ["expired", /expired/],
    ["phone_in_use", /already linked to another/],
    ["invalid_code", /Invalid link code/]
  ])("maps status %s to a helpful reply", async (status, pattern) => {
    rpc.mockResolvedValue({ data: { status }, error: null });
    const result = await linkPhoneNumberWithCode("123456", "+237677000001");
    expect(result.success).toBe(false);
    expect(result.message).toMatch(pattern);
  });
});

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { momoLedgerId, parseMomoAmount, readMomoMessage, readMomoMessages, type MomoMessage } from "./momo.ts";

interface Fixture {
  name: string;
  text: string;
  expected?: MomoMessage;
  status?: string | null;
}

// Wordings follow real SMS; every name, number and ID is made up.
const fixtures: Fixture[] = JSON.parse(
  readFileSync(new URL("../test/fixtures/momo_messages.json", import.meta.url), "utf8")
);
const now = new Date("2026-12-28T12:00:00Z");
const text = (name: string) => fixtures.find((fixture) => fixture.name === name)!.text;

describe("readMomoMessage", () => {
  it.each(fixtures.map((fixture) => [fixture.name, fixture] as const))("%s", (_name, fixture) => {
    const reading = readMomoMessage(fixture.text, "", now);
    if (fixture.expected) expect(reading).toEqual({ status: "ok", message: fixture.expected });
    else expect(reading?.status ?? null).toBe(fixture.status);
  });

  it("trusts the user's own number over the wording of an Orange transfer", () => {
    const sent = text("Orange transfer sent, decimal fee");
    expect(readMomoMessage(sent, "+237691000011", now)).toMatchObject({ message: { kind: "in", who: "Paul Test" } });
    expect(readMomoMessage(sent, "+237690000011", now)).toMatchObject({ message: { kind: "out" } });
  });

  it("does not trust a date in the future", () => {
    const sms = text("MTN transfer sent, English").replace("2026-11-03", "2031-11-03");
    expect(readMomoMessage(sms, "", now)).toMatchObject({ status: "ok", message: { date: null } });
  });

  it("gives the same payment the same ID", () => {
    expect(momoLedgerId({ operator: "mtn", ref: "14560000001" })).toBe("momo-mtn-14560000001");
  });
});

describe("readMomoMessages", () => {
  it("splits several SMS pasted together", () => {
    const pasted = [
      text("MTN merchant payment with fee"),
      text("Orange cash withdrawal"),
      text("Unknown wording")
    ].join("\n\n");
    expect(readMomoMessages(pasted, "", now).map((reading) => reading.status)).toEqual(["ok", "ok", "unknown"]);
  });

  it("reads one SMS broken over several lines", () => {
    const broken = text("MTN merchant payment with fee").replaceAll(". ", ".\n");
    expect(readMomoMessages(broken, "", now)).toMatchObject([{ status: "ok", message: { amount: 500, fee: 9 } }]);
  });
});

it("reads amounts in every style the operators use", () => {
  expect(["1,036.00", "20452,67", "10 000", "5.000", "102", "1,000,000"].map(parseMomoAmount)).toEqual([
    1036, 20452.67, 10000, 5000, 102, 1000000
  ]);
});

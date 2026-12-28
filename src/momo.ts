// Reads MTN MoMo and Orange Money (Cameroon) confirmation SMS with plain rules.
// Nothing here is sent to an AI service: these messages carry names, phone
// numbers and balances. The Android app has the same rules in
// lib/features/momo/services/momo_parser.dart; test/fixtures/momo_messages.json
// is shared by both, so change them together.

export type MomoOperator = "mtn" | "orange";

/** Money in, money out, cash taken out at an agent, or cash put in at an agent. */
export type MomoKind = "in" | "out" | "cash_out" | "cash_in";

export interface MomoMessage {
  operator: MomoOperator;
  /** The operator's transaction ID; the same payment always has the same one. */
  ref: string;
  kind: MomoKind;
  amount: number;
  /** Null when the message doesn't say. */
  fee: number | null;
  /** Who the money went to or came from; empty when the message doesn't say. */
  who: string;
  airtime: boolean;
  /** ISO time, or null when the message has none. */
  date: string | null;
}

export type MomoReading =
  | { status: "ok"; message: MomoMessage }
  /** The payment did not go through. */
  | { status: "failed" }
  /** Nothing to record: airtime someone sent, or a first notice before the final SMS. */
  | { status: "info" }
  /** A login code, which nobody should be sharing. */
  | { status: "code" }
  /** Clearly from Mobile Money, but not a wording we know. */
  | { status: "unknown" };

// Building blocks for the wordings below: a money amount, a name, and a time.
const NUMBER = String.raw`\d[\d ,.]*?`;
const AMOUNT = String.raw`(?<amount>${NUMBER}) ?(?:XAF|FCFA|CFA|F)\b`;
const WHO = "(?<who>.+?)";
const WHEN = String.raw`\d{4}-\d\d-\d\d`;

/** One known wording. Accents are already off when it is matched. */
const rule = (kind: MomoKind, pattern: string, airtime = false) => ({
  kind,
  pattern: new RegExp(pattern, "i"),
  airtime
});

const RULES = [
  // MTN MoMo
  rule("out", `You have transferred ${AMOUNT} to ${WHO} from your mobile money account`),
  rule("out", `Vous avez transfere ${AMOUNT} a ${WHO} (?:de|depuis) votre compte`),
  rule("out", `Transfert de ${AMOUNT} effectue avec succes a ${WHO} le ${WHEN}`),
  rule("out", `A transaction of ${AMOUNT} by ${WHO} on your mobile money account success`),
  rule("out", `Une transaction de ${AMOUNT} effectuee? par ${WHO} sur votre compte`),
  rule("out", `Your payment of ${AMOUNT} (?:to|for) ${WHO}(?: with token.*?)? has been completed`),
  rule("out", `Votre paiement de ${AMOUNT} (?:a|pour) ${WHO} a ete effectue`),
  rule("out", String.raw`Successful airtime purchase of (?:FCFA|XAF) (?<amount>${NUMBER}) via Mobile Money`, true),
  rule("out", `${AMOUNT} has been withdrawn from your mobile money account`),
  rule("in", `${AMOUNT} has been added to your mobile money account`),
  rule("in", `You have received ${AMOUNT} (?:from|of) ${WHO} on your mobile money`),
  rule("in", `Vous avez recu ${AMOUNT} de ${WHO} sur votre compte mobile money`),
  rule("in", `(?<who>[^.]+?) a effectue un remboursement de ${AMOUNT} dans votre compte`),
  rule("cash_out", `via agent: ${WHO},? withdrawn ${AMOUNT} from your mobile money account`),
  rule("cash_out", `You have withdrawn ${AMOUNT} from your mobile money account(?: at (?:${WHO} )?on ${WHEN})?`),
  rule("cash_out", `le retrait de ${AMOUNT} de votre compte mobile money,? chez ${WHO} le ${WHEN}`),
  // Orange Money
  rule("out", `Paiement de ${WHO} (?:reussi|en succes) +par .*?Montant ?: ?${AMOUNT}`),
  rule("out", `effectuer un paiement chez ${WHO} d'un montant de ${AMOUNT}`),
  rule("out", String.raw`effectuer un pay?i?e?ment de ${AMOUNT} pour ${WHO}\. `, true),
  rule("out", `votre paiement de ${AMOUNT} chez ${WHO} a ete effectue`),
  rule("out", `Rechargement reussi.*?Montant de la transaction ?: ?${AMOUNT}`, true),
  rule("cash_out", `Retrait d'argent reussi.*?Montant ?: ?${AMOUNT}`),
  rule("cash_in", `Depot effectue par ${WHO} to .*?Montant de transaction ?: ?${AMOUNT}`),
  rule("in", String.raw`Vous avez recu avec succes ${AMOUNT} de ${WHO}\. `),
  rule("in", String.raw`Vous avez recu un transfert de ${AMOUNT} (?:du|de) ${WHO}\. `),
  rule("in", `Transfert d.argent de ${AMOUNT} recu du ${WHO} le ${WHEN}`)
];

const ORANGE_TRANSFER = new RegExp(
  String.raw`Transfert de (?<from>\S+) (?<fromName>.*?)vers (?<to>\S+) (?<toName>.*?)reussi\.(?<details> Details:)?` +
    `.*?Montant Transaction ?: ?${AMOUNT}`,
  "i"
);

const REF =
  /(?<!External )(?:Transaction ?ID|ID (?:de la )?transaction|(?:No|N°) de transaction|Reference de (?:la )?transaction|Identifiant de (?:la )?transaction(?: financiere)?|(?<!Transaction )\bID) ?:? ?([A-Z0-9][A-Z0-9.]{4,})/gi;
const FEE = new RegExp(
  String.raw`\b(?:fees?(?: was| paid| charged)?|frais(?: s'elevaient a)?) ?:? ?(?:(?:XAF|FCFA) ?)?(${NUMBER})(?= ?(?:XAF|FCFA|CFA|F)\b|\.? |\.?$)`,
  "i"
);
const ORANGE_REF = /^[A-Z]{2}(\d\d)(\d\d)(\d\d)\.(\d\d)(\d\d)\./;

const LOOKS_LIKE_MOMO =
  /transaction ?id|id (de la )?transaction|(no|n°|reference|identifiant) de (la )?transaction|new balance|nouveau solde|solde de votre compte|the transaction with amount/i;
const LOGIN_CODE = /(code (suivant|below)|following code|your (login |verification )?code|votre code).*(login|connexion|share|partage)/i;
const FAILED = /\b(failed|unsuccessful|not successful|cancell?ed|declined|insufficient|insuffisant|echoue|echec|annulee?|rejetee?|n'a pas (pu|abouti|ete))\b/i;
/** MTN's short notice, sent just before the full SMS and with another ID: saving both would count it twice. */
const SHORT_NOTICE = /From sendacknowledgement: DEBIT.*?\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.?/gi;
const AIRTIME = /airtime|bundle|forfait|recharge|credit de communication/i;

/** Accents off, odd spaces and quotes evened out, on one line. */
function flatten(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[‘’`]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** "1,036.00", "20452,67", "10 000" and "5.000" as numbers. */
export function parseMomoAmount(raw: string): number {
  const text = raw.replace(/ /g, "").replace(/[.,]+$/, "");
  const decimals = /[.,](\d{1,2})$/.exec(text);
  const whole = (decimals ? text.slice(0, decimals.index) : text).replace(/[.,]/g, "");
  return Number(decimals ? `${whole}.${decimals[1]}` : whole);
}

/** "237653000111 IRENE  MBU (6530...)" becomes "Irene Mbu". Phone numbers are dropped. */
function cleanName(raw: string): string {
  return raw
    .replace(/\(.*$/, "")
    .replace(/\+?\d{6,}/g, "")
    .replace(/[*_~`]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,.-]+|[\s,.-]+$/g, "")
    .replace(/\p{L}+/gu, (word) => word[0]!.toUpperCase() + word.slice(1).toLowerCase())
    .slice(0, 60);
}

/** Cameroon is UTC+1 all year. Impossible or future times are dropped. */
function toIso(day: string, time: string, now: Date): string | null {
  const date = new Date(`${day}T${time}+01:00`);
  if (Number.isNaN(date.getTime()) || date.getTime() > now.getTime() + 86_400_000) return null;
  return date.toISOString();
}

function findDate(text: string, ref: string | null, now: Date): string | null {
  const written = /(\d{4}-\d\d-\d\d)(?: (\d\d:\d\d(?::\d\d)?))?/.exec(text);
  if (written) return toIso(written[1]!, written[2] ? written[2].padEnd(8, ":00") : "12:00:00", now);
  const inRef = ref && ORANGE_REF.exec(ref);
  return inRef ? toIso(`20${inRef[1]}-${inRef[2]}-${inRef[3]}`, `${inRef[4]}:${inRef[5]}:00`, now) : null;
}

const lastDigits = (phone: string): string => phone.replace(/\D/g, "").slice(-9);

/**
 * Read one SMS. Null means it isn't a Mobile Money message at all.
 * `ownPhone` tells who sent an Orange transfer when it is the Orange number.
 */
export function readMomoMessage(input: string, ownPhone = "", now = new Date()): MomoReading | null {
  const whole = flatten(input);
  const text = whole.replace(SHORT_NOTICE, "").trim();
  if (!text && whole) return { status: "info" };
  if (LOGIN_CODE.test(text)) return { status: "code" };
  if (!LOOKS_LIKE_MOMO.test(text)) return null;
  if (/attendez le sms final|recu [\d ,.]+ ?(XAF|FCFA) (d')?airtime|received [\d ,.]+ ?(XAF|FCFA) airtime/i.test(text)) {
    return { status: "info" };
  }

  let kind: MomoKind | null = null;
  let amount = 0;
  let who = "";
  let airtime = false;

  const transfer = ORANGE_TRANSFER.exec(text)?.groups;
  if (transfer) {
    const own = lastDigits(ownPhone);
    // Orange words both sides alike; only the receiver's SMS says "Details:".
    const received =
      own && own === lastDigits(transfer.to!) ? true : own && own === lastDigits(transfer.from!) ? false : !!transfer.details;
    kind = received ? "in" : "out";
    amount = parseMomoAmount(transfer.amount!);
    who = (received ? transfer.fromName : transfer.toName) ?? "";
  } else {
    for (const entry of RULES) {
      const groups = entry.pattern.exec(text)?.groups;
      if (!groups) continue;
      kind = entry.kind;
      amount = parseMomoAmount(groups.amount!);
      who = groups.who ?? "";
      airtime = !!entry.airtime || (kind === "out" && AIRTIME.test(who));
      break;
    }
  }
  if (!kind) return { status: FAILED.test(text) ? "failed" : "unknown" };
  // "Paiement de WAS CANCELED en succes" is real, and unclear.
  if (!(amount > 0) || FAILED.test(who)) return { status: "unknown" };

  const found = [...text.matchAll(REF)].map((match) => match[1]!.replace(/\.+$/, "")).find((id) => /\d/.test(id));
  const date = findDate(text, found ?? null, now);
  const ref = found ?? (date && `${date.replace(/\D/g, "").slice(0, 14)}-${amount}`);
  // Without an ID or a time the same SMS could be saved twice.
  if (!ref) return { status: "unknown" };

  const fee = FEE.exec(text)?.[1];
  return {
    status: "ok",
    message: {
      operator: /orange money/i.test(text) || ORANGE_REF.test(ref) ? "orange" : "mtn",
      ref: ref.toUpperCase(),
      kind,
      amount,
      fee: fee ? parseMomoAmount(fee) : null,
      who: cleanName(who),
      airtime,
      date
    }
  };
}

/** Read a chat message holding one SMS, or several pasted under each other. */
export function readMomoMessages(input: string, ownPhone = "", now = new Date()): MomoReading[] {
  const ids = (text: string) => [...flatten(text).matchAll(REF)].length;
  if (ids(input) > 1) {
    const readings: MomoReading[] = [];
    let block = "";
    for (const line of input.split(/\n+/)) {
      block += `${line}\n`;
      if (ids(block) === 0) continue;
      const reading = readMomoMessage(block, ownPhone, now);
      if (reading) readings.push(reading);
      block = "";
    }
    if (readings.length > 1) return readings;
  }
  const reading = readMomoMessage(input, ownPhone, now);
  return reading ? [reading] : [];
}

/** Moving money to or from the person's own MoMo card is not spending or income. */
export const isMomoCard = (message: MomoMessage): boolean => /^virtual card\b/i.test(message.who);

export const MOMO_NAMES: Record<MomoOperator, string> = { mtn: "MTN MoMo", orange: "Orange Money" };

/**
 * The ledger ID of a payment. The app builds the same one, so an SMS saved in
 * one place is recognised in the other. Its fee adds "-fee".
 */
export function momoLedgerId(message: Pick<MomoMessage, "operator" | "ref">): string {
  return `momo-${message.operator}-${message.ref}`;
}

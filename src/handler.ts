import type { Buffer } from "node:buffer";
import { executeCommand } from "./commands.ts";
import { linkPhoneNumberWithCode, resolveUid, toE164 } from "./identity.ts";
import { computeBalance, createTransaction, getCurrency } from "./ledger.ts";
import { parseMessage, parseMultiLineMessage } from "./parser.ts";
import {
  parseReceiptPhoto,
  parseTextTransactions,
  parseVoiceNote,
  type ParsedTextTransaction
} from "./gemini.ts";
import {
  clearPendingConfirmation,
  formatConfirmationPrompt,
  formatExecutedSummary,
  getPendingConfirmation,
  isCancelToken,
  isConfirmToken,
  parseDecisionButton,
  setPendingConfirmation,
  stageTransactions,
  yesNoButtons
} from "./confirmation.ts";
import { matchSmallTalk, smallTalkReply } from "./smalltalk.ts";
import type { BotReply, LogCommand } from "./types.ts";

export interface InboundMessage {
  from: string;
  text?: string;
  /** Id of the reply button the user tapped, when the message is a tap. */
  buttonId?: string;
  /** A voice note; its audio is fetched only when it is going to be used. */
  voice?: { mimeType: string; load: () => Promise<Buffer | null> };
  /** A photo, with the caption typed under it; fetched only when it is going to be used. */
  photo?: { mimeType: string; caption: string; load: () => Promise<Buffer | null> };
}

/**
 * Turn one inbound WhatsApp message into a reply (text, plus Yes/No buttons when
 * the user has something to confirm).
 * Resolves the sender to a Moniilog account, parses text, receipts, or voice notes,
 * provides confirmation flows for staged transactions, and executes resulting commands.
 */
export async function handleMessage(message: InboundMessage): Promise<BotReply> {
  const e164 = toE164(message.from);

  try {
    // WhatsApp's command menu sends "/balance"; treat it the same as "balance".
    const rawText = (message.text?.trim() ?? "").replace(/^\/(?=[a-z])/i, "");

    // 0. Check if the user is attempting to link their phone number via a 6-digit code
    const linkMatch = rawText.match(/^link\s+(\d{6})$/i);
    if (linkMatch && linkMatch[1]) {
      const result = await linkPhoneNumberWithCode(linkMatch[1], e164);
      return { text: result.message };
    }

    const uid = await resolveUid(e164);
    if (!uid) return { text: unlinkedText(e164) };

    const currency = await getCurrency(uid);

    // 1. Process Receipt Photo
    if (message.photo) return await handlePhoto(message.from, uid, currency, message.photo);

    // 2. Process Voice Note
    if (message.voice) return await handleVoiceNote(message.from, uid, currency, message.voice);

    // 3. Check Pending Confirmation
    const pending = await getPendingConfirmation(uid);

    // Buttons stay tappable in old chat messages, so a tap only counts for the
    // exact entry it was shown with, never for whatever is pending now.
    const tap = message.buttonId ? parseDecisionButton(message.buttonId) : null;
    if (tap && tap.createdAt !== pending?.createdAt) {
      return {
        text: "⌛ Those buttons are no longer active: that entry was already saved, cancelled, replaced, or it expired. Nothing was changed."
      };
    }

    if (pending) {
      // 3a. User Confirmed
      if (tap?.decision === "yes" || isConfirmToken(rawText)) {
        await clearPendingConfirmation(uid);
        for (const tx of pending.transactions) {
          await createTransaction(uid, {
            type: tx.type,
            amount: tx.amount,
            accountId: tx.accountId,
            categoryId: tx.categoryId,
            description: tx.description,
            transactionDate: tx.transactionDate
          });
        }
        const newBalance = await computeBalance(uid);
        return { text: formatExecutedSummary(pending.transactions, currency, newBalance) };
      }

      // 3b. User Cancelled
      if (tap?.decision === "no" || isCancelToken(rawText)) {
        await clearPendingConfirmation(uid);
        return { text: "❌ *Transaction cancelled.* Nothing was saved." };
      }

      // 3c. User asks a query (balance, spent, summary, recent, help)
      const parsedSingle = parseMessage(rawText);
      if (["balance", "spent", "summary", "recent", "help", "chat"].includes(parsedSingle.kind)) {
        const queryResult = await executeCommand(uid, currency, parsedSingle);
        return {
          text:
            `${queryResult}\n\n` +
            `━━━━━━━━━━━━━━━\n` +
            `📌 *Pending Confirmation:*\n` +
            `You have ${pending.transactions.length} transaction(s) waiting to be saved.\n` +
            `Reply *YES* (or *1*) to save, or *NO* (or *cancel*) to discard.`,
          buttons: yesNoButtons(pending)
        };
      }
    }

    // 4. Process Multi-Line or Single Text Message
    const parsed = parseMultiLineMessage(rawText);

    // 4a. Anything that isn't a plain command (balance, undo, edit…) goes to
    // Gemini first, so natural sentences with several entries are split
    // correctly. If Gemini is off or fails, the rule parser's result is used.
    const isPlainCommand = parsed.kind === "command" && parsed.command.kind !== "unknown";
    if (!isPlainCommand && rawText) {
      const aiEntries = await parseTextTransactions(rawText);
      if (aiEntries && aiEntries.length > 0) {
        return await askToConfirm(uid, currency, aiEntries.map(toLogCommand), { replaced: !!pending });
      }
    }

    if (parsed.kind === "error") {
      return { text: parsed.message };
    }

    if (parsed.kind === "batch_log") {
      return await askToConfirm(uid, currency, parsed.commands, { replaced: !!pending });
    }

    // 5. Unrecognized input while confirmation is pending
    if (pending && parsed.kind === "command" && parsed.command.kind === "unknown") {
      return {
        text:
          `❓ *Confirmation Needed*\n\n` +
          `You have ${pending.transactions.length} transaction(s) awaiting confirmation.\n\n` +
          `• Reply *YES* (or *1*) to save.\n` +
          `• Reply *NO* (or *cancel*) to discard.\n` +
          `• Or send new transaction line(s) to replace.`,
        buttons: yesNoButtons(pending)
      };
    }

    // 6. Non-log command execution (balance, help, undo, edit, etc.)
    return { text: await executeCommand(uid, currency, parsed.command) };
  } catch (error) {
    console.error(`Failed handling message from ${e164}`, error);
    return { text: "⚠️ Something went wrong on our side. Please try again in a moment." };
  }
}

/** Read a photo of a receipt and ask before saving what it shows. */
async function handlePhoto(
  from: string,
  uid: string,
  currency: string,
  photo: NonNullable<InboundMessage["photo"]>
): Promise<BotReply> {
  const image = await photo.load();
  const receipt = image ? await parseReceiptPhoto(image, photo.mimeType, photo.caption) : null;

  if (receipt && receipt.transactions.length > 0) {
    const other = receipt.currency && receipt.currency !== currency ? receipt.currency : null;
    const heading =
      "🧾 Here is what I read on your receipt. Please check the amount." +
      (other ? `\n⚠️ It seems to be in ${other}, but your account uses ${currency}. I did not convert it.` : "");
    const replaced = !!(await getPendingConfirmation(uid));
    return await askToConfirm(uid, currency, receipt.transactions.map(toLogCommand), { heading, replaced });
  }

  // No receipt to read, but the caption may say it all ("2,000 taxi").
  if (photo.caption) return await handleMessage({ from, text: photo.caption });
  return {
    text: receipt
      ? '🧾 I couldn\'t find a total in that photo. Please send a clear photo of the whole receipt, or just tell me, like "I spent 2,000 on food".'
      : "🧾 Sorry, I couldn't open that photo. Please try again, or type what you spent."
  };
}

/** Listen to a voice note, then act on it as if the user had typed it. */
async function handleVoiceNote(
  from: string,
  uid: string,
  currency: string,
  voice: NonNullable<InboundMessage["voice"]>
): Promise<BotReply> {
  const audio = await voice.load();
  const note = audio ? await parseVoiceNote(audio, voice.mimeType) : null;
  if (!note) {
    return { text: "🎙️ Sorry, I couldn't listen to that voice note. Please try again, or type your message." };
  }
  if (!note.transcript) {
    return { text: "🎙️ I couldn't hear any words in that voice note. Please try again, or type your message." };
  }

  // Show what was heard, so a misheard amount is easy to spot before saving.
  const plain = note.transcript.replace(/[*_~`]/g, "");
  const heading = `🎙️ I heard: "${plain.length > 300 ? `${plain.slice(0, 300)}…` : plain}"`;

  if (note.transactions.length > 0) {
    const replaced = !!(await getPendingConfirmation(uid));
    return await askToConfirm(uid, currency, note.transactions.map(toLogCommand), { heading, replaced });
  }

  if (!note.command) {
    const topic = matchSmallTalk(note.transcript);
    if (topic) return { text: smallTalkReply(topic) };
    return {
      text: `${heading}\n\nSorry, I didn't understand that. Could you try again? You can say "I spent 2,000 on taxi" or ask "What is my balance?"`
    };
  }
  // These change saved entries straight away, so a misheard word must not run them.
  if (note.command === "undo" || note.command === "edit") {
    const example = note.command === "undo" ? "*undo*" : "*edit amount 6000*";
    return { text: `${heading}\n\nTo change a saved entry, please type it, for example ${example}.` };
  }
  if ((note.command === "yes" || note.command === "no") && !(await getPendingConfirmation(uid))) {
    return { text: `${heading}\n\nThere is nothing waiting to be saved.` };
  }

  const reply = await handleMessage({ from, text: note.command });
  return { ...reply, text: `${heading}\n\n${reply.text}` };
}

/** Hold the entries until the user says yes, and ask with Yes/No buttons. */
async function askToConfirm(
  uid: string,
  currency: string,
  commands: LogCommand[],
  options: { heading?: string; replaced?: boolean } = {}
): Promise<BotReply> {
  const transactions = await stageTransactions(uid, currency, commands);
  const session = { transactions, currency, createdAt: Date.now() };
  await setPendingConfirmation(uid, session);
  const prompt = formatConfirmationPrompt(transactions, currency, { replaced: options.replaced });
  return {
    text: options.heading ? `${options.heading}\n\n${prompt}` : prompt,
    buttons: yesNoButtons(session)
  };
}

export function toLogCommand(entry: ParsedTextTransaction): LogCommand {
  return {
    kind: "log",
    type: entry.type,
    amount: entry.amount,
    categoryId: entry.categoryId,
    categoryToken: entry.categoryWord,
    accountHint: null,
    transactionDate: entry.date ? `${entry.date}T12:00:00.000Z` : new Date().toISOString(),
    description: entry.note
  };
}

function unlinkedText(e164: string): string {
  return (
    `👋 Hi! I am *Moniilog*, your money assistant.\n\n` +
    `This number (${e164}) is not connected to a Moniilog account yet.\n\n` +
    `*How to connect:*\n` +
    `1. Sign in with this phone number in the Moniilog app, or\n` +
    `2. In the Moniilog app, go to Settings → Link WhatsApp, and reply here with: *LINK <6-digit-code>*\n\n` +
    `Once linked, just tell me what you spent or received, like "I spent 2,000 on taxi". You can type, send a voice note, or send a photo of a receipt.`
  );
}

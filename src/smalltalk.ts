import { normalizeText } from "./format.ts";
import type { ChatTopic } from "./types.ts";

// Whole-message patterns (lowercase, no accents or punctuation), so a real
// request that merely contains one of these words is never swallowed.
const TOPICS: [ChatTopic, RegExp][] = [
  [
    "how_are_you",
    /^(how are (you|u)( doing)?( today)?|how is it going|hows it going|how far|how you dey|whats up|what is up|sup|(comment )?ca va|comment (vas tu|allez vous|tu vas))$/
  ],
  ["who_are_you", /^(who (are|is) (you|u|this)|what are you|what is (this|moniilog|monilog)|whats your name|what is your name|(tu es|t es|c est) qui|qui es tu|qui etes vous)$/],
  ["thanks", /^((ok |okay )?(thanks|thank you|thank u|thx|merci)( (so much|very much|a lot|beaucoup|moniilog|monilog|bro|dear|my friend))?)$/],
  ["bye", /^(bye|bye bye|goodbye|good night|goodnight|see you( later| soon| tomorrow)?|au revoir|a bientot|bonne nuit)$/],
  ["okay", /^(ok|okay|alright|cool|great|nice|perfect|good|awesome|super|d accord|parfait)$/],
  ["greeting", /^((hi|hello|hey|hy|bonjour|bonsoir|salut|good (morning|afternoon|evening|day))( (there|moniilog|monilog|bro|dear|my friend|friend))?)$/]
];

/** The kind of everyday chat a message is ("hi", "thank you"…), else null. */
export function matchSmallTalk(text: string): ChatTopic | null {
  const plain = normalizeText(text)
    .replace(/what['’]s/g, "whats")
    .replace(/how['’]s/g, "hows")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return TOPICS.find(([, pattern]) => pattern.test(plain))?.[0] ?? null;
}

const EXAMPLE = 'Tell me what you spent or received, like "I spent 2,000 on taxi", or type *help* to see what I can do.';

export function smallTalkReply(topic: ChatTopic): string {
  switch (topic) {
    case "greeting":
      return `👋 Hi! I am *Moniilog*, your money assistant. How can I help you today?\n\n${EXAMPLE}`;
    case "how_are_you":
      return "😊 I'm doing great, thank you for asking! Did you spend or receive any money today? Just tell me about it.";
    case "who_are_you":
      return `👋 I am *Moniilog*, your money assistant. I help you keep track of what you spend and receive.\n\n${EXAMPLE}`;
    case "thanks":
      return "😊 You're welcome! I'm here whenever you need me.";
    case "bye":
      return "👋 Bye! Message me anytime you spend or receive money.";
    case "okay":
      return "👍 Great! I'm here whenever you need me.";
  }
}

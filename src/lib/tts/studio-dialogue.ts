/**
 * Quoted-dialogue speaker detection.
 *
 * Deterministic rules only: quote spans, a nearby speech verb, and a named
 * subject. No model call, and nothing here runs before Section 0. Studio
 * GET and a background pass after first audio are the two callers.
 */

const SPEECH_VERBS =
  "said|asked|replied|answered|cried|whispered|shouted|muttered|called|exclaimed|murmured|added|continued|told|demanded|insisted|declared|remarked|observed|suggested|inquired|yelled|growled|hissed|snapped|sighed|laughed|agreed|protested|warned|promised";

const QUOTE_SPAN =
  /["“]([^"”]{1,800})["”]|['‘]([^'’]{1,800})['’]/g;

const NAME = "([A-Z][a-z]+(?:\\s+[A-Z][a-z]+){0,2}|[A-Z]{2,}(?:\\s+[A-Z]{2,}){0,2})";

const AFTER_QUOTE = new RegExp(
  `^\\s*[,.]?\\s*(?:${SPEECH_VERBS})\\s+${NAME}\\b`
);
const AFTER_QUOTE_INVERTED = new RegExp(
  `^\\s*[,.]?\\s*${NAME}\\s+(?:${SPEECH_VERBS})\\b`
);
const BEFORE_QUOTE = new RegExp(
  `${NAME}\\s+(?:${SPEECH_VERBS})\\s*[,:]?\\s*$`
);
const PRONOUN_AFTER = new RegExp(
  `^\\s*[,.]?\\s*(?:${SPEECH_VERBS})\\s+(he|she|they)\\b`,
  "i"
);

export interface DialogueTurn {
  speaker: string;
  quote: string;
  index: number;
}

export interface DialogueDetection {
  speakers: string[];
  turns: DialogueTurn[];
}

function cleanName(raw: string | undefined): string | null {
  if (!raw) return null;
  const name = raw.replace(/\s+/g, " ").trim();
  if (!name) return null;
  if (/^(He|She|They|I|We|You|It)$/i.test(name)) return null;
  return name;
}

/**
 * Attribute quoted speech in prose. Unattributed quotes inherit the last
 * named speaker of the opposite turn when two speakers are already known,
 * otherwise the last named speaker.
 */
export function detectDialogueSpeakers(text: string): DialogueDetection {
  const turns: DialogueTurn[] = [];
  const seen = new Set<string>();
  const speakers: string[] = [];
  let lastNamed: string | null = null;
  let previousNamed: string | null = null;
  const gender = new Map<string, "he" | "she" | "they">();

  const remember = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    speakers.push(name);
  };

  QUOTE_SPAN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = QUOTE_SPAN.exec(text))) {
    const quote = (match[1] ?? match[2] ?? "").trim();
    if (!quote) continue;
    const start = match.index;
    const end = start + match[0].length;
    const before = text.slice(Math.max(0, start - 80), start);
    const after = text.slice(end, Math.min(text.length, end + 80));

    let speaker =
      cleanName(AFTER_QUOTE.exec(after)?.[1]) ||
      cleanName(AFTER_QUOTE_INVERTED.exec(after)?.[1]) ||
      cleanName(BEFORE_QUOTE.exec(before)?.[1]);

    if (!speaker) {
      const pronoun = PRONOUN_AFTER.exec(after)?.[1]?.toLowerCase();
      if (pronoun === "he" || pronoun === "she" || pronoun === "they") {
        for (const [name, value] of gender) {
          if (value === pronoun) {
            speaker = name;
            break;
          }
        }
        if (!speaker) speaker = lastNamed;
      }
    }

    if (!speaker && lastNamed && previousNamed && lastNamed !== previousNamed) {
      speaker = previousNamed;
    } else if (!speaker) {
      speaker = lastNamed;
    }

    if (!speaker) continue;
    remember(speaker);
    turns.push({ speaker, quote, index: turns.length });
    if (speaker !== lastNamed) {
      previousNamed = lastNamed;
      lastNamed = speaker;
    }
    const tagged = AFTER_QUOTE.exec(after) || AFTER_QUOTE_INVERTED.exec(after);
    if (tagged) {
      const window = after.slice(0, 40).toLowerCase();
      if (/\bshe\b/.test(window)) gender.set(speaker, "she");
      else if (/\bhe\b/.test(window)) gender.set(speaker, "he");
    }
  }

  return { speakers, turns };
}

/** Speaker for one packed section: NAME: line, else the first attributed quote. */
export function speakerForSectionText(text: string): string | null {
  const firstLine = text.split("\n", 1)[0] ?? "";
  const named = /^\s*([A-Z][A-Z0-9 .'-]{0,40}):\s+\S/.exec(firstLine.trim());
  if (named?.[1]) return named[1].replace(/\.$/, "").trim();
  const detected = detectDialogueSpeakers(text);
  return detected.turns[0]?.speaker ?? null;
}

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

export interface DialogueTurnSlice {
  index: number;
  kind: "narration" | "dialogue";
  speaker: string | null;
  text: string;
}

interface QuoteSpan {
  start: number;
  end: number;
  inner: string;
}

const DOUBLE_OPEN = new Set(['"', "“"]);
const CURLY_SINGLE_OPEN = "‘";
const CURLY_SINGLE_CLOSE = "’";

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[\p{L}\p{N}]/u.test(ch));
}

/**
 * Quote spans that do not treat apostrophes or contractions as dialogue.
 * Straight `'...'` is dialogue only when the opener is not inside a word
 * and the closer is not followed by a letter.
 */
export function findDialogueQuoteSpans(text: string): QuoteSpan[] {
  const spans: QuoteSpan[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    let closer: string | null = null;
    if (DOUBLE_OPEN.has(ch)) closer = ch === "“" ? "”" : '"';
    else if (ch === CURLY_SINGLE_OPEN) closer = CURLY_SINGLE_CLOSE;
    else if (ch === "'" && !isWordChar(text[i - 1]) && isWordChar(text[i + 1])) {
      closer = "'";
    }
    if (!closer) {
      i += 1;
      continue;
    }
    const innerStart = i + 1;
    let j = innerStart;
    let found = -1;
    while (j < text.length && j - innerStart <= 800) {
      const cur = text[j]!;
      if (closer === "'" ) {
        if (cur === "'" && !isWordChar(text[j + 1])) {
          found = j;
          break;
        }
      } else if (cur === closer || (closer === "”" && cur === '"') || (closer === '"' && cur === "”")) {
        found = j;
        break;
      }
      j += 1;
    }
    if (found < 0) {
      i += 1;
      continue;
    }
    const inner = text.slice(innerStart, found).trim();
    if (inner) {
      spans.push({ start: i, end: found + 1, inner });
    }
    i = found + 1;
  }
  return spans;
}

function speakerForQuote(text: string, span: QuoteSpan, fallback: string | null): string | null {
  const before = text.slice(Math.max(0, span.start - 80), span.start);
  const after = text.slice(span.end, Math.min(text.length, span.end + 80));
  return (
    cleanName(AFTER_QUOTE.exec(after)?.[1]) ||
    cleanName(AFTER_QUOTE_INVERTED.exec(after)?.[1]) ||
    cleanName(BEFORE_QUOTE.exec(before)?.[1]) ||
    fallback
  );
}

function pushTurn(
  turns: DialogueTurnSlice[],
  kind: DialogueTurnSlice["kind"],
  speaker: string | null,
  text: string
): void {
  const trimmed = text.replace(/^\s+|\s+$/g, "");
  if (!trimmed) return;
  const last = turns[turns.length - 1];
  if (last && last.kind === kind && last.speaker === speaker) {
    last.text = `${last.text} ${trimmed}`.replace(/\s+/g, " ").trim();
    return;
  }
  turns.push({ index: turns.length, kind, speaker, text: trimmed });
}

/**
 * Ordered narration and dialogue turns for one section. Attribution stays
 * with the surrounding narration so the character only speaks the quoted
 * words. NAME: script lines become dialogue turns.
 */
export function splitDialogueTurns(text: string): DialogueTurnSlice[] {
  const source = text.replace(/\r\n/g, "\n");
  if (!source.trim()) return [];

  const scriptTurns: DialogueTurnSlice[] = [];
  const lines = source.split("\n");
  const scriptLines = lines.filter((line) =>
    /^\s*([A-Z][A-Z0-9 .'-]{0,40}):\s+\S/.test(line.trim())
  );
  if (scriptLines.length > 0 && scriptLines.length === lines.filter((line) => line.trim()).length) {
    for (const line of lines) {
      const match = /^\s*([A-Z][A-Z0-9 .'-]{0,40}):\s+(.+)$/.exec(line.trim());
      if (!match) continue;
      const speaker = match[1]!.replace(/\.$/, "").trim();
      pushTurn(scriptTurns, "dialogue", speaker, match[2]!.trim());
    }
    return scriptTurns.map((turn, index) => ({ ...turn, index }));
  }

  const spans = findDialogueQuoteSpans(source);
  if (spans.length === 0) {
    return [{ index: 0, kind: "narration", speaker: null, text: source.trim() }];
  }

  const detected = detectDialogueSpeakers(source);
  const turns: DialogueTurnSlice[] = [];
  let cursor = 0;
  let lastSpeaker: string | null = null;
  for (let s = 0; s < spans.length; s++) {
    const span = spans[s]!;
    if (span.start > cursor) {
      pushTurn(turns, "narration", null, source.slice(cursor, span.start));
    }
    const attributed: string | null =
      detected.turns[s]?.speaker || speakerForQuote(source, span, lastSpeaker);
    lastSpeaker = attributed ?? lastSpeaker;
    pushTurn(turns, "dialogue", attributed, span.inner);
    cursor = span.end;
  }
  if (cursor < source.length) {
    pushTurn(turns, "narration", null, source.slice(cursor));
  }
  return turns.map((turn, index) => ({ ...turn, index }));
}

export function speakersInTurns(turns: readonly DialogueTurnSlice[]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const turn of turns) {
    const name = turn.speaker?.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

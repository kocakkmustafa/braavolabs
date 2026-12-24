/**
 * EK1-06: finds personal data in free text. One detector for two uses: text for a model goes out with marks in place of the
 * values (services/ai-client.ts), and /media/generate refuses text that holds any (modules/media/media-access.ts).
 * Switch MODEL_TEXT_MASKING, OFF: neither does anything new. What it does not find: docs/model-text-masking.md.
 *
 * Found by shape: e-mail addresses, phone numbers, IBANs, payment cards, Turkish identity numbers. The mark table lives in
 * the memory of one request; it is never stored or logged.
 */
export type PersonalKind = "EMAIL" | "PHONE" | "IBAN" | "CARD" | "ID";
interface Found { start: number; end: number; kind: PersonalKind }

/** Read literally at call time, like every switch of this kind. */
export const modelTextMaskingEnabled = () => process.env.MODEL_TEXT_MASKING === "true";

/** In JSON text a backslash belongs to the character after it: "\nada@…" is a line break and an address, not "nada@…". */
const ESCAPE = String.raw`\\(?:u[0-9a-fA-F]{4}|[\s\S])`;
// Every repetition is bounded, so a scan stays linear in the length of the text.
const EMAIL = new RegExp(String.raw`${ESCAPE}|([\p{L}\p{N}][\p{L}\p{N}._%+-]{0,63}@(?:[\p{L}\p{N}][\p{L}\p{N}-]{0,62}\.){1,8}\p{L}{2,24})`, "gu");
const IBAN_START = new RegExp(String.raw`${ESCAPE}|([A-Za-z]{2}\d{2})`, "g");
const DIGITS = new RegExp(String.raw`${ESCAPE}|([+(]{0,2}\d+(?:[ ().\-/ ]{1,3}\d+)*)`, "g");
const WORD = /[\p{L}\p{N}_]/u;

/** Length of an IBAN by country (ISO 13616 registry). */
const IBAN_LENGTH: Readonly<Record<string, number>> = {
  AD: 24, AE: 23, AL: 28, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22, BH: 22, BR: 29, BY: 28, CH: 21, CR: 22, CY: 28, CZ: 24, DE: 22, DK: 18,
  DO: 28, EE: 20, EG: 29, ES: 24, FI: 18, FO: 18, FR: 27, GB: 22, GE: 22, GI: 23, GL: 18, GR: 27, GT: 28, HR: 21, HU: 28, IE: 22, IL: 23,
  IQ: 23, IS: 26, IT: 27, JO: 30, KW: 30, KZ: 20, LB: 28, LC: 32, LI: 21, LT: 20, LU: 20, LV: 21, LY: 25, MC: 27, MD: 24, ME: 22, MK: 19,
  MR: 27, MT: 31, MU: 30, NL: 18, NO: 15, PK: 24, PL: 28, PS: 29, PT: 25, QA: 29, RO: 24, RS: 22, SA: 24, SC: 31, SE: 24, SI: 19, SK: 24,
  SM: 27, ST: 25, SV: 28, TL: 23, TN: 24, TR: 26, UA: 29, VA: 22, VG: 24, XK: 20,
};

/** Where the IBAN that starts at `start` ends, or -1. Single spaces between its parts are allowed. */
function ibanEnd(text: string, start: number): number {
  const length = IBAN_LENGTH[text.slice(start, start + 2).toUpperCase()];
  if (!length) return -1;
  let compact = "";
  let at = start;
  for (; compact.length < length; at++) {
    const char = text[at];
    if (char !== undefined && /[A-Za-z0-9]/.test(char)) compact += char.toUpperCase();
    else if (char !== " " || text[at - 1] === " ") return -1;
  }
  if (at < text.length && WORD.test(text[at]!)) return -1;
  let rest = 0;
  for (const char of compact.slice(4) + compact.slice(0, 4)) {
    const value = parseInt(char, 36);
    rest = (rest * (value > 9 ? 100 : 10) + value) % 97;
  }
  return rest === 1 ? at : -1;
}

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2) n = n > 4 ? n * 2 - 9 : n * 2;
    sum += n;
  }
  return sum % 10 === 0;
}

/** The two check digits of a Turkish identity number. */
function turkishId(digits: string): boolean {
  const d = [...digits].map(Number) as number[];
  const odd = d[0]! + d[2]! + d[4]! + d[6]! + d[8]!;
  const even = d[1]! + d[3]! + d[5]! + d[7]!;
  return (((odd * 7 - even) % 10) + 10) % 10 === d[9] && d.slice(0, 10).reduce((a, b) => a + b, 0) % 10 === d[10];
}

const CARD = /^(?:\d{13,19}|\d{4}([ -])\d{4}\1\d{4}\1\d{1,7}|\d{4}([ -])\d{6}\2\d{5})$/;
const PHONES = [
  /^\(?\+[ (]{0,2}[1-9][\d ().\-/ ]*$/, // international: +90 532 …
  /^00[1-9][\d ()\-/ ]*$/,
  /^0[ -]?\(?[2-5]\d{2}\)?[ .-]?\d{3}[ .-]?\d{2}[ .-]?\d{2}$/, // Turkish, with the 0
  /^90[ -]?\(?5\d{2}\)?[ .-]?\d{3}[ .-]?\d{2}[ .-]?\d{2}$/, // the same as many systems store it: 905…
  /^\(?5\d{2}\)?[ .-]\d{3}[ .-]?\d{2}[ .-]?\d{2}$/, // Turkish mobile without it; plain ten digits are more often a quantity
  /^(?:1[ .-])?\(?[2-9]\d{2}(?:\) ?|[ .-])\d{3}[ .-]\d{4}$/, // North American
  /^0\d(?:[ .-]\d{2}){4}$/, // French
  /^0[1-9]\d{8}$/,
  /^\(?0[1-9]\d{0,4}\)?[ \-/]\d{2,}(?:[ -]\d+){0,4}$/, // 020 7946 0958, 030-1234567
];
const DATE = /^\d{1,2}[ .\-/]\d{1,2}[ .\-/]\d{4}(?!\d)/;

function numberKind(text: string): PersonalKind | null {
  const digits = text.replace(/\D/g, "");
  if (digits.length >= 13 && /^[2-6]/.test(digits) && CARD.test(text) && luhn(digits)) return "CARD";
  if (/^[1-9]\d{10}$/.test(text) && turkishId(text)) return "ID";
  const international = /^(?:\(?\+|00)/.test(text);
  if (digits.length < (international ? 8 : 9) || digits.length > (text.startsWith("00") ? 17 : 15) || (!international && DATE.test(text))) return null;
  return PHONES.some((shape) => shape.test(text)) ? "PHONE" : null;
}

const MAX_DIGITS = 19;

/** The longest spans of a run of digits and separators that are a number of a person. */
function inRun(text: string, start: number, run: string, startsClean: boolean, found: Found[]) {
  const groups = [...run.matchAll(/[+(]{0,2}\d+/g)].map((m) => ({ from: m.index, to: m.index + m[0].length, digits: m[0].replace(/\D/g, "").length }));
  for (let i = 0; i < groups.length; i++) {
    if (i === 0 && !startsClean) continue;
    let last = i;
    for (let sum = groups[i]!.digits; last + 1 < groups.length && sum + groups[last + 1]!.digits <= MAX_DIGITS; last++) sum += groups[last + 1]!.digits;
    for (let j = last; j >= i; j--) {
      const end = start + groups[j]!.to;
      if (j === groups.length - 1 && end < text.length && WORD.test(text[end]!)) continue;
      const kind = numberKind(run.slice(groups[i]!.from, groups[j]!.to));
      if (!kind) continue;
      found.push({ start: start + groups[i]!.from, end, kind });
      i = j;
      break;
    }
  }
}

/** Is the character before `at` part of a word? The end of an escape is not. */
const joined = (text: string, at: number, escapeEnd: number) => at > 0 && at !== escapeEnd && WORD.test(text[at - 1]!);

function scan(text: string): Found[] {
  const found: Found[] = [];
  if (text.includes("@")) {
    for (const m of text.matchAll(EMAIL)) if (m[1]) found.push({ start: m.index, end: m.index + m[1].length, kind: "EMAIL" });
  }
  let escapeEnd = -1;
  IBAN_START.lastIndex = 0;
  for (let m = IBAN_START.exec(text); m; m = IBAN_START.exec(text)) {
    if (!m[1]) { escapeEnd = IBAN_START.lastIndex; continue; }
    const end = joined(text, m.index, escapeEnd) ? -1 : ibanEnd(text, m.index);
    if (end > 0) { found.push({ start: m.index, end, kind: "IBAN" }); IBAN_START.lastIndex = end; }
  }
  escapeEnd = -1;
  for (const m of text.matchAll(DIGITS)) {
    if (!m[1]) escapeEnd = m.index + m[0].length;
    else inRun(text, m.index, m[1], !joined(text, m.index, escapeEnd), found);
  }
  // An address or IBAN wins over digits inside it.
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: Found[] = [];
  for (const one of found) if (!kept.length || one.start >= kept[kept.length - 1]!.end) kept.push(one);
  return kept;
}

export const hasPersonalData = (text: string): boolean => scan(text).length > 0;

const MARK = /\[(?:EMAIL|PHONE|IBAN|CARD|ID)(X*)_\d+\]/gi;

export interface PersonalDataMask {
  /** Did any value become a mark? */
  readonly used: boolean;
  mask(text: string): string;
  /** Marks back to values. A mark of no value stays as it is. */
  restore(text: string): string;
}

/** `texts`: everything that will be masked with it; a mark that already stands in there gets no second meaning. */
export function personalDataMask(texts: readonly string[]): PersonalDataMask {
  let spare = -1;
  for (const text of texts) for (const m of text.matchAll(MARK)) spare = Math.max(spare, m[1]!.length);
  const suffix = "X".repeat(spare + 1);
  const marks = new Map<string, string>();
  const values = new Map<string, string>();
  const count: Partial<Record<PersonalKind, number>> = {};
  return {
    get used() { return values.size > 0; },
    mask(text) {
      let out = "";
      let at = 0;
      for (const { start, end, kind } of scan(text)) {
        const value = text.slice(start, end);
        let mark = marks.get(value);
        if (!mark) {
          mark = `[${kind}${suffix}_${(count[kind] = (count[kind] ?? 0) + 1)}]`;
          marks.set(value, mark);
          values.set(mark, value);
        }
        out += text.slice(at, start) + mark;
        at = end;
      }
      return at ? out + text.slice(at) : text;
    },
    restore: (text) => (values.size ? text.replace(MARK, (mark) => values.get(mark.toUpperCase()) ?? mark) : text),
  };
}

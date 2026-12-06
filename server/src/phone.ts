import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';

/**
 * Turns what a person typed into the digits WhatsApp expects (international number, no "+"),
 * or null when it cannot be a phone number.
 *
 * - "+228 90 12 34 56" and "0022890123456" are international and kept as is.
 * - With a default country (DEFAULT_COUNTRY=TG), "90 12 34 56" becomes 22890123456 and the
 *   French "06 12 34 56 78" with FR becomes 33612345678.
 * - Without a default country, a number without "+" or "00" is read as already international.
 */
export function normalizePhone(raw: string, defaultCountry?: CountryCode): string | null {
  const input = String(raw ?? '').trim();
  if (!input || input.length > 40) return null;
  // Anything other than digits, spaces, separators and one leading "+" is not a phone number.
  if (!/^\+?[\d\s().\-/]+$/.test(input)) return null;

  const compact = input.replace(/[\s().\-/]/g, '');
  let parsed;
  if (compact.startsWith('+')) {
    parsed = parsePhoneNumberFromString(compact);
  } else if (compact.startsWith('00')) {
    parsed = parsePhoneNumberFromString(`+${compact.slice(2)}`);
  } else if (defaultCountry) {
    parsed = parsePhoneNumberFromString(compact, defaultCountry);
  } else {
    parsed = parsePhoneNumberFromString(`+${compact}`);
  }
  if (!parsed || !parsed.isPossible()) return null;
  return parsed.number.slice(1);
}

export interface NormalizedPhones {
  /** Valid, unique numbers in input order. */
  valid: string[];
  /** Lines that are not phone numbers, as typed. */
  invalid: string[];
  /** How many valid lines repeated an earlier number. */
  duplicates: number;
}

export function normalizePhoneList(lines: readonly unknown[], defaultCountry?: CountryCode): NormalizedPhones {
  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: string[] = [];
  let duplicates = 0;
  for (const line of lines) {
    const text = typeof line === 'string' ? line.trim() : typeof line === 'number' ? String(line) : '';
    if (!text) continue;
    const phone = normalizePhone(text, defaultCountry);
    if (!phone) {
      invalid.push(text);
      continue;
    }
    if (seen.has(phone)) {
      duplicates += 1;
      continue;
    }
    seen.add(phone);
    valid.push(phone);
  }
  return { valid, invalid, duplicates };
}

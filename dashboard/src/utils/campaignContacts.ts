/**
 * The server is the only judge of what a valid phone number is (country rules, + / 00
 * prefixes): the dashboard only splits text into raw lines and sends them to
 * /api/phones/normalize.
 */

/** Pasted text → one raw entry per line, comma or semicolon. */
export function splitPhoneLines(raw: string): string[] {
  return raw
    .split(/[\r\n,;]+/)
    .map(line => line.trim())
    .filter(Boolean);
}

/** CSV/TXT file → the first cell of each line, without a header row. */
export function parseContactsText(text: string): string[] {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];
  const firstCell = (line: string) => (line.split(/[,;\t]/)[0] ?? line).replace(/^"|"$/g, '').trim();
  const looksLikeHeader = /[a-z]/i.test(firstCell(lines[0])) && !/\d{6,}/.test(lines[0]);
  return (looksLikeHeader ? lines.slice(1) : lines).map(firstCell).filter(Boolean);
}

/**
 * Minutes a campaign takes: the anti-ban pause between two numbers (average of min and max)
 * plus the short gap between photos of a set.
 */
export function estimateCampaignMinutes(
  recipientCount: number,
  delayMinMs: number,
  delayMaxMs: number,
  extraPhotosPerRecipient = 0,
): number {
  const perRecipient = (delayMinMs + delayMaxMs) / 2 + Math.max(0, extraPhotosPerRecipient) * 800;
  return Math.max(1, Math.ceil((recipientCount * perRecipient) / 60_000));
}

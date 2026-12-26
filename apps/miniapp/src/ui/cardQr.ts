/**
 * What the client's QR contains and what the desk scanner accepts — kept together on purpose:
 * they once disagreed ("HF:HF4821" on the card, "HF:4821" expected) and no card could be scanned.
 * The client code already starts with "HF"; the Worker (parseLookup) accepts every form below.
 */
export const cardQrPayload = (code: string): string => 'HF:' + code;

/** "HF:HF4821" (the card), "HF:4821" and "HF4821". Anything else is not a honey card. */
export const isCardQr = (data: string): boolean => /^HF(?::\s*(?:HF)?)?\s*\d{4,6}$/i.test(data.trim());

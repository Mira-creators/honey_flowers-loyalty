// The desk scanner must accept exactly what the client's card shows. Run: node --experimental-strip-types apps/miniapp/test/cardQr.test.mjs
import assert from 'node:assert/strict';
import { cardQrPayload, isCardQr } from '../src/ui/cardQr.ts';

for (const code of ['HF4821', 'HF48210', 'HF482105']) assert.equal(isCardQr(cardQrPayload(code)), true, code); // codes are "HF" + 4..6 digits
for (const ok of ['HF:4821', 'HF4821', 'hf:hf4821', ' HF:HF4821\n']) assert.equal(isCardQr(ok), true, ok);
for (const bad of ['', '4821', 'https://example.com/HF4821', 'HF:HF482', 'HF:HF4821057', '+998901234567']) assert.equal(isCardQr(bad), false, bad);
console.log('cardQr: 13/13 passed');

// UI-23: one date format. Run: node --experimental-strip-types apps/miniapp/test/dates.test.mjs
import assert from 'node:assert/strict';
import { fmtDay, fmtDateTime } from '../src/ui/dates.ts';

const now = Date.parse('2026-11-27T12:00:00Z');
assert.equal(fmtDay('2026-11-27', 'ru', { now }), '27 ноя');                       // calendar day, as is
assert.equal(fmtDay('2026-12-02', 'ru', { now }), '2 дек');                        // was «до 2026-12-02» at the till
assert.equal(fmtDay('2025-11-29', 'ru', { now }), '29 ноя 2025');                  // other year → with year
assert.equal(fmtDay('2026-11-27', 'ru', { now, year: true }), '27 ноя 2026');
assert.equal(fmtDay('2026-11-27T20:30:00Z', 'ru', { now }), '28 ноя');             // instant → Tashkent day (UTC+5)
assert.equal(fmtDay('2026-11-27', 'uz', { now }), '27-noyabr');
assert.equal(fmtDateTime('2026-11-27T12:10:00Z', 'ru', { now }), '27 ноя, 17:10'); // was «2026-11-27 17:10» in the console
assert.equal(fmtDay(null), '—');
assert.equal(fmtDateTime(undefined), '—');
console.log('dates: 9/9 passed');

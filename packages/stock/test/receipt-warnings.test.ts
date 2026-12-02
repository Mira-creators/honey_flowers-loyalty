import { describe, expect, it } from 'vitest';
import { computeReceipt, warningLevel, type ReceiptInput, type ReceiptItemInfo } from '../src/index.js';

// rose: last price 12 000 сум/stem, pack 25; euc: no history, std 6 000
const rose: ReceiptItemInfo = { id: 'rose', name: 'Роза', kind: 'flower', packSize: 25, trackStock: true, lastCostMu: 12_000_000, stdCostMu: null };
const euc: ReceiptItemInfo = { id: 'euc', name: 'Эвкалипт', kind: 'greenery', packSize: null, trackStock: true, lastCostMu: null, stdCostMu: 6_000_000 };
const items = new Map([[rose.id, rose], [euc.id, euc]]);
const uzs = (lines: ReceiptInput['lines'], over: Partial<ReceiptInput> = {}): ReceiptInput => ({ currency: 'UZS', fxRateX100: null, priceMode: 'lines', extraCostUzs: 0, lines, ...over });
const codes = (inp: ReceiptInput) => computeReceipt(inp, items).warnings.map((w) => `${w.code}:${w.level}`);

describe('A3: receipt input checks', () => {
  it('normal prices → no warnings', () => {
    expect(codes(uzs([{ itemId: 'rose', qty: 2, unit: 'pack', price: 300_000, per: 'pack' }, { itemId: 'euc', qty: 10, unit: 'base', price: 6_500, per: 'unit' }]))).toEqual([]);
  });
  it('extra zero (×10) and missing zero (÷10) → stop', () => {
    expect(codes(uzs([{ itemId: 'rose', qty: 50, unit: 'base', price: 120_000, per: 'unit' }]))).toEqual(['price_x10:stop']);
    expect(codes(uzs([{ itemId: 'rose', qty: 50, unit: 'base', price: 1_200, per: 'unit' }]))).toEqual(['price_x10:stop']);
    expect(computeReceipt(uzs([{ itemId: 'rose', qty: 50, unit: 'base', price: 120_000, per: 'unit' }]), items).warnings[0]!.message).toMatch(/в 10 раз дороже — лишний ноль/);
  });
  it('price per pack typed as per stem (and back) → stop with the hint', () => {
    const a = computeReceipt(uzs([{ itemId: 'rose', qty: 2, unit: 'pack', price: 300_000, per: 'unit' }]), items).warnings;
    expect(a.map((w) => w.code)).toEqual(['price_per_pack']);
    expect(a[0]!.message).toMatch(/цена за пачку \(25 шт\)/);
    const b = computeReceipt(uzs([{ itemId: 'rose', qty: 2, unit: 'pack', price: 12_000, per: 'pack' }]), items).warnings;
    expect(b.map((w) => w.code)).toEqual(['price_per_pack']);
    expect(b[0]!.message).toMatch(/цена одной штуки/);
  });
  it('±30 % from the last price → warn only; std cost (no history) checks only ×5', () => {
    expect(codes(uzs([{ itemId: 'rose', qty: 50, unit: 'base', price: 16_000, per: 'unit' }]))).toEqual(['price_jump:warn']);
    expect(codes(uzs([{ itemId: 'euc', qty: 10, unit: 'base', price: 9_000, per: 'unit' }]))).toEqual([]);
    expect(codes(uzs([{ itemId: 'euc', qty: 10, unit: 'base', price: 60_000, per: 'unit' }]))).toEqual(['price_x10:stop']);
  });
  it('zero price → stop', () => {
    expect(codes(uzs([{ itemId: 'euc', qty: 10, unit: 'base', price: 0, per: 'unit' }]))).toEqual(['zero_price:stop']);
  });
  it('«одной суммой» with an extra zero in the total → stop on the auto lines', () => {
    const w = computeReceipt(uzs([{ itemId: 'rose', qty: 50, unit: 'base' }], { priceMode: 'total', total: 6_000_000 }), items).warnings;
    expect(w.map((x) => x.code)).toEqual(['price_x10']);
    expect(w[0]!.message).toMatch(/сумму поставки/);
  });
  it('fx: impossible → stop; > 5 % from the last USD receipt → warn', () => {
    const usd = (fx: number, last: number | null) => uzs([{ itemId: 'rose', qty: 50, unit: 'base', price: 95, per: 'unit' }], { currency: 'USD', fxRateX100: fx, lastFxRateX100: last });
    expect(codes(usd(1_285_000, 1_280_000))).toEqual([]);
    expect(codes(usd(1_385_000, 1_280_000))).toEqual(['fx_jump:warn']);
    expect(codes(usd(128_500, 1_280_000))).toContain('fx_range:stop');
  });
  it('levels', () => {
    expect(warningLevel('price_jump')).toBe('warn');
    expect(warningLevel('backdate')).toBe('warn');
    expect(warningLevel('price_x10')).toBe('stop');
  });
});

/** UI-16: rules and consent in Uzbek (Latin), a draft translation marked for a lawyer and a native speaker. */
import type { LegalDTO } from '@honey/contracts';
import { describe, expect, it } from 'vitest';
import { call, json, T } from './helpers.js';

describe('UI-16: GET /api/legal carries the Uzbek draft', () => {
  it('summary, rules and consent in Uzbek, same structure as Russian, each document starts with the draft note', async () => {
    const l = await json<LegalDTO>(call('/api/legal', { user: T + 7701 }));
    expect(l.uz).toBeTruthy();
    const uz = l.uz!;
    expect(uz.summary).toHaveLength(l.summary.length);
    for (const doc of [uz.rules, uz.consent]) {
      expect(doc.paragraphs[0]).toMatch(/Qoralama tarjima: yurist va o‘zbek tili sohibi tekshirishi kerak/);
      expect(doc.paragraphs.join(' ')).not.toMatch(/[А-Яа-яЁё]/); // no Russian left (placeholders translated too)
    }
    expect(uz.rules.title).toBe('«Asal kartasi» sodiqlik dasturi qoidalari');
    // the sections line up with the Russian ones
    const heads = (p: string[]) => p.filter((x) => x.startsWith('## ')).map((x) => x.slice(3, 5));
    expect(heads(uz.rules.paragraphs)).toEqual(heads(l.rules.paragraphs));
    expect(heads(uz.consent.paragraphs)).toEqual(heads(l.consent.paragraphs));
    // the rules in force are in the text: the minimum for a cell, the expiry days
    expect(uz.rules.paragraphs.join(' ').replace(/\s/g, ' ')).toMatch(/\(\d[\d ]* so‘mdan\)/);
    expect(uz.rules.paragraphs.join(' ')).toMatch(/\d+ kun davomida xarid bo‘lmasa/);
    // one apostrophe style (UI-38): ‘ only
    expect(JSON.stringify(uz)).not.toMatch(/[a-z]'[a-z]/i);
  });
});

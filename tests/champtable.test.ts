import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHAMPION_TABLE_FILE, loadChampionTable } from '../src/main/champdata';
import { parseChampionTable, parseCsv } from '../src/shared/champtable';

// Data Dragon 16.23.1'deki şampiyon listesi (2026-11-28'de alındı).
const roster = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/ddragon-16.23.1-champions.json'), 'utf8')) as {
  version: string;
  champions: [number, string][];
};

const HEADER = 'id,anahtar,ad,sınıf,ikinci sınıf,roller,hasar,menzil,başlatma,ayırma,koruma,yıpratma,kitle kontrolü,alan etkisi,ön saf,not';

describe('şampiyon tablosu (data/champions.csv)', () => {
  const table = loadChampionTable();

  it('hatasız okunur', () => {
    expect(table.errors).toEqual([]);
    expect(path.resolve(CHAMPION_TABLE_FILE)).toBe(path.resolve(__dirname, '../data/champions.csv'));
  });

  it(`Data Dragon ${roster.version}'deki her şampiyonun bir satırı var ve kimlikler tutuyor`, () => {
    const missing = roster.champions.filter(([id]) => !table.rows.has(id)).map(([, key]) => key);
    expect(missing).toEqual([]);
    const wrongKey = roster.champions.filter(([id, key]) => table.rows.get(id)?.key !== key).map(([, key]) => key);
    expect(wrongKey).toEqual([]);
    const extra = [...table.rows.values()].filter((r) => !roster.champions.some(([id]) => id === r.id)).map((r) => r.key);
    expect(extra).toEqual([]);
  });

  // Tabloda yazım hatalarını yakalamak için tutarlılık kontrolleri.
  it('tanklar dayanıklı, suikastçı ve nişancılar kırılgan', () => {
    const rows = [...table.rows.values()];
    const bad = (cond: (r: (typeof rows)[number]) => boolean) => rows.filter(cond).map((r) => r.key);
    expect(bad((r) => (r.class === 'Vanguard' || r.class === 'Warden') && r.traits.frontline < 2)).toEqual([]);
    expect(bad((r) => (r.class === 'Assassin' || r.class === 'Marksman' || r.class === 'Artillery') && r.traits.frontline > 2)).toEqual([]);
    expect(bad((r) => (r.class === 'Marksman' || r.class === 'Artillery') && r.traits.range === 0)).toEqual([]);
    expect(bad((r) => r.class === 'Vanguard' && r.traits.engage < 2)).toEqual([]);
    expect(bad((r) => r.class === 'Enchanter' && r.traits.peel < 2)).toEqual([]);
    expect(bad((r) => r.secondClass === r.class)).toEqual([]);
  });

  it("ön saf Riot'un 1-3 dayanıklılık puanı; kitle kontrolünde yalnız Kai'Sa 0", () => {
    const rows = [...table.rows.values()];
    expect(rows.filter((r) => r.traits.frontline < 1).map((r) => r.key)).toEqual([]);
    expect(rows.filter((r) => r.traits.cc < 1).map((r) => r.key)).toEqual(['Kaisa']);
  });

  it('her rolde yeterince şampiyon var (rol tahmini için)', () => {
    const rows = [...table.rows.values()];
    for (const p of ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'] as const) {
      expect(rows.filter((r) => r.positions[0] === p).length).toBeGreaterThan(12);
    }
  });
});

describe('tablo okuyucu', () => {
  it('tırnaklı alanları, BOM\'u ve Windows satır sonlarını okur', () => {
    expect(parseCsv('﻿a,"b, c","d ""e"""\r\n1,2,3\r\n')).toEqual([
      ['a', 'b, c', 'd "e"'],
      ['1', '2', '3'],
    ]);
  });

  it('hatalı satırı atlar, diğerlerini okur', () => {
    const csv = [
      HEADER,
      '1,Annie,Annie,Burst,,orta/destek,büyü,2,2,1,1,0,2,2,0,',
      '2,Olaf,Olaf,Berserker,,orman,fiziksel,0,1,0,0,1,1,0,2,',
      '3,Galio,Galio,Warden,,orta/kenar,büyü,0,3,1,2,1,3,2,2,',
      '4,Twisted,TF,Burst,,orta,büyü,2,1,1,1,1,5,1,0,',
      '5,X,X,Burst,,orta,ateş,2,1,1,1,1,1,1,0,',
      '1,Annie,Annie,Burst,,orta,büyü,2,2,1,1,0,2,2,0,',
      '"6",Lux,Lux,burst,artillery,"destek/orta",Büyü,3,0,1,2,2,2,2,0,"not, virgüllü"',
    ].join('\n');
    const t = parseChampionTable(csv);
    expect([...t.rows.keys()]).toEqual([1, 6]);
    expect(t.errors).toHaveLength(5);
    expect(t.errors.join('\n')).toMatch(/Berserker/);
    expect(t.errors.join('\n')).toMatch(/roller geçersiz/);
    expect(t.errors.join('\n')).toMatch(/0-3/);
    expect(t.errors.join('\n')).toMatch(/iki kez/);
    expect(t.rows.get(6)).toMatchObject({ class: 'Burst', secondClass: 'Artillery', positions: ['UTILITY', 'MIDDLE'], damage: 'magic', note: 'not, virgüllü' });
  });

  it('sütun eksikse hiçbir satırı almaz', () => {
    const t = parseChampionTable('id,anahtar,ad,sınıf\n1,Annie,Annie,Burst\n');
    expect(t.rows.size).toBe(0);
    expect(t.errors[0]).toMatch(/sütun eksik/);
  });

  it('dosya yoksa boş tablo döner, uygulama çökmez', () => {
    const t = loadChampionTable(path.join(__dirname, 'yok.csv'));
    expect(t.rows.size).toBe(0);
    expect(t.errors).toHaveLength(1);
  });
});

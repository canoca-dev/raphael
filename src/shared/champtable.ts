// Şampiyon sınıf ve özellik tablosu (data/champions.csv).
// Sınıf, kitle kontrolü, ön saf ve hasar türü Riot'un verisinden (kaynaklar data/README.md'de);
// diğer 0-3 puanlar bizim tahminimiz. Aşama 3b'de kurallar maç verisiyle sınanacak.
// Bu dosya hem ana süreçte hem arayüzde (önizleme) kullanıldığı için Node'a bağımlı değildir.

export const CLASSES = [
  'Vanguard',
  'Warden',
  'Catcher',
  'Enchanter',
  'Juggernaut',
  'Diver',
  'Burst',
  'Battlemage',
  'Artillery',
  'Marksman',
  'Assassin',
  'Skirmisher',
  'Specialist',
] as const;
export type ChampClass = (typeof CLASSES)[number];

export const CLASS_NAMES: Record<ChampClass, string> = {
  Vanguard: 'Öncü tank',
  Warden: 'Koruyucu tank',
  Catcher: 'Yakalayıcı',
  Enchanter: 'Güçlendirici',
  Juggernaut: 'Juggernaut',
  Diver: 'Dalıcı',
  Burst: 'Patlama büyücüsü',
  Battlemage: 'Savaş büyücüsü',
  Artillery: 'Topçu büyücü',
  Marksman: 'Nişancı',
  Assassin: 'Suikastçı',
  Skirmisher: 'Düellocu',
  Specialist: 'Özel',
};

/** LCU'nun assignedPosition değerleriyle aynı adlar (büyük harfle). */
export const POSITIONS = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'] as const;
export type Position = (typeof POSITIONS)[number];

const POSITION_WORDS: Record<string, Position> = { üst: 'TOP', orman: 'JUNGLE', orta: 'MIDDLE', alt: 'BOTTOM', destek: 'UTILITY' };

export type DamageType = 'physical' | 'magic' | 'mixed';
const DAMAGE_WORDS: Record<string, DamageType> = { fiziksel: 'physical', büyü: 'magic', karma: 'mixed' };

/** 0-3 arası elle verilen puanlar. Anlamları data/README.md'de. */
export const TRAITS = ['engage', 'disengage', 'peel', 'poke', 'cc', 'aoe', 'frontline', 'range'] as const;
export type Trait = (typeof TRAITS)[number];
export type Traits = Record<Trait, number>;

export const TRAIT_NAMES: Record<Trait, string> = {
  engage: 'Başlatma',
  disengage: 'Ayırma',
  peel: 'Koruma',
  poke: 'Uzaktan yıpratma',
  cc: 'Kitle kontrolü',
  aoe: 'Alan etkisi',
  frontline: 'Ön saf',
  range: 'Menzil',
};

const TRAIT_COLUMNS: Record<Trait, string> = {
  engage: 'başlatma',
  disengage: 'ayırma',
  peel: 'koruma',
  poke: 'yıpratma',
  cc: 'kitle kontrolü',
  aoe: 'alan etkisi',
  frontline: 'ön saf',
  range: 'menzil',
};

export interface ChampionRow {
  id: number; // Riot şampiyon numarası (Data Dragon "key")
  key: string; // Data Dragon kimliği, ör. "MonkeyKing"
  name: string; // İngilizce ad (yalnız tabloyu okumayı kolaylaştırmak için)
  class: ChampClass;
  secondClass?: ChampClass;
  positions: Position[]; // en sık oynanan rol başta
  damage: DamageType;
  traits: Traits;
  note?: string;
}

export interface ChampionTable {
  rows: Map<number, ChampionRow>;
  errors: string[]; // okunamayan satırlar; bu satırlar tabloya alınmaz
}

/** Basit CSV okuyucu: virgülle ayrılmış, gerekirse çift tırnaklı alanlar. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const src = text.replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== '')) rows.push(row);
  return rows;
}

const norm = (s: string) => s.trim().toLocaleLowerCase('tr');

function parseClass(v: string): ChampClass | undefined {
  const t = v.trim().toLowerCase();
  return CLASSES.find((c) => c.toLowerCase() === t);
}

/** data/champions.csv içeriğini okur. Hatalı satırlar atlanır ve errors'a yazılır, böylece tek bir yazım hatası analizi durdurmaz. */
export function parseChampionTable(csv: string): ChampionTable {
  const rows = new Map<number, ChampionRow>();
  const errors: string[] = [];
  const [header, ...lines] = parseCsv(csv);
  if (!header) return { rows, errors: ['Tablo boş'] };
  const col = new Map(header.map((h, i) => [norm(h), i]));
  const required = ['id', 'anahtar', 'ad', 'sınıf', 'roller', 'hasar', ...Object.values(TRAIT_COLUMNS)];
  const missingCols = required.filter((c) => !col.has(c));
  if (missingCols.length) return { rows, errors: [`Tabloda sütun eksik: ${missingCols.join(', ')}`] };
  const get = (line: string[], name: string) => (line[col.get(name) ?? -1] ?? '').trim();

  lines.forEach((line, i) => {
    const where = `${i + 2}. satır`;
    const id = Number(get(line, 'id'));
    const key = get(line, 'anahtar');
    if (!Number.isInteger(id) || id <= 0 || !key) return errors.push(`${where}: id ya da anahtar geçersiz`);
    const cls = parseClass(get(line, 'sınıf'));
    if (!cls) return errors.push(`${where} (${key}): sınıf bilinmiyor: "${get(line, 'sınıf')}"`);
    const second = get(line, 'ikinci sınıf');
    const secondClass = second ? parseClass(second) : undefined;
    if (second && !secondClass) return errors.push(`${where} (${key}): ikinci sınıf bilinmiyor: "${second}"`);
    const positions = get(line, 'roller')
      .split('/')
      .map((p) => POSITION_WORDS[norm(p)]);
    if (!positions.length || positions.some((p) => !p) || new Set(positions).size !== positions.length) {
      return errors.push(`${where} (${key}): roller geçersiz: "${get(line, 'roller')}" (üst/orman/orta/alt/destek)`);
    }
    const damage = DAMAGE_WORDS[norm(get(line, 'hasar'))];
    if (!damage) return errors.push(`${where} (${key}): hasar fiziksel, büyü ya da karma olmalı`);
    const traits = {} as Traits;
    for (const t of TRAITS) {
      const raw = get(line, TRAIT_COLUMNS[t]);
      const v = Number(raw);
      if (raw === '' || !Number.isInteger(v) || v < 0 || v > 3) return errors.push(`${where} (${key}): ${TRAIT_COLUMNS[t]} 0-3 arası tam sayı olmalı`);
      traits[t] = v;
    }
    if (rows.has(id)) return errors.push(`${where} (${key}): id ${id} iki kez yazılmış`);
    rows.set(id, {
      id,
      key,
      name: get(line, 'ad') || key,
      class: cls,
      secondClass,
      positions: positions as Position[],
      damage,
      traits,
      note: get(line, 'not') || undefined,
    });
  });
  return { rows, errors };
}

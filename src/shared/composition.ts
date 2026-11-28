// Seçim ekranı kompozisyon analizi (Aşama 3a).
// Yalnız şampiyonlara bakar: oyuncu adı, kimliği ya da istatistiği bu hesaba hiç girmez.
// Sayısal kazanma oranı yok; uyarılar elle yazılmış kurallardan gelir ve her biri
// neye dayandığını (basis) yanında taşır. Kurallar Aşama 3b'de maç verisiyle sınanacak.

import {
  CLASS_NAMES,
  POSITIONS,
  TRAITS,
  type ChampClass,
  type ChampionRow,
  type DamageType,
  type Position,
  type Traits,
} from './champtable';

/**
 * Kural eşikleri tek yerde: 3b'de veriyle ayarlanacak.
 * Ön saf ve kitle kontrolü Riot'un istemcideki 1-3 puanları: "3 olan yok ve 2 olan en çok
 * maxMedium şampiyon" ise uyarı çıkar.
 */
export const RULES = {
  frontline: { minKnown: 3, maxMedium: 1 },
  damage: { minKnown: 3, share: 0.75 },
  engage: { them: 6, usDisengagePeel: 5 },
  divers: { count: 2 },
  poke: { them: 6, usEngage: 5 },
  lowEngage: { minKnown: 4, total: 3, max: 3 },
  lowCc: { minKnown: 4, maxMedium: 1 },
  rolePlausible: 0.25, // rol tahmininde ikinci ihtimal bu paydan büyükse "üst ya da orman" yazılır
} as const;

/** Bir şampiyonun takım hasarındaki kaba payı: tank ve güçlendiricilerin hasarı az sayılır. */
const CLASS_DAMAGE_WEIGHT: Partial<Record<ChampClass, number>> = { Enchanter: 0.3, Warden: 0.4, Vanguard: 0.5, Catcher: 0.6 };
const DAMAGE_SPLIT: Record<DamageType, [number, number]> = { physical: [0.9, 0.1], magic: [0.1, 0.9], mixed: [0.5, 0.5] };

export const SUMMONERS_RIFT_MAP = 11;
// Sihirdar Vadisi'nin olağan kuyrukları (normal, dereceli, hızlı oyun, Clash, yapay zekâya karşı).
const SR_QUEUES = new Set([400, 420, 430, 440, 480, 490, 700, 830, 840, 850, 870, 880, 890]);

/** Kuyruk biliniyorsa ona, bilinmiyorsa haritaya bakar; ikisi de yoksa açık bırakır. */
export function isSummonersRift(queueId: number | undefined, mapId: number | undefined): boolean {
  if (queueId && queueId > 0) return SR_QUEUES.has(queueId);
  if (mapId && mapId > 0) return mapId === SUMMONERS_RIFT_MAP;
  return true;
}

export const POSITION_NAMES: Record<Position, string> = { TOP: 'üst', JUNGLE: 'orman', MIDDLE: 'orta', BOTTOM: 'alt', UTILITY: 'destek' };

export function toPosition(p: string | undefined): Position | undefined {
  const u = (p ?? '').toUpperCase();
  if (u === 'MID') return 'MIDDLE';
  if (u === 'SUPPORT') return 'UTILITY';
  return (POSITIONS as readonly string[]).includes(u) ? (u as Position) : undefined;
}

// ---- Girdi ve çıktı ----

export interface SlotInput {
  cellId: number;
  championId: number; // 0: henüz seçmedi
  name?: string; // görünen ad (Data Dragon, Türkçe)
  key?: string; // görsel adı
  locked: boolean; // false: üzerinde duruyor ama kilitlemedi
  position?: string; // LCU assignedPosition (yalnız kendi takımımızda)
}

export interface CompositionInput {
  us: SlotInput[];
  them: SlotInput[];
  table: ReadonlyMap<number, ChampionRow>;
  /** Şampiyonun rollere dağılımı. Verilmezse tablodaki rol sırası kullanılır (3b'de maç verisi gelecek). */
  rolePrior?: (championId: number) => Partial<Record<Position, number>> | undefined;
}

export interface AnalyzedChampion {
  cellId: number;
  championId: number;
  name: string;
  key?: string;
  locked: boolean;
  inTable: boolean;
  class?: ChampClass;
  secondClass?: ChampClass;
  damage?: DamageType;
  traits?: Traits;
  /** Bilinen rol (kendi takımında LCU'dan) ya da tahmin; tahminde en fazla iki ihtimal. */
  positions: Position[];
  positionGuessed: boolean;
}

export interface TeamProfile {
  champions: AnalyzedChampion[];
  counted: number; // tabloda olan, hesaba katılan şampiyon
  remaining: number; // henüz seçilmemiş yer
  traits: Traits; // puanların toplamı
  damage?: { physical: number; magic: number }; // kaba pay (0-1); hesaba katılan yoksa yok
  tentative: boolean; // kilitlenmemiş seçim hesaba katıldı
}

export type RuleId =
  | 'no-frontline'
  | 'one-damage-type'
  | 'low-engage'
  | 'low-cc'
  | 'them-one-damage-type'
  | 'strong-engage'
  | 'divers'
  | 'poke'
  | 'bot-engage-vs-enchanter';

export interface CompositionNote {
  rule: RuleId;
  side: 'us' | 'them'; // us: takımının eksiği, them: rakibin tehdidi
  level: 'warn' | 'info';
  text: string;
  basis: string; // "nasıl anlaşıldı": hangi puanlar, hangi eşik
  tentative: boolean; // kilitlenmemiş bir seçime dayanıyor
}

export interface CompositionAnalysis {
  us: TeamProfile;
  them: TeamProfile;
  notes: CompositionNote[];
  missing: string[]; // tabloda olmayan şampiyonlar (analize katılmadı)
}

// ---- Rol tahmini ----

const ORDER_WEIGHTS = [1, 0.35, 0.12, 0.05, 0.02];
const UNLISTED_WEIGHT = 0.01;

/** Tablodaki rol sırasından kaba bir ağırlık: ilk rol en olası. Veri gelene kadar kullanılır. */
export function tablePrior(row: ChampionRow | undefined): Record<Position, number> {
  const out = {} as Record<Position, number>;
  for (const p of POSITIONS) out[p] = row ? UNLISTED_WEIGHT : 1;
  row?.positions.forEach((p, i) => (out[p] = ORDER_WEIGHTS[i] ?? UNLISTED_WEIGHT));
  return out;
}

/**
 * Şampiyonları birbirinden farklı rollere dağıtır: her olası dağılım (en fazla 5! = 120)
 * ağırlıkların çarpımıyla puanlanır ve her şampiyon için rollerin payı çıkarılır.
 * Rolü bilinen (fixed) şampiyon o rolü kapatır.
 */
export function assignRoles(
  champs: { championId: number; fixed?: Position }[],
  prior: (championId: number) => Record<Position, number>,
): Record<Position, number>[] {
  const result = champs.map((c) => {
    const r = {} as Record<Position, number>;
    for (const p of POSITIONS) r[p] = c.fixed ? (p === c.fixed ? 1 : 0) : 0;
    return r;
  });
  const taken = new Set(champs.map((c) => c.fixed).filter((p): p is Position => !!p));
  const free = POSITIONS.filter((p) => !taken.has(p));
  const open = champs.map((c, i) => ({ c, i })).filter((x) => !x.c.fixed);
  if (!open.length) return result;

  const weights = open.map((x) => prior(x.c.championId));
  if (open.length > free.length) {
    // Bozuk veri (aynı rol iki kez): dağıtmadan tek tek ağırlıkla.
    open.forEach((x, j) => normalizeInto(result[x.i], weights[j]));
    return result;
  }
  let total = 0;
  const acc = open.map(() => ({}) as Record<Position, number>);
  const used = new Set<Position>();
  const chosen: Position[] = [];
  const walk = (j: number, score: number) => {
    if (j === open.length) {
      total += score;
      chosen.forEach((p, k) => (acc[k][p] = (acc[k][p] ?? 0) + score));
      return;
    }
    for (const p of free) {
      if (used.has(p)) continue;
      used.add(p);
      chosen.push(p);
      walk(j + 1, score * weights[j][p]);
      chosen.pop();
      used.delete(p);
    }
  };
  walk(0, 1);
  open.forEach((x, k) => {
    for (const p of POSITIONS) result[x.i][p] = total > 0 ? (acc[k][p] ?? 0) / total : 0;
  });
  return result;
}

function normalizeInto(out: Record<Position, number>, w: Record<Position, number>) {
  const sum = POSITIONS.reduce((s, p) => s + w[p], 0);
  for (const p of POSITIONS) out[p] = sum > 0 ? w[p] / sum : 0;
}

/** Paylardan gösterilecek roller: en olası, ikincisi de yeterince olasıysa o da. */
export function likelyPositions(share: Record<Position, number>): Position[] {
  const sorted = POSITIONS.filter((p) => share[p] > 0).sort((a, b) => share[b] - share[a]);
  if (!sorted.length) return [];
  return sorted.length > 1 && share[sorted[1]] >= RULES.rolePlausible ? sorted.slice(0, 2) : sorted.slice(0, 1);
}

// ---- Takım profili ----

const emptyTraits = (): Traits => Object.fromEntries(TRAITS.map((t) => [t, 0])) as Traits;

function buildTeam(slots: SlotInput[], input: CompositionInput, useAssigned: boolean): TeamProfile {
  const picked = slots.filter((s) => s.championId > 0);
  const rows = picked.map((s) => input.table.get(s.championId));
  const prior = (id: number) => {
    const fromData = input.rolePrior?.(id);
    if (fromData && POSITIONS.some((p) => (fromData[p] ?? 0) > 0)) {
      return Object.fromEntries(POSITIONS.map((p) => [p, fromData[p] ?? 0])) as Record<Position, number>;
    }
    return tablePrior(input.table.get(id));
  };
  const fixed = picked.map((s) => (useAssigned ? toPosition(s.position) : undefined));
  // Aynı rol iki kişiye atanmışsa (LCU'da olmamalı) ikisini de tahmine bırak.
  const counts = new Map<Position, number>();
  for (const f of fixed) if (f) counts.set(f, (counts.get(f) ?? 0) + 1);
  const cleanFixed = fixed.map((f) => (f && counts.get(f) === 1 ? f : undefined));
  const shares = assignRoles(
    picked.map((s, i) => ({ championId: s.championId, fixed: cleanFixed[i] })),
    prior,
  );

  const champions: AnalyzedChampion[] = picked.map((s, i) => {
    const row = rows[i];
    return {
      cellId: s.cellId,
      championId: s.championId,
      name: s.name ?? row?.name ?? `#${s.championId}`,
      key: s.key ?? row?.key,
      locked: s.locked,
      inTable: !!row,
      class: row?.class,
      secondClass: row?.secondClass,
      damage: row?.damage,
      traits: row?.traits,
      positions: cleanFixed[i] ? [cleanFixed[i]!] : likelyPositions(shares[i]),
      positionGuessed: !cleanFixed[i],
    };
  });

  const traits = emptyTraits();
  let phys = 0;
  let mag = 0;
  for (const c of champions) {
    if (!c.traits) continue;
    for (const t of TRAITS) traits[t] += c.traits[t];
    const w = (c.class && CLASS_DAMAGE_WEIGHT[c.class]) ?? 1;
    const [p, m] = DAMAGE_SPLIT[c.damage!];
    phys += w * p;
    mag += w * m;
  }
  const counted = champions.filter((c) => c.inTable).length;
  return {
    champions,
    counted,
    remaining: Math.max(0, slots.length - picked.length),
    traits,
    damage: phys + mag > 0 ? { physical: phys / (phys + mag), magic: mag / (phys + mag) } : undefined,
    tentative: champions.some((c) => c.inTable && !c.locked),
  };
}

// ---- Kurallar ----

const names = (cs: AnalyzedChampion[]) => cs.map((c) => c.name).join(', ');
const max = (team: TeamProfile, t: keyof Traits) => Math.max(0, ...team.champions.map((c) => c.traits?.[t] ?? 0));
const withScore = (team: TeamProfile, t: keyof Traits, v: number) => team.champions.filter((c) => c.traits?.[t] === v);

/** Riot puanında (1-3) "3 olan yok, 2 olan en çok maxMedium" mu; dayanağını da yazar. */
function riotLow(team: TeamProfile, t: 'frontline' | 'cc', maxMedium: number): { low: boolean; basis: string } {
  const label = t === 'frontline' ? 'dayanıklılık' : 'kitle kontrolü';
  const top = withScore(team, t, 3);
  const mid = withScore(team, t, 2);
  const list = (cs: AnalyzedChampion[]) => (cs.length ? `${cs.length} (${names(cs)})` : 'yok');
  return {
    low: top.length === 0 && mid.length <= maxMedium,
    basis: `Riot'un ${label} puanı (1-3): 3 olan ${list(top)}, 2 olan ${list(mid)}. Eşik: birinde 3 ya da en az ${maxMedium + 1} şampiyonda 2.`,
  };
}
const remainingText = (n: number) => (n === 1 ? 'Kalan seçimde' : 'Kalan seçimlerde');

function damageBasis(team: TeamProfile): string {
  const by = (d: DamageType) => team.champions.filter((c) => c.damage === d);
  const parts = [
    ['Fiziksel', by('physical')],
    ['Büyü', by('magic')],
    ['Karma', by('mixed')],
  ] as const;
  return (
    parts
      .filter(([, cs]) => cs.length)
      .map(([label, cs]) => `${label}: ${names(cs)}`)
      .join(' · ') + ' (tablodaki hasar türü; tank ve güçlendiricilerin hasarı az sayılır)'
  );
}

function teamRules(us: TeamProfile, them: TeamProfile): CompositionNote[] {
  const notes: CompositionNote[] = [];

  const frontline = riotLow(us, 'frontline', RULES.frontline.maxMedium);
  if (us.counted >= RULES.frontline.minKnown && frontline.low) {
    notes.push({
      rule: 'no-frontline',
      side: 'us',
      level: 'warn',
      text: us.remaining
        ? `Takımında ön saf yok. ${remainingText(us.remaining)} bir tank ya da juggernaut bunu kapatır.`
        : 'Takımında ön saf yok; kavgada hasarı üstlenecek şampiyon az.',
      basis: frontline.basis,
      tentative: us.tentative,
    });
  }

  if (us.counted >= RULES.lowEngage.minKnown && us.traits.engage < RULES.lowEngage.total && max(us, 'engage') < RULES.lowEngage.max) {
    notes.push({
      rule: 'low-engage',
      side: 'us',
      level: 'warn',
      text: us.remaining
        ? `Takımında kavgayı başlatacak şampiyon az. ${remainingText(us.remaining)} başlatması güçlü bir şampiyon bunu kapatır.`
        : 'Takımında kavgayı başlatacak şampiyon az; kavgayı rakip seçer.',
      basis: `Başlatma puanı toplamı ${us.traits.engage}, en yüksek ${max(us, 'engage')} (eşik: toplam ${RULES.lowEngage.total}, ya da birinde 3).`,
      tentative: us.tentative,
    });
  }

  const cc = riotLow(us, 'cc', RULES.lowCc.maxMedium);
  if (us.counted >= RULES.lowCc.minKnown && cc.low) {
    notes.push({
      rule: 'low-cc',
      side: 'us',
      level: 'warn',
      text: 'Takımında kitle kontrolü az; kavgada hedef tutmak zorlaşır.',
      basis: cc.basis,
      tentative: us.tentative,
    });
  }

  const damageNote = (team: TeamProfile, side: 'us' | 'them'): CompositionNote | undefined => {
    if (team.counted < RULES.damage.minKnown || !team.damage) return undefined;
    const physical = team.damage.physical >= RULES.damage.share;
    const magic = team.damage.magic >= RULES.damage.share;
    if (!physical && !magic) return undefined;
    const kind = physical ? 'fiziksel' : 'büyü';
    const resist = physical ? 'zırh' : 'büyü direnci';
    return {
      rule: side === 'us' ? 'one-damage-type' : 'them-one-damage-type',
      side,
      level: side === 'us' ? 'warn' : 'info',
      text:
        side === 'us'
          ? `Hasarınızın çoğu ${kind}; rakip ${resist} alarak karşılık verebilir.`
          : `Rakibin hasarının çoğu ${kind}; ${resist} daha çok işe yarar.`,
      basis: damageBasis(team),
      tentative: team.tentative,
    };
  };
  const ourDamage = damageNote(us, 'us');
  if (ourDamage) notes.push(ourDamage);

  const usDisPeel = us.traits.disengage + us.traits.peel;
  if (them.traits.engage >= RULES.engage.them && usDisPeel < RULES.engage.usDisengagePeel) {
    notes.push({
      rule: 'strong-engage',
      side: 'them',
      level: 'warn',
      text: us.remaining
        ? 'Rakip kavgayı kolay başlatır; ayırma ya da koruma değeri yüksek seçimler bunu karşılar.'
        : 'Rakip kavgayı kolay başlatır; takımında ayırma ve koruma az.',
      basis: `Rakibin başlatma toplamı ${them.traits.engage} (eşik ${RULES.engage.them}); sizin ayırma + koruma toplamınız ${usDisPeel} (eşik ${RULES.engage.usDisengagePeel}).`,
      tentative: us.tentative,
    });
  }

  const divers = them.champions.filter((c) => c.class === 'Assassin' || c.class === 'Diver');
  if (divers.length >= RULES.divers.count) {
    notes.push({
      rule: 'divers',
      side: 'them',
      level: 'warn',
      text: `Rakipte ${divers.length} suikastçı ya da dalıcı var (${names(divers)}). Arka safın hedefte; koruma ya da kitle kontrolü işe yarar.`,
      basis: `Sınıfı Assassin ya da Diver olan rakip sayısı ${divers.length} (eşik ${RULES.divers.count}).`,
      tentative: false,
    });
  }

  if (them.traits.poke >= RULES.poke.them && us.traits.engage < RULES.poke.usEngage) {
    notes.push({
      rule: 'poke',
      side: 'them',
      level: 'warn',
      text: 'Rakip uzaktan yıpratıyor; uzun kuşatmalar rakibin işine gelir.',
      basis: `Rakibin yıpratma toplamı ${them.traits.poke} (eşik ${RULES.poke.them}); sizin başlatma toplamınız ${us.traits.engage} (eşik ${RULES.poke.usEngage}).`,
      tentative: us.tentative,
    });
  }

  const theirDamage = damageNote(them, 'them');
  if (theirDamage) notes.push(theirDamage);

  // Bot koridoru: rakibin desteği (tahmin) öncü tank ya da yakalayıcı, bizimki güçlendirici.
  const ourSupport = us.champions.find((c) => c.positions[0] === 'UTILITY' && (c.positions.length === 1 || !c.positionGuessed));
  const theirSupport = them.champions.find((c) => c.positions.length === 1 && c.positions[0] === 'UTILITY');
  if (ourSupport?.class === 'Enchanter' && (theirSupport?.class === 'Vanguard' || theirSupport?.class === 'Catcher')) {
    notes.push({
      rule: 'bot-engage-vs-enchanter',
      side: 'them',
      level: 'info',
      text: `Rakip destek ${theirSupport.name} erken seviyelerde başlatabilir.`,
      basis: `Rakip destek ${CLASS_NAMES[theirSupport.class]} (${theirSupport.class}), sizin destek ${ourSupport.name} güçlendirici. Rakibin rolü tablodaki rollere göre tahmin.`,
      tentative: !ourSupport.locked,
    });
  }

  return notes;
}

export function analyzeComposition(input: CompositionInput): CompositionAnalysis {
  const us = buildTeam(input.us, input, true);
  const them = buildTeam(input.them, input, false);
  const missing = [...us.champions, ...them.champions].filter((c) => !c.inTable).map((c) => c.name);
  return { us, them, notes: teamRules(us, them), missing: [...new Set(missing)] };
}

import crypto from 'node:crypto';
import { routeOfPlatform, type RouteId } from '../../shared/scanner';

// match-v5 maç verisinden yalnız istatistik için gereken alanlar çıkarılır.
// Ham maç (yaklaşık 100 KB) saklanmaz; maç başına birkaç KB kalır.

export const RANKED_SOLO = 420;

const TIERS = ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND'];
const DIVISIONS = ['IV', 'III', 'II', 'I'];

/** Tek bir sayı ölçeği: Demir IV = 0 ... Elmas I = 27, Ustalık 28, Büyük Ustalık 29, Şampiyonluk 30. */
export function tierScore(tier: string | undefined, division?: string): number | undefined {
  const t = String(tier ?? '').toUpperCase();
  if (t === 'MASTER') return 28;
  if (t === 'GRANDMASTER') return 29;
  if (t === 'CHALLENGER') return 30;
  const i = TIERS.indexOf(t);
  const d = DIVISIONS.indexOf(String(division ?? '').toUpperCase());
  if (i < 0 || d < 0) return undefined;
  return i * 4 + d;
}

export const EMERALD_IV = tierScore('EMERALD', 'IV')!; // 20
export const DIAMOND_IV = tierScore('DIAMOND', 'IV')!; // 24
export const MASTER = 28;

/** Analize giren maç: 10 oyuncudan en az bu kadarı bizim Zümrüt+ listemizde. */
export const ELO_MIN_KNOWN = 4;

/**
 * Timeline (maçın dakika dakika kaydı) maçların üçte birinde indirilir (3 Aralık 2026 kararı; önceden her maçta).
 * Timeline'sız maç başına ~1 istek, timeline'lı ~2: kotanın aynı kısmıyla daha çok maç iner.
 */
export const TIMELINE_EVERY = 3;

/**
 * Bu maçın timeline'ı istenir mi: analize giren (en az 4 Zümrüt+) maçlardan, kimliğinin özetine göre üçte biri.
 * Seçim rastgele ama tekrarlanabilir: aynı maç her zaman aynı sonucu verir; maçın içeriğiyle ilgisi yoktur.
 */
export function wantsTimeline(matchId: string, eloKnown: number): boolean {
  if (eloKnown < ELO_MIN_KNOWN) return false;
  return crypto.createHash('sha256').update(matchId).digest().readUInt32BE(0) % TIMELINE_EVERY === 0;
}

/** "16.3.734.1234" -> "16.3" */
export function patchOf(gameVersion: unknown): string | undefined {
  const m = /^(\d+)\.(\d+)/.exec(String(gameVersion ?? ''));
  return m ? `${Number(m[1])}.${Number(m[2])}` : undefined;
}

/** Yamaları sayı olarak karşılaştırır: 16.10 > 16.9. */
export function comparePatch(a: string, b: string): number {
  const [a1, a2] = a.split('.').map(Number);
  const [b1, b2] = b.split('.').map(Number);
  return a1 - b1 || a2 - b2;
}

const POSITIONS: Record<string, number> = { TOP: 1, JUNGLE: 2, MIDDLE: 3, BOTTOM: 4, UTILITY: 5 };
export const POSITION_NAMES = ['', 'TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'];

/**
 * puuid'in kendisi saklanmaz; yalnız maçtaki oyuncuyu bulmaya yetecek 48 bitlik özeti.
 * (Aşama 4'te bir oyuncunun maç listesindeki sonucunu veritabanımızdan okumak için.)
 */
export function puuidHash(puuid: string): number {
  return crypto.createHash('sha256').update(puuid).digest().readUIntBE(0, 6);
}

export interface MatchRow {
  matchId: string;
  platform: string; // EUW1
  route: RouteId;
  patch: string;
  version: string;
  startedAt: number | null; // sn
  duration: number; // sn
  winner: number; // 100 | 200 | 0
  remake: number;
  eloKnown: number; // 10 oyuncudan kaçı bizim Zümrüt+ listemizde
  eloAvg: number | null; // bilinenlerin ortalama kademe puanı
}

export interface ParticipantRow {
  slot: number;
  team: number;
  puuidHash: number | null;
  tier: number | null;
  champion: number;
  transform: number; // Kayn: 0 yok, 1 Slayer, 2 Assassin
  position: number; // 0 bilinmiyor, 1 üst, 2 orman, 3 orta, 4 alt, 5 destek
  win: number;
  kills: number;
  deaths: number;
  assists: number;
  level: number;
  gold: number;
  minions: number;
  jungleMinions: number;
  vision: number;
  dmgTotal: number;
  dmgPhysical: number;
  dmgMagic: number;
  dmgTrue: number;
  dmgTaken: number;
  dmgMitigated: number;
  heal: number;
  healAllies: number;
  shieldAllies: number;
  ccTime: number;
  items: number[]; // item0..item6 (6: totem)
  spell1: number;
  spell2: number;
  runePrimary: number;
  runeSub: number;
  perks: number[]; // 4 ana + 2 ikincil rün
  shards: number[]; // offense, flex, defense
  laneCs10: number | null; // challenges.laneMinionsFirst10Minutes
  jungleCs10: number | null; // challenges.jungleCsBefore10Minutes
  maxCsAdvantage: number | null; // challenges.maxCsAdvantageOnLaneOpponent
  laneAdvantage: number | null; // challenges.laningPhaseGoldExpAdvantage
  earlyLaneAdvantage: number | null; // challenges.earlyLaningPhaseGoldExpAdvantage
}

export interface BanRow {
  team: number;
  turn: number;
  champion: number;
}

export type Extracted =
  | { ok: true; match: MatchRow; participants: ParticipantRow[]; bans: BanRow[] }
  | { ok: false; reason: string };

/* eslint-disable @typescript-eslint/no-explicit-any */
const int = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0);
const opt = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * @param tierOf oyuncunun Zümrüt+ listesindeki kademesi (listede yoksa undefined)
 */
export function extractMatch(raw: any, tierOf: (puuid: string) => number | undefined): Extracted {
  const info = raw?.info;
  const matchId = String(raw?.metadata?.matchId ?? '');
  if (!info || !matchId) return { ok: false, reason: 'bozuk' };
  if (info.queueId !== RANKED_SOLO) return { ok: false, reason: `kuyruk-${info.queueId}` };
  const parts: any[] = Array.isArray(info.participants) ? info.participants : [];
  if (parts.length !== 10) return { ok: false, reason: 'oyuncu-sayisi' };
  const patch = patchOf(info.gameVersion);
  if (!patch) return { ok: false, reason: 'surum' };
  const platform = String(info.platformId ?? matchId.split('_')[0] ?? '').toUpperCase();
  const route = routeOfPlatform(platform);
  if (!route) return { ok: false, reason: 'bolge' };

  // gameEndTimestamp olan maçlarda gameDuration saniyedir; eski maçlarda milisaniye.
  const duration = info.gameEndTimestamp ? int(info.gameDuration) : Math.round(int(info.gameDuration) / 1000);
  const teams: any[] = Array.isArray(info.teams) ? info.teams : [];
  const winner = int(teams.find((t) => t?.win)?.teamId) || int(parts.find((p) => p?.win)?.teamId);

  const participants: ParticipantRow[] = parts.map((p, i) => {
    const puuid = typeof p.puuid === 'string' && p.puuid && p.puuid !== 'BOT' ? p.puuid : undefined;
    const tier = puuid ? tierOf(puuid) : undefined;
    const styles: any[] = Array.isArray(p.perks?.styles) ? p.perks.styles : [];
    const primary = styles.find((s) => s?.description === 'primaryStyle') ?? styles[0];
    const sub = styles.find((s) => s?.description === 'subStyle') ?? styles[1];
    const sel = (s: any, n: number) => Array.from({ length: n }, (_, k) => int(s?.selections?.[k]?.perk));
    const ch = p.challenges ?? {};
    return {
      slot: int(p.participantId) || i + 1,
      team: int(p.teamId),
      puuidHash: puuid ? puuidHash(puuid) : null,
      tier: tier ?? null,
      champion: int(p.championId),
      transform: int(p.championTransform),
      position: POSITIONS[String(p.teamPosition ?? '')] ?? 0,
      win: p.win ? 1 : 0,
      kills: int(p.kills),
      deaths: int(p.deaths),
      assists: int(p.assists),
      level: int(p.champLevel),
      gold: int(p.goldEarned),
      minions: int(p.totalMinionsKilled),
      jungleMinions: int(p.neutralMinionsKilled),
      vision: int(p.visionScore),
      dmgTotal: int(p.totalDamageDealtToChampions),
      dmgPhysical: int(p.physicalDamageDealtToChampions),
      dmgMagic: int(p.magicDamageDealtToChampions),
      dmgTrue: int(p.trueDamageDealtToChampions),
      dmgTaken: int(p.totalDamageTaken),
      dmgMitigated: int(p.damageSelfMitigated),
      heal: int(p.totalHeal),
      healAllies: int(p.totalHealsOnTeammates),
      shieldAllies: int(p.totalDamageShieldedOnTeammates),
      ccTime: int(p.timeCCingOthers),
      items: [0, 1, 2, 3, 4, 5, 6].map((k) => int(p[`item${k}`])),
      spell1: int(p.summoner1Id),
      spell2: int(p.summoner2Id),
      runePrimary: int(primary?.style),
      runeSub: int(sub?.style),
      perks: [...sel(primary, 4), ...sel(sub, 2)],
      shards: [int(p.perks?.statPerks?.offense), int(p.perks?.statPerks?.flex), int(p.perks?.statPerks?.defense)],
      laneCs10: opt(ch.laneMinionsFirst10Minutes),
      jungleCs10: opt(ch.jungleCsBefore10Minutes),
      maxCsAdvantage: opt(ch.maxCsAdvantageOnLaneOpponent),
      laneAdvantage: opt(ch.laningPhaseGoldExpAdvantage),
      earlyLaneAdvantage: opt(ch.earlyLaningPhaseGoldExpAdvantage),
    };
  });

  const known = participants.filter((p) => p.tier !== null);
  const bans: BanRow[] = [];
  for (const t of teams) {
    for (const b of Array.isArray(t?.bans) ? t.bans : []) {
      bans.push({ team: int(t.teamId), turn: int(b?.pickTurn), champion: int(b?.championId) });
    }
  }

  return {
    ok: true,
    match: {
      matchId,
      platform,
      route,
      patch,
      version: String(info.gameVersion),
      startedAt: info.gameStartTimestamp ? Math.floor(int(info.gameStartTimestamp) / 1000) : null,
      duration,
      winner,
      remake: parts.some((p) => p?.gameEndedInEarlySurrender) ? 1 : 0,
      eloKnown: known.length,
      eloAvg: known.length ? known.reduce((s, p) => s + p.tier!, 0) / known.length : null,
    },
    participants,
    bans,
  };
}

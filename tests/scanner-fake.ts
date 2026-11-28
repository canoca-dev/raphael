// Tarayıcı testleri için sahte Riot dünyası ve sanal saat.
// Sahte sunucu Riot'un kotasını katı uygular: sınırı aşan istek 429 alır. Testler 429 sayısının 0 kaldığını denetler.

import type { HttpGet, HttpResponse } from '../src/main/scanner/http';
import type { Clock } from '../src/main/scanner/scanner';
import { ROUTES } from '../src/shared/scanner';

/** Sanal saat: sleep çağrıları gerçek zamanı beklemez; advance() zamanı ileri sarar. */
export class VirtualClock implements Clock {
  private timers: { at: number; resolve: () => void }[] = [];
  constructor(public t = Date.UTC(2026, 10, 28, 9, 0, 0)) {}
  now = () => this.t;
  sleep = (ms: number) => new Promise<void>((resolve) => this.timers.push({ at: this.t + Math.max(0, ms), resolve }));

  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      await flush();
      let next = Infinity;
      for (const x of this.timers) if (x.at < next) next = x.at;
      if (next > end) {
        this.t = end;
        await flush();
        return;
      }
      this.t = Math.max(this.t, next);
      const due = this.timers.filter((x) => x.at <= this.t);
      this.timers = this.timers.filter((x) => x.at > this.t);
      for (const d of due) d.resolve();
    }
  }
}

export async function flush() {
  for (let i = 0; i < 12; i++) await new Promise<void>((r) => setImmediate(r));
}

/** Tekrarlanabilir rastgele sayı (mulberry32). */
export function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const POS = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'];

/** match-v5 biçiminde bir maç. */
export function fakeMatchJson(o: {
  id: string;
  platform: string; // EUW1
  puuids: string[]; // 10 oyuncu
  start: number; // ms
  version?: string;
  queueId?: number;
  blueWins?: boolean;
  champions?: number[];
  remake?: boolean;
}) {
  const champs = o.champions ?? o.puuids.map((_, i) => 1 + ((i * 7 + o.id.length) % 160));
  const blueWins = o.blueWins ?? true;
  const duration = o.remake ? 200 : 1800;
  return {
    metadata: { matchId: o.id, participants: o.puuids },
    info: {
      gameCreation: o.start - 60_000,
      gameStartTimestamp: o.start,
      gameEndTimestamp: o.start + duration * 1000,
      gameDuration: duration,
      gameVersion: o.version ?? '16.3.734.1234',
      queueId: o.queueId ?? 420,
      platformId: o.platform,
      teams: [100, 200].map((teamId) => ({
        teamId,
        win: teamId === 100 ? blueWins : !blueWins,
        bans: [1, 2, 3, 4, 5].map((t) => ({ championId: 200 + t + (teamId === 200 ? 10 : 0), pickTurn: t + (teamId === 200 ? 5 : 0) })),
      })),
      participants: o.puuids.map((puuid, i) => {
        const teamId = i < 5 ? 100 : 200;
        return {
          participantId: i + 1,
          puuid,
          teamId,
          championId: champs[i],
          championTransform: 0,
          teamPosition: POS[i % 5],
          individualPosition: POS[i % 5],
          win: teamId === 100 ? blueWins : !blueWins,
          gameEndedInEarlySurrender: !!o.remake,
          kills: 3 + (i % 4),
          deaths: 2 + (i % 3),
          assists: 5 + i,
          champLevel: 15,
          goldEarned: 11_000 + i * 100,
          totalMinionsKilled: 180 + i,
          neutralMinionsKilled: i % 5 === 1 ? 150 : 8,
          visionScore: 20 + i,
          totalDamageDealtToChampions: 20_000 + i * 1000,
          physicalDamageDealtToChampions: 12_000 + i * 500,
          magicDamageDealtToChampions: 7_000 + i * 400,
          trueDamageDealtToChampions: 1_000 + i * 100,
          totalDamageTaken: 25_000,
          damageSelfMitigated: 15_000,
          totalHeal: 3_000,
          totalHealsOnTeammates: i % 5 === 4 ? 4_000 : 0,
          totalDamageShieldedOnTeammates: i % 5 === 4 ? 2_500 : 0,
          timeCCingOthers: 20,
          item0: 3031, item1: 3006, item2: 3046, item3: 3072, item4: 0, item5: 1055, item6: 3363,
          summoner1Id: 4, summoner2Id: 14,
          perks: {
            statPerks: { offense: 5005, flex: 5008, defense: 5011 },
            styles: [
              { description: 'primaryStyle', style: 8000, selections: [{ perk: 8005 }, { perk: 9111 }, { perk: 9104 }, { perk: 8014 }] },
              { description: 'subStyle', style: 8400, selections: [{ perk: 8429 }, { perk: 8451 }] },
            ],
          },
          challenges: {
            laneMinionsFirst10Minutes: 70 + i,
            jungleCsBefore10Minutes: i % 5 === 1 ? 52.5 : 0,
            maxCsAdvantageOnLaneOpponent: 12.5,
            laningPhaseGoldExpAdvantage: i % 2,
            earlyLaningPhaseGoldExpAdvantage: (i + 1) % 2,
          },
        };
      }),
    },
  };
}

interface FakePlayer {
  puuid: string;
  tier: string;
  rank: string;
  lp: number;
}

const APEX: Record<string, string> = { challengerleagues: 'CHALLENGER', grandmasterleagues: 'GRANDMASTER', masterleagues: 'MASTER' };

/**
 * Sahte Riot API'si. Her sunucuda oyuncular ve maçlar var; maçlar o sunucunun oyuncularıyla oynanmış.
 * Kota adres başına (ya da shared: true ise bütün adreslerde ortak) katı uygulanır.
 */
export class FakeRiot {
  key = 'RGAPI-11111111-2222-3333-4444-555555555555';
  calls: { host: string; path: string; t: number; status: number }[] = [];
  downloads = new Map<string, number>();
  limited = 0;
  /** Gerçek sınır. Başlıkta da bu bildirilir. */
  limits = [
    { limit: 20, seconds: 1 },
    { limit: 100, seconds: 120 },
  ];
  shared = false;
  /** Bir kez belirli bir adrese Retry-After'lı 429 döndürmek için. */
  forceLimit?: { host: string; retryAfter: number };
  /** Oyuncu kimliklerinin şifrelendiği "proje"; değişince eski puuid'ler 400 alır. */
  project = 'a';
  private stamps = new Map<string, number[]>();
  players = new Map<string, FakePlayer[]>(); // platform -> oyuncular (proje-bağımsız ham kimlik)
  matches = new Map<string, { platform: string; raw: string[]; start: number; version: string }>();
  byPlayer = new Map<string, string[]>(); // ham kimlik -> maçlar (yeniden eskiye)
  pageSize = 50;

  constructor(
    private clock: Clock,
    opts: { playersPerPlatform?: number; matchesPerPlatform?: number; platforms?: string[]; versions?: string[]; seed?: number } = {},
  ) {
    const rnd = seeded(opts.seed ?? 7);
    const platforms = opts.platforms ?? ROUTES.flatMap((r) => r.platforms.map((p) => p.id));
    const nPlayers = opts.playersPerPlatform ?? 120;
    const nMatches = opts.matchesPerPlatform ?? 300;
    const now = clock.now();
    for (const pl of platforms) {
      const list: FakePlayer[] = [];
      for (let i = 0; i < nPlayers; i++) {
        // Kabaca: %2 Şampiyonluk/BÜ/Ustalık, %28 Elmas, %70 Zümrüt
        const r = i / nPlayers;
        const tier = r < 0.005 ? 'CHALLENGER' : r < 0.01 ? 'GRANDMASTER' : r < 0.02 ? 'MASTER' : r < 0.3 ? 'DIAMOND' : 'EMERALD';
        list.push({ puuid: `${pl}-${i}`, tier, rank: ['I', 'II', 'III', 'IV'][i % 4], lp: i % 100 });
      }
      this.players.set(pl, list);
      for (let k = 0; k < nMatches; k++) {
        const id = `${pl.toUpperCase()}_${100000 + k}`;
        const picks = new Set<number>();
        while (picks.size < 10) picks.add(Math.floor(rnd() * nPlayers));
        const raw = [...picks].map((i) => list[i].puuid);
        const start = now - Math.floor(rnd() * 2 * 86_400_000); // son iki gün
        const versions = opts.versions ?? ['16.3.734.1234'];
        this.matches.set(id, { platform: pl.toUpperCase(), raw, start, version: versions[k % versions.length] });
        for (const p of raw) {
          const arr = this.byPlayer.get(p) ?? [];
          arr.push(id);
          this.byPlayer.set(p, arr);
        }
      }
    }
    for (const arr of this.byPlayer.values()) arr.sort((a, b) => this.matches.get(b)!.start - this.matches.get(a)!.start);
  }

  /** Riot'un proje başına şifrelemesi gibi: ham kimliği bu projeye göre "şifreler". */
  enc(raw: string) {
    return `${this.project}:${raw}`;
  }

  private dec(puuid: string): string | undefined {
    const [p, ...rest] = puuid.split(':');
    return p === this.project ? rest.join(':') : undefined;
  }

  callsTo(host: string, since = -Infinity) {
    return this.calls.filter((c) => c.host === host && c.t >= since).length;
  }

  http: HttpGet = async (url, headers) => {
    const u = new URL(url);
    const host = u.hostname.split('.')[0];
    const t = this.clock.now();
    const res = this.handle(host, u, headers, t);
    this.calls.push({ host, path: u.pathname + u.search, t, status: res.status });
    return res;
  };

  private respond(status: number, body: unknown, extra: Record<string, string> = {}): HttpResponse {
    const buf = Buffer.from(JSON.stringify(body));
    return { status, headers: { 'content-type': 'application/json', ...extra }, body: buf, wireBytes: Math.ceil(buf.length / 6) };
  }

  private handle(host: string, u: URL, headers: Record<string, string>, t: number): HttpResponse {
    if (headers['X-Riot-Token'] !== this.key) return this.respond(403, { status: { message: 'Forbidden', status_code: 403 } });
    // Kota
    const bucket = this.shared ? '*' : host;
    const st = (this.stamps.get(bucket) ?? []).filter((x) => t - x < 120_000);
    st.push(t);
    this.stamps.set(bucket, st);
    const counts = this.limits.map((w) => st.filter((x) => t - x < w.seconds * 1000).length);
    const rate = {
      'x-app-rate-limit': this.limits.map((w) => `${w.limit}:${w.seconds}`).join(','),
      'x-app-rate-limit-count': this.limits.map((w, i) => `${counts[i]}:${w.seconds}`).join(','),
    };
    if (this.forceLimit?.host === host) {
      const ra = this.forceLimit.retryAfter;
      this.forceLimit = undefined;
      this.limited++;
      return this.respond(429, { status: { message: 'Rate limit exceeded' } }, { ...rate, 'retry-after': String(ra), 'x-rate-limit-type': 'application' });
    }
    if (this.limits.some((w, i) => counts[i] > w.limit)) {
      this.limited++;
      return this.respond(429, { status: { message: 'Rate limit exceeded' } }, { ...rate, 'retry-after': '1', 'x-rate-limit-type': 'application' });
    }
    const p = u.pathname;
    let m: RegExpExecArray | null;
    if (p === '/lol/status/v4/platform-data') return this.respond(200, { id: host.toUpperCase() }, rate);
    if ((m = /^\/lol\/league\/v4\/(challengerleagues|grandmasterleagues|masterleagues)\/by-queue\/RANKED_SOLO_5x5$/.exec(p))) {
      const tier = APEX[m[1]];
      const entries = (this.players.get(host) ?? []).filter((x) => x.tier === tier).map((x) => ({ puuid: this.enc(x.puuid), leaguePoints: x.lp, rank: 'I', wins: 10, losses: 9 }));
      return this.respond(200, { tier, leagueId: 'x', queue: 'RANKED_SOLO_5x5', name: 'x', entries }, rate);
    }
    if ((m = /^\/lol\/league\/v4\/entries\/RANKED_SOLO_5x5\/(DIAMOND|EMERALD)\/(I|II|III|IV)$/.exec(p))) {
      const page = Number(u.searchParams.get('page') ?? 1);
      const list = (this.players.get(host) ?? []).filter((x) => x.tier === m![1] && x.rank === m![2]);
      const slice = list.slice((page - 1) * this.pageSize, page * this.pageSize);
      return this.respond(200, slice.map((x) => ({ puuid: this.enc(x.puuid), tier: x.tier, rank: x.rank, leaguePoints: x.lp, queueType: 'RANKED_SOLO_5x5' })), rate);
    }
    if ((m = /^\/lol\/match\/v5\/matches\/by-puuid\/([^/]+)\/ids$/.exec(p))) {
      const raw = this.dec(decodeURIComponent(m[1]));
      if (!raw) return this.respond(400, { status: { message: 'Bad Request - Exception decrypting', status_code: 400 } }, rate);
      const startTime = Number(u.searchParams.get('startTime') ?? 0) * 1000;
      const count = Number(u.searchParams.get('count') ?? 20);
      const ids = (this.byPlayer.get(raw) ?? []).filter((id) => this.matches.get(id)!.start >= startTime).slice(0, count);
      return this.respond(200, ids, rate);
    }
    if ((m = /^\/lol\/match\/v5\/matches\/([A-Z0-9]+_\d+)$/.exec(p))) {
      const id = m[1];
      const mt = this.matches.get(id);
      if (!mt) return this.respond(404, { status: { message: 'Data not found' } }, rate);
      this.downloads.set(id, (this.downloads.get(id) ?? 0) + 1);
      return this.respond(200, fakeMatchJson({ id, platform: mt.platform, puuids: mt.raw.map((r) => this.enc(r)), start: mt.start, version: mt.version }), rate);
    }
    return this.respond(404, { status: { message: 'Not found' } }, rate);
  }
}

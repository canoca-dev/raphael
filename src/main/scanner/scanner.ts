import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_SCANNER_SETTINGS,
  ROUTES,
  routeOfPlatform,
  type RouteId,
  type RouteStatus,
  type ScanActivity,
  type ScannerSettings,
  type ScannerStatus,
} from '../../shared/scanner';
import type { ScanDb } from './db';
import { extractMatch, tierScore } from './extract';
import type { HttpGet, HttpResponse } from './http';
import { describeLimits, HostBudget, parseCountHeader, parseRateHeader } from './ratelimit';

// Dünya maçları tarayıcısı. Electron'dan bağımsızdır: arka plan işleminde (worker.ts) çalışır,
// testlerde sahte saat ve sahte Riot sunucusuyla çalıştırılır.
//
// Her bölgesel yönlendirme (europe, americas, asia, sea) için bir döngü: kuyrukta maç varsa indirir,
// kuyruk azalınca sıradaki Zümrüt+ oyuncunun son maç kimliklerini çeker. Her sunucu (euw1, kr...)
// için ayrı bir döngü de oyuncu listesini (league-v4) çeker; sunucuların kotası ayrı olduğu için
// bu, maç indirme kotasından bir şey eksiltmez.

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** Taramanın kotadan aldığı pay. Sınırın tamamı kullanılmaz; yanıtların gecikmesi ve saat farkı için pay kalır. */
export const FULL_SHARE = 0.9;
/** Client açıkken kendi bölgende: seçim ekranı başladığında senin isteklerine hemen yer kalsın. */
export const SHARED_SHARE = 0.5;

const PRE_GAME = new Set(['Matchmaking', 'ReadyCheck', 'ChampSelect']);
const IN_GAME = new Set(['GameStart', 'InProgress', 'Reconnect']);

const RANKED_QUEUE = 'RANKED_SOLO_5x5';
const QUEUE_LOW = 100; // kuyruk bunun altına inince yeni maç kimlikleri çekilir
const MATCH_WINDOW_SEC = 3 * 86_400; // bir oyuncunun en fazla son 3 günlük maçlarına bakılır
const RECHECK_SEC = 12 * 3600; // aynı oyuncuya en erken 12 saat sonra yeniden bakılır
const RECHECK_JITTER_SEC = 12 * 3600;
const CRAWL_EVERY_SEC = 48 * 3600; // oyuncu listeleri 2 günde bir yenilenir
const LEAGUE_MIN_INTERVAL_MS = 3000; // oyuncu listesi yavaş çekilir (internet ve kota için)
const MAX_LEAGUE_PAGES = 5000;
const IDLE_WAIT_MS = 30_000;
const MAX_WAIT_MS = 60_000;
const DISK_CHECK_MS = 60_000;
const COUNTS_REFRESH_MS = 5 * 60_000;
const SKIPPED_CLEAN_MS = 6 * 3600_000;
const STATUS_MS = 2000;
const BAD_PUUID_RESET = 3;
const REQUEST_TIMEOUT_MS = 10_000;

export const LEAGUE_STEPS: ({ apex: string; tier: number } | { tier: string; division: string })[] = [
  { apex: 'challengerleagues', tier: 30 },
  { apex: 'grandmasterleagues', tier: 29 },
  { apex: 'masterleagues', tier: 28 },
  ...['DIAMOND', 'EMERALD'].flatMap((tier) => ['I', 'II', 'III', 'IV'].map((division) => ({ tier, division }))),
];

/** Yerel saatle YYYY-AA-GG */
export function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const MATCH_ID = /^([A-Z0-9]+)_\d+$/;

export interface ScannerDeps {
  db: ScanDb;
  http: HttpGet;
  /** Senin sunucun ve bölgen (tr1, europe): seçim ekranı ve maç sırasında bunların kotası sana kalır. */
  home: { platform: string; region: string };
  clock?: Clock;
  random?: () => number;
  /** Testler için: istekleri başka bir adrese yönlendirir. */
  baseUrl?: (host: string) => string;
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void;
  onStatus?: (s: ScannerStatus) => void;
  onKeyRejected?: () => void;
  debugDir?: string;
  dbPath?: string;
}

class Stopped extends Error {}

/** Bekleyen döngüleri ayar ya da client durumu değişince hemen uyandırır. */
class Waker {
  private waiters = new Set<() => void>();
  constructor(private clock: Clock) {}

  wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const fin = () => {
        if (done) return;
        done = true;
        this.waiters.delete(fin);
        resolve();
      };
      this.waiters.add(fin);
      void this.clock.sleep(Math.max(1, Math.min(ms, MAX_WAIT_MS))).then(fin);
    });
  }

  wake() {
    for (const w of [...this.waiters]) w();
  }
}

export class Scanner {
  private db: ScanDb;
  private clock: Clock;
  private random: () => number;
  private baseUrl: (host: string) => string;
  private settings: ScannerSettings = DEFAULT_SCANNER_SETTINGS;
  private key?: string;
  private keyState: 'none' | 'ok' | 'invalid' = 'none';
  private keyCheck?: Promise<void>;
  private activity: ScanActivity = { phase: 'None', client: 'disconnected', inGame: false };
  private budgets = new Map<string, HostBudget>();
  private running = false;
  private loops: Promise<void>[] = [];
  private waker: Waker;
  private diskFull = false;
  private work = new Map<RouteId, 'running' | 'waiting'>();
  private lastError = new Map<RouteId, string>();
  private badPuuid = 0;
  private quota = { separate: 0, shared: 0, appLimit: undefined as string | undefined, announced: false };
  private counts = {
    matches: new Map<string, number>(),
    players: new Map<string, number>(),
    patches: [] as { patch: string; matches: number }[],
    crawled: new Set<string>(),
    summarized: [] as string[],
  };
  private limitedLoggedAt = new Map<string, number>();
  private warnedNoPuuid = false;
  private dumped = false;
  private lastStatus = '';
  private lastStatusAt = 0;

  constructor(private deps: ScannerDeps) {
    this.db = deps.db;
    this.clock = deps.clock ?? realClock;
    this.random = deps.random ?? Math.random;
    this.baseUrl = deps.baseUrl ?? ((host) => `https://${host}.api.riotgames.com`);
    this.waker = new Waker(this.clock);
  }

  // ---- Dışarıdan gelenler ----

  configure(cfg: { key?: string; settings: ScannerSettings; keyStatus?: string }) {
    if (cfg.key !== this.key) {
      this.key = cfg.key;
      this.keyState = cfg.key ? 'ok' : 'none';
    } else if (this.keyState === 'invalid' && cfg.keyStatus === 'ok') {
      // Ana süreç aynı anahtarı yeniden denedi ve Riot kabul etti (ör. geçici bir Riot sorunuydu).
      this.keyState = 'ok';
      this.log('info', 'Anahtar yeniden çalışıyor; tarama devam ediyor');
    }
    const diskChanged = cfg.settings.diskLimitGb !== this.settings.diskLimitGb;
    this.settings = cfg.settings;
    if (diskChanged && this.running) this.checkDisk();
    this.waker.wake();
    this.emitStatus(true);
  }

  setActivity(a: ScanActivity) {
    this.activity = a;
    this.waker.wake();
    this.emitStatus(true);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.summarizedRefresh();
    this.refreshCounts();
    this.checkDisk();
    for (const r of ROUTES) {
      this.loops.push(this.routeLoop(r.id));
      for (const p of r.platforms) this.loops.push(this.leagueLoop(p.id, r.id));
    }
    this.loops.push(this.maintenanceLoop());
    this.log('info', 'Dünya maçları tarayıcısı başladı');
    this.emitStatus(true);
  }

  async stop() {
    if (!this.running) return;
    this.running = false;
    this.waker.wake();
    await Promise.all(this.loops);
    this.loops = [];
    this.log('info', 'Dünya maçları tarayıcısı durdu');
  }

  // ---- Kota payı: senin isteklerin önce ----

  private isHome(host: string) {
    return host === this.deps.home.platform || host === this.deps.home.region;
  }

  /** Bu adreste taramanın kullanabileceği pay (0: hiç istek atma). */
  shareFor(host: string): number {
    const { phase, client, inGame } = this.activity;
    const home = this.isHome(host);
    if (inGame || IN_GAME.has(phase)) return home || this.settings.pauseInGame ? 0 : FULL_SHARE;
    if (PRE_GAME.has(phase)) return home ? 0 : FULL_SHARE;
    if (client === 'connected' && home) return SHARED_SHARE;
    return FULL_SHARE;
  }

  private budget(host: string): HostBudget {
    let b = this.budgets.get(host);
    if (!b) {
      b = new HostBudget();
      if (!ROUTES.some((r) => r.id === host)) b.minIntervalMs = LEAGUE_MIN_INTERVAL_MS;
      this.budgets.set(host, b);
    }
    return b;
  }

  private routeActive(route: RouteId) {
    return this.running && this.keyState === 'ok' && !!this.key && this.settings.enabled && this.settings.routes.includes(route) && !this.diskFull;
  }

  /** Kota izin verene kadar bekler. Bu sırada koşul (gate) bozulursa false döner. */
  private async waitTurn(host: string, method: string, gate: () => boolean): Promise<boolean> {
    const b = this.budget(host);
    for (;;) {
      if (!this.running) throw new Stopped();
      if (!gate()) return false;
      b.share = this.shareFor(host);
      const w = b.waitTime(this.clock.now(), method);
      if (w <= 0) return true;
      await this.waker.wait(w);
    }
  }

  // ---- İstek ----

  private url(host: string, p: string) {
    return `${this.baseUrl(host)}${p}`;
  }

  private async call(host: string, p: string, method: string, route: RouteId): Promise<HttpResponse> {
    const b = this.budget(host);
    const key = this.key;
    b.record(this.clock.now(), method);
    const res = await this.deps.http(this.url(host, p), { 'X-Riot-Token': key ?? '' }, REQUEST_TIMEOUT_MS);
    const t = this.clock.now();
    b.sync(t, res.headers, method);
    this.measureQuota(host, res.headers, t);
    this.db.addDaily(dayKey(t), route, { requests: 1, wire_bytes: res.wireBytes, limited: res.status === 429 ? 1 : 0 });
    if (res.status === 429) {
      const ra = Number(res.headers['retry-after']);
      b.limited(t, Number.isFinite(ra) && ra > 0 ? ra : undefined);
      const last = this.limitedLoggedAt.get(host) ?? -Infinity;
      if (t - last > 10 * 60_000) {
        this.limitedLoggedAt.set(host, t);
        this.log('warn', `Kota aşımı (429) ${host}: ${res.headers['x-rate-limit-type'] ?? 'tür belirtilmedi'}, ${Number.isFinite(ra) ? `${ra} sn` : 'bekleme süresi yok'}`);
      }
    } else if (res.status === 0 || res.status >= 500) {
      b.backoff(t);
    } else {
      b.ok();
    }
    // Bu sırada anahtar değiştiyse eski anahtarın 403'ü yeni anahtara yüklenmez.
    if ((res.status === 401 || res.status === 403) && key === this.key) await this.onForbidden(host, route);
    return res;
  }

  /** 403 iki anlama gelebilir: anahtarın süresi doldu ya da bu uç noktaya izin yok. Hafif bir istekle ayırt edilir. */
  private onForbidden(host: string, route: RouteId): Promise<void> {
    if (!this.keyCheck) {
      this.keyCheck = (async () => {
        const home = this.deps.home.platform;
        this.budget(home).record(this.clock.now());
        const r = await this.deps.http(this.url(home, '/lol/status/v4/platform-data'), { 'X-Riot-Token': this.key ?? '' }, REQUEST_TIMEOUT_MS);
        if (r.status === 401 || r.status === 403) {
          if (this.keyState === 'ok') {
            this.keyState = 'invalid';
            this.log('warn', 'Riot API anahtarı reddedildi (süresi dolmuş olabilir); tarama yeni anahtarı bekliyor');
            this.deps.onKeyRejected?.();
            this.emitStatus(true);
          }
        } else if (r.status === 200) {
          this.lastError.set(route, `Riot bu isteğe izin vermedi (403, ${host}); bir saat sonra yeniden denenecek`);
          this.budget(host).limited(this.clock.now(), 3600);
        }
      })().finally(() => (this.keyCheck = undefined));
    }
    return this.keyCheck;
  }

  /**
   * Riot'un yanıt başlığındaki sayım yalnız bu adrese gönderdiğimiz isteklerle uyuşuyorsa kota bölge başına
   * ayrı sayılıyordur; diğer bölgelere gönderdiklerimizi de içeriyorsa ortaktır.
   */
  private measureQuota(host: string, headers: Record<string, string | undefined>, now: number) {
    const limit = headers['x-app-rate-limit'];
    if (limit) this.quota.appLimit = describeLimits(parseRateHeader(limit));
    const counts = parseCountHeader(headers['x-app-rate-limit-count']);
    if (!counts.size) return;
    const seconds = Math.max(...counts.keys());
    const server = counts.get(seconds)!;
    const ms = seconds * 1000;
    const own = this.budget(host).sentWithin(now, ms);
    let others = 0;
    for (const [h, b] of this.budgets) if (h !== host) others += b.sentWithin(now, ms);
    if (others < 20) return; // başka bölgelere yeterince istek gitmemiş: ölçüm bir şey söylemez
    if (server <= own + 10) this.quota.separate++;
    else if (server >= own + others * 0.5) this.quota.shared++;
    const v = this.quotaVerdict();
    if (v.verdict !== 'unknown' && !this.quota.announced) {
      this.quota.announced = true;
      this.log('info', `Ölçüm: Riot kotayı ${v.verdict === 'separate' ? 'bölge başına ayrı' : 'bütün bölgeler için ortak'} sayıyor (${v.samples} örnek)`);
    }
  }

  private quotaVerdict(): ScannerStatus['quota'] {
    const { separate, shared, appLimit } = this.quota;
    const samples = separate + shared;
    const verdict = samples < 20 ? 'unknown' : separate >= shared * 3 ? 'separate' : shared >= separate * 3 ? 'shared' : 'unknown';
    return { verdict, samples, appLimit };
  }

  // ---- Maç indirme döngüsü (bölge başına) ----

  private async routeLoop(route: RouteId) {
    while (this.running) {
      try {
        if (!this.routeActive(route)) {
          this.work.set(route, 'waiting');
          await this.waker.wait(IDLE_WAIT_MS);
          continue;
        }
        const nowSec = this.sec();
        const queued = this.db.nextQueued(route);
        const player = this.db.queueSize(route) < QUEUE_LOW ? this.db.duePlayer(route, nowSec) : undefined;
        if (!queued && !player) {
          this.work.set(route, 'waiting');
          await this.waker.wait(IDLE_WAIT_MS);
          continue;
        }
        this.work.set(route, 'running');
        if (player) {
          if (await this.waitTurn(route, 'match-ids', () => this.routeActive(route))) await this.fetchIds(route, player.puuid, player.checked_at);
        } else if (queued) {
          if (await this.waitTurn(route, 'match', () => this.routeActive(route))) await this.download(route, queued.match_id);
        }
      } catch (e) {
        if (e instanceof Stopped || !this.running) return;
        this.log('error', `Tarayıcı (${route}): ${(e as Error).stack ?? e}`);
        this.lastError.set(route, (e as Error).message);
        await this.waker.wait(10_000);
      }
    }
  }

  private async fetchIds(route: RouteId, puuid: string, checkedAt: number | null) {
    const nowSec = this.sec();
    const startTime = Math.max(checkedAt ?? 0, nowSec - MATCH_WINDOW_SEC);
    const res = await this.call(
      route,
      `/lol/match/v5/matches/by-puuid/${encodeURIComponent(puuid)}/ids?startTime=${startTime}&queue=420&type=ranked&start=0&count=100`,
      'match-ids',
      route,
    );
    if (res.status === 200) {
      const body = parseJson(res.body);
      const ids = Array.isArray(body)
        ? body.filter((x): x is string => typeof x === 'string' && MATCH_ID.test(x) && routeOfPlatform(MATCH_ID.exec(x)![1]) === route)
        : [];
      this.db.enqueue(ids, route, nowSec);
      this.db.markChecked(puuid, nowSec, nowSec + RECHECK_SEC + Math.floor(this.random() * RECHECK_JITTER_SEC));
      this.badPuuid = 0;
      this.lastError.delete(route);
    } else if (res.status === 400) {
      // Bu puuid bu anahtarla çözülemiyor. Birkaç kez üst üste olursa anahtar başka bir Riot projesine
      // ait demektir (ör. günlük anahtardan kalıcı anahtara geçildi): puuid'ler projeye göre şifreli.
      this.db.deletePlayer(puuid);
      if (++this.badPuuid >= BAD_PUUID_RESET) {
        this.badPuuid = 0;
        this.db.resetPlayers();
        this.refreshCounts();
        this.log('warn', 'Oyuncu kimlikleri bu anahtarla çözülemiyor (anahtar başka bir Riot projesine ait); oyuncu listesi baştan çekilecek');
        this.waker.wake();
      }
    } else if (res.status === 404) {
      this.db.markChecked(puuid, nowSec, nowSec + RECHECK_SEC + Math.floor(this.random() * RECHECK_JITTER_SEC));
    } else if (res.status !== 429 && res.status !== 401 && res.status !== 403) {
      this.db.postponePlayer(puuid, nowSec + 600);
      this.lastError.set(route, res.status ? `Riot hata verdi (${res.status})` : "Riot'a ulaşılamadı");
    }
  }

  private async download(route: RouteId, matchId: string) {
    const res = await this.call(route, `/lol/match/v5/matches/${encodeURIComponent(matchId)}`, 'match', route);
    const nowSec = this.sec();
    if (res.status === 200) {
      const raw = parseJson(res.body);
      if (raw === undefined) {
        this.db.requeue(matchId, nowSec);
        return;
      }
      this.dumpFirst(raw);
      const ex = extractMatch(raw, (puuid) => this.db.playerTier(puuid));
      if (!ex.ok) {
        this.db.skip(matchId, ex.reason, nowSec);
      } else if (this.counts.summarized.includes(ex.match.patch)) {
        this.db.skip(matchId, 'ozetlenmis-yama', nowSec);
      } else if (this.db.insertMatch(ex.match, ex.participants, ex.bans, { wireBytes: res.wireBytes, rawBytes: res.body.length, nowSec })) {
        this.db.addDaily(dayKey(this.clock.now()), route, { matches: 1, match_wire_bytes: res.wireBytes, match_raw_bytes: res.body.length });
        this.counts.matches.set(route, (this.counts.matches.get(route) ?? 0) + 1);
        const p = this.counts.patches.find((x) => x.patch === ex.match.patch);
        if (p) p.matches++;
        else this.counts.patches = [...this.counts.patches, { patch: ex.match.patch, matches: 1 }];
      }
      this.lastError.delete(route);
    } else if (res.status === 404) {
      this.db.skip(matchId, '404', nowSec);
    } else if (res.status !== 429 && res.status !== 401 && res.status !== 403) {
      this.db.requeue(matchId, nowSec);
      this.lastError.set(route, res.status ? `Riot hata verdi (${res.status})` : "Riot'a ulaşılamadı");
    }
  }

  private dumpFirst(raw: unknown) {
    if (this.dumped || !this.deps.debugDir) return;
    this.dumped = true;
    try {
      fs.mkdirSync(this.deps.debugDir, { recursive: true });
      fs.writeFileSync(path.join(this.deps.debugDir, 'world-match.json'), JSON.stringify(raw, null, 2));
    } catch {
      // önemsiz
    }
  }

  // ---- Oyuncu listesi döngüsü (sunucu başına) ----

  private async leagueLoop(platform: string, route: RouteId) {
    while (this.running) {
      try {
        if (!this.routeActive(route)) {
          await this.waker.wait(IDLE_WAIT_MS);
          continue;
        }
        const nowSec = this.sec();
        let st = this.db.crawlState(platform);
        if (st.cycle_started === null) {
          if (st.done_at !== null && nowSec - st.done_at < CRAWL_EVERY_SEC) {
            await this.waker.wait((st.done_at + CRAWL_EVERY_SEC - nowSec) * 1000);
            continue;
          }
          st = { ...st, cycle_started: nowSec, step: 0, page: 1 };
          this.db.saveCrawl(st);
        }
        if (await this.waitTurn(platform, 'league', () => this.routeActive(route))) await this.crawlStep(platform, route);
      } catch (e) {
        if (e instanceof Stopped || !this.running) return;
        this.log('error', `Oyuncu listesi (${platform}): ${(e as Error).stack ?? e}`);
        await this.waker.wait(30_000);
      }
    }
  }

  private async crawlStep(platform: string, route: RouteId) {
    const st = this.db.crawlState(platform);
    if (st.cycle_started === null) return; // bu sırada sıfırlandı
    const step = LEAGUE_STEPS[st.step];
    const apex = 'apex' in step;
    const p = apex ? `/lol/league/v4/${step.apex}/by-queue/${RANKED_QUEUE}` : `/lol/league/v4/entries/${RANKED_QUEUE}/${step.tier}/${step.division}?page=${st.page}`;
    const res = await this.call(platform, p, apex ? step.apex : 'league-entries', route);
    const nowSec = this.sec();
    let next: { step: number; page: number };
    if (res.status === 200) {
      const body = parseJson(res.body) as { entries?: unknown } | unknown[] | undefined;
      const entries = (apex ? (body as { entries?: unknown })?.entries : body) as Record<string, unknown>[] | undefined;
      const list = Array.isArray(entries) ? entries : [];
      const rows = list
        .filter((e) => typeof e?.puuid === 'string' && e.puuid)
        .map((e) => ({
          puuid: e.puuid as string,
          platform,
          route,
          tier: apex ? step.tier : (tierScore(String(e.tier ?? step.tier), String(e.rank ?? step.division)) ?? tierScore(step.tier, step.division)!),
          lp: typeof e.leaguePoints === 'number' ? e.leaguePoints : 0,
        }));
      if (list.length && !rows.length && !this.warnedNoPuuid) {
        this.warnedNoPuuid = true;
        this.log('warn', `Oyuncu listesinde puuid alanı yok (${platform}); Riot yanıtın biçimini değiştirmiş olabilir`);
      }
      if (rows.length) {
        this.db.upsertPlayers(rows, nowSec, this.random);
        if (this.work.get(route) === 'waiting') this.waker.wake(); // bölge oyuncu bekliyordu
      }
      next = apex || list.length === 0 || st.page >= MAX_LEAGUE_PAGES ? { step: st.step + 1, page: 1 } : { step: st.step, page: st.page + 1 };
    } else if (res.status === 404 || res.status === 400) {
      next = { step: st.step + 1, page: 1 };
    } else {
      return; // 429, ağ hatası ya da anahtar: aynı sayfa yeniden denenir
    }
    const cur = this.db.crawlState(platform);
    if (cur.cycle_started === null) return; // bu sırada sıfırlandı
    if (next.step >= LEAGUE_STEPS.length) {
      const pruned = this.db.prunePlayers(platform, cur.cycle_started);
      this.db.saveCrawl({ platform, cycle_started: null, step: 0, page: 1, done_at: nowSec });
      this.refreshCounts();
      this.log('info', `Oyuncu listesi tamam (${platform}): ${this.db.playerCounts().get(route) ?? 0} oyuncu bölgede${pruned ? `, ${pruned} eski kayıt silindi` : ''}`);
    } else {
      this.db.saveCrawl({ ...cur, step: next.step, page: next.page });
    }
  }

  // ---- Bakım: disk sınırı, sayaçlar ----

  private async maintenanceLoop() {
    let lastDisk = this.clock.now();
    let lastCounts = this.clock.now();
    let lastClean = -Infinity;
    while (this.running) {
      try {
        await this.waker.wait(STATUS_MS);
        if (!this.running) return;
        const now = this.clock.now();
        if (now - lastDisk >= DISK_CHECK_MS) {
          lastDisk = now;
          this.checkDisk();
        }
        if (now - lastCounts >= COUNTS_REFRESH_MS) {
          lastCounts = now;
          this.refreshCounts();
        }
        if (now - lastClean >= SKIPPED_CLEAN_MS) {
          lastClean = now;
          this.db.cleanSkipped(this.sec() - 30 * 86_400);
        }
        this.emitStatus();
      } catch (e) {
        if (!this.running) return;
        this.log('error', `Tarayıcı bakımı: ${(e as Error).stack ?? e}`);
      }
    }
  }

  /** Disk sınırı aşıldıysa en eski yamayı özetleyip ham satırlarını siler. En yeni yama hiç silinmez. */
  checkDisk() {
    const limit = this.settings.diskLimitGb * 1024 ** 3;
    let size = this.db.sizeBytes();
    for (let guard = 0; size > limit && guard < 20; guard++) {
      const patches = this.db.patchCounts();
      if (patches.length <= 1) break;
      const oldest = patches[patches.length - 1].patch;
      this.log('info', `Disk sınırı (${this.settings.diskLimitGb} GB): ${oldest} yaması özetleniyor, ham satırları silinecek`);
      const n = this.db.summarizeAndDropPatch(oldest);
      this.log('info', `${oldest} yaması özetlendi, ${n} maçın ham satırı silindi`);
      size = this.db.sizeBytes();
      this.summarizedRefresh();
      this.refreshCounts();
    }
    const full = size > limit;
    if (full !== this.diskFull) {
      this.diskFull = full;
      this.log(full ? 'warn' : 'info', full ? 'Disk sınırı doldu; tarama duruyor' : 'Disk sınırının altında; tarama devam ediyor');
      this.waker.wake();
    }
  }

  private summarizedRefresh() {
    this.counts.summarized = this.db.summarizedPatches();
  }

  private refreshCounts() {
    this.counts.matches = this.db.matchCounts();
    this.counts.players = this.db.playerCounts();
    this.counts.patches = this.db.patchCounts();
    this.counts.crawled = this.db.crawledPlatforms();
  }

  // ---- Durum ----

  status(): ScannerStatus {
    const now = this.clock.now();
    const daily = new Map(this.db.daily(dayKey(now)).map((d) => [d.route, d]));
    const queues = this.db.queueCounts();
    const s = this.settings;
    const routes: RouteStatus[] = ROUTES.map((r) => {
      const enabled = s.enabled && s.routes.includes(r.id);
      const share = enabled ? this.shareFor(r.id) : 0;
      const working = this.routeActive(r.id);
      const d = daily.get(r.id);
      return {
        id: r.id,
        enabled,
        state: !working ? 'off' : share === 0 ? 'paused' : (this.work.get(r.id) ?? 'waiting'),
        share,
        today: d?.matches ?? 0,
        total: this.counts.matches.get(r.id) ?? 0,
        queue: queues.get(r.id) ?? 0,
        players: this.counts.players.get(r.id) ?? 0,
        crawled: r.platforms.filter((p) => this.counts.crawled.has(p.id)).length,
        platforms: r.platforms.length,
        limitedToday: d?.limited ?? 0,
        lastError: this.lastError.get(r.id),
      };
    });
    const all = [...daily.values()];
    const todayMatches = all.reduce((a, d) => a + d.matches, 0);
    const matchWire = all.reduce((a, d) => a + d.match_wire_bytes, 0);
    const matchRaw = all.reduce((a, d) => a + d.match_raw_bytes, 0);
    const { state, message } = this.overall(routes);
    return {
      state,
      message,
      routes,
      totalMatches: [...this.counts.matches.values()].reduce((a, b) => a + b, 0),
      todayMatches,
      todayRequests: all.reduce((a, d) => a + d.requests, 0),
      todayWireBytes: all.reduce((a, d) => a + d.wire_bytes, 0),
      dbBytes: this.db.sizeBytes(),
      diskLimitBytes: s.diskLimitGb * 1024 ** 3,
      patches: this.counts.patches.slice(0, 6),
      summarizedPatches: this.counts.summarized,
      matchWireBytes: todayMatches ? Math.round(matchWire / todayMatches) : undefined,
      matchRawBytes: todayMatches ? Math.round(matchRaw / todayMatches) : undefined,
      quota: this.quotaVerdict(),
      dbPath: this.deps.dbPath,
      updatedAt: now,
    };
  }

  private overall(routes: RouteStatus[]): { state: ScannerStatus['state']; message?: string } {
    const s = this.settings;
    if (!s.enabled) return { state: 'off', message: 'Tarama kapalı.' };
    if (!this.key || this.keyState === 'none') return { state: 'no-key', message: 'Riot API anahtarı girilince başlar.' };
    if (this.keyState === 'invalid') return { state: 'key-invalid', message: 'Riot anahtarı reddetti (süresi dolmuş olabilir). Yeni anahtar girilince kaldığı yerden devam eder.' };
    if (this.diskFull) {
      return { state: 'disk-full', message: 'Disk sınırı doldu ve en yeni yamadan başka silinecek veri yok. Sınırı artırırsan devam eder.' };
    }
    const enabled = routes.filter((r) => r.enabled);
    if (!enabled.length) return { state: 'off', message: 'Hiç bölge seçili değil.' };
    const homeRoute = ROUTES.find((r) => r.id === this.deps.home.region);
    const homeName = homeRoute ? `${homeRoute.label} (${homeRoute.platforms.find((p) => p.id === this.deps.home.platform)?.label ?? this.deps.home.platform} dahil)` : 'Kendi bölgen';
    const { phase, inGame, client } = this.activity;
    const game = inGame || IN_GAME.has(phase);
    if (enabled.every((r) => r.share === 0)) {
      return { state: 'paused', message: game ? 'Maç sırasında tarama duruyor; maç bitince kendiliğinden devam eder.' : 'Kota şampiyon seçimindeki isteklerine ayrıldı; seçim bitince devam eder.' };
    }
    if (game) return { state: 'running', message: `Maç sırasında ${homeName} taranmıyor; diğer bölgeler devam ediyor.` };
    if (PRE_GAME.has(phase)) return { state: 'running', message: `Sıra ve şampiyon seçimi sırasında ${homeName} kotası senin isteklerine ayrıldı; diğer bölgeler devam ediyor.` };
    if (client === 'connected' && enabled.some((r) => r.id === this.deps.home.region)) {
      return { state: 'running', message: `Client açık: ${homeName} kotasının yarısı senin isteklerine ayrıldı.` };
    }
    return { state: 'running' };
  }

  private emitStatus(force = false) {
    if (!this.deps.onStatus) return;
    const s = this.status();
    const key = JSON.stringify({ ...s, updatedAt: 0, dbBytes: Math.round(s.dbBytes / 1e6) });
    const now = this.clock.now();
    if (!force && key === this.lastStatus && now - this.lastStatusAt < 30_000) return;
    this.lastStatus = key;
    this.lastStatusAt = now;
    this.deps.onStatus(s);
  }

  private sec() {
    return Math.floor(this.clock.now() / 1000);
  }

  private log(level: 'info' | 'warn' | 'error', msg: string) {
    this.deps.log?.(level, msg);
  }
}

function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return undefined;
  }
}

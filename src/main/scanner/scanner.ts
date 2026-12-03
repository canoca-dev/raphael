import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_SCANNER_SETTINGS,
  MIN_FREE_DISK_GB,
  ROUTES,
  routeOfPlatform,
  type RouteId,
  type RouteStatus,
  type ScanActivity,
  type ScannerSettings,
  type ScannerStatus,
} from '../../shared/scanner';
import type { DuePlayer, PatchBound, SampleStats, ScanDb } from './db';
import { comparePatch, ELO_MIN_KNOWN, extractMatch, tierScore, wantsTimeline } from './extract';
import type { HttpGet, HttpResponse } from './http';
import { describeLimits, HostBudget, parseCountHeader, parseRateHeader } from './ratelimit';
import { encodeTimeline, type Dict } from './timeline';

// Dünya maçları tarayıcısı. Electron'dan bağımsızdır: arka plan işleminde (worker.ts) çalışır,
// testlerde sahte saat ve sahte Riot sunucusuyla çalıştırılır.
//
// Her bölgesel yönlendirme (europe, americas, asia, sea) için bir döngü: önce zaman çizelgesi eksik maçları
// tamamlar, sonra kuyruktaki maçları indirir, kuyruk azalınca sıradaki Zümrüt+ oyuncunun güncel yamadaki maç
// kimliklerini çeker. Her sunucu (euw1, kr...) için ayrı bir döngü de oyuncu listesini (league-v4) çeker;
// sunucuların kotası ayrı olduğu için bu, maç indirme kotasından bir şey eksiltmez.
//
// Hangi oyuncuya bakılır (3 Aralık 2026): önce yeniden bakış zamanı gelmiş olanlara (bakılan oyuncuların yama
// boyunca bütün maçları toplansın), yoksa güncel yamada henüz bakılmamışlara rastgele sırayla (örnek kademelere
// nüfusla orantılı dağılsın). Yeniden bakış oyuncunun oyun hızına göre, ~3 yeni maç birikince. Yeni yama gelince
// sıra yeniden çekilir. Timeline analize giren maçların üçte birinde iner (extract.ts wantsTimeline).
//
// Yalnız güncel yamanın maçları indirilir. Yamanın başladığı an sunucu başına veriden bulunur: maç numaraları
// sunucuda zamanla artar, bir oyuncunun maç listesinde yama sınırı birkaç maç indirilerek ikili aramayla bulunur
// (probe). Sonra sınırın altındaki numaralar hiç indirilmez.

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
/**
 * Kendi bölgende client açıkken ve sen bilgisayarın başındayken: seçim ekranı başladığında senin isteklerine hemen
 * yer kalsın. Raphael seçim ekranında Avrupa'ya ~40 istek atıyor; sıra çoğu zaman bir dakikadan kısa sürüyor
 * (27 Kas - 3 Ara günlüğü: 57 sıranın ortancası 36 sn), yani sıra beklerken kota penceresi boşalmaya yetmiyor.
 */
export const SHARED_SHARE = 0.5;
/**
 * Başına döndüğünde ya da client açıldığında kendi bölgende bu kadar süre hiç istek atılmaz: başında değilken tam
 * payla dolan 2 dakikalık kota penceresi boşalsın, seçim ekranına kadar sana yer kalsın.
 */
export const RETURN_QUIET_MS = 120_000;

const PRE_GAME = new Set(['Matchmaking', 'ReadyCheck', 'ChampSelect']);
const IN_GAME = new Set(['GameStart', 'InProgress', 'Reconnect']);

const RANKED_QUEUE = 'RANKED_SOLO_5x5';
const QUEUE_LOW = 100; // kuyruk bunun altına inince yeni maç kimlikleri çekilir
const MAX_PATCH_WINDOW_SEC = 21 * 86_400; // bir yama en fazla ~3 hafta sürer (yıl sonu); daha eskisine bakılmaz
const IDS_PAGE = 100;
const MAX_ID_PAGES = 5; // bir oyuncunun yamadaki en fazla 500 maçı
const TIMELINE_TRIES = 3;
const ESTIMATE_MIN_PLAYERS = 30; // tahmin için en az bu kadar oyuncunun eksiksiz sayımı
const ESTIMATE_MIN_MATCHES = 50;
const TIER_MIN_SAMPLE = 20; // bir kademenin kendi oyun hızı için en az bu kadar örnek; azsa bütün örneğin hızı
const RATE_WINDOW_MS = 3600_000;
// Yeniden bakış: oyuncunun maç listesinde yaklaşık bu kadar yeni maç birikince (bir istekle ~3 maç bulunur).
const REVISIT_GAMES = 3;
const REVISIT_MIN_SEC = 12 * 3600; // aynı oyuncuya en erken 12 saat sonra
const REVISIT_MAX_SEC = 5 * 86_400; // az oynayana da en geç 5 günde bir
// Oyun hızı tahmininin önseli: ortalama Zümrüt+ oyuncu günde ~0,65 Tek/Çift maç (3 Aralık ölçümü), iki günlük ağırlık.
const RATE_PRIOR_GAMES = 1.3;
const RATE_PRIOR_DAYS = 2;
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

const MATCH_ID = /^([A-Z0-9]+)_(\d+)$/;

/** EUW1_7123456789 -> { platform: 'euw1', num: 7123456789 } */
export function parseMatchId(id: string): { platform: string; num: number } | undefined {
  const m = MATCH_ID.exec(id);
  if (!m) return undefined;
  const num = Number(m[2]);
  return Number.isSafeInteger(num) ? { platform: m[1].toLowerCase(), num } : undefined;
}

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
  /** Veritabanının bulunduğu diskteki boş yer (bayt). */
  freeBytes?: () => number | undefined;
  /** Başına döndükten ya da client açıldıktan sonra kendi bölgende sessiz kalınan süre (ms). Yalnız testler kısaltır. */
  returnQuietMs?: number;
}

type Estimate = NonNullable<RouteStatus['estimate']>;
type PlatformEstimate = Omit<Estimate, 'partial'>;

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
  private diskFull: false | 'limit' | 'free' = false;
  private diskFree?: number;
  private startedAt = 0;
  private bounds = new Map<string, PatchBound>();
  private dictIds = new Map<string, number>();
  private dictStrs = new Map<number, string>();
  private timelineFails = new Map<number, number>();
  private recent = new Map<RouteId, number[]>();
  private patchCounts = new Map<string, { matches: number; eligible: number; timelines: number }>(); // sunucu -> güncel yamada
  private estimates = new Map<RouteId, Estimate>();
  /** Bu ana kadar kendi bölgende istek atılmaz (başına döndün ya da client açıldı). */
  private homeQuietUntil = 0;
  private dumpedTimeline = false;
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

  /** Zaman çizelgelerindeki anahtar ve yazıların veritabanındaki sözlüğü. */
  private dict: Dict = {
    id: (s) => {
      let v = this.dictIds.get(s);
      if (v === undefined) {
        v = this.db.dictAdd(s);
        this.dictIds.set(s, v);
        this.dictStrs.set(v, s);
      }
      return v;
    },
    str: (id) => this.dictStrs.get(id),
  };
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
    const prev = this.activity;
    // Başına döndün ya da client açıldı: birazdan oynayabilirsin, kendi bölgende kota penceresi boşalsın.
    if ((prev.away && !a.away) || (prev.client !== 'connected' && a.client === 'connected')) {
      this.homeQuietUntil = this.clock.now() + (this.deps.returnQuietMs ?? RETURN_QUIET_MS);
    }
    this.activity = a;
    this.waker.wake();
    this.emitStatus(true);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.startedAt = this.clock.now();
    for (const d of this.db.dictEntries()) {
      this.dictIds.set(d.s, d.id);
      this.dictStrs.set(d.id, d.s);
    }
    for (const b of this.db.patchBounds()) this.bounds.set(b.platform, b);
    for (const pl of this.db.crawledPlatforms()) {
      // Eski veritabanı: oyuncu listesinin ilk tamamlandığı an kayıtlı değilse son tamamlanma kullanılır.
      if (!this.db.getMeta(`crawl_done:${pl}`)) this.db.setMeta(`crawl_done:${pl}`, String(this.db.crawlState(pl).done_at ?? this.sec()));
    }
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

  /**
   * Bu adreste taramanın kullanabileceği pay (0: hiç istek atma). Diğer bölgelerin kotası seninkinden ayrı; maç
   * sırasında da tam payla sürerler (ayarda "bütün bölgelerde dur" açık değilse). Kendi bölgende: sıra, seçim ve
   * maç sırasında 0; başına döndükten ya da client açıldıktan sonraki 2 dakikada 0; client açıkken ve sen
   * başındayken yarı; client kapalıyken ya da sen başında değilken tam.
   */
  shareFor(host: string): number {
    const { phase, client, inGame, away } = this.activity;
    const home = this.isHome(host);
    if (inGame || IN_GAME.has(phase)) return home || this.settings.pauseAllInGame ? 0 : FULL_SHARE;
    if (!home) return FULL_SHARE;
    if (PRE_GAME.has(phase) || this.clock.now() < this.homeQuietUntil) return 0;
    if (client === 'connected' && !away) return SHARED_SHARE;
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
      const now = this.clock.now();
      let w = b.waitTime(now, method);
      // Kendi bölgendeki sessiz süre bitince hemen devam edilsin (pay 0 iken bekleme sınırsız görünür).
      if (w === Infinity && this.isHome(host) && this.homeQuietUntil > now) w = this.homeQuietUntil - now;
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

  // ---- Güncel yama ----

  /** Bütün sunucularda görülen en yeni yama. */
  currentPatch(): string | undefined {
    let best: string | undefined;
    for (const b of this.bounds.values()) if (!best || comparePatch(b.patch, best) > 0) best = b.patch;
    return best;
  }

  /** Güncel yamanın bu sunucuda başladığı ana alt sınır (sn): bu andan önce başlayan maçlar eski yamadandır. */
  private patchStart(platform: string): number | undefined {
    const b = this.bounds.get(platform);
    if (!b || b.old_num === null) return undefined;
    return b.old_at ?? (b.first_at !== null ? b.first_at - 86_400 : undefined);
  }

  private needsProbe(platform: string) {
    const b = this.bounds.get(platform);
    return !b || b.old_num === null;
  }

  /** Maç numarasından: kesin eski yama, kesin güncel yama ya da bilinmiyor. */
  private classify(matchId: string): 'old' | 'current' | undefined {
    const id = parseMatchId(matchId);
    const b = id && this.bounds.get(id.platform);
    if (!id || !b) return undefined;
    if (b.old_num !== null && id.num <= b.old_num) return 'old';
    if (id.num >= b.first_num) return 'current';
    return undefined;
  }

  /** İndirilen maçın yamasını sunucunun sınırına işler. */
  private notePatch(matchId: string, patch: string, startSec: number | null): 'current' | 'old' {
    const id = parseMatchId(matchId);
    if (!id) return 'current';
    const b = this.bounds.get(id.platform);
    let next: PatchBound | undefined;
    let result: 'current' | 'old' = 'current';
    if (!b) {
      next = { platform: id.platform, patch, first_num: id.num, first_at: startSec, last_num: id.num, last_at: startSec, old_num: null, old_at: null };
    } else {
      const c = comparePatch(patch, b.patch);
      if (c > 0) {
        // Bu sunucuya yeni yama geldi: önceki yamanın son görülen maçı eskinin sınırı olur.
        next = {
          platform: id.platform,
          patch,
          first_num: id.num,
          first_at: startSec,
          last_num: id.num,
          last_at: startSec,
          old_num: Math.min(b.last_num, id.num - 1),
          old_at: b.last_at,
        };
        // Yeni yamada oyunculara baştan, yeniden çekilen rastgele bir sırayla bakılır (her yamanın örneği bağımsız).
        const reset = this.db.resetVisits(id.platform);
        this.log('info', `Yeni yama ${patch} (${id.platform}); bu sunucuda ${b.patch} maçları artık indirilmeyecek, ${reset} oyuncuya yeni sırayla bakılacak`);
      } else if (c === 0) {
        if (id.num < b.first_num) next = { ...b, first_num: id.num, first_at: startSec };
        else if (id.num > b.last_num) next = { ...b, last_num: id.num, last_at: startSec };
      } else {
        result = 'old';
        if (b.old_num === null || id.num > b.old_num) next = { ...b, old_num: id.num, old_at: startSec };
      }
    }
    if (next) {
      this.bounds.set(id.platform, next);
      this.db.savePatchBound(next);
    }
    return result;
  }

  /** Bu bölgenin sunucularında güncel sayılan yamalar (yama günü sunucular birkaç saat ayrı olabilir). */
  private routePatches(route: RouteId): string[] {
    const r = ROUTES.find((x) => x.id === route)!;
    return [...new Set(r.platforms.map((p) => this.bounds.get(p.id)?.patch).filter((x): x is string => !!x))];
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
        const patches = this.routePatches(route);
        const missing = patches.length ? this.db.nextMissingTimeline(route, patches) : undefined;
        const queued = missing ? undefined : this.db.nextQueued(route);
        const player = !missing && this.db.queueSize(route) < QUEUE_LOW ? this.db.duePlayer(route, nowSec) : undefined;
        if (!missing && !queued && !player) {
          this.work.set(route, 'waiting');
          await this.waker.wait(IDLE_WAIT_MS);
          continue;
        }
        this.work.set(route, 'running');
        if (missing) {
          if (await this.waitTurn(route, 'timeline', () => this.routeActive(route))) await this.fetchTimeline(route, missing);
        } else if (player) {
          if (await this.waitTurn(route, 'match-ids', () => this.routeActive(route))) await this.fetchIds(route, player);
        } else if (queued) {
          if (this.classify(queued.match_id) === 'old') this.db.skip(queued.match_id, 'eski-yama', nowSec);
          else if (await this.waitTurn(route, 'match', () => this.routeActive(route))) await this.download(route, queued.match_id);
        }
      } catch (e) {
        if (e instanceof Stopped || !this.running) return;
        this.log('error', `Tarayıcı (${route}): ${(e as Error).stack ?? e}`);
        this.lastError.set(route, (e as Error).message);
        await this.waker.wait(10_000);
      }
    }
  }

  /**
   * Oyuncunun güncel yamadaki maç kimliklerini çeker. Bu yamada ilk bakışta yama başından beri (eksiksiz
   * sayılırsa oynanan maç tahmininin örneklemine girer), sonraki bakışlarda son bakıştan beri. Bir sonraki bakış
   * oyuncunun oyun hızına göre zamanlanır.
   */
  private async fetchIds(route: RouteId, player: DuePlayer) {
    const nowSec = this.sec();
    const pl = player.platform;
    const patchBefore = this.bounds.get(pl)?.patch;
    const start = this.patchStart(pl);
    const floor = nowSec - MAX_PATCH_WINDOW_SEC;
    const firstLook = player.checked_at === null || start === undefined || player.checked_at < start;
    const since = Math.max(floor, firstLook ? (start ?? floor) : player.checked_at!);
    const ids: string[] = [];
    let complete = false;
    for (let page = 0; page < MAX_ID_PAGES; page++) {
      if (page > 0 && !(await this.waitTurn(route, 'match-ids', () => this.routeActive(route)))) break;
      const res = await this.call(
        route,
        `/lol/match/v5/matches/by-puuid/${encodeURIComponent(player.puuid)}/ids?startTime=${since}&queue=420&type=ranked&start=${page * IDS_PAGE}&count=${IDS_PAGE}`,
        'match-ids',
        route,
      );
      if (res.status !== 200) {
        if (page === 0) return this.idsFailed(route, player.puuid, res.status, nowSec);
        break;
      }
      const body = parseJson(res.body);
      const list = Array.isArray(body) ? body : [];
      ids.push(...list.filter((x): x is string => typeof x === 'string' && routeOfPlatform(parseMatchId(x)?.platform ?? '') === route));
      if (list.length < IDS_PAGE) {
        complete = true;
        break;
      }
      // Yama başlangıcı bilinmiyorken eski sayfaları çekmeye gerek yok: sınır ilk sayfada aranır.
      if (start === undefined) break;
    }
    this.badPuuid = 0;
    this.lastError.delete(route);
    if (this.needsProbe(pl) && ids.length) await this.probe(route, pl, ids);
    this.db.enqueue(
      ids.filter((id) => this.classify(id) !== 'old'),
      route,
      nowSec,
    );

    // Bu bakışta bulunan, oyuncunun kendi sunucusunda güncel yamadan maçları.
    const b = this.bounds.get(pl);
    const found = b
      ? ids.filter((id) => {
          const m = parseMatchId(id);
          return !!m && m.platform === pl && (b.old_num === null || m.num > b.old_num);
        }).length
      : 0;
    // Güncel yamada şimdiye kadar bulunanlar: ilk bakışta (ya da bu sırada yama değiştiyse) yalnız bunlar.
    const games = (firstLook || b?.patch !== patchBefore ? 0 : player.games) + found;
    this.db.markChecked(player.puuid, nowSec, this.nextVisit(pl, games, nowSec), games);

    // Örneklem: yama başından beri eksiksiz sayılan maçları (oynamadıysa 0).
    const patchSince = this.patchStart(pl);
    if (firstLook && complete && b && patchSince !== undefined && since <= patchSince) {
      this.db.addSample(b.patch, player.puuid, pl, found, patchSince, nowSec);
    }
  }

  /**
   * Bir sonraki bakış zamanı: oyuncunun maç listesinde ~REVISIT_GAMES yeni maç birikince. Oyun hızı =
   * (güncel yamada bulunan maç + önsel) / (yamanın geçen günü + önsel); önsel ortalama bir Zümrüt+ oyuncu.
   * Çok oynayana günde bir-iki kez, az oynayana birkaç günde bir bakılır.
   */
  private nextVisit(platform: string, games: number, nowSec: number): number {
    const start = this.patchStart(platform);
    const days = start === undefined ? 0 : Math.max(0, nowSec - start) / 86_400;
    const perDay = (games + RATE_PRIOR_GAMES) / (days + RATE_PRIOR_DAYS);
    const sec = Math.min(REVISIT_MAX_SEC, Math.max(REVISIT_MIN_SEC, (REVISIT_GAMES / perDay) * 86_400));
    return nowSec + Math.round(sec * (0.9 + 0.2 * this.random()));
  }

  private idsFailed(route: RouteId, puuid: string, status: number, nowSec: number) {
    if (status === 400) {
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
    } else if (status === 404) {
      this.db.markChecked(puuid, nowSec, nowSec + REVISIT_MAX_SEC);
    } else if (status !== 429 && status !== 401 && status !== 403) {
      this.db.postponePlayer(puuid, nowSec + 600);
      this.lastError.set(route, status ? `Riot hata verdi (${status})` : "Riot'a ulaşılamadı");
    }
  }

  /**
   * Sunucuda güncel yamanın başlangıcı henüz bilinmiyorken, oyuncunun (yeniden eskiye sıralı) maç listesinde
   * yama sınırını ikili aramayla bulur. En fazla ~8 maç indirilir; güncel yamadan olanlar zaten saklanır.
   */
  private async probe(route: RouteId, platform: string, ids: string[]) {
    const mine = ids.filter((id) => parseMatchId(id)?.platform === platform);
    if (!mine.length) return;
    const state = async (i: number): Promise<'current' | 'old' | undefined> => {
      const known = this.classify(mine[i]);
      if (known) return known;
      if (!(await this.waitTurn(route, 'match', () => this.routeActive(route)))) return undefined;
      const r = await this.download(route, mine[i]);
      return r === 'current' || r === 'old' ? r : undefined;
    };
    let lo = 0;
    let hi = mine.length - 1;
    if ((await state(lo)) !== 'current' || hi === 0) return; // en yeni maçı bile eski yamadan ya da indirilemedi
    if ((await state(hi)) !== 'old') return; // listenin tamamı güncel yamadan: sınır daha eskide
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      const st = await state(mid);
      if (st === undefined) return;
      if (st === 'current') lo = mid;
      else hi = mid;
    }
    const b = this.bounds.get(platform);
    if (b?.old_at) this.log('info', `${platform}: ${b.patch} yaması ${new Date(b.old_at * 1000).toISOString().slice(0, 16).replace('T', ' ')} (UTC) sonrasında başlamış`);
  }

  private async download(route: RouteId, matchId: string): Promise<'current' | 'old' | 'skip' | 'error'> {
    const res = await this.call(route, `/lol/match/v5/matches/${encodeURIComponent(matchId)}`, 'match', route);
    const nowSec = this.sec();
    if (res.status === 200) {
      const raw = parseJson(res.body);
      if (raw === undefined) {
        this.db.requeue(matchId, nowSec);
        return 'error';
      }
      this.dumpFirst(raw);
      this.lastError.delete(route);
      const ex = extractMatch(raw, (puuid) => this.db.playerTier(puuid));
      if (!ex.ok) {
        this.db.skip(matchId, ex.reason, nowSec);
        return 'skip';
      }
      if (this.notePatch(ex.match.matchId, ex.match.patch, ex.match.startedAt) === 'old') {
        this.db.skip(matchId, 'eski-yama', nowSec);
        return 'old';
      }
      if (this.counts.summarized.includes(ex.match.patch)) {
        this.db.skip(matchId, 'ozetlenmis-yama', nowSec);
        return 'skip';
      }
      const row = this.db.insertMatch(ex.match, ex.participants, ex.bans, {
        wireBytes: res.wireBytes,
        rawBytes: res.body.length,
        nowSec,
        timeline: wantsTimeline(ex.match.matchId, ex.match.eloKnown),
      });
      if (row !== undefined) {
        this.db.addDaily(dayKey(this.clock.now()), route, { matches: 1, match_wire_bytes: res.wireBytes, match_raw_bytes: res.body.length });
        this.counts.matches.set(route, (this.counts.matches.get(route) ?? 0) + 1);
        const p = this.counts.patches.find((x) => x.patch === ex.match.patch);
        if (p) p.matches++;
        else this.counts.patches = [{ patch: ex.match.patch, matches: 1 }, ...this.counts.patches].sort((a, b) => comparePatch(b.patch, a.patch));
        const pl = ex.match.platform.toLowerCase();
        const pc = this.patchCounts.get(pl) ?? { matches: 0, eligible: 0, timelines: 0 };
        this.patchCounts.set(pl, { ...pc, matches: pc.matches + 1, eligible: pc.eligible + (ex.match.eloKnown >= ELO_MIN_KNOWN ? 1 : 0) });
        const rec = this.recent.get(route) ?? [];
        rec.push(this.clock.now());
        this.recent.set(route, rec);
      }
      return 'current';
    }
    if (res.status === 404) {
      this.db.skip(matchId, '404', nowSec);
      return 'skip';
    }
    if (res.status !== 429 && res.status !== 401 && res.status !== 403) {
      this.db.requeue(matchId, nowSec);
      this.lastError.set(route, res.status ? `Riot hata verdi (${res.status})` : "Riot'a ulaşılamadı");
    }
    return 'error';
  }

  private async fetchTimeline(route: RouteId, m: { id: number; match_id: string }) {
    const res = await this.call(route, `/lol/match/v5/matches/${encodeURIComponent(m.match_id)}/timeline`, 'timeline', route);
    if (res.status === 200) {
      const raw = parseJson(res.body);
      this.dumpTimeline(raw);
      const enc = raw === undefined ? undefined : encodeTimeline(raw, this.dict);
      if (enc?.ok) {
        this.db.saveTimeline(m.id, enc.data);
        this.db.addDaily(dayKey(this.clock.now()), route, {
          timelines: 1,
          timeline_wire_bytes: res.wireBytes,
          timeline_raw_bytes: res.body.length,
          timeline_stored_bytes: enc.data.length,
        });
        const pl = parseMatchId(m.match_id)?.platform;
        const pc = pl && this.patchCounts.get(pl);
        if (pl && pc) this.patchCounts.set(pl, { ...pc, timelines: pc.timelines + 1 });
      } else {
        this.db.saveTimeline(m.id, null);
        this.log('warn', `Zaman çizelgesi okunamadı (${m.match_id}): ${enc && !enc.ok ? enc.reason : 'bozuk yanıt'}`);
      }
      this.timelineFails.delete(m.id);
      this.lastError.delete(route);
    } else if (res.status === 404) {
      this.db.saveTimeline(m.id, null);
    } else if (res.status !== 429 && res.status !== 401 && res.status !== 403) {
      const n = (this.timelineFails.get(m.id) ?? 0) + 1;
      this.timelineFails.set(m.id, n);
      if (n >= TIMELINE_TRIES) {
        this.timelineFails.delete(m.id);
        this.db.saveTimeline(m.id, null);
      }
      this.lastError.set(route, res.status ? `Riot hata verdi (${res.status})` : "Riot'a ulaşılamadı");
    }
  }

  private dumpTimeline(raw: unknown) {
    if (this.dumpedTimeline || !this.deps.debugDir || raw === undefined) return;
    this.dumpedTimeline = true;
    try {
      fs.mkdirSync(this.deps.debugDir, { recursive: true });
      fs.writeFileSync(path.join(this.deps.debugDir, 'world-timeline.json'), JSON.stringify(raw));
    } catch {
      // önemsiz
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
      if (!this.db.getMeta(`crawl_done:${platform}`)) this.db.setMeta(`crawl_done:${platform}`, String(nowSec));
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

  /**
   * Disk sınırı aşıldıysa ya da diskte az yer kaldıysa en eski yamayı özetleyip ham satırlarını siler.
   * En yeni yama hiç silinmez.
   */
  checkDisk() {
    const limit = this.settings.diskLimitGb * 1024 ** 3;
    const minFree = MIN_FREE_DISK_GB * 1024 ** 3;
    const lowFree = () => {
      this.diskFree = this.deps.freeBytes?.();
      return this.diskFree !== undefined && this.diskFree < minFree;
    };
    let size = this.db.sizeBytes();
    for (let guard = 0; (size > limit || lowFree()) && guard < 20; guard++) {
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
    const full = size > limit ? 'limit' : lowFree() ? 'free' : false;
    if (full !== this.diskFull) {
      this.diskFull = full;
      this.log(
        full ? 'warn' : 'info',
        full === 'limit' ? 'Disk sınırı doldu; tarama duruyor' : full === 'free' ? `Diskte ${MIN_FREE_DISK_GB} GB'tan az yer kaldı; tarama duruyor` : 'Disk sınırının altında; tarama devam ediyor',
      );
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
    this.refreshEstimates();
  }

  /** Güncel yamada oynanan maç tahmini, her sunucu için (bkz. estimatePlatform). */
  private refreshEstimates() {
    const nowSec = this.sec();
    const patches = [...new Set([...this.bounds.values()].map((b) => b.patch))];
    this.patchCounts = new Map();
    const tiers = new Map<string, Map<number, number>>(); // sunucu -> kademe -> listedeki oyuncu
    for (const r of this.db.playerCountsByTier()) {
      const m = tiers.get(r.platform) ?? new Map<number, number>();
      m.set(r.tier, r.n);
      tiers.set(r.platform, m);
    }
    const perPlatform = new Map<string, PlatformEstimate>();
    for (const patch of patches) {
      const platforms = [...this.bounds.values()].filter((b) => b.patch === patch).map((b) => b.platform);
      const counts = this.db.patchMatchCounts(patch);
      for (const pl of platforms) this.patchCounts.set(pl, counts.get(pl) ?? { matches: 0, eligible: 0, timelines: 0 });
      const samples = this.db.sampleStats(patch);
      for (const pl of platforms) {
        const est = this.estimatePlatform(
          pl,
          patch,
          samples.filter((s) => s.platform === pl),
          tiers.get(pl),
          nowSec,
        );
        if (est) perPlatform.set(pl, est);
      }
    }
    this.estimates = new Map();
    for (const r of ROUTES) {
      const withPlayers = r.platforms.filter((p) => tiers.has(p.id));
      const est = withPlayers.map((p) => perPlatform.get(p.id)).filter((x): x is PlatformEstimate => !!x);
      if (!est.length) continue;
      const sum = (k: keyof PlatformEstimate) => est.reduce((a, x) => a + x[k], 0);
      this.estimates.set(r.id, {
        played: Math.round(sum('played')),
        perDay: Math.round(sum('perDay')),
        playedAny: Math.round(sum('playedAny')),
        sample: sum('sample'),
        partial: est.length < withPlayers.length,
      });
    }
  }

  /**
   * Bir sunucuda güncel yamada oynanan maç tahmini, kademe kademe:
   *   kademenin oyun hızı (oyuncu başına saniyede maç) = örnekteki oyuncularının yama başından beri maçları / süreleri
   *   oyuncuların oynadığı maç (oyuncu x maç) = Σ kademe hızı x kademedeki oyuncu x yamanın geçen süresi
   *   farklı maç = bu x [Σ c_k / π(k)] / [Σ k c_k / π(k)]
   * c_k: indirilen maçlardan içinde k Zümrüt+ oyuncu olanlar. Bir maç oyuncuları üzerinden bulunur; k oyunculu bir
   * maçın bulunma olasılığı π(k) = 1 - (1 - f)^k (f: örneğe giren oyuncu oranı; f küçükken k ile orantılı).
   * Analiz tanımı (en az 4 Zümrüt+) için pay yalnız k >= 4'leri toplar, en geniş tanım (en az 1) hepsini.
   * Kademe kademe yapılması, örnek kademelere nüfusla orantılı dağılmasa da doğru sonuç verir.
   */
  private estimatePlatform(pl: string, patch: string, samples: SampleStats[], tiers: Map<number, number> | undefined, nowSec: number): PlatformEstimate | undefined {
    const start = this.patchStart(pl);
    const listDone = Number(this.db.getMeta(`crawl_done:${pl}`));
    if (start === undefined || !listDone || !tiers) return undefined;
    const n = [...tiers.values()].reduce((a, x) => a + x, 0);
    const pooled = samples.reduce((a, s) => ({ players: a.players + s.players, games: a.games + s.games, exposure: a.exposure + s.exposure }), {
      players: 0,
      games: 0,
      exposure: 0,
    });
    if (!n || pooled.players < ESTIMATE_MIN_PLAYERS || pooled.exposure <= 0) return undefined;
    const pooledRate = pooled.games / pooled.exposure;
    let rate = 0; // oyuncu x maç / sn, bütün liste
    for (const [tier, count] of tiers) {
      const s = samples.find((x) => x.tier === tier);
      rate += count * (s && s.players >= TIER_MIN_SAMPLE && s.exposure > 0 ? s.games / s.exposure : pooledRate);
    }
    const dist = this.db.knownDistribution(patch, pl, listDone);
    if ([...dist.values()].reduce((a, c) => a + c, 0) < ESTIMATE_MIN_MATCHES) return undefined;
    const f = Math.min(1, pooled.players / n);
    let perPlayerMatch = 0;
    let any = 0;
    let eligible = 0;
    for (const [k, c] of dist) {
      const found = 1 - Math.pow(1 - f, k);
      perPlayerMatch += (k * c) / found;
      any += c / found;
      if (k >= ELO_MIN_KNOWN) eligible += c / found;
    }
    const elapsed = Math.max(0, nowSec - start);
    return {
      played: (rate * elapsed * eligible) / perPlayerMatch,
      perDay: (rate * 86_400 * eligible) / perPlayerMatch,
      playedAny: (rate * elapsed * any) / perPlayerMatch,
      sample: pooled.players,
    };
  }

  /** Son bir saatte indirilen maçın günlük karşılığı; tarayıcı bir saattir çalışmıyorsa yok. */
  private downloadPerDay(route: RouteId): number | undefined {
    const now = this.clock.now();
    const rec = (this.recent.get(route) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
    this.recent.set(route, rec);
    if (now - this.startedAt < RATE_WINDOW_MS) return undefined;
    return rec.length * Math.round(86_400_000 / RATE_WINDOW_MS);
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
        patchMatches: r.platforms.reduce((a, p) => a + (this.patchCounts.get(p.id)?.matches ?? 0), 0),
        patchTimelines: r.platforms.reduce((a, p) => a + (this.patchCounts.get(p.id)?.timelines ?? 0), 0),
        patchEligible: r.platforms.reduce((a, p) => a + (this.patchCounts.get(p.id)?.eligible ?? 0), 0),
        estimate: this.estimates.get(r.id),
        downloadPerDay: this.downloadPerDay(r.id),
      };
    });
    const all = [...daily.values()];
    const todayMatches = all.reduce((a, d) => a + d.matches, 0);
    const matchWire = all.reduce((a, d) => a + d.match_wire_bytes, 0);
    const matchRaw = all.reduce((a, d) => a + d.match_raw_bytes, 0);
    const todayTimelines = all.reduce((a, d) => a + d.timelines, 0);
    const tlAvg = (k: 'timeline_wire_bytes' | 'timeline_raw_bytes' | 'timeline_stored_bytes') =>
      todayTimelines ? Math.round(all.reduce((a, d) => a + d[k], 0) / todayTimelines) : undefined;
    const cur = this.currentPatch();
    const starts = [...this.bounds.values()]
      .filter((b) => b.patch === cur)
      .map((b) => this.patchStart(b.platform) ?? b.first_at)
      .filter((x): x is number => x !== null && x !== undefined);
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
      todayTimelines,
      timelineWireBytes: tlAvg('timeline_wire_bytes'),
      timelineRawBytes: tlAvg('timeline_raw_bytes'),
      timelineStoredBytes: tlAvg('timeline_stored_bytes'),
      currentPatch: cur ? { patch: cur, since: starts.length ? Math.min(...starts) * 1000 : undefined } : undefined,
      diskFreeBytes: this.diskFree,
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
    if (this.diskFull === 'limit') {
      return { state: 'disk-full', message: 'Disk sınırı doldu ve güncel yamadan başka silinecek veri yok. Sınırı artırırsan devam eder.' };
    }
    if (this.diskFull === 'free') {
      return { state: 'disk-full', message: `Diskte ${MIN_FREE_DISK_GB} GB'tan az boş yer kaldı. Yer açılınca kendiliğinden devam eder.` };
    }
    const enabled = routes.filter((r) => r.enabled);
    if (!enabled.length) return { state: 'off', message: 'Hiç bölge seçili değil.' };
    const homeRoute = ROUTES.find((r) => r.id === this.deps.home.region);
    const homeName = homeRoute ? `${homeRoute.label} (${homeRoute.platforms.find((p) => p.id === this.deps.home.platform)?.label ?? this.deps.home.platform} dahil)` : 'Kendi bölgen';
    const { phase, inGame } = this.activity;
    const game = inGame || IN_GAME.has(phase);
    if (enabled.every((r) => r.share === 0)) {
      return { state: 'paused', message: game ? 'Maç sırasında tarama duruyor; maç bitince kendiliğinden devam eder.' : 'Kota şampiyon seçimindeki isteklerine ayrıldı; seçim bitince devam eder.' };
    }
    if (game) return { state: 'running', message: `Maç sırasında ${homeName} taranmıyor; diğer bölgeler devam ediyor.` };
    if (PRE_GAME.has(phase)) return { state: 'running', message: `Sıra ve şampiyon seçimi sırasında ${homeName} kotası senin isteklerine ayrıldı; diğer bölgeler devam ediyor.` };
    const home = enabled.find((r) => r.id === this.deps.home.region);
    if (home?.share === 0) {
      return { state: 'running', message: `Başına döndün ya da client açıldı: ${homeName} kotası 2 dakika seçim ekranındaki isteklerine ayrıldı.` };
    }
    if (home?.share === SHARED_SHARE) {
      return { state: 'running', message: `Client açık: ${homeName} kotasının yarısı seçim ekranındaki isteklerine ayrıldı. Bilgisayarın başında değilken tam hız.` };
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

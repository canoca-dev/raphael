// Dünya maçları tarayıcısı: ana süreç, arka plan işlemi ve arayüz arasında paylaşılan tipler.

/** match-v5'in bölgesel yönlendirmeleri. Riot kotası her biri için ayrı sayılır. */
export type RouteId = 'americas' | 'europe' | 'asia' | 'sea';

export interface PlatformInfo {
  id: string; // API adresindeki ad: euw1, kr, tr1...
  label: string;
}

export interface RouteInfo {
  id: RouteId;
  label: string;
  platforms: PlatformInfo[];
}

// Riot'un belgesi (match-v5): AMERICAS: NA, BR, LAN, LAS · ASIA: KR, JP · EUROPE: EUNE, EUW, ME1, TR, RU ·
// SEA: OCE, SG2, TW2, VN2. Filipinler ve Tayland 8 Ocak 2025'te SG2'ye taşındı.
// Çin sunucuları Tencent'in; Riot API'de yok.
export const ROUTES: RouteInfo[] = [
  {
    id: 'europe',
    label: 'Avrupa',
    platforms: [
      { id: 'euw1', label: 'Batı Avrupa' },
      { id: 'eun1', label: 'Kuzey ve Doğu Avrupa' },
      { id: 'tr1', label: 'Türkiye' },
      { id: 'ru', label: 'Rusya' },
      { id: 'me1', label: 'Orta Doğu' },
    ],
  },
  {
    id: 'asia',
    label: 'Kore ve Japonya',
    platforms: [
      { id: 'kr', label: 'Kore' },
      { id: 'jp1', label: 'Japonya' },
    ],
  },
  {
    id: 'americas',
    label: 'Amerika',
    platforms: [
      { id: 'na1', label: 'Kuzey Amerika' },
      { id: 'br1', label: 'Brezilya' },
      { id: 'la1', label: 'Latin Amerika Kuzey' },
      { id: 'la2', label: 'Latin Amerika Güney' },
    ],
  },
  {
    id: 'sea',
    label: 'Güneydoğu Asya ve Okyanusya',
    platforms: [
      { id: 'oc1', label: 'Okyanusya' },
      { id: 'sg2', label: 'Singapur, Filipinler, Tayland' },
      { id: 'tw2', label: 'Tayvan' },
      { id: 'vn2', label: 'Vietnam' },
    ],
  },
];

export const ROUTE_IDS: RouteId[] = ROUTES.map((r) => r.id);

export function isRouteId(v: unknown): v is RouteId {
  return typeof v === 'string' && (ROUTE_IDS as string[]).includes(v);
}

/** Maç kimliğinin önekinden (EUW1_123) bölgesel yönlendirmeyi bulur. */
export function routeOfPlatform(platform: string): RouteId | undefined {
  const p = platform.toLowerCase();
  return ROUTES.find((r) => r.platforms.some((x) => x.id === p))?.id;
}

export interface ScannerSettings {
  enabled: boolean;
  routes: RouteId[]; // taranacak bölgeler
  pauseInGame: boolean; // maç sırasında bütün bölgelerde dur (kendi bölgen her zaman durur)
  diskLimitGb: number;
  keepAwake: boolean; // tarama sürerken Windows uykuya geçmesin (ekran yine kapanabilir)
}

export const DEFAULT_SCANNER_SETTINGS: ScannerSettings = {
  enabled: true,
  routes: [...ROUTE_IDS],
  pauseInGame: true,
  // Timeline'larla maç başına ~14 KB: tam hızla bir yama ~20 GB tutar, 40 GB'a bir yama ve fazlası sığar.
  diskLimitGb: 40,
  keepAwake: true,
};

/** Diskte bundan az boş yer kalırsa sınıra gelinmese de tarama durur. */
export const MIN_FREE_DISK_GB = 5;

export const DISK_LIMIT_MIN_GB = 1;
export const DISK_LIMIT_MAX_GB = 500;

/** Ayar dosyasından gelen değeri doğrular; bozuk alanlar varsayılana döner. */
export function normalizeScannerSettings(raw: Partial<ScannerSettings> | undefined): ScannerSettings {
  const d = DEFAULT_SCANNER_SETTINGS;
  const routes = Array.isArray(raw?.routes) ? ROUTE_IDS.filter((r) => raw!.routes!.includes(r)) : d.routes;
  const gb = Number(raw?.diskLimitGb);
  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : d.enabled,
    routes,
    pauseInGame: typeof raw?.pauseInGame === 'boolean' ? raw.pauseInGame : d.pauseInGame,
    diskLimitGb: Number.isFinite(gb) ? Math.min(DISK_LIMIT_MAX_GB, Math.max(DISK_LIMIT_MIN_GB, Math.round(gb))) : d.diskLimitGb,
    keepAwake: typeof raw?.keepAwake === 'boolean' ? raw.keepAwake : d.keepAwake,
  };
}

/**
 * Bilgisayarın uykuya geçmesi engellensin mi: yalnız tarama gerçekten sürerken ya da senin maçın için kısa
 * süre durmuşken. Anahtar yokken, disk dolunca ya da bir hata varken bilgisayar normal uyur.
 */
export function keepsAwake(settings: ScannerSettings | undefined, state: ScannerState | undefined): boolean {
  return !!settings?.enabled && !!settings.keepAwake && (state === 'running' || state === 'paused' || state === 'starting');
}

/**
 * off: kapalı · starting: açılıyor · running: çalışıyor · paused: senin maçın için duruyor ·
 * no-key: anahtar yok · key-invalid: Riot anahtarı reddetti · disk-full: disk sınırı doldu ·
 * error: arka plan işlemi çöktü · unavailable: veritabanı açılamadı
 */
export type ScannerState = 'off' | 'starting' | 'running' | 'paused' | 'no-key' | 'key-invalid' | 'disk-full' | 'error' | 'unavailable';

export interface RouteStatus {
  id: RouteId;
  enabled: boolean;
  /** running: indiriyor · paused: senin isteklerin için duruyor · waiting: oyuncu listesi ya da yeni maç bekleniyor · off */
  state: 'running' | 'paused' | 'waiting' | 'off';
  /** Taramanın kullandığı kota payı (0-1). Kendi bölgende client açıkken düşer, seçim ve maç sırasında 0 olur. */
  share: number;
  today: number;
  total: number;
  queue: number;
  players: number; // listede bilinen Zümrüt+ oyuncu
  crawled: number; // oyuncu listesi en az bir kez baştan sona çekilmiş sunucu sayısı
  platforms: number;
  limitedToday: number; // bugün alınan 429 (kota aşımı) yanıtı
  lastError?: string;
  /** Güncel yamada indirilen maç ve saklanan zaman çizelgesi. */
  patchMatches: number;
  patchTimelines: number;
  /**
   * Güncel yamada bu bölgede oynanan (en az bir Zümrüt+ oyunculu, Tek/Çift) maç tahmini.
   * Örneklenen oyuncuların yama başından beri oynadığı maçlardan hesaplanır; yeterli veri yoksa yok.
   * partial: bölgenin bazı sunucuları için henüz tahmin yok (sayı en az bu kadar).
   */
  estimate?: { played: number; perDay: number; sample: number; partial: boolean };
  /** Son bir saatin hızıyla günde indirilen maç (timeline dahil). */
  downloadPerDay?: number;
}

export interface ScannerStatus {
  state: ScannerState;
  message?: string;
  routes: RouteStatus[];
  totalMatches: number;
  todayMatches: number;
  todayRequests: number;
  todayWireBytes: number; // bugün indirilen (sıkıştırılmış) toplam veri
  dbBytes: number;
  diskLimitBytes: number;
  /** En yeni yama başta. */
  patches: { patch: string; matches: number }[];
  /** Disk sınırı yüzünden özetlenip ham satırları silinen yamalar. */
  summarizedPatches: string[];
  /** Maç başına ortalama indirme (bugünkü maçlardan). */
  matchWireBytes?: number;
  matchRawBytes?: number;
  /** Bugün indirilen zaman çizelgesi ve ortalama boyutları: indirilen (sıkıştırılmış), açılmış, saklanan. */
  todayTimelines: number;
  timelineWireBytes?: number;
  timelineRawBytes?: number;
  timelineStoredBytes?: number;
  /** Güncel yama ve bu veride görülen başlangıcı (ms; en erken sunucu). */
  currentPatch?: { patch: string; since?: number };
  /** Veritabanının bulunduğu diskteki boş yer. */
  diskFreeBytes?: number;
  /**
   * Bölgelerin ayrı kota sayılıp sayılmadığı, Riot'un yanıt başlıklarından ölçülür.
   * separate: ayrı · shared: ortak · unknown: henüz yeterli örnek yok.
   */
  quota: { verdict: 'unknown' | 'separate' | 'shared'; samples: number; appLimit?: string };
  dbPath?: string;
  updatedAt: number;
}

/** Client'ın ve oyunun durumu; tarayıcı buna göre kotayı bırakır. */
export interface ScanActivity {
  phase: string; // LCU gameflow aşaması
  client: 'connected' | 'disconnected';
  inGame: boolean;
}

/** Ana süreç -> arka plan işlemi */
export type ToWorker =
  | {
      type: 'init';
      dbPath: string;
      home: { platform: string; region: string };
      testBaseUrl?: string;
      debugDir?: string;
    }
  | { type: 'config'; key?: string; settings: ScannerSettings; /** Ana sürecin anahtar kontrolü (ok ise reddedilmiş anahtar yeniden denenir) */ keyStatus?: string }
  | { type: 'activity'; activity: ScanActivity }
  | { type: 'stop' };

/** Arka plan işlemi -> ana süreç */
export type FromWorker =
  | { type: 'status'; status: ScannerStatus }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; msg: string }
  | { type: 'key-rejected' }
  | { type: 'stopped' };

/** Arka plan işlemi henüz durum göndermediyse ya da çöktüyse gösterilecek durum. */
export function placeholderStatus(state: ScannerState, message: string | undefined, settings: ScannerSettings): ScannerStatus {
  return {
    state,
    message,
    routes: ROUTES.map((r) => ({
      id: r.id,
      enabled: settings.enabled && settings.routes.includes(r.id),
      state: 'off',
      share: 0,
      today: 0,
      total: 0,
      queue: 0,
      players: 0,
      crawled: 0,
      platforms: r.platforms.length,
      limitedToday: 0,
      patchMatches: 0,
      patchTimelines: 0,
    })),
    totalMatches: 0,
    todayMatches: 0,
    todayTimelines: 0,
    todayRequests: 0,
    todayWireBytes: 0,
    dbBytes: 0,
    diskLimitBytes: settings.diskLimitGb * 1024 ** 3,
    patches: [],
    summarizedPatches: [],
    quota: { verdict: 'unknown', samples: 0 },
    updatedAt: Date.now(),
  };
}

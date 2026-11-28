// Tarayıcının kota hesabı. Riot kotayı anahtar ve bölge (adres) başına sayar:
// her bölgesel yönlendirme (europe, americas...) ve her sunucu (tr1, euw1...) ayrı bir kova.
// Günlük ve kişisel anahtarda sınır 1 sn'de 20, 2 dk'da 100 istek. Riot yanıtlarda gerçek sınırı
// (X-App-Rate-Limit) ve o ana kadarki sayımı (X-App-Rate-Limit-Count) bildirir; ikisi de okunur,
// böylece kalıcı anahtarda sınır farklıysa ya da aynı anahtarla başka bir yerden istek gidiyorsa
// (ör. seçim ekranında Raphael'in kendi istekleri) hesap ona göre düzelir.

export interface RateWindow {
  limit: number;
  seconds: number;
}

/** Günlük ve kişisel anahtarın belgelenmiş sınırı. */
export const DEFAULT_APP_LIMITS: RateWindow[] = [
  { limit: 20, seconds: 1 },
  { limit: 100, seconds: 120 },
];

/** "20:1,100:120" -> [{limit:20,seconds:1},{limit:100,seconds:120}] */
export function parseRateHeader(v: string | null | undefined): RateWindow[] {
  if (!v) return [];
  const out: RateWindow[] = [];
  for (const part of v.split(',')) {
    const [a, b] = part.trim().split(':').map(Number);
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) out.push({ limit: a, seconds: b });
  }
  return out;
}

/** "3:1,45:120" -> Map(1 => 3, 120 => 45) (pencere saniyesi -> o penceredeki sayım) */
export function parseCountHeader(v: string | null | undefined): Map<number, number> {
  const m = new Map<number, number>();
  for (const w of parseRateHeader(v)) m.set(w.seconds, w.limit);
  return m;
}

/** "1 sn'de 20, 2 dk'da 100" */
export function describeLimits(windows: RateWindow[]): string {
  return windows
    .map((w) => (w.seconds % 60 === 0 && w.seconds >= 60 ? `${w.seconds / 60} dk'da ${w.limit}` : `${w.seconds} sn'de ${w.limit}`))
    .join(', ');
}

interface Stamps {
  real: number[];
  /** Başka bir yerden (aynı anahtarla) gönderildiği anlaşılan istekler: [zaman, kaç tane, pencere ms] */
  phantom: { at: number; n: number; ms: number }[];
}

const SAFETY_MS = 50;
const MAX_BACKOFF_MS = 5 * 60_000;

/**
 * Tek bir adresin (ör. europe) kotası. İstekler aralıklarla eşit yayılır (patlama yok),
 * pay (share) ile sınırın yalnız bir kısmı kullanılır.
 */
export class HostBudget {
  private appWindows: RateWindow[] = DEFAULT_APP_LIMITS;
  private methodWindows = new Map<string, RateWindow[]>();
  private app: Stamps = { real: [], phantom: [] };
  private methods = new Map<string, Stamps>();
  private last = -Infinity;
  private blockedUntil = 0;
  private backoffMs = 0;
  share = 0.9;
  /** Kota yeterli olsa da iki istek arasındaki en kısa süre (ör. oyuncu listeleri için yavaş gitmek). */
  minIntervalMs = 0;

  get limits(): RateWindow[] {
    return this.appWindows;
  }

  /** Bu adrese şimdi istek atılabilir mi; değilse kaç ms beklenmeli. Pay 0 ise Infinity. */
  waitTime(now: number, method?: string): number {
    if (this.share <= 0) return Infinity;
    let wait = Math.max(0, this.blockedUntil - now);
    const longest = this.appWindows.reduce((a, b) => (b.seconds > a.seconds ? b : a), this.appWindows[0]);
    if (longest) {
      const interval = Math.max(this.minIntervalMs, (longest.seconds * 1000) / this.allowed(longest));
      wait = Math.max(wait, this.last + interval - now);
    }
    wait = Math.max(wait, this.windowWait(now, this.app, this.appWindows));
    if (method) {
      const mw = this.methodWindows.get(method);
      const ms = this.methods.get(method);
      if (mw && ms) wait = Math.max(wait, this.windowWait(now, ms, mw));
    }
    return Math.max(0, Math.ceil(wait));
  }

  private allowed(w: RateWindow) {
    return Math.max(1, Math.floor(w.limit * this.share));
  }

  private windowWait(now: number, s: Stamps, windows: RateWindow[]): number {
    let wait = 0;
    for (const w of windows) {
      const ms = w.seconds * 1000;
      const times: number[] = s.real.filter((t) => now - t < ms);
      for (const p of s.phantom) if (now - p.at < Math.min(ms, p.ms)) for (let i = 0; i < p.n; i++) times.push(p.at);
      const allowed = this.allowed(w);
      if (times.length < allowed) continue;
      times.sort((a, b) => a - b);
      // En eski (fazla) istekler pencereden çıkınca yer açılır.
      const t = times[times.length - allowed];
      wait = Math.max(wait, t + ms - now + SAFETY_MS);
    }
    return wait;
  }

  /** İstek gönderilirken çağrılır. */
  record(now: number, method?: string) {
    this.last = now;
    this.app.real.push(now);
    if (method) {
      let s = this.methods.get(method);
      if (!s) this.methods.set(method, (s = { real: [], phantom: [] }));
      s.real.push(now);
    }
    this.trim(now);
  }

  /** Yanıt başlıklarındaki gerçek sınırı ve sayımı okur. */
  sync(now: number, headers: Record<string, string | undefined>, method?: string) {
    const app = parseRateHeader(headers['x-app-rate-limit']);
    if (app.length) this.appWindows = app;
    syncCounts(now, this.app, parseCountHeader(headers['x-app-rate-limit-count']));
    if (method) {
      const mw = parseRateHeader(headers['x-method-rate-limit']);
      if (mw.length) this.methodWindows.set(method, mw);
      const s = this.methods.get(method);
      if (s) syncCounts(now, s, parseCountHeader(headers['x-method-rate-limit-count']));
    }
  }

  /** 429 alındı: Retry-After kadar (yoksa artan sürelerle) bu adrese istek atılmaz. */
  limited(now: number, retryAfterSec: number | undefined) {
    if (retryAfterSec && retryAfterSec > 0) {
      this.blockedUntil = Math.max(this.blockedUntil, now + retryAfterSec * 1000);
    } else {
      this.backoffMs = Math.min(MAX_BACKOFF_MS, this.backoffMs ? this.backoffMs * 2 : 5000);
      this.blockedUntil = Math.max(this.blockedUntil, now + this.backoffMs);
    }
  }

  /** Sunucu hatası ya da bağlantı sorunu: kısa süre bekle. */
  backoff(now: number) {
    this.limited(now, undefined);
  }

  ok() {
    this.backoffMs = 0;
  }

  /** Bu pencerede bu adrese gönderdiğimiz istek sayısı (ölçüm için). */
  sentWithin(now: number, ms: number) {
    return this.app.real.filter((t) => now - t < ms).length;
  }

  private trim(now: number) {
    const keep = Math.max(...this.appWindows.map((w) => w.seconds), ...[...this.methodWindows.values()].flat().map((w) => w.seconds), 120) * 1000;
    const cut = (s: Stamps) => {
      if (s.real.length > 64 && now - s.real[0] >= keep) s.real = s.real.filter((t) => now - t < keep);
      s.phantom = s.phantom.filter((p) => now - p.at < p.ms);
    };
    cut(this.app);
    for (const s of this.methods.values()) cut(s);
  }
}

/** Sunucunun saydığı istek bizimkinden fazlaysa aradaki farkı "başkasının isteği" olarak ekler. */
function syncCounts(now: number, s: Stamps, counts: Map<number, number>) {
  for (const [seconds, server] of counts) {
    const ms = seconds * 1000;
    let local = s.real.filter((t) => now - t < ms).length;
    for (const p of s.phantom) if (now - p.at < Math.min(ms, p.ms)) local += p.n;
    if (server > local) s.phantom.push({ at: now, n: server - local, ms });
  }
}

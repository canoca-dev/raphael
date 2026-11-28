import type { ActionResult, UpdateInfo } from '../shared/types';

// Otomatik güncelleme: GitHub Releases'taki son sürüme bakar, yenisini arka planda indirir ve
// uygun bir anda (oyunda, sırada ya da şampiyon seçiminde değilken, pencere önde değilken) kurar.
// Electron'dan bağımsızdır; electron-updater'ın autoUpdater'ı main.ts'ten verilir, testlerde sahtesi.

export const RELEASES_URL = 'https://github.com/canoca-dev/raphael/releases/latest';

/** Açılıştan sonra ilk denetim (internet ve client bağlantısı otursun diye biraz beklenir). */
export const FIRST_CHECK_DELAY_MS = 10_000;
export const CHECK_INTERVAL_MS = 60 * 60_000;
export const RETRY_AFTER_ERROR_MS = 15 * 60_000;
/** Kendiliğinden kurmadan önce uygun durumun kesintisiz sürmesi gereken süre. */
export const IDLE_BEFORE_INSTALL_MS = 2 * 60_000;
/** Aynı sürümü kendiliğinden kurma denemesi tutmadıysa (eski sürüm yeniden açıldıysa) tekrar denemeden önce. */
export const RETRY_SAME_VERSION_MS = 6 * 60 * 60_000;
const MAX_NOTES = 12;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Listener = (...args: any[]) => void;

/** electron-updater'ın kullandığımız kısmı. */
export interface UpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  on(event: string, listener: Listener): unknown;
  checkForUpdates(): Promise<{ downloadPromise?: Promise<unknown> | null } | null>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export interface InstallAttempt {
  version: string;
  at: number;
}

export interface UpdateManagerOptions {
  updater: UpdaterLike;
  /** Kendiliğinden kurmak için uygun an mı. */
  isIdle(): boolean;
  /** Ayarlardaki "kendiliğinden kur" seçeneği. */
  autoInstall(): boolean;
  /** Kurulum için uygulama kapanmadan hemen önce (auto: kullanıcı istemeden, uygun anda). */
  beforeInstall(auto: boolean): void;
  /** Kurulum başlatılamadı: uygulama açık kalmaya devam eder. */
  installFailed(): void;
  lastAutoAttempt(): InstallAttempt | undefined;
  saveAutoAttempt(a: InstallAttempt): void;
  onChange(info: UpdateInfo, stateChanged: boolean): void;
  log(level: 'info' | 'warn', msg: string): void;
  now?: () => number;
}

interface ReleaseInfo {
  version?: string;
  releaseNotes?: unknown;
}

export class UpdateManager {
  private _info: UpdateInfo = { state: 'idle' };
  private nextCheckAt: number;
  private idleSince?: number;
  private installing = false;
  private readonly now: () => number;

  constructor(private opts: UpdateManagerOptions) {
    this.now = opts.now ?? Date.now;
    this.nextCheckAt = this.now() + FIRST_CHECK_DELAY_MS;
    const u = opts.updater;
    u.autoDownload = true;
    u.autoInstallOnAppQuit = true; // Raphael'den çıkınca da sessizce kurulur
    u.on('checking-for-update', () => this.set({ state: 'checking', checkedAt: this._info.checkedAt }));
    u.on('update-not-available', () => this.set({ state: 'latest', checkedAt: this.now() }));
    u.on('update-available', (i: ReleaseInfo) => {
      this.opts.log('info', `Güncelleme: yeni sürüm ${i?.version} bulundu, indiriliyor`);
      this.set({ state: 'downloading', version: i?.version, percent: 0, checkedAt: this.now(), notes: releaseNotesText(i?.releaseNotes) });
    });
    u.on('download-progress', (p: { percent?: number }) => {
      if (this._info.state !== 'downloading') return;
      const percent = Math.max(0, Math.min(100, Math.floor(Number(p?.percent) || 0)));
      if (percent !== this._info.percent) this.set({ ...this._info, percent });
    });
    u.on('update-downloaded', (i: ReleaseInfo) => {
      this.opts.log('info', `Güncelleme: ${i?.version} indirildi, kurulmayı bekliyor`);
      const notes = releaseNotesText(i?.releaseNotes);
      this.set({ state: 'ready', version: i?.version, checkedAt: this.now(), notes: notes.length ? notes : this._info.notes });
    });
    u.on('error', (e: unknown) => this.fail(e));
  }

  get info(): UpdateInfo {
    return this._info;
  }

  /** Ana döngüden sık sık çağrılır: zamanı gelen denetimi yapar, uygun andaysa güncellemeyi kurar. */
  tick() {
    const s = this._info.state;
    if (s !== 'checking' && s !== 'downloading' && s !== 'ready' && this.now() >= this.nextCheckAt) void this.check(false);
    this.maybeAutoInstall();
  }

  /** Güncelleme denetler. manual: kullanıcı "Güncellemeleri denetle"ye bastı. */
  async check(manual: boolean): Promise<ActionResult> {
    const s = this._info;
    if (s.state === 'checking') return { ok: true };
    if (s.state === 'downloading') return { ok: true, message: `Yeni sürüm (${s.version}) zaten indiriliyor.` };
    if (s.state === 'ready') return { ok: true, message: `Yeni sürüm (${s.version}) hazır. Kurmak için "Yeniden başlat ve kur"a bas.` };
    // İnternet yokken art arda denememek için bir sonraki denetim şimdiden ileri alınır.
    this.nextCheckAt = this.now() + RETRY_AFTER_ERROR_MS;
    if (manual) this.opts.log('info', 'Güncelleme: kullanıcı denetim istedi');
    this.set({ state: 'checking', checkedAt: s.checkedAt });
    try {
      const result = await this.opts.updater.checkForUpdates();
      // İndirme hatası 'error' olayıyla gelir; söz ayrıca reddedilir, yakalanmazsa günlüğü kirletir.
      result?.downloadPromise?.catch(() => undefined);
      if (this._info.state === 'checking') this.set({ state: 'latest', checkedAt: this.now() }); // olay gelmediyse
    } catch (e) {
      if (this._info.state === 'checking') this.fail(e);
    }
    const now = this._info;
    if (now.state !== 'error') this.nextCheckAt = this.now() + CHECK_INTERVAL_MS;
    if (now.state === 'latest') return { ok: true, message: 'Raphael güncel.' };
    if (now.state === 'downloading') return { ok: true, message: `Yeni sürüm (${now.version}) bulundu, indiriliyor.` };
    if (now.state === 'ready') return { ok: true, message: `Yeni sürüm (${now.version}) hazır.` };
    if (now.state === 'error') return { ok: false, message: now.error };
    return { ok: true };
  }

  /** İnen güncellemeyi kurar: Raphael kapanır, kurulum sessizce çalışır ve yeni sürüm açılır. */
  install(auto = false): boolean {
    const s = this._info;
    if (s.state !== 'ready' || this.installing) return false;
    this.opts.log('info', `Güncelleme: ${s.version} kuruluyor (${auto ? 'kendiliğinden, uygun anda' : 'kullanıcı istedi'})`);
    this.installing = true;
    this.opts.beforeInstall(auto);
    try {
      this.opts.updater.quitAndInstall(true, true);
    } catch (e) {
      this.fail(e);
    }
    return true;
  }

  private maybeAutoInstall() {
    const s = this._info;
    if (s.state !== 'ready' || !s.version || this.installing || !this.opts.autoInstall() || !this.opts.isIdle()) {
      this.idleSince = undefined;
      return;
    }
    const now = this.now();
    this.idleSince ??= now;
    if (now - this.idleSince < IDLE_BEFORE_INSTALL_MS) return;
    const last = this.opts.lastAutoAttempt();
    // Aynı sürümü az önce kurmayı denedik ve hâlâ eski sürüm çalışıyor: kurulum tutmamış, döngüye girme.
    if (last && last.version === s.version && now - last.at < RETRY_SAME_VERSION_MS) return;
    this.opts.saveAutoAttempt({ version: s.version, at: now });
    this.install(true);
  }

  private fail(e: unknown) {
    const err = e as { message?: string; code?: string } | undefined;
    const wasDownloading = this._info.state === 'downloading';
    const message = describeUpdateError(err);
    this.opts.log('warn', `Güncelleme hatası: ${err?.code ?? ''} ${String(err?.message ?? e).split('\n')[0].slice(0, 300)}`);
    if (this.installing) {
      this.installing = false;
      this.opts.installFailed();
    }
    this.nextCheckAt = this.now() + RETRY_AFTER_ERROR_MS;
    this.set({
      state: 'error',
      checkedAt: this.now(),
      error: wasDownloading && this._info.version ? `Yeni sürüm (${this._info.version}) indirilemedi. ${message}` : message,
    });
  }

  private set(next: UpdateInfo) {
    const changed = next.state !== this._info.state || next.version !== this._info.version;
    this._info = next;
    this.opts.onChange(next, changed);
  }
}

/** electron-updater hatasını kullanıcıya gösterilecek kısa Türkçe açıklamaya çevirir. */
export function describeUpdateError(e: { message?: string; code?: string } | undefined): string {
  const code = e?.code ?? '';
  const msg = String(e?.message ?? '');
  if (code === 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' || code === 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND') {
    return "GitHub'da henüz yayımlanmış sürüm yok.";
  }
  if (code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' || code === 'ERR_UPDATER_ASSET_NOT_FOUND') {
    return "GitHub'daki son sürümün dosyaları eksik; birazdan yeniden denenecek.";
  }
  if (/ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NETWORK|ERR_CONNECTION|ERR_TIMED_OUT|ERR_PROXY|ERR_ADDRESS_UNREACHABLE|ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN/.test(msg)) {
    return "GitHub'a ulaşılamadı; internet gelince yeniden denenecek.";
  }
  if (/sha512 checksum mismatch|checksum/i.test(msg)) return 'İnen dosya bozuk çıktı; yeniden indirilecek.';
  if (/\b(403|429)\b/.test(msg)) return 'GitHub isteği şu an geri çevirdi; birazdan yeniden denenecek.';
  if (/ENOSPC/.test(msg)) return 'Diskte yer kalmadığı için güncelleme indirilemedi.';
  return 'Güncelleme denetlenemedi; ayrıntı günlükte. Birazdan yeniden denenecek.';
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#x27': "'" };

/** GitHub sürüm notlarını (HTML) düz metin satırlarına çevirir. */
export function releaseNotesText(notes: unknown): string[] {
  let raw = '';
  if (typeof notes === 'string') raw = notes;
  else if (Array.isArray(notes)) raw = notes.map((n) => (typeof n?.note === 'string' ? n.note : '')).join('\n');
  if (!raw) return [];
  const text = raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|li|h[1-6]|div|ul|ol)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x27|#39|[a-z]+);/gi, (m, name: string) => ENTITIES[name.toLowerCase()] ?? m);
  return text
    .split('\n')
    .map((l) => l.replace(/^\s*[-*•]\s+/, '').trim())
    .filter(Boolean)
    .slice(0, MAX_NOTES)
    .map((l) => (l.length > 200 ? `${l.slice(0, 199)}…` : l));
}

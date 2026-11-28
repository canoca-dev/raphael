import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  CHECK_INTERVAL_MS,
  describeUpdateError,
  FIRST_CHECK_DELAY_MS,
  IDLE_BEFORE_INSTALL_MS,
  releaseNotesText,
  RETRY_AFTER_ERROR_MS,
  RETRY_SAME_VERSION_MS,
  UpdateManager,
  type InstallAttempt,
  type UpdaterLike,
} from '../src/main/updater';
import type { UpdateInfo } from '../src/shared/types';

/** electron-updater'ın sahtesi: denetim sonucu testte belirlenir, olaylar gerçeğindeki sırayla gelir. */
class FakeUpdater extends EventEmitter implements UpdaterLike {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  checks = 0;
  installs: Array<[boolean | undefined, boolean | undefined]> = [];
  next: { kind: 'none' } | { kind: 'update'; version: string; notes?: string } | { kind: 'error'; error: Error } = { kind: 'none' };
  installError?: Error;

  async checkForUpdates() {
    this.checks++;
    this.emit('checking-for-update');
    await Promise.resolve();
    const n = this.next;
    if (n.kind === 'error') {
      this.emit('error', n.error);
      throw n.error;
    }
    if (n.kind === 'none') {
      this.emit('update-not-available', { version: '0.2.5' });
      return { downloadPromise: null };
    }
    this.emit('update-available', { version: n.version, releaseNotes: n.notes });
    return { downloadPromise: Promise.resolve([]) };
  }

  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean) {
    this.installs.push([isSilent, isForceRunAfter]);
    if (this.installError) this.emit('error', this.installError);
  }
}

function setup(o: { idle?: boolean; auto?: boolean; attempt?: InstallAttempt } = {}) {
  const updater = new FakeUpdater();
  const env = {
    t: 1_000_000,
    idle: o.idle ?? true,
    auto: o.auto ?? true,
    attempt: o.attempt as InstallAttempt | undefined,
    before: [] as boolean[],
    failed: 0,
    changes: [] as UpdateInfo[],
    logs: [] as string[],
  };
  const m = new UpdateManager({
    updater,
    isIdle: () => env.idle,
    autoInstall: () => env.auto,
    beforeInstall: (auto) => env.before.push(auto),
    installFailed: () => env.failed++,
    lastAutoAttempt: () => env.attempt,
    saveAutoAttempt: (a) => (env.attempt = a),
    onChange: (info) => env.changes.push(info),
    log: (_l, msg) => env.logs.push(msg),
    now: () => env.t,
  });
  return { m, updater, env };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('UpdateManager', () => {
  it('indirmeyi ve çıkışta kurmayı açar, ilk denetimi açılıştan biraz sonra yapar', async () => {
    const { m, updater, env } = setup();
    expect(updater.autoDownload).toBe(true);
    expect(updater.autoInstallOnAppQuit).toBe(true);
    expect(m.info.state).toBe('idle');
    m.tick();
    expect(updater.checks).toBe(0);
    env.t += FIRST_CHECK_DELAY_MS;
    m.tick();
    await flush();
    expect(updater.checks).toBe(1);
    expect(m.info).toEqual({ state: 'latest', checkedAt: env.t });
  });

  it('güncelken saatte bir yeniden bakar', async () => {
    const { m, updater, env } = setup();
    env.t += FIRST_CHECK_DELAY_MS;
    m.tick();
    await flush();
    env.t += CHECK_INTERVAL_MS - 1000;
    m.tick();
    await flush();
    expect(updater.checks).toBe(1);
    env.t += 1000;
    m.tick();
    await flush();
    expect(updater.checks).toBe(2);
  });

  it('elle denetim: güncelse "Raphael güncel" der', async () => {
    const { m, updater } = setup();
    const r = await m.check(true);
    expect(r).toEqual({ ok: true, message: 'Raphael güncel.' });
    expect(updater.checks).toBe(1);
  });

  it('yeni sürüm: indirilir, yüzde ilerler, notlar düz metne çevrilir, hazır olur', async () => {
    const { m, updater } = setup();
    updater.next = { kind: 'update', version: '0.2.9', notes: '<ul><li>Güncelleme tuşu (#5)</li><li>Seçim &amp; yükleme</li></ul>' };
    const r = await m.check(true);
    expect(r).toEqual({ ok: true, message: 'Yeni sürüm (0.2.9) bulundu, indiriliyor.' });
    expect(m.info).toMatchObject({ state: 'downloading', version: '0.2.9', percent: 0, notes: ['Güncelleme tuşu (#5)', 'Seçim & yükleme'] });
    updater.emit('download-progress', { percent: 41.7 });
    expect(m.info.percent).toBe(41);
    updater.emit('update-downloaded', { version: '0.2.9' });
    expect(m.info).toMatchObject({ state: 'ready', version: '0.2.9', notes: ['Güncelleme tuşu (#5)', 'Seçim & yükleme'] });
  });

  it('inerken ya da hazırken yeniden denetlemez', async () => {
    const { m, updater, env } = setup({ idle: false });
    updater.next = { kind: 'update', version: '0.2.9' };
    await m.check(true);
    expect(await m.check(true)).toEqual({ ok: true, message: 'Yeni sürüm (0.2.9) zaten indiriliyor.' });
    env.t += CHECK_INTERVAL_MS * 3;
    m.tick();
    updater.emit('update-downloaded', { version: '0.2.9' });
    env.t += CHECK_INTERVAL_MS * 3;
    m.tick();
    expect((await m.check(true)).message).toContain('hazır');
    expect(updater.checks).toBe(1);
  });

  it('hata: anlaşılır mesaj, 15 dakika sonra yeniden dener', async () => {
    const { m, updater, env } = setup();
    updater.next = { kind: 'error', error: new Error('net::ERR_INTERNET_DISCONNECTED') };
    const r = await m.check(true);
    expect(r.ok).toBe(false);
    expect(r.message).toBe("GitHub'a ulaşılamadı; internet gelince yeniden denenecek.");
    expect(m.info.state).toBe('error');
    updater.next = { kind: 'none' };
    env.t += RETRY_AFTER_ERROR_MS - 1;
    m.tick();
    await flush();
    expect(updater.checks).toBe(1);
    env.t += 1;
    m.tick();
    await flush();
    expect(updater.checks).toBe(2);
    expect(m.info.state).toBe('latest');
  });

  it('indirme yarıda kalırsa hangi sürümün inemediğini söyler', async () => {
    const { m, updater } = setup();
    updater.next = { kind: 'update', version: '0.2.9' };
    await m.check(true);
    updater.emit('error', new Error('read ECONNRESET'));
    expect(m.info).toMatchObject({ state: 'error', error: "Yeni sürüm (0.2.9) indirilemedi. GitHub'a ulaşılamadı; internet gelince yeniden denenecek." });
  });

  async function ready(o: Parameters<typeof setup>[0] = {}) {
    const s = setup(o);
    s.updater.next = { kind: 'update', version: '0.2.9' };
    await s.m.check(false);
    s.updater.emit('update-downloaded', { version: '0.2.9' });
    return s;
  }

  it('uygun durum 2 dakika kesintisiz sürünce sessizce kurar ve yeniden açar', async () => {
    const { m, updater, env } = await ready();
    m.tick();
    env.t += IDLE_BEFORE_INSTALL_MS - 1;
    m.tick();
    expect(updater.installs).toEqual([]);
    env.t += 1;
    m.tick();
    expect(updater.installs).toEqual([[true, true]]);
    expect(env.before).toEqual([true]);
    expect(env.attempt).toEqual({ version: '0.2.9', at: env.t });
    m.tick();
    expect(updater.installs.length).toBe(1);
  });

  it('oyun/seçim başlarsa (uygun durum bozulursa) süre baştan sayılır', async () => {
    const { m, updater, env } = await ready();
    m.tick();
    env.t += IDLE_BEFORE_INSTALL_MS - 1000;
    env.idle = false;
    m.tick();
    env.t += 5000;
    env.idle = true;
    m.tick();
    env.t += IDLE_BEFORE_INSTALL_MS - 1;
    m.tick();
    expect(updater.installs).toEqual([]);
    env.t += 1;
    m.tick();
    expect(updater.installs.length).toBe(1);
  });

  it('"kendiliğinden kur" kapalıysa beklemeye devam eder; elle kurulabilir', async () => {
    const { m, updater, env } = await ready({ auto: false });
    m.tick();
    env.t += IDLE_BEFORE_INSTALL_MS * 10;
    m.tick();
    expect(updater.installs).toEqual([]);
    expect(m.install()).toBe(true);
    expect(updater.installs).toEqual([[true, true]]);
    expect(env.before).toEqual([false]);
  });

  it('aynı sürümü az önce kurmayı denediyse (kurulum tutmadıysa) döngüye girmez', async () => {
    const { m, updater, env } = await ready({ attempt: { version: '0.2.9', at: 1_000_000 } });
    m.tick();
    env.t += IDLE_BEFORE_INSTALL_MS;
    m.tick();
    expect(updater.installs).toEqual([]);
    env.t = 1_000_000 + RETRY_SAME_VERSION_MS;
    m.tick();
    expect(updater.installs.length).toBe(1);
  });

  it('kurulum başlatılamazsa uygulama açık kalır ve hata gösterilir', async () => {
    const { m, updater, env } = await ready({ auto: false });
    updater.installError = new Error("No update filepath provided, can't quit and install");
    m.install();
    expect(env.failed).toBe(1);
    expect(m.info.state).toBe('error');
  });
});

describe('describeUpdateError', () => {
  const err = (message: string, code?: string) => Object.assign(new Error(message), code ? { code } : {});
  it('henüz sürüm yoksa bunu söyler', () => {
    expect(describeUpdateError(err('No published versions on GitHub', 'ERR_UPDATER_NO_PUBLISHED_VERSIONS'))).toBe("GitHub'da henüz yayımlanmış sürüm yok.");
    expect(describeUpdateError(err('Unable to find latest version', 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND'))).toBe("GitHub'da henüz yayımlanmış sürüm yok.");
  });
  it('eksik dosya, internet, bozuk dosya ve kota', () => {
    expect(describeUpdateError(err('Cannot find latest.yml', 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'))).toContain('dosyaları eksik');
    expect(describeUpdateError(err('getaddrinfo ENOTFOUND github.com'))).toContain('ulaşılamadı');
    expect(describeUpdateError(err('sha512 checksum mismatch, expected x'))).toContain('bozuk');
    expect(describeUpdateError(err('HttpError: 403 Forbidden'))).toContain('geri çevirdi');
    expect(describeUpdateError(err('beklenmedik'))).toContain('ayrıntı günlükte');
    expect(describeUpdateError(undefined)).toContain('ayrıntı günlükte');
  });
});

describe('releaseNotesText', () => {
  it('HTML, liste işaretleri ve boş satırları temizler', () => {
    expect(releaseNotesText('<p>- Bir</p>\n<p>* İki &lt;3&gt;</p><br><h2>Üç</h2>')).toEqual(['Bir', 'İki <3>', 'Üç']);
    expect(releaseNotesText([{ version: '1', note: 'A' }, { version: '2', note: null }])).toEqual(['A']);
    expect(releaseNotesText(null)).toEqual([]);
    expect(releaseNotesText('x\n'.repeat(30)).length).toBe(12);
    expect(releaseNotesText('a'.repeat(500))[0].length).toBe(200);
  });
});

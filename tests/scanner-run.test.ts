import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScanDb } from '../src/main/scanner/db';
import { Scanner, type ScannerDeps } from '../src/main/scanner/scanner';
import { DEFAULT_SCANNER_SETTINGS, ROUTES, type ScannerSettings, type ScannerStatus } from '../src/shared/scanner';
import { FakeRiot, seeded, VirtualClock } from './scanner-fake';

const MIN = 60_000;
const HOME = { platform: 'tr1', region: 'europe' };
const routeHosts = ROUTES.map((r) => r.id as string);
const europeHosts = ['europe', ...ROUTES.find((r) => r.id === 'europe')!.platforms.map((p) => p.id)];

interface Rig {
  clock: VirtualClock;
  riot: FakeRiot;
  db: ScanDb;
  scanner: Scanner;
  logs: string[];
  statuses: ScannerStatus[];
  keyRejected: number;
}

const running: Scanner[] = [];
afterEach(async () => {
  for (const s of running.splice(0)) await s.stop();
});

function rig(o: { riot?: FakeRiot; clock?: VirtualClock; db?: ScanDb; settings?: Partial<ScannerSettings>; deps?: Partial<ScannerDeps> } = {}): Rig {
  const clock = o.clock ?? new VirtualClock();
  const riot = o.riot ?? new FakeRiot(clock);
  const db = o.db ?? new ScanDb(':memory:');
  const r: Rig = { clock, riot, db, scanner: undefined as unknown as Scanner, logs: [], statuses: [], keyRejected: 0 };
  r.scanner = new Scanner({
    db,
    http: riot.http,
    home: HOME,
    clock,
    random: seeded(3),
    baseUrl: (host) => `http://${host}.test`,
    log: (level, msg) => r.logs.push(`${level} ${msg}`),
    onStatus: (s) => r.statuses.push(s),
    onKeyRejected: () => r.keyRejected++,
    ...o.deps,
  });
  r.scanner.configure({ key: riot.key, settings: { ...DEFAULT_SCANNER_SETTINGS, ...o.settings } });
  r.scanner.start();
  running.push(r.scanner);
  return r;
}

const count = (db: ScanDb, sql: string) => Number((db.db.prepare(sql).get() as { n: number }).n);

describe('dünya maçları tarayıcısı', () => {
  it('bir saatte kotayı aşmadan dört bölgeden maç toplar, aynı maçı iki kez indirmez', async () => {
    const clock = new VirtualClock();
    const r = rig({ clock, riot: new FakeRiot(clock, { matchesPerPlatform: 2000 }) });
    await r.clock.advance(60 * MIN);
    const { riot, db } = r;
    expect(riot.limited).toBe(0); // hiç 429 yok
    expect(Math.max(...riot.downloads.values())).toBe(1); // her maç bir kez
    const perRoute = r.scanner.status().routes;
    for (const rt of perRoute) {
      // %90 payla 2 dk'da 90 istek -> saatte en fazla 2700. Kotanın neredeyse tamamı kullanılmalı,
      // çoğu da maç indirmeye gitmeli (kalanı oyuncuların maç kimlik listeleri).
      expect(riot.callsTo(rt.id), rt.id).toBeGreaterThan(2600);
      expect(riot.callsTo(rt.id), rt.id).toBeLessThanOrEqual(2701);
      expect(rt.total, rt.id).toBeGreaterThan(2000);
      expect(rt.total).toBe(rt.today);
      expect(rt.limitedToday).toBe(0);
    }
    // Adres başına hiçbir 2 dakikalık pencerede 100'ü geçmedi (sahte sunucu zaten 429 verirdi); %90 payı da aşılmadı.
    for (const host of [...routeHosts, 'tr1', 'kr']) {
      const ts = riot.calls.filter((c) => c.host === host).map((c) => c.t);
      let worst = 0;
      for (let i = 0, j = 0; i < ts.length; i++) {
        while (ts[i] - ts[j] >= 120_000) j++;
        worst = Math.max(worst, i - j + 1);
      }
      expect(worst, host).toBeLessThanOrEqual(91);
    }
    expect(count(db, 'SELECT COUNT(*) AS n FROM matches')).toBe(riot.downloads.size);
    expect(count(db, 'SELECT COUNT(*) AS n FROM participants')).toBe(riot.downloads.size * 10);
    // Oyuncu listeleri her sunucuda baştan sona çekildi
    expect(perRoute.every((x) => x.crawled === x.platforms)).toBe(true);
    expect(count(db, 'SELECT COUNT(*) AS n FROM players')).toBe([...riot.players.values()].reduce((a, l) => a + l.length, 0));
    // Maçların kademesi oyuncu listesiyle eşleştirildi (sahte dünyada herkes Zümrüt+). Oyuncu listesi daha
    // tamamlanmadan inen ilk maçlarda bazı oyuncular henüz bilinmiyor; maç listesini veren oyuncu her zaman bilinir.
    expect(count(db, 'SELECT COUNT(*) AS n FROM matches WHERE elo_known = 0')).toBe(0);
    expect(count(db, 'SELECT COUNT(*) AS n FROM matches WHERE elo_known = 10')).toBeGreaterThan(riot.downloads.size * 0.98);
    const st = r.scanner.status();
    expect(st.state).toBe('running');
    expect(st.matchWireBytes).toBeGreaterThan(0);
    expect(st.quota.verdict).toBe('separate'); // sahte sunucu bölgeleri ayrı sayıyor; ölçüm bunu bulmalı
    expect(st.quota.appLimit).toBe("1 sn'de 20, 2 dk'da 100");
    expect(r.logs.filter((l) => l.startsWith('error'))).toEqual([]);
  }, 60_000);

  it('sıra ve seçim ekranında kendi bölgene, maç sırasında hiçbir bölgeye istek atmaz; client açıkken yarı pay', async () => {
    const r = rig();
    const { clock, riot, scanner } = r;
    await clock.advance(5 * MIN);

    scanner.setActivity({ phase: 'Matchmaking', client: 'connected', inGame: false });
    let since = clock.now();
    await clock.advance(1 * MIN);
    scanner.setActivity({ phase: 'ChampSelect', client: 'connected', inGame: false });
    await clock.advance(2 * MIN);
    for (const h of europeHosts.filter((h) => h === 'europe' || h === 'tr1')) expect(riot.callsTo(h, since), h).toBe(0);
    expect(riot.callsTo('asia', since)).toBeGreaterThan(50); // diğer bölgeler devam
    let st = scanner.status();
    expect(st.routes.find((x) => x.id === 'europe')!.state).toBe('paused');
    expect(st.message).toContain('şampiyon seçimi');

    scanner.setActivity({ phase: 'InProgress', client: 'connected', inGame: true });
    since = clock.now();
    await clock.advance(5 * MIN);
    expect(riot.calls.filter((c) => c.t >= since)).toHaveLength(0);
    st = scanner.status();
    expect(st.state).toBe('paused');
    expect(st.message).toContain('Maç sırasında');

    // "Maç sırasında bütün bölgelerde dur" kapalıysa kendi bölgen yine durur, diğerleri devam eder.
    scanner.configure({ key: riot.key, settings: { ...DEFAULT_SCANNER_SETTINGS, pauseInGame: false } });
    since = clock.now();
    await clock.advance(2 * MIN);
    expect(riot.callsTo('europe', since) + riot.callsTo('tr1', since)).toBe(0);
    expect(riot.callsTo('americas', since)).toBeGreaterThan(50);

    // Maç bitti, client açık: kendi bölgende kotanın yarısı
    scanner.setActivity({ phase: 'EndOfGame', client: 'connected', inGame: false });
    since = clock.now();
    await clock.advance(4 * MIN);
    const eu = riot.callsTo('europe', since);
    expect(eu).toBeGreaterThan(80);
    expect(eu).toBeLessThanOrEqual(102); // 2 dk'da 50 -> 4 dk'da en fazla ~100
    expect(riot.callsTo('asia', since)).toBeGreaterThan(160); // diğerlerinde %90 (4 dk'da ~180)
    expect(scanner.status().routes.find((x) => x.id === 'europe')!.share).toBe(0.5);

    // Client kapandı: tam hız
    scanner.setActivity({ phase: 'None', client: 'disconnected', inGame: false });
    since = clock.now();
    await clock.advance(4 * MIN);
    expect(riot.callsTo('europe', since)).toBeGreaterThan(160);
    expect(riot.limited).toBe(0);
  }, 60_000);

  it('kapatıp açınca kaldığı yerden devam eder', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'raphael-scan-')), 'matches.db');
    const clock = new VirtualClock();
    const riot = new FakeRiot(clock);
    const a = rig({ clock, riot, db: new ScanDb(file) });
    await clock.advance(20 * MIN);
    await a.scanner.stop();
    a.db.close();
    const firstDownloads = riot.downloads.size;
    const leagueCalls = riot.calls.filter((c) => c.path.includes('/league/')).length;
    expect(firstDownloads).toBeGreaterThan(1000);

    await clock.advance(1 * MIN);
    const b = rig({ clock, riot, db: new ScanDb(file) });
    await clock.advance(20 * MIN);
    expect(Math.max(...riot.downloads.values())).toBe(1); // ilk çalışmada inen hiçbir maç yeniden inmedi
    expect(riot.downloads.size).toBeGreaterThan(firstDownloads + 1000);
    expect(count(b.db, 'SELECT COUNT(*) AS n FROM matches')).toBe(riot.downloads.size);
    // Biten oyuncu listeleri 2 gün dolmadan yeniden çekilmez
    const leagueCalls2 = riot.calls.filter((c) => c.path.includes('/league/')).length - leagueCalls;
    expect(leagueCalls2).toBeLessThan(leagueCalls);
  }, 60_000);

  it('anahtarın süresi dolunca durur, yeni anahtarla kaldığı yerden devam eder', async () => {
    const r = rig();
    await r.clock.advance(3 * MIN);
    const before = r.riot.downloads.size;
    r.riot.key = 'RGAPI-99999999-2222-3333-4444-555555555555'; // Riot'ta yenilendi; eski anahtar artık 403
    await r.clock.advance(2 * MIN);
    expect(r.scanner.status().state).toBe('key-invalid');
    expect(r.keyRejected).toBe(1);
    const t = r.clock.now();
    await r.clock.advance(10 * MIN);
    expect(r.riot.calls.filter((c) => c.t >= t)).toHaveLength(0); // yeni anahtar gelene kadar hiç istek yok
    r.scanner.configure({ key: r.riot.key, settings: DEFAULT_SCANNER_SETTINGS });
    await r.clock.advance(3 * MIN);
    expect(r.scanner.status().state).toBe('running');
    expect(r.riot.downloads.size).toBeGreaterThan(before + 200);
    expect(Math.max(...r.riot.downloads.values())).toBe(1);
  }, 60_000);

  it('ana süreç aynı anahtarı yeniden doğrulayınca kaldığı yerden devam eder', async () => {
    const r = rig();
    await r.clock.advance(2 * MIN);
    const good = r.riot.key;
    r.riot.key = 'gecici-riot-sorunu';
    await r.clock.advance(1 * MIN);
    expect(r.scanner.status().state).toBe('key-invalid');
    r.riot.key = good;
    r.scanner.configure({ key: good, settings: DEFAULT_SCANNER_SETTINGS, keyStatus: 'checking' });
    expect(r.scanner.status().state).toBe('key-invalid'); // doğrulanmadan başlamaz
    r.scanner.configure({ key: good, settings: DEFAULT_SCANNER_SETTINGS, keyStatus: 'ok' });
    const before = r.riot.downloads.size;
    await r.clock.advance(2 * MIN);
    expect(r.scanner.status().state).toBe('running');
    expect(r.riot.downloads.size).toBeGreaterThan(before);
  }, 60_000);

  it('anahtar başka bir Riot projesine geçince (günlükten kalıcıya) oyuncu listesini baştan çeker', async () => {
    const r = rig();
    await r.clock.advance(10 * MIN);
    expect(count(r.db, "SELECT COUNT(*) AS n FROM players WHERE puuid LIKE 'a:%'")).toBeGreaterThan(0);
    r.riot.project = 'b'; // aynı oyuncular, başka şifreli kimlik; eskiler 400 alır
    const before = r.riot.downloads.size;
    await r.clock.advance(15 * MIN);
    expect(r.logs.some((l) => l.includes('oyuncu listesi baştan çekilecek'))).toBe(true);
    expect(count(r.db, "SELECT COUNT(*) AS n FROM players WHERE puuid LIKE 'a:%'")).toBe(0);
    expect(count(r.db, "SELECT COUNT(*) AS n FROM players WHERE puuid LIKE 'b:%'")).toBeGreaterThan(0);
    expect(r.riot.downloads.size).toBeGreaterThan(before + 500);
    expect(Math.max(...r.riot.downloads.values())).toBe(1);
  }, 60_000);

  it('kalıcı anahtarın sınırı farklıysa başlıktan öğrenir; Retry-After verilince bekler', async () => {
    const clock = new VirtualClock();
    const riot = new FakeRiot(clock);
    riot.limits = [
      { limit: 20, seconds: 1 },
      { limit: 50, seconds: 120 },
    ];
    const r = rig({ clock, riot });
    await clock.advance(10 * MIN);
    expect(riot.limited).toBe(0);
    riot.forceLimit = { host: 'europe', retryAfter: 40 };
    await clock.advance(2 * MIN);
    const hit = riot.calls.find((c) => c.host === 'europe' && c.status === 429)!;
    expect(hit).toBeDefined();
    const nextEu = riot.calls.find((c) => c.host === 'europe' && c.t > hit.t)!;
    expect(nextEu.t - hit.t).toBeGreaterThanOrEqual(40_000);
    expect(r.scanner.status().routes.find((x) => x.id === 'europe')!.limitedToday).toBe(1);
  }, 60_000);

  it('Riot bütün bölgeleri ortak sayarsa ölçüm bunu gösterir', async () => {
    const clock = new VirtualClock();
    const riot = new FakeRiot(clock, { playersPerPlatform: 60, matchesPerPlatform: 150 });
    riot.shared = true;
    riot.limits = [
      { limit: 500, seconds: 1 },
      { limit: 100_000, seconds: 120 },
    ];
    const r = rig({ clock, riot });
    await clock.advance(10 * MIN);
    // Başlıktaki sınır yüksek olduğu için tarayıcı hızlanır; sayım bütün adreslerin toplamını gösterir.
    expect(r.scanner.status().quota.verdict).toBe('shared');
  }, 60_000);

  it('yalnız seçili bölgeleri tarar; tarama kapatılınca durur', async () => {
    const r = rig({ settings: { routes: ['asia', 'europe'] } });
    await r.clock.advance(5 * MIN);
    expect(r.riot.callsTo('americas') + r.riot.callsTo('sea') + r.riot.callsTo('na1') + r.riot.callsTo('oc1')).toBe(0);
    expect(r.riot.callsTo('asia')).toBeGreaterThan(100);
    r.scanner.configure({ key: r.riot.key, settings: { ...DEFAULT_SCANNER_SETTINGS, enabled: false } });
    const t = r.clock.now();
    await r.clock.advance(5 * MIN);
    expect(r.riot.calls.filter((c) => c.t >= t + 1)).toHaveLength(0);
    expect(r.scanner.status().state).toBe('off');
  }, 60_000);

  it('disk sınırına gelince eski yamayı özetler; yalnız en yeni yama kalınca durur', async () => {
    const clock = new VirtualClock();
    const riot = new FakeRiot(clock, { platforms: ['kr', 'jp1'], versions: ['16.2.1.1', '16.3.1.1'] });
    const r = rig({ clock, riot, settings: { routes: ['asia'] } });
    await clock.advance(15 * MIN);
    const size = r.db.sizeBytes();
    // Sınırı mevcut boyutun biraz altına çek (testte GB yerine birkaç yüz KB)
    r.scanner.configure({ key: riot.key, settings: { ...DEFAULT_SCANNER_SETTINGS, routes: ['asia'], diskLimitGb: (size * 0.9) / 1024 ** 3 } });
    expect(r.db.summarizedPatches()).toEqual(['16.2']);
    expect(r.db.patchCounts().map((p) => p.patch)).toEqual(['16.3']);
    expect(count(r.db, 'SELECT COUNT(*) AS n FROM summary_champions')).toBeGreaterThan(0);
    // 16.2 maçı yeniden inerse saklanmaz
    const st = r.scanner.status();
    expect(st.summarizedPatches).toEqual(['16.2']);
    // Şimdi sınırı çok küçült: silinecek eski yama yok, tarama durur
    r.scanner.configure({ key: riot.key, settings: { ...DEFAULT_SCANNER_SETTINGS, routes: ['asia'], diskLimitGb: 1000 / 1024 ** 3 } });
    expect(r.scanner.status().state).toBe('disk-full');
    const t = clock.now();
    await clock.advance(3 * MIN);
    expect(riot.calls.filter((c) => c.t > t)).toHaveLength(0);
  }, 60_000);
});

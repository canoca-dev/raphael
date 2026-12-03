import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScanDb } from '../src/main/scanner/db';
import { wantsTimeline } from '../src/main/scanner/extract';
import { parseMatchId, Scanner, type ScannerDeps } from '../src/main/scanner/scanner';
import { decodeTimeline } from '../src/main/scanner/timeline';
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

/** Oyuncuların hepsini "bakım zamanı geldi" yapar (12-24 saatlik bekleme yerine). */
const makePlayersDue = (db: ScanDb) => db.db.exec('UPDATE players SET next_at = 0');

const dbDict = (db: ScanDb) => {
  const m = new Map(db.dictEntries().map((d) => [d.id, d.s]));
  return { id: () => 0, str: (i: number) => m.get(i) };
};

describe('dünya maçları tarayıcısı', () => {
  it('bir saatte kotayı aşmadan dört bölgeden güncel yamanın maçlarını toplar, analize girenlerin üçte birini timeline\'ıyla; hiçbirini iki kez indirmez', async () => {
    const clock = new VirtualClock();
    const r = rig({ clock, riot: new FakeRiot(clock, { matchesPerPlatform: 3000 }) });
    await r.clock.advance(60 * MIN);
    const { riot, db } = r;
    expect(riot.limited).toBe(0); // hiç 429 yok
    expect(Math.max(...riot.downloads.values())).toBe(1); // her maç bir kez
    expect(Math.max(...riot.timelines.values())).toBe(1); // her timeline bir kez
    const perRoute = r.scanner.status().routes;
    for (const rt of perRoute) {
      // %90 payla 2 dk'da 90 istek -> saatte en fazla 2700. Kotanın neredeyse tamamı kullanılmalı;
      // maç başına 1 istek, üçte birinde timeline için 1 daha; kalanı oyuncuların maç kimlik listeleri.
      // (Her maçın timeline'ı indirilirken saatte ~1200 maçtı; şimdi ~2000.)
      expect(riot.callsTo(rt.id), rt.id).toBeGreaterThan(2600);
      expect(riot.callsTo(rt.id), rt.id).toBeLessThanOrEqual(2701);
      expect(rt.total, rt.id).toBeGreaterThan(1850);
      expect(rt.total).toBe(rt.today);
      expect(rt.patchMatches, rt.id).toBe(rt.total);
      expect(rt.patchEligible, rt.id).toBeGreaterThan(rt.patchMatches * 0.98); // sahte dünyada herkes Zümrüt+
      expect(rt.patchTimelines / rt.patchEligible, rt.id).toBeGreaterThan(0.28);
      expect(rt.patchTimelines / rt.patchEligible, rt.id).toBeLessThan(0.39);
      expect(rt.limitedToday).toBe(0);
    }
    // Timeline seçimi maç kimliğinden: seçilenler indi (bölge başına en fazla biri sırada), seçilmeyenler hiç istenmedi.
    const rows = db.db.prepare('SELECT match_id, route, elo_known, timeline FROM matches').all() as { match_id: string; route: string; elo_known: number; timeline: number }[];
    const pending = new Map<string, number>();
    for (const m of rows) {
      if (!wantsTimeline(m.match_id, Number(m.elo_known))) expect(m.timeline, m.match_id).toBe(3);
      else if (Number(m.timeline) === 0) pending.set(m.route, (pending.get(m.route) ?? 0) + 1);
      else expect(m.timeline, m.match_id).toBe(1);
    }
    for (const [route, n] of pending) expect(n, route).toBeLessThanOrEqual(1);
    for (const id of riot.timelines.keys()) expect(wantsTimeline(id, 10), id).toBe(true);
    // Yalnız güncel yama saklandı; yama sınırını bulmak için sunucu başına birkaç eski maç indirildi.
    expect(db.patchCounts().map((p) => p.patch)).toEqual(['16.23']);
    for (const pl of riot.players.keys()) expect(riot.oldDownloads(pl), pl).toBeLessThanOrEqual(10);
    // Sunucu başına yamanın başladığı an bulundu: son eski maç ile ilk yeni maç arasında
    for (const b of db.patchBounds()) {
      expect(b.patch).toBe('16.23');
      expect(b.old_at! * 1000, b.platform).toBeLessThan(riot.patchStarts.get(b.platform)!);
      expect(b.first_at! * 1000, b.platform).toBeGreaterThanOrEqual(riot.patchStarts.get(b.platform)!);
    }
    expect(count(db, 'SELECT COUNT(*) AS n FROM timelines')).toBe(count(db, 'SELECT COUNT(*) AS n FROM matches WHERE timeline = 1'));
    // Saklanan timeline geri açılınca Riot'un verdiğiyle aynı
    const anyId = [...riot.timelines.keys()][0];
    const tl = decodeTimeline(db.timeline(anyId)!, dbDict(db));
    expect(tl.frames).toHaveLength(11);
    expect(tl.frames[5].players[2].totalGold).toBe(500 + 5 * (380 + 3 * 3));
    expect(tl.frames[5].players[2]['damageStats.totalDamageTaken']).toBe(5 * 280);
    const kill = tl.events.find((e) => e.type === 'CHAMPION_KILL')!;
    expect(kill).toMatchObject({ t: 355_000, killerId: 3, victimId: 8, assistingParticipantIds: [1, 2], 'position.x': 7000 });
    expect(kill).not.toHaveProperty('victimDamageReceived');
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
    // Yama sınırı için indirilen eski maçlar saklanmaz
    const stored = riot.downloads.size - riot.oldDownloads();
    expect(count(db, 'SELECT COUNT(*) AS n FROM matches')).toBe(stored);
    expect(count(db, 'SELECT COUNT(*) AS n FROM participants')).toBe(stored * 10);
    // Oyuncu listeleri her sunucuda baştan sona çekildi
    expect(perRoute.every((x) => x.crawled === x.platforms)).toBe(true);
    expect(count(db, 'SELECT COUNT(*) AS n FROM players')).toBe([...riot.players.values()].reduce((a, l) => a + l.length, 0));
    // Maçların kademesi oyuncu listesiyle eşleştirildi (sahte dünyada herkes Zümrüt+). Oyuncu listesi daha
    // tamamlanmadan inen ilk maçlarda bazı oyuncular henüz bilinmiyor; maç listesini veren oyuncu her zaman bilinir.
    expect(count(db, 'SELECT COUNT(*) AS n FROM matches WHERE elo_known = 0')).toBe(0);
    expect(count(db, 'SELECT COUNT(*) AS n FROM matches WHERE elo_known = 10')).toBeGreaterThan(stored * 0.98);
    const st = r.scanner.status();
    expect(st.state).toBe('running');
    expect(st.matchWireBytes).toBeGreaterThan(0);
    expect(st.quota.verdict).toBe('separate'); // sahte sunucu bölgeleri ayrı sayıyor; ölçüm bunu bulmalı
    expect(st.quota.appLimit).toBe("1 sn'de 20, 2 dk'da 100");
    expect(r.logs.filter((l) => l.startsWith('error'))).toEqual([]);
  }, 60_000);

  it('kendi bölgende sıra, seçim ve maç sırasında istek atmaz, diğer bölgeler maçta da sürer; client açıkken başındaysan yarı, değilsen tam pay', async () => {
    const clock = new VirtualClock();
    const r = rig({ clock, riot: new FakeRiot(clock, { matchesPerPlatform: 1500 }) }); // yarım saat boyunca bütün bölgelerde iş olsun
    const { riot, scanner } = r;
    const home = () => scanner.status().routes.find((x) => x.id === 'europe')!;
    await clock.advance(5 * MIN);

    scanner.setActivity({ phase: 'Matchmaking', client: 'connected', inGame: false });
    let since = clock.now();
    await clock.advance(1 * MIN);
    scanner.setActivity({ phase: 'ChampSelect', client: 'connected', inGame: false });
    await clock.advance(2 * MIN);
    for (const h of europeHosts.filter((h) => h === 'europe' || h === 'tr1')) expect(riot.callsTo(h, since), h).toBe(0);
    expect(riot.callsTo('asia', since)).toBeGreaterThan(50); // diğer bölgeler devam
    let st = scanner.status();
    expect(home().state).toBe('paused');
    expect(st.message).toContain('şampiyon seçimi');

    // Maç sırasında (varsayılan): kendi bölgen durur, diğerlerinin kotası ayrı, tam payla devam ederler.
    scanner.setActivity({ phase: 'InProgress', client: 'connected', inGame: true });
    since = clock.now();
    await clock.advance(5 * MIN);
    expect(riot.callsTo('europe', since) + riot.callsTo('tr1', since)).toBe(0);
    expect(riot.callsTo('americas', since)).toBeGreaterThan(200); // %90: 5 dk'da ~225
    st = scanner.status();
    expect(st.state).toBe('running');
    expect(st.message).toContain('Maç sırasında');
    expect(home().state).toBe('paused');

    // "Maç sırasında bütün bölgelerde dur" açıksa hiçbir bölgeye istek gitmez.
    scanner.configure({ key: riot.key, settings: { ...DEFAULT_SCANNER_SETTINGS, pauseAllInGame: true } });
    since = clock.now();
    await clock.advance(3 * MIN);
    expect(riot.calls.filter((c) => c.t >= since)).toHaveLength(0);
    st = scanner.status();
    expect(st.state).toBe('paused');
    expect(st.message).toContain('Maç sırasında tarama duruyor');
    scanner.configure({ key: riot.key, settings: DEFAULT_SCANNER_SETTINGS });

    // Maç bitti, client açık, sen başındasın: kendi bölgende kotanın yarısı
    scanner.setActivity({ phase: 'EndOfGame', client: 'connected', inGame: false });
    since = clock.now();
    await clock.advance(4 * MIN);
    const eu = riot.callsTo('europe', since);
    expect(eu).toBeGreaterThan(80);
    expect(eu).toBeLessThanOrEqual(102); // 2 dk'da 50 -> 4 dk'da en fazla ~100
    expect(riot.callsTo('asia', since)).toBeGreaterThan(160); // diğerlerinde %90 (4 dk'da ~180)
    expect(home().share).toBe(0.5);
    expect(scanner.status().message).toContain('yarısı');

    // Client açık ama sen başında değilsin (10 dk dokunulmadı ya da ekran kilitli): tam hız
    scanner.setActivity({ phase: 'Lobby', client: 'connected', inGame: false, away: true });
    since = clock.now();
    await clock.advance(4 * MIN);
    expect(riot.callsTo('europe', since)).toBeGreaterThan(160);
    expect(home().share).toBe(0.9);

    // Başına döndün: 2 dakika kendi bölgene hiç istek yok (kota penceresi boşalsın), sonra yarı pay
    scanner.setActivity({ phase: 'Lobby', client: 'connected', inGame: false, away: false });
    since = clock.now();
    await clock.advance(MIN + 50_000);
    expect(riot.callsTo('europe', since) + riot.callsTo('tr1', since)).toBe(0);
    expect(home().state).toBe('paused');
    expect(scanner.status().message).toContain('Başına döndün');
    expect(riot.callsTo('asia', since)).toBeGreaterThan(60);
    await clock.advance(2 * MIN + 10_000);
    const back = riot.callsTo('europe', since);
    expect(back).toBeGreaterThan(40);
    expect(back).toBeLessThanOrEqual(52); // yalnız sessiz sürenin ardından, yarı payla (2 dk'da 50)
    expect(home().share).toBe(0.5);

    // Client kapandı: tam hız
    scanner.setActivity({ phase: 'None', client: 'disconnected', inGame: false });
    since = clock.now();
    await clock.advance(4 * MIN);
    expect(riot.callsTo('europe', since)).toBeGreaterThan(160);

    // Client yeniden açıldı: yine 2 dakika sessiz
    scanner.setActivity({ phase: 'Lobby', client: 'connected', inGame: false });
    since = clock.now();
    await clock.advance(MIN + 30_000);
    expect(riot.callsTo('europe', since) + riot.callsTo('tr1', since)).toBe(0);
    expect(riot.limited).toBe(0);
  }, 60_000);

  it('kapatıp açınca kaldığı yerden devam eder', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'raphael-scan-')), 'matches.db');
    const clock = new VirtualClock();
    const riot = new FakeRiot(clock, { matchesPerPlatform: 2000 });
    const a = rig({ clock, riot, db: new ScanDb(file) });
    await clock.advance(20 * MIN);
    await a.scanner.stop();
    a.db.close();
    const firstDownloads = riot.downloads.size;
    const leagueCalls = riot.calls.filter((c) => c.path.includes('/league/')).length;
    expect(firstDownloads).toBeGreaterThan(1000);
    const probesBefore = riot.oldDownloads();
    const peek = new ScanDb(file);
    const knownBounds = new Set(peek.patchBounds().filter((x) => x.old_num !== null).map((x) => x.platform));
    peek.close();
    expect(knownBounds.size).toBeGreaterThan(10);

    await clock.advance(1 * MIN);
    const b = rig({ clock, riot, db: new ScanDb(file) });
    await clock.advance(20 * MIN);
    expect(Math.max(...riot.downloads.values())).toBe(1); // ilk çalışmada inen hiçbir maç yeniden inmedi
    expect(Math.max(...riot.timelines.values())).toBe(1);
    // Sınırı bilinen sunucularda yama başlangıcı ikili aramayla yeniden aranmadı; yalnız sınıra yakın birkaç eski maç daha indi.
    const probed = b.logs.filter((l) => l.includes('sonrasında başlamış')).map((l) => l.split(' ')[1].replace(':', ''));
    expect(probed.filter((pl) => knownBounds.has(pl))).toEqual([]);
    expect(riot.oldDownloads() - probesBefore).toBeLessThan(30);
    expect(riot.downloads.size).toBeGreaterThan(firstDownloads + 1000);
    expect(count(b.db, 'SELECT COUNT(*) AS n FROM matches')).toBe(riot.downloads.size - riot.oldDownloads());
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
    const riot = new FakeRiot(clock, { playersPerPlatform: 60, matchesPerPlatform: 600 });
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

  it('yeni yama gelince ona geçer: eski yamanın kuyruktaki maçlarını indirmez', async () => {
    const clock = new VirtualClock();
    const riot = new FakeRiot(clock, { platforms: ['kr', 'jp1'], matchesPerPlatform: 2000 });
    const r = rig({ clock, riot, settings: { routes: ['asia'] } });
    await clock.advance(15 * MIN);
    expect(r.scanner.currentPatch()).toBe('16.23');
    const visited = count(r.db, 'SELECT COUNT(*) AS n FROM players WHERE next_at IS NOT NULL');
    expect(visited).toBeGreaterThan(5);
    riot.release('16.24.1.1');
    for (const pl of ['kr', 'jp1']) riot.addMatches(pl, 300, clock.now(), clock.now() + 60 * MIN);
    await clock.advance(30 * MIN);
    // Yeni yamada herkese yeniden bakılır: eski yamada bakılmış oyuncular 12 saat-5 günlük yeniden bakış zamanını beklemez.
    for (const pl of ['kr', 'jp1']) {
      const line = r.logs.find((l) => l.includes(`Yeni yama 16.24 (${pl})`));
      expect(line, pl).toBeDefined();
      expect(Number(/(\d+) oyuncuya yeni sırayla bakılacak/.exec(line!)?.[1]), pl).toBe(riot.players.get(pl)!.length);
    }
    // Bu küçük dünyada herkese birkaç dakikada yeniden bakıldı; sonraki maçlar 12 saat-5 gün sonraki bakışlarda bulunur.
    makePlayersDue(r.db);
    const before = new Set(riot.downloads.keys());
    await clock.advance(40 * MIN);
    expect(r.scanner.currentPatch()).toBe('16.24');
    const fresh = [...riot.downloads.keys()].filter((id) => !before.has(id));
    const newPatch = fresh.filter((id) => riot.matches.get(id)!.version === '16.24.1.1');
    expect(newPatch.length).toBeGreaterThan(200);
    // Yeni yamadan sonra eski yamadan indirilen yalnız sınırdaki birkaç maç (kuyruktakiler numarasından atlandı)
    const lastNew = Math.min(...newPatch.map((id) => parseMatchId(id)!.num));
    const oldAfter = fresh.filter((id) => riot.matches.get(id)!.version !== '16.24.1.1' && parseMatchId(id)!.num < lastNew);
    expect(oldAfter.length).toBeLessThan(40);
    expect(count(r.db, "SELECT COUNT(*) AS n FROM skipped WHERE reason = 'eski-yama'")).toBeGreaterThan(0);
    expect(r.scanner.status().currentPatch?.patch).toBe('16.24');
    expect(riot.limited).toBe(0);
  }, 60_000);

  it('disk sınırına gelince eski yamayı özetler; yalnız güncel yama kalınca durur', async () => {
    const clock = new VirtualClock();
    const riot = new FakeRiot(clock, { platforms: ['kr', 'jp1'] });
    const r = rig({ clock, riot, settings: { routes: ['asia'] } });
    await clock.advance(15 * MIN);
    riot.release('16.24.1.1');
    for (const pl of ['kr', 'jp1']) riot.addMatches(pl, 200, clock.now(), clock.now() + 30 * MIN);
    await clock.advance(30 * MIN);
    makePlayersDue(r.db);
    await clock.advance(20 * MIN);
    expect(r.db.patchCounts().map((p) => p.patch)).toEqual(['16.24', '16.23']);
    const timelinesBefore = count(r.db, 'SELECT COUNT(*) AS n FROM timelines');
    const size = r.db.sizeBytes();
    // Sınırı mevcut boyutun biraz altına çek (testte GB yerine birkaç yüz KB)
    r.scanner.configure({ key: riot.key, settings: { ...DEFAULT_SCANNER_SETTINGS, routes: ['asia'], diskLimitGb: (size * 0.9) / 1024 ** 3 } });
    expect(r.db.summarizedPatches()).toEqual(['16.23']);
    expect(r.db.patchCounts().map((p) => p.patch)).toEqual(['16.24']);
    expect(count(r.db, 'SELECT COUNT(*) AS n FROM summary_champions')).toBeGreaterThan(0);
    // Özetlenen yamanın timeline'ları da silindi
    expect(count(r.db, 'SELECT COUNT(*) AS n FROM timelines')).toBeLessThan(timelinesBefore);
    expect(count(r.db, 'SELECT COUNT(*) AS n FROM timelines t LEFT JOIN matches m ON m.id = t.match WHERE m.id IS NULL')).toBe(0);
    expect(r.scanner.status().summarizedPatches).toEqual(['16.23']);
    // Şimdi sınırı çok küçült: silinecek eski yama yok, tarama durur
    r.scanner.configure({ key: riot.key, settings: { ...DEFAULT_SCANNER_SETTINGS, routes: ['asia'], diskLimitGb: 1000 / 1024 ** 3 } });
    expect(r.scanner.status().state).toBe('disk-full');
    const t = clock.now();
    await clock.advance(3 * MIN);
    expect(riot.calls.filter((c) => c.t > t)).toHaveLength(0);
  }, 60_000);

  it('diskte 5 GB\'tan az yer kalınca durur, yer açılınca devam eder', async () => {
    let free = 100 * 1024 ** 3;
    const r = rig({ deps: { freeBytes: () => free } });
    await r.clock.advance(2 * MIN);
    expect(r.scanner.status().diskFreeBytes).toBe(free);
    free = 4 * 1024 ** 3;
    await r.clock.advance(2 * MIN); // disk dakikada bir denetlenir
    expect(r.scanner.status().state).toBe('disk-full');
    expect(r.scanner.status().message).toContain("5 GB'tan az");
    const t = r.clock.now();
    await r.clock.advance(2 * MIN);
    expect(r.riot.calls.filter((c) => c.t > t + 10_000)).toHaveLength(0);
    free = 50 * 1024 ** 3;
    await r.clock.advance(2 * MIN);
    expect(r.scanner.status().state).toBe('running');
  }, 60_000);

  it('bu yamada oynanan maçı örneklemden doğru tahmin eder (en az 4 ve en az 1 Zümrüt+ oyunculu); hızı ve kalan süreyi verir', async () => {
    const clock = new VirtualClock();
    // Zümrüt altı oyuncular da var: maçların bir kısmında 4'ten az Zümrüt+ oyuncu olur, birkaçında hiç olmaz.
    const riot = new FakeRiot(clock, { platforms: ['kr'], playersPerPlatform: 100, lowPlayersPerPlatform: 200, matchesPerPlatform: 2000 });
    const r = rig({ clock, riot, settings: { routes: ['asia'] } });
    await clock.advance(30 * MIN);
    let rs = r.scanner.status().routes.find((x) => x.id === 'asia')!;
    expect(rs.downloadPerDay).toBeUndefined(); // bir saat dolmadan hız söylenmez
    await clock.advance(150 * MIN);
    const st = r.scanner.status();
    rs = st.routes.find((x) => x.id === 'asia')!;
    const all = riot.currentPatchMatches('kr');
    const truth = riot.currentPatchMatches('kr', 4);
    const truthAny = riot.currentPatchMatches('kr', 1);
    expect(truth).toBeLessThan(all * 0.6); // tanımlar gerçekten ayrışıyor
    expect(truthAny).toBeLessThan(all);
    expect(rs.estimate, 'tahmin').toBeDefined();
    expect(Math.abs(rs.estimate!.played - truth) / truth).toBeLessThan(0.1);
    expect(Math.abs(rs.estimate!.playedAny - truthAny) / truthAny).toBeLessThan(0.1);
    expect(rs.estimate!.partial).toBe(false); // jp1'de oyuncu yok
    const days = (clock.now() - riot.patchStarts.get('kr')!) / 86_400_000;
    expect(Math.abs(rs.estimate!.perDay - truth / days) / (truth / days)).toBeLessThan(0.1);
    // Bu küçük dünyada bütün oyunculara bakıldı: içinde en az bir Zümrüt+ oyuncu olan bütün maçlar indi
    expect(rs.patchMatches).toBe(truthAny);
    expect(rs.patchEligible).toBeLessThanOrEqual(truth);
    expect(rs.patchEligible).toBeGreaterThan(truth * 0.95); // oyuncu listesi tamamlanmadan inenlerde bazı oyuncular henüz bilinmiyordu
    expect(rs.downloadPerDay).toBeDefined();
    // Yamanın başlangıcı: gerçek başlangıçtan en fazla 12 saat önce
    expect(st.currentPatch!.since!).toBeLessThanOrEqual(riot.patchStarts.get('kr')!);
    expect(riot.patchStarts.get('kr')! - st.currentPatch!.since!).toBeLessThan(12 * 3600_000);
  }, 60_000);

  it('oyuncuların ancak bir kısmına bakılmışken de doğru tahmin eder (çok oyunculu maçların bulunması daha olası)', async () => {
    const clock = new VirtualClock();
    const riot = new FakeRiot(clock, { platforms: ['kr'], playersPerPlatform: 500, lowPlayersPerPlatform: 1500, matchesPerPlatform: 10_000 });
    const r = rig({ clock, riot, settings: { routes: ['asia'] } });
    await clock.advance(50 * MIN);
    const rs = r.scanner.status().routes.find((x) => x.id === 'asia')!;
    const truth = riot.currentPatchMatches('kr', 4);
    const truthAny = riot.currentPatchMatches('kr', 1);
    expect(rs.estimate, 'tahmin').toBeDefined();
    expect(rs.estimate!.sample).toBeLessThan(200); // oyuncuların yarısından azına bakıldı
    expect(rs.patchMatches).toBeLessThan(truthAny * 0.8); // maçların bir kısmı henüz bulunmadı
    expect(Math.abs(rs.estimate!.played - truth) / truth).toBeLessThan(0.1);
    expect(Math.abs(rs.estimate!.playedAny - truthAny) / truthAny).toBeLessThan(0.1);
  }, 60_000);

  it('bakılan oyunculara oyun hızlarına göre yeniden bakar: yeni maçlarını bir kez indirir, örneğe ikinci kez girmezler', async () => {
    const clock = new VirtualClock();
    const riot = new FakeRiot(clock, { platforms: ['kr'], playersPerPlatform: 60, matchesPerPlatform: 600 });
    const r = rig({ clock, riot, settings: { routes: ['asia'] } });
    await clock.advance(60 * MIN);
    const { db } = r;
    // Herkese bir kez bakıldı. Yeniden bakış ~3 yeni maç birikince: oyun hızı (yamadaki maçları + 1,3) / (yamanın günü + 2),
    // en erken 12 saat, en geç 5 gün sonra, ±%10. Bu dünyada herkes çok oynuyor: hepsine bir gün dolmadan.
    expect(count(db, 'SELECT COUNT(*) AS n FROM players WHERE next_at IS NULL')).toBe(0);
    const start = db.patchBounds().find((b) => b.platform === 'kr')!.old_at!;
    const looked = db.db.prepare('SELECT checked_at, next_at, games FROM players').all() as { checked_at: number; next_at: number; games: number }[];
    for (const p of looked) {
      const perDay = (Number(p.games) + 1.3) / ((Number(p.checked_at) - start) / 86_400 + 2);
      const base = Math.min(5 * 86_400, Math.max(12 * 3600, (3 / perDay) * 86_400));
      const gap = Number(p.next_at) - Number(p.checked_at);
      expect(gap).toBeGreaterThanOrEqual(0.88 * base);
      expect(gap).toBeLessThanOrEqual(1.12 * base);
      expect(gap).toBeLessThan(86_400);
    }
    expect(Math.min(...looked.map((p) => Number(p.next_at) - Number(p.checked_at)))).toBeGreaterThanOrEqual(0.9 * 12 * 3600 - 1);
    // İlk bakışta bulunan maçlar oyun hızı için saklandı; örnektekiyle aynı
    expect(count(db, 'SELECT COUNT(*) AS n FROM players p JOIN patch_sample s ON s.puuid = p.puuid WHERE p.games <> s.games')).toBe(0);
    const sampled = count(db, 'SELECT COUNT(*) AS n FROM patch_sample');
    expect(sampled).toBeGreaterThan(50);
    const games = count(db, 'SELECT SUM(games) AS n FROM players');
    const downloaded = riot.downloads.size;

    // Yeni maçlar oynanır; yeniden bakış zamanı gelmeden indirilmezler.
    riot.addMatches('kr', 200, clock.now(), clock.now() + 60 * MIN);
    await clock.advance(70 * MIN);
    expect(riot.downloads.size).toBe(downloaded);

    makePlayersDue(db); // 12 saat sonrası
    await clock.advance(30 * MIN);
    expect(riot.downloads.size - downloaded).toBe(200); // yeni maçların hepsi, yalnız onlar
    expect(Math.max(...riot.downloads.values())).toBe(1);
    expect(count(db, 'SELECT COUNT(*) AS n FROM patch_sample')).toBe(sampled); // örneğe ikinci kez girmediler
    expect(count(db, 'SELECT SUM(games) AS n FROM players')).toBe(games + 200 * 10); // her maçta 10 oyuncu
    expect(count(db, `SELECT COUNT(*) AS n FROM players WHERE next_at < ${Math.floor(clock.now() / 1000) + 10 * 3600}`)).toBe(0);
    expect(riot.limited).toBe(0);
  }, 60_000);
});

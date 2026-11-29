import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ScanDb } from '../src/main/scanner/db';
import { comparePatch, extractMatch, patchOf, puuidHash, tierScore } from '../src/main/scanner/extract';
import { describeLimits, HostBudget, parseCountHeader, parseRateHeader } from '../src/main/scanner/ratelimit';
import { decodeTimeline, encodeTimeline, type Dict } from '../src/main/scanner/timeline';
import { keepsAwake, normalizeScannerSettings, routeOfPlatform } from '../src/shared/scanner';
import { fakeMatchJson, fakeTimelineJson } from './scanner-fake';

const puuids = (p: string) => Array.from({ length: 10 }, (_, i) => `${p}-${i}`);

describe('kota sayacı', () => {
  it('Riot başlıklarını okur', () => {
    expect(parseRateHeader('20:1,100:120')).toEqual([
      { limit: 20, seconds: 1 },
      { limit: 100, seconds: 120 },
    ]);
    expect(parseRateHeader(undefined)).toEqual([]);
    expect(parseRateHeader('bozuk,5:x')).toEqual([]);
    expect([...parseCountHeader('3:1,45:120')]).toEqual([
      [1, 3],
      [120, 45],
    ]);
    expect(describeLimits(parseRateHeader('20:1,100:120'))).toBe("1 sn'de 20, 2 dk'da 100");
  });

  it('istekleri eşit aralıklarla yayar: %90 payla 2 dk\'da 90 istek', () => {
    const b = new HostBudget();
    b.share = 0.9;
    let t = 0;
    let n = 0;
    while (t < 120_000) {
      const w = b.waitTime(t);
      if (w > 0) {
        t += w;
        continue;
      }
      b.record(t);
      n++;
    }
    expect(n).toBe(90);
    expect(b.waitTime(0) >= 0).toBe(true);
  });

  it('pay 0 ise hiç istek atmaz; payın yarısında 2 dk\'da 50', () => {
    const b = new HostBudget();
    b.share = 0;
    expect(b.waitTime(0)).toBe(Infinity);
    b.share = 0.5;
    let t = 0;
    let n = 0;
    while (t < 120_000) {
      const w = b.waitTime(t);
      if (w > 0) t += w;
      else {
        b.record(t);
        n++;
      }
    }
    expect(n).toBe(50);
  });

  it('aynı anahtarla başka yerden gönderilen istekleri sunucunun sayımından öğrenir', () => {
    const b = new HostBudget();
    b.share = 0.9;
    b.record(0);
    // Sunucu bu pencerede 85 istek saymış: 84'ü başkasının (ör. seçim ekranında Raphael'in kendisi).
    b.sync(10, { 'x-app-rate-limit': '20:1,100:120', 'x-app-rate-limit-count': '1:1,85:120' });
    // Aynı sayım ikinci kez gelince iki kez eklenmez.
    const before = b.waitTime(10);
    b.sync(10, { 'x-app-rate-limit-count': '1:1,85:120' });
    expect(b.waitTime(10)).toBe(before);
    // 90'lık paydan 5 kaldı; aralıklı gidince 5 istek atılır, sonra pencerenin boşalması beklenir.
    let t = 10;
    let n = 0;
    while (t < 60_000) {
      const w = b.waitTime(t);
      if (w > 0) t += w;
      else {
        b.record(t);
        n++;
      }
    }
    expect(n).toBeLessThanOrEqual(5);
  });

  it('kalıcı anahtarın sınırı farklıysa başlıktan öğrenir', () => {
    const b = new HostBudget();
    b.sync(0, { 'x-app-rate-limit': '20:1,50:120' });
    expect(b.limits).toEqual(parseRateHeader('20:1,50:120'));
    b.record(0);
    expect(b.waitTime(0)).toBe(Math.ceil(120_000 / 45));
  });

  it("429'da Retry-After kadar bekler; yoksa artan sürelerle", () => {
    const b = new HostBudget();
    b.limited(1000, 30);
    expect(b.waitTime(1000)).toBe(30_000);
    const c = new HostBudget();
    c.limited(0, undefined);
    expect(c.waitTime(0)).toBe(5000);
    c.limited(5000, undefined);
    expect(c.waitTime(5000)).toBe(10_000);
    c.ok();
    c.limited(20_000, undefined);
    expect(c.waitTime(20_000)).toBe(5000);
  });
});

describe('maç verisinden alan çıkarma', () => {
  it('kademe ölçeği ve yama', () => {
    expect(tierScore('EMERALD', 'IV')).toBe(20);
    expect(tierScore('DIAMOND', 'I')).toBe(27);
    expect(tierScore('MASTER')).toBe(28);
    expect(tierScore('CHALLENGER', 'I')).toBe(30);
    expect(tierScore('YOK', 'I')).toBeUndefined();
    expect(patchOf('16.3.734.1234')).toBe('16.3');
    expect(patchOf('x')).toBeUndefined();
    expect(comparePatch('16.10', '16.9')).toBeGreaterThan(0);
    expect(['16.2', '16.10', '15.24', '16.9'].sort(comparePatch)).toEqual(['15.24', '16.2', '16.9', '16.10']);
    expect(routeOfPlatform('EUW1')).toBe('europe');
    expect(routeOfPlatform('kr')).toBe('asia');
    expect(routeOfPlatform('OC1')).toBe('sea');
    expect(routeOfPlatform('BR1')).toBe('americas');
    expect(routeOfPlatform('PH2')).toBeUndefined(); // 2025'te SG2'ye taşındı
  });

  it('gereken alanları çıkarır, puuid yerine yalnız özetini tutar', () => {
    const raw = fakeMatchJson({ id: 'EUW1_5', platform: 'EUW1', puuids: puuids('e'), start: 1_790_000_000_000, champions: [266, 64, 103, 222, 412, 86, 254, 238, 51, 99] });
    const known: Record<string, number> = { 'e-0': 20, 'e-1': 24, 'e-5': 28 };
    const ex = extractMatch(raw, (p) => known[p]);
    expect(ex.ok).toBe(true);
    if (!ex.ok) return;
    expect(ex.match).toMatchObject({ matchId: 'EUW1_5', platform: 'EUW1', route: 'europe', patch: '16.3', duration: 1800, winner: 100, remake: 0, eloKnown: 3, startedAt: 1_790_000_000 });
    expect(ex.match.eloAvg).toBeCloseTo(24);
    const p0 = ex.participants[0];
    expect(p0).toMatchObject({ slot: 1, team: 100, champion: 266, position: 1, win: 1, tier: 20, runePrimary: 8000, runeSub: 8400, spell1: 4, spell2: 14 });
    expect(p0.perks).toEqual([8005, 9111, 9104, 8014, 8429, 8451]);
    expect(p0.shards).toEqual([5005, 5008, 5011]);
    expect(p0.items).toEqual([3031, 3006, 3046, 3072, 0, 1055, 3363]);
    expect(p0.dmgPhysical + p0.dmgMagic + p0.dmgTrue).toBe(p0.dmgTotal);
    expect(p0.laneCs10).toBe(70);
    expect(ex.participants[1].jungleCs10).toBe(52.5);
    expect(ex.participants[9]).toMatchObject({ team: 200, position: 5, win: 0, tier: null, healAllies: 4000 });
    expect(p0.puuidHash).toBe(puuidHash('e-0'));
    expect(JSON.stringify(ex)).not.toContain('e-0'); // ham puuid saklanmaz
    expect(ex.bans).toHaveLength(10);
  });

  it('Tek/Çift dışını ve bozuk veriyi atlar, remake işaretler', () => {
    expect(extractMatch(fakeMatchJson({ id: 'EUW1_6', platform: 'EUW1', puuids: puuids('e'), start: 0, queueId: 450 }), () => undefined)).toEqual({ ok: false, reason: 'kuyruk-450' });
    expect(extractMatch({}, () => undefined).ok).toBe(false);
    const ex = extractMatch(fakeMatchJson({ id: 'KR_1', platform: 'KR', puuids: puuids('k'), start: 0, remake: true }), () => undefined);
    expect(ex.ok && ex.match.remake).toBe(1);
    expect(ex.ok && ex.match.route).toBe('asia');
  });
});

describe('veritabanı', () => {
  const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'raphael-db-')), 'world', 'matches.db');

  it('aynı maçı iki kez kuyruğa almaz ve saklamaz; kapatıp açınca veri durur', () => {
    const file = tmp();
    let db = new ScanDb(file);
    expect(db.enqueue(['EUW1_1', 'EUW1_2', 'EUW1_1'], 'europe', 100)).toBe(2);
    const ex = extractMatch(fakeMatchJson({ id: 'EUW1_1', platform: 'EUW1', puuids: puuids('e'), start: 0 }), () => undefined);
    if (!ex.ok) throw new Error('extract');
    expect(db.insertMatch(ex.match, ex.participants, ex.bans, { wireBytes: 10, rawBytes: 60, nowSec: 100 })).toBeTypeOf('number');
    expect(db.insertMatch(ex.match, ex.participants, ex.bans, { wireBytes: 10, rawBytes: 60, nowSec: 100 })).toBeUndefined();
    expect(db.enqueue(['EUW1_1'], 'europe', 101)).toBe(0); // zaten saklı
    db.skip('EUW1_2', '404', 101);
    expect(db.enqueue(['EUW1_2'], 'europe', 102)).toBe(0); // atlanmış
    expect(db.queueSize('europe')).toBe(0);
    db.close();
    db = new ScanDb(file);
    expect(db.matchCounts().get('europe')).toBe(1);
    expect(db.hasMatch('EUW1_1')).toBe(true);
    const n = db.db.prepare('SELECT COUNT(*) AS n FROM participants').get() as { n: number };
    expect(n.n).toBe(10);
    db.close();
  });

  it('geçici hatada sıranın sonuna atar, 3. denemede vazgeçer', () => {
    const db = new ScanDb(':memory:');
    db.enqueue(['KR_1', 'KR_2'], 'asia', 0);
    expect(db.nextQueued('asia')?.match_id).toBe('KR_1');
    expect(db.requeue('KR_1', 1)).toBe(true);
    expect(db.nextQueued('asia')?.match_id).toBe('KR_2');
    db.requeue('KR_1', 2);
    expect(db.requeue('KR_1', 3)).toBe(false);
    expect(db.queueSize('asia')).toBe(1);
    expect(db.enqueue(['KR_1'], 'asia', 4)).toBe(0);
  });

  it('oyuncular: sıradaki oyuncu, tur sonunda listeden düşenlerin silinmesi, sıfırlama', () => {
    const db = new ScanDb(':memory:');
    let r = 0;
    const rnd = () => (r = (r + 0.37) % 1);
    db.upsertPlayers([{ puuid: 'a', platform: 'tr1', route: 'europe', tier: 20, lp: 5 }, { puuid: 'b', platform: 'tr1', route: 'europe', tier: 24, lp: 0 }], 1000, rnd);
    expect(db.playerTier('b')).toBe(24);
    const first = db.duePlayer('europe', 1000)!;
    db.markChecked(first.puuid, 1000, 99_999);
    const second = db.duePlayer('europe', 1000)!;
    expect(second.puuid).not.toBe(first.puuid);
    db.markChecked(second.puuid, 1000, 99_999);
    expect(db.duePlayer('europe', 1000)).toBeUndefined();
    // Yeni tur: yalnız "a" listede
    db.upsertPlayers([{ puuid: 'a', platform: 'tr1', route: 'europe', tier: 21, lp: 50 }], 2000, rnd);
    expect(db.prunePlayers('tr1', 2000)).toBe(1);
    expect(db.playerTier('a')).toBe(21);
    expect(db.playerTier('b')).toBeUndefined();
    db.saveCrawl({ platform: 'tr1', cycle_started: null, step: 0, page: 1, done_at: 2000 });
    db.resetPlayers();
    expect(db.playerCounts().size).toBe(0);
    expect(db.crawlState('tr1').done_at).toBeNull();
  });

  it('disk sınırında en eski yamayı özetler, ham satırlarını siler', () => {
    const db = new ScanDb(':memory:');
    const add = (id: string, version: string, blueWins: boolean, tiers: Record<string, number>) => {
      const ex = extractMatch(
        fakeMatchJson({ id, platform: 'EUW1', puuids: puuids(id), start: 0, version, blueWins, champions: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }),
        (p) => tiers[p],
      );
      if (!ex.ok) throw new Error('extract');
      db.insertMatch(ex.match, ex.participants, ex.bans, { wireBytes: 1, rawBytes: 1, nowSec: 0 });
    };
    const emerald = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`EUW1_1-${i}`, 21]));
    add('EUW1_1', '16.2.1.1', true, emerald);
    add('EUW1_2', '16.2.1.1', false, {});
    add('EUW1_3', '16.3.1.1', true, {});
    expect(db.patchCounts()).toEqual([
      { patch: '16.3', matches: 1 },
      { patch: '16.2', matches: 2 },
    ]);
    expect(db.summarizeAndDropPatch('16.2')).toBe(2);
    expect(db.patchCounts()).toEqual([{ patch: '16.3', matches: 1 }]);
    expect(db.summarizedPatches()).toEqual(['16.2']);
    // Şampiyon 1 (mavi üst): 2 maç, 1 galibiyet; ilk maç Zümrüt (kova 1), ikincisi az bilinen (kova 0)
    const rows = db.db.prepare('SELECT elo, games, wins FROM summary_champions WHERE patch = ? AND champion = 1 ORDER BY elo').all('16.2') as { elo: number; games: number; wins: number }[];
    expect(rows.map((x) => ({ ...x }))).toEqual([
      { elo: 0, games: 1, wins: 0 },
      { elo: 1, games: 1, wins: 1 },
    ]);
    // Koridor: şampiyon 1 (üst) karşısında şampiyon 6 (üst)
    const lane = db.db.prepare('SELECT SUM(games) AS g, SUM(wins) AS w FROM summary_lanes WHERE champion = 1 AND opponent = 6').get() as { g: number; w: number };
    expect({ ...lane }).toEqual({ g: 2, w: 1 });
    const left = db.db.prepare('SELECT COUNT(*) AS n FROM participants').get() as { n: number };
    expect(left.n).toBe(10);
  });
});

describe('zaman çizelgesi', () => {
  const memDict = (): Dict & { size: () => number } => {
    const ids = new Map<string, number>();
    const strs = [''];
    return {
      id: (x) => ids.get(x) ?? (ids.set(x, strs.push(x) - 1), strs.length - 1),
      str: (i) => strs[i],
      size: () => strs.length - 1,
    };
  };

  it('kayıpsız sıkıştırır: kareler, olay alanları, asist listesi, konum; hasar dökümlerini atar', () => {
    const dict = memDict();
    const raw = fakeTimelineJson('KR_123', 30);
    const enc = encodeTimeline(raw, dict);
    if (!enc.ok) throw new Error(enc.reason);
    expect(enc.frames).toBe(31);
    expect(enc.data.length).toBeLessThan(JSON.stringify(raw).length / 20);
    const tl = decodeTimeline(enc.data, dict);
    expect(tl.frameInterval).toBe(60_000);
    expect(tl.end).toBe('GameComplete');
    expect(tl.frames[30].t).toBe(30 * 60_000);
    for (const [m, p] of [
      [0, 1],
      [17, 6],
      [30, 10],
    ]) {
      const src = (raw.info.frames[m].participantFrames as Record<string, any>)[String(p)];
      expect(tl.frames[m].players[p - 1]).toMatchObject({
        totalGold: src.totalGold,
        currentGold: src.currentGold,
        xp: src.xp,
        level: src.level,
        minionsKilled: src.minionsKilled,
        jungleMinionsKilled: src.jungleMinionsKilled,
        'position.x': src.position.x,
        'position.y': src.position.y,
        'damageStats.totalDamageDoneToChampions': src.damageStats.totalDamageDoneToChampions,
      });
    }
    const srcEvents = raw.info.frames.flatMap((f) => f.events);
    expect(tl.events).toHaveLength(srcEvents.length);
    expect(tl.events[0]).toEqual({ t: 1100, type: 'ITEM_PURCHASED', participantId: 1, itemId: 1055 });
    const kill = tl.events.find((e) => e.type === 'CHAMPION_KILL')!;
    expect(kill).toEqual({ t: 355_000, type: 'CHAMPION_KILL', killerId: 3, victimId: 8, assistingParticipantIds: [1, 2], bounty: 300, shutdownBounty: 0, killStreakLength: 0, 'position.x': 7000, 'position.y': 7100 });
    expect(tl.events.at(-1)).toEqual({ t: 30 * 60_000, type: 'GAME_END', winningTeam: 100 });
  });

  it('Riot yeni bir olay ya da alan eklerse onu da saklar; yazı değerleri sözlükte bir kez tutulur', () => {
    const dict = memDict();
    const raw = fakeTimelineJson('EUW1_5', 3);
    raw.info.frames[2].events.push({ type: 'YENI_OLAY', timestamp: 125_000, participantId: 4, yeniAlan: 'DEGER', oran: 1.6, aktif: true } as never);
    const before = dict.size();
    const enc = encodeTimeline(raw, dict);
    if (!enc.ok) throw new Error(enc.reason);
    const e = decodeTimeline(enc.data, dict).events.find((x) => x.type === 'YENI_OLAY');
    expect(e).toEqual({ t: 125_000, type: 'YENI_OLAY', participantId: 4, yeniAlan: 'DEGER', oran: 2, aktif: 1 });
    const grown = dict.size() - before;
    encodeTimeline(fakeTimelineJson('EUW1_6', 3), dict);
    expect(dict.size() - before).toBe(grown); // ikinci maçta yeni sözlük kaydı yok
  });

  it('karesi olmayan ya da bozuk yanıtı reddeder', () => {
    expect(encodeTimeline({}, memDict())).toEqual({ ok: false, reason: 'kare-yok' });
    expect(encodeTimeline({ info: { frames: [{ timestamp: 0, events: [] }] } }, memDict())).toEqual({ ok: false, reason: 'oyuncu-yok' });
  });

  it('veritabanına yazılır, sözlük kapatıp açınca da çözer; remake maçının timeline\'ı istenmez', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'raphael-tl-')), 'm.db');
    let db = new ScanDb(file);
    const dict: Dict = { id: (x) => db.dictAdd(x), str: () => undefined };
    const ex = extractMatch(fakeMatchJson({ id: 'KR_9', platform: 'KR', puuids: puuids('k'), start: 0 }), () => undefined);
    const rm = extractMatch(fakeMatchJson({ id: 'KR_10', platform: 'KR', puuids: puuids('r'), start: 0, remake: true }), () => undefined);
    if (!ex.ok || !rm.ok) throw new Error('extract');
    const row = db.insertMatch(ex.match, ex.participants, ex.bans, { wireBytes: 1, rawBytes: 1, nowSec: 0 })!;
    db.insertMatch(rm.match, rm.participants, rm.bans, { wireBytes: 1, rawBytes: 1, nowSec: 0 });
    expect(db.nextMissingTimeline('asia', ['16.3'])).toEqual({ id: row, match_id: 'KR_9' }); // remake listede yok
    const enc = encodeTimeline(fakeTimelineJson('KR_9', 12), dict);
    if (!enc.ok) throw new Error(enc.reason);
    db.saveTimeline(row, enc.data);
    expect(db.nextMissingTimeline('asia', ['16.3'])).toBeUndefined();
    db.close();
    db = new ScanDb(file);
    const strs = new Map(db.dictEntries().map((d) => [d.id, d.s]));
    const tl = decodeTimeline(db.timeline('KR_9')!, { id: () => 0, str: (i) => strs.get(i) });
    expect(tl.frames).toHaveLength(13);
    expect(tl.events.some((e) => e.type === 'CHAMPION_SPECIAL_KILL' && e.killType === 'KILL_FIRST_BLOOD')).toBe(true);
    db.close();
  });

  it('şema 1 veritabanını yükseltir: günlük sayaçlara timeline sütunları eklenir, veri kalır, eski maçların timeline\'ı tamamlanır', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'raphael-mig-')), 'm.db');
    let db = new ScanDb(file);
    // Şema 1'in indirdiği maçlar: hepsinde timeline = 0, remake'te de
    const ex = extractMatch(fakeMatchJson({ id: 'KR_9', platform: 'KR', puuids: puuids('k'), start: 0 }), () => undefined);
    const rm = extractMatch(fakeMatchJson({ id: 'KR_10', platform: 'KR', puuids: puuids('r'), start: 0, remake: true }), () => undefined);
    if (!ex.ok || !rm.ok) throw new Error('extract');
    const row = db.insertMatch(ex.match, ex.participants, ex.bans, { wireBytes: 1, rawBytes: 1, nowSec: 0 })!;
    db.insertMatch(rm.match, rm.participants, rm.bans, { wireBytes: 1, rawBytes: 1, nowSec: 0 });
    db.db.exec('UPDATE matches SET timeline = 0');
    // Şema 1'in günlük tablosu
    db.db.exec(`DROP TABLE daily; CREATE TABLE daily (day TEXT NOT NULL, route TEXT NOT NULL, matches INTEGER NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0,
      wire_bytes INTEGER NOT NULL DEFAULT 0, match_wire_bytes INTEGER NOT NULL DEFAULT 0, match_raw_bytes INTEGER NOT NULL DEFAULT 0,
      limited INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, route)) WITHOUT ROWID;
      INSERT INTO daily(day, route, matches, requests) VALUES ('2026-11-27', 'europe', 7, 9);`);
    db.setMeta('schema', '1');
    db.close();
    db = new ScanDb(file);
    expect(db.getMeta('schema')).toBe('2');
    expect(db.daily('2026-11-27')).toEqual([expect.objectContaining({ route: 'europe', matches: 7, requests: 9, timelines: 0 })]);
    db.addDaily('2026-11-27', 'europe', { timelines: 2, timeline_stored_bytes: 100 });
    expect(db.daily('2026-11-27')[0]).toMatchObject({ matches: 7, timelines: 2, timeline_stored_bytes: 100 });
    // Normal maçın timeline'ı istenir, remake'inki istenmez
    expect(db.nextMissingTimeline('asia', ['16.3'])).toEqual({ id: row, match_id: 'KR_9' });
    db.saveTimeline(row, null);
    expect(db.nextMissingTimeline('asia', ['16.3'])).toBeUndefined();
    db.close();
  });
});

describe('tarayıcı ayarları', () => {
  it('bozuk ayarları düzeltir', () => {
    expect(normalizeScannerSettings(undefined)).toEqual({ enabled: true, routes: ['europe', 'asia', 'americas', 'sea'], pauseInGame: true, diskLimitGb: 40, keepAwake: true });
    expect(normalizeScannerSettings({ enabled: false, routes: ['asia', 'xx' as never, 'europe'], diskLimitGb: 0.2 })).toEqual({
      enabled: false,
      routes: ['europe', 'asia'],
      pauseInGame: true,
      diskLimitGb: 1,
      keepAwake: true,
    });
    expect(normalizeScannerSettings({ diskLimitGb: 'çok' as never }).diskLimitGb).toBe(40);
    expect(normalizeScannerSettings({ keepAwake: false }).keepAwake).toBe(false);
  });

  it('bilgisayarı yalnız tarama sürerken uyanık tutar', () => {
    const on = normalizeScannerSettings(undefined);
    expect(keepsAwake(on, 'running')).toBe(true);
    expect(keepsAwake(on, 'paused')).toBe(true); // senin maçın bitince devam edecek
    for (const s of ['off', 'no-key', 'key-invalid', 'disk-full', 'error', 'unavailable'] as const) expect(keepsAwake(on, s)).toBe(false);
    expect(keepsAwake({ ...on, keepAwake: false }, 'running')).toBe(false);
    expect(keepsAwake({ ...on, enabled: false }, 'running')).toBe(false);
    expect(keepsAwake(undefined, 'running')).toBe(false);
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ScanDb } from '../src/main/scanner/db';
import { comparePatch, extractMatch, patchOf, puuidHash, tierScore, wantsTimeline } from '../src/main/scanner/extract';
import { describeLimits, HostBudget, parseCountHeader, parseRateHeader } from '../src/main/scanner/ratelimit';
import { decodeTimeline, encodeTimeline, type Dict } from '../src/main/scanner/timeline';
import { keepsAwake, normalizeScannerSettings, routeOfPlatform } from '../src/shared/scanner';
import { fakeMatchJson, fakeTimelineJson, seeded } from './scanner-fake';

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

  it('timeline analize giren maçların üçte birinde istenir; seçim maç kimliğinden, her seferinde aynı', () => {
    const ids = Array.from({ length: 3000 }, (_, i) => `EUW1_${7_000_000_000 + i}`);
    const picked = ids.filter((id) => wantsTimeline(id, 10));
    expect(picked.length / ids.length).toBeGreaterThan(0.3);
    expect(picked.length / ids.length).toBeLessThan(0.367);
    expect(ids.every((id) => wantsTimeline(id, 4) === wantsTimeline(id, 10))).toBe(true); // bilinen oyuncu sayısından bağımsız
    expect(ids.some((id) => wantsTimeline(id, 3))).toBe(false); // analize girmeyen maçta hiç
    expect(ids.filter((id) => wantsTimeline(id, 10))).toEqual(picked); // tekrarlanabilir
    // Ardışık maç numaralarında kümelenmez: her 30'luk dilimde birkaç seçilen var
    for (let i = 0; i < ids.length; i += 30) expect(ids.slice(i, i + 30).filter((id) => wantsTimeline(id, 10)).length, ids[i]).toBeGreaterThan(2);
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
    expect(first).toMatchObject({ checked_at: null, games: 0 });
    db.markChecked(first.puuid, 1000, 99_999, 7);
    const second = db.duePlayer('europe', 1000)!;
    expect(second.puuid).not.toBe(first.puuid);
    db.markChecked(second.puuid, 1000, 50_000, 2);
    expect(db.duePlayer('europe', 1000)).toBeUndefined();
    // Yeniden bakış: zamanı gelenlerden en çok bekleyen önce; bulunan maçlar korunur
    expect(db.duePlayer('europe', 60_000)).toEqual({ puuid: second.puuid, platform: 'tr1', checked_at: 1000, games: 2 });
    expect(db.duePlayer('europe', 100_000)?.puuid).toBe(second.puuid);
    db.markChecked(second.puuid, 100_000, 200_000); // 404: maç sayısı verilmedi, değişmez
    expect(db.duePlayer('europe', 100_000)).toEqual({ puuid: first.puuid, platform: 'tr1', checked_at: 1000, games: 7 });
    // Yeni tur: yalnız "a" listede; yeniden bakış zamanı ve maçları listeyi yenileyince silinmez
    db.upsertPlayers([{ puuid: 'a', platform: 'tr1', route: 'europe', tier: 21, lp: 50 }], 2000, rnd);
    expect(db.prunePlayers('tr1', 2000)).toBe(1);
    expect(db.playerTier('a')).toBe(21);
    expect(db.playerTier('b')).toBeUndefined();
    expect(db.duePlayer('europe', 10_000_000)?.games).toBe(first.puuid === 'a' ? 7 : 2);
    db.saveCrawl({ platform: 'tr1', cycle_started: null, step: 0, page: 1, done_at: 2000 });
    db.resetPlayers();
    expect(db.playerCounts().size).toBe(0);
    expect(db.crawlState('tr1').done_at).toBeNull();
  });

  it('oyunculara rastgele sırayla bakar: liste yüksek kademeden başlayarak çekilse de ilk bakılanlar listeyi temsil eder', () => {
    const db = new ScanDb(':memory:');
    const rnd = seeded(11);
    // Oyuncu listesi Şampiyonluk, BÜ, Ustalık, sonra Elmas I'den Zümrüt IV'e doğru çekilir.
    const sizes: [number, number][] = [
      [30, 10],
      [29, 30],
      [28, 160],
      [27, 400],
      [26, 500],
      [25, 600],
      [24, 700],
      [23, 900],
      [22, 1100],
      [21, 1300],
      [20, 1500],
    ];
    let i = 0;
    sizes.forEach(([tier, n], k) => db.upsertPlayers(Array.from({ length: n }, () => ({ puuid: `p${i++}`, platform: 'euw1', route: 'europe' as const, tier, lp: 0 })), 1000 + k, rnd));
    const total = sizes.reduce((a, [, n]) => a + n, 0);
    const look = (n: number) =>
      Array.from({ length: n }, () => {
        const p = db.duePlayer('europe', 5000)!;
        db.markChecked(p.puuid, 5000, 99_999, 0);
        return p.puuid;
      });
    const order = look(600);
    expect(new Set(order).size).toBe(600);
    const tiers = order.map((p) => db.playerTier(p)!);
    const share = (pred: (t: number) => boolean) => tiers.filter(pred).length / tiers.length;
    const popShare = (pred: (t: number) => boolean) => sizes.filter(([t]) => pred(t)).reduce((a, [, n]) => a + n, 0) / total;
    // Ustalık+ listenin %2,8'i; eklenme sırasıyla bakılsaydı ilk 600 bakışın üçte biri olurdu
    expect(share((t) => t >= 28)).toBeLessThan(0.06);
    expect(Math.abs(share((t) => t <= 23) - popShare((t) => t <= 23))).toBeLessThan(0.08);
    expect(Math.abs(share((t) => t >= 24 && t <= 27) - popShare((t) => t >= 24 && t <= 27))).toBeLessThan(0.08);
    // Yeni yamada sıra yeniden çekilir: ilk bakılanlar öncekilerle neredeyse hiç örtüşmez
    expect(db.resetVisits('euw1')).toBe(total);
    const again = look(100);
    expect(again.filter((p) => order.slice(0, 100).includes(p)).length).toBeLessThan(10);
  });

  it('yeni yamada sunucunun oyuncularına baştan bakılır; diğer sunucular etkilenmez', () => {
    const db = new ScanDb(':memory:');
    const rnd = seeded(5);
    db.upsertPlayers(
      [
        { puuid: 'a', platform: 'tr1', route: 'europe', tier: 20, lp: 0 },
        { puuid: 'b', platform: 'tr1', route: 'europe', tier: 22, lp: 0 },
        { puuid: 'c', platform: 'euw1', route: 'europe', tier: 22, lp: 0 },
      ],
      1000,
      rnd,
    );
    for (const p of ['a', 'b', 'c']) db.markChecked(p, 2000, 90_000, 5);
    expect(db.resetVisits('tr1')).toBe(2);
    const rows = db.db.prepare('SELECT puuid, checked_at, next_at, games FROM players ORDER BY puuid').all() as Record<string, unknown>[];
    expect(rows.map((x) => ({ ...x }))).toEqual([
      { puuid: 'a', checked_at: 2000, next_at: null, games: 0 },
      { puuid: 'b', checked_at: 2000, next_at: null, games: 0 },
      { puuid: 'c', checked_at: 2000, next_at: 90_000, games: 5 },
    ]);
    expect(['a', 'b']).toContain(db.duePlayer('europe', 3000)?.puuid);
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

  it('veritabanına yazılır, sözlük kapatıp açınca da çözer; remake maçının ve seçilmeyen maçın timeline\'ı istenmez', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'raphael-tl-')), 'm.db');
    let db = new ScanDb(file);
    const dict: Dict = { id: (x) => db.dictAdd(x), str: () => undefined };
    const ex = extractMatch(fakeMatchJson({ id: 'KR_9', platform: 'KR', puuids: puuids('k'), start: 0 }), () => undefined);
    const rm = extractMatch(fakeMatchJson({ id: 'KR_10', platform: 'KR', puuids: puuids('r'), start: 0, remake: true }), () => undefined);
    const no = extractMatch(fakeMatchJson({ id: 'KR_11', platform: 'KR', puuids: puuids('n'), start: 0 }), () => undefined);
    if (!ex.ok || !rm.ok || !no.ok) throw new Error('extract');
    const row = db.insertMatch(ex.match, ex.participants, ex.bans, { wireBytes: 1, rawBytes: 1, nowSec: 0, timeline: true })!;
    db.insertMatch(rm.match, rm.participants, rm.bans, { wireBytes: 1, rawBytes: 1, nowSec: 0, timeline: true });
    const noRow = db.insertMatch(no.match, no.participants, no.bans, { wireBytes: 1, rawBytes: 1, nowSec: 0, timeline: false })!;
    expect(db.db.prepare('SELECT timeline FROM matches WHERE id = ?').get(noRow)).toEqual({ timeline: 3 });
    expect(db.nextMissingTimeline('asia', ['16.3'])).toEqual({ id: row, match_id: 'KR_9' }); // remake ve seçilmeyen listede yok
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

  it('şema 1 veritabanını yükseltir: günlük sayaçlara timeline sütunları eklenir, veri kalır, seçilen eski maçların timeline\'ı tamamlanır', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'raphael-mig-')), 'm.db');
    let db = new ScanDb(file);
    // Şema 1'in indirdiği maçlar: hepsinde timeline = 0, remake'te de. İlki timeline için seçilen, analize giren bir maç.
    const ids = Array.from({ length: 30 }, (_, i) => `KR_${100 + i}`);
    const wanted = ids.find((id) => wantsTimeline(id, 10))!;
    const notWanted = ids.find((id) => !wantsTimeline(id, 10))!;
    const known = () => 21;
    const ex = extractMatch(fakeMatchJson({ id: wanted, platform: 'KR', puuids: puuids('k'), start: 0 }), known);
    const rm = extractMatch(fakeMatchJson({ id: 'KR_10', platform: 'KR', puuids: puuids('r'), start: 0, remake: true }), known);
    const other = extractMatch(fakeMatchJson({ id: notWanted, platform: 'KR', puuids: puuids('o'), start: 0 }), known);
    if (!ex.ok || !rm.ok || !other.ok) throw new Error('extract');
    const row = db.insertMatch(ex.match, ex.participants, ex.bans, { wireBytes: 1, rawBytes: 1, nowSec: 0 })!;
    db.insertMatch(rm.match, rm.participants, rm.bans, { wireBytes: 1, rawBytes: 1, nowSec: 0 });
    db.insertMatch(other.match, other.participants, other.bans, { wireBytes: 1, rawBytes: 1, nowSec: 0 });
    db.db.exec('UPDATE matches SET timeline = 0');
    // Şema 1'in günlük tablosu
    db.db.exec(`DROP TABLE daily; CREATE TABLE daily (day TEXT NOT NULL, route TEXT NOT NULL, matches INTEGER NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0,
      wire_bytes INTEGER NOT NULL DEFAULT 0, match_wire_bytes INTEGER NOT NULL DEFAULT 0, match_raw_bytes INTEGER NOT NULL DEFAULT 0,
      limited INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, route)) WITHOUT ROWID;
      INSERT INTO daily(day, route, matches, requests) VALUES ('2026-11-27', 'europe', 7, 9);`);
    db.setMeta('schema', '1');
    db.close();
    db = new ScanDb(file);
    expect(db.getMeta('schema')).toBe('3');
    expect(db.daily('2026-11-27')).toEqual([expect.objectContaining({ route: 'europe', matches: 7, requests: 9, timelines: 0 })]);
    db.addDaily('2026-11-27', 'europe', { timelines: 2, timeline_stored_bytes: 100 });
    expect(db.daily('2026-11-27')[0]).toMatchObject({ matches: 7, timelines: 2, timeline_stored_bytes: 100 });
    // Seçilen maçın timeline'ı istenir; remake'inki ve seçilmeyeninki istenmez
    const states = db.db.prepare('SELECT match_id, timeline FROM matches ORDER BY id').all() as { match_id: string; timeline: number }[];
    expect(states.map((x) => ({ ...x }))).toEqual([
      { match_id: wanted, timeline: 0 },
      { match_id: 'KR_10', timeline: 2 },
      { match_id: notWanted, timeline: 3 },
    ]);
    expect(db.nextMissingTimeline('asia', ['16.3'])).toEqual({ id: row, match_id: wanted });
    db.saveTimeline(row, null);
    expect(db.nextMissingTimeline('asia', ['16.3'])).toBeUndefined();
    db.close();
  });

  it('şema 2 veritabanını yükseltir: oyuncular rastgele sıraya girer, bu yamadaki maçları ve örneğin kademesi korunur', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'raphael-mig3-')), 'm.db');
    let db = new ScanDb(file);
    // Şema 2'nin oyuncu ve örnek tabloları (sıra: next_at, eklenme anına bağlı; örnekte kademe yok)
    db.db.exec(`
      DROP TABLE players;
      CREATE TABLE players (puuid TEXT PRIMARY KEY, platform TEXT NOT NULL, route TEXT NOT NULL, tier INTEGER NOT NULL, lp INTEGER NOT NULL,
        seen_at INTEGER NOT NULL, checked_at INTEGER, next_at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE INDEX players_next ON players(route, next_at);
      INSERT INTO players VALUES ('a', 'kr', 'asia', 30, 900, 500, 1500, 90000), ('b', 'kr', 'asia', 20, 10, 500, NULL, 0),
        ('c', 'kr', 'asia', 24, 50, 500, 1200, 80000), ('d', 'euw1', 'europe', 22, 0, 500, NULL, 0);
      DROP TABLE patch_sample;
      CREATE TABLE patch_sample (patch TEXT NOT NULL, puuid TEXT NOT NULL, platform TEXT NOT NULL, games INTEGER NOT NULL,
        since INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (patch, puuid)) WITHOUT ROWID;
      INSERT INTO patch_sample VALUES ('16.23', 'a', 'kr', 9, 1000, 1500), ('16.22', 'c', 'kr', 4, 100, 1200);
      INSERT INTO patch_bounds(platform, patch, first_num, first_at, last_num, last_at, old_num, old_at) VALUES ('kr', '16.23', 10, 1000, 20, 1400, 9, 990);
    `);
    db.setMeta('schema', '2');
    db.close();
    db = new ScanDb(file);
    expect(db.getMeta('schema')).toBe('3');
    const players = db.db.prepare('SELECT puuid, tier, checked_at, next_at, games, rnd FROM players ORDER BY puuid').all() as Record<string, number | string | null>[];
    expect(players.map(({ rnd: _, ...x }) => x)).toEqual([
      { puuid: 'a', tier: 30, checked_at: 1500, next_at: null, games: 9 }, // bu yamada örnekteydi: maçları sayıldı
      { puuid: 'b', tier: 20, checked_at: null, next_at: null, games: 0 },
      { puuid: 'c', tier: 24, checked_at: 1200, next_at: null, games: 0 }, // örneği eski yamadan
      { puuid: 'd', tier: 22, checked_at: null, next_at: null, games: 0 },
    ]);
    for (const p of players) expect(Number(p.rnd)).toBeGreaterThanOrEqual(0);
    expect(new Set(players.map((p) => p.rnd)).size).toBe(4);
    const sample = db.db.prepare('SELECT patch, puuid, tier FROM patch_sample ORDER BY patch').all() as Record<string, unknown>[];
    expect(sample.map((x) => ({ ...x }))).toEqual([
      { patch: '16.22', puuid: 'c', tier: 24 },
      { patch: '16.23', puuid: 'a', tier: 30 },
    ]);
    // Eski dizin gitti; yeni dizinler kullanılıyor
    const indexes = (db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'players'").all() as { name: string }[]).map((x) => x.name).sort();
    expect(indexes).toEqual(['players_due', 'players_fresh']);
    const plan = (sql: string, ...args: (string | number)[]) => (db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((x) => x.detail).join(' | ');
    expect(plan('SELECT puuid FROM players WHERE route = ? AND next_at <= ? ORDER BY next_at LIMIT 1', 'asia', 0)).toContain('players_due');
    expect(plan('SELECT puuid FROM players WHERE route = ? AND next_at IS NULL ORDER BY rnd LIMIT 1', 'asia')).toContain('players_fresh');
    // Herkese yeni sırayla bakılır; bu yamada bakılmış oyuncunun yalnız son bakıştan sonraki maçları çekilir
    expect(['a', 'b', 'c']).toContain(db.duePlayer('asia', 2000)?.puuid);
    db.close();
  });
});

describe('tarayıcı ayarları', () => {
  it('bozuk ayarları düzeltir', () => {
    expect(normalizeScannerSettings(undefined)).toEqual({ enabled: true, routes: ['europe', 'asia', 'americas', 'sea'], pauseAllInGame: false, diskLimitGb: 40, keepAwake: true });
    expect(normalizeScannerSettings({ enabled: false, routes: ['asia', 'xx' as never, 'europe'], diskLimitGb: 0.2 })).toEqual({
      enabled: false,
      routes: ['europe', 'asia'],
      pauseAllInGame: false,
      diskLimitGb: 1,
      keepAwake: true,
    });
    expect(normalizeScannerSettings({ diskLimitGb: 'çok' as never }).diskLimitGb).toBe(40);
    expect(normalizeScannerSettings({ keepAwake: false }).keepAwake).toBe(false);
    expect(normalizeScannerSettings({ pauseAllInGame: true }).pauseAllInGame).toBe(true);
    // Eski ayar ("maç sırasında dur", varsayılanı açıktı) okunmaz: diğer bölgeler maçta da taranır
    const old = normalizeScannerSettings({ pauseInGame: true } as never);
    expect(old.pauseAllInGame).toBe(false);
    expect(old).not.toHaveProperty('pauseInGame');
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

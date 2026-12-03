import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { RouteId } from '../../shared/scanner';
import { comparePatch, DIAMOND_IV, ELO_MIN_KNOWN, MASTER, wantsTimeline, type BanRow, type MatchRow, type ParticipantRow } from './extract';

// Dünya maçları veritabanı (%APPDATA%\raphael\world\matches.db).
// Electron'un içindeki Node'un kendi SQLite'ı kullanılır (node:sqlite); ek bir yerel paket gerekmez.
// Şema Aşama 2 (istatistik motoru), Aşama 5 (build) ve Aşama 6 (CS/XP) düşünülerek kuruldu.
// Şema 2: zaman çizelgeleri (timelines, dict), yama sınırları (patch_bounds) ve oynanan maç tahmini için örneklem.
// Şema 3 (3 Aralık 2026): oyunculara rastgele sırayla ve yeniden bakılır (players.rnd, games), örneklemde kademe,
// timeline'ı istenmeyen maçlar (timeline = 3).

export const SCHEMA_VERSION = 3;
const PARTICIPANT_COLUMNS = 52;

export { ELO_MIN_KNOWN };

/** Özetlerde maçın kademesi: 0 az bilinen (en az 4 Zümrüt+ değil), 1 Zümrüt, 2 Elmas, 3 Ustalık+ */
const ELO_BUCKET_SQL = `CASE WHEN m.elo_known < ${ELO_MIN_KNOWN} THEN 0 WHEN m.elo_avg >= ${MASTER} THEN 3 WHEN m.elo_avg >= ${DIAMOND_IV} THEN 2 ELSE 1 END`;

/** SQLite'ın random()'ından 0 .. 2^31-1 (abs() en küçük sayıda taşar; maskeleme taşmaz). */
const RANDOM_KEY_SQL = 'random() & 2147483647';

const PLAYERS_COLUMNS = `
  puuid TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  route TEXT NOT NULL,
  tier INTEGER NOT NULL,
  lp INTEGER NOT NULL,
  seen_at INTEGER NOT NULL,   -- listede son görüldüğü an (sn)
  checked_at INTEGER,         -- maç listesinin son çekildiği an (sn)
  next_at INTEGER,            -- yeniden bakış zamanı (sn); NULL: güncel yamada henüz hiç bakılmadı
  rnd INTEGER NOT NULL,       -- ilk bakış sırası: rastgele, her yeni yamada yeniden çekilir
  games INTEGER NOT NULL DEFAULT 0  -- güncel yamada bu oyuncunun bulunan maçları (oyun hızı tahmini)
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;

-- Zümrüt+ oyuncu listesi (league-v4). puuid'ler anahtarın projesine göre şifreli; proje değişirse liste sıfırlanır.
-- Dizinleri aşağıda, INDEXES'te (eski şemadan yükseltmeden sonra kurulur).
CREATE TABLE IF NOT EXISTS players (${PLAYERS_COLUMNS}) WITHOUT ROWID;

-- Sunucu başına oyuncu listesi taramasının nerede kaldığı.
CREATE TABLE IF NOT EXISTS league_crawl (
  platform TEXT PRIMARY KEY,
  cycle_started INTEGER,
  step INTEGER NOT NULL DEFAULT 0,
  page INTEGER NOT NULL DEFAULT 1,
  done_at INTEGER
) WITHOUT ROWID;

-- İndirilecek maçlar.
CREATE TABLE IF NOT EXISTS queue (
  seq INTEGER PRIMARY KEY,
  match_id TEXT NOT NULL UNIQUE,
  route TEXT NOT NULL,
  found_at INTEGER NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS queue_route ON queue(route, seq);

-- İndirilip saklanmayan maçlar (başka kuyruk, bulunamadı...): bir daha indirilmesin diye.
CREATE TABLE IF NOT EXISTS skipped (match_id TEXT PRIMARY KEY, reason TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS matches (
  id INTEGER PRIMARY KEY,
  match_id TEXT NOT NULL UNIQUE,
  platform TEXT NOT NULL,
  route TEXT NOT NULL,
  patch TEXT NOT NULL,
  version TEXT NOT NULL,
  started_at INTEGER,
  duration INTEGER NOT NULL,
  winner INTEGER NOT NULL,
  remake INTEGER NOT NULL,
  elo_known INTEGER NOT NULL,
  elo_avg REAL,
  wire_bytes INTEGER,
  raw_bytes INTEGER,
  scanned_at INTEGER NOT NULL,
  -- zaman çizelgesi: 0 indirilecek, 1 saklandı, 2 yok (remake, Riot'ta yok ya da bozuk),
  -- 3 istenmedi (timeline yalnız analize giren maçların üçte birinde iner; extract.ts wantsTimeline)
  timeline INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS matches_patch ON matches(patch, route);
CREATE INDEX IF NOT EXISTS matches_no_timeline ON matches(route, patch) WHERE timeline = 0;
-- Bu yamanın sunucu başına sayıları ve tahmin için (tabloya inmeden, yalnız dizinden okunur).
CREATE INDEX IF NOT EXISTS matches_patch_platform ON matches(patch, platform, timeline, scanned_at, elo_known);

-- Zaman çizelgeleri, sıkıştırılmış (timeline.ts). match = matches.id
CREATE TABLE IF NOT EXISTS timelines (match INTEGER PRIMARY KEY, data BLOB NOT NULL);
-- Zaman çizelgelerindeki anahtar ve yazı değerlerinin kısa kimlikleri.
CREATE TABLE IF NOT EXISTS dict (id INTEGER PRIMARY KEY, s TEXT NOT NULL UNIQUE);

-- Sunucu başına güncel yamanın sınırı. Maç numaraları sunucuda zamanla artar: old_num ve altı eski yamadandır.
CREATE TABLE IF NOT EXISTS patch_bounds (
  platform TEXT PRIMARY KEY,
  patch TEXT NOT NULL,          -- bu sunucuda görülen en yeni yama
  first_num INTEGER NOT NULL,   -- bu yamadan görülen en küçük maç numarası
  first_at INTEGER,             -- o maçın başladığı an (sn)
  last_num INTEGER NOT NULL,    -- bu yamadan görülen en büyük maç numarası
  last_at INTEGER,
  old_num INTEGER,              -- eski yamadan görülen en büyük maç numarası
  old_at INTEGER
) WITHOUT ROWID;

-- Oynanan maç tahmini için örneklem: oyuncunun yama başından beri oynadığı maç sayısı (ilk bakışta, eksiksiz).
CREATE TABLE IF NOT EXISTS patch_sample (
  patch TEXT NOT NULL,
  puuid TEXT NOT NULL,
  platform TEXT NOT NULL,
  games INTEGER NOT NULL,
  since INTEGER NOT NULL,  -- sayımın başladığı an (sn)
  at INTEGER NOT NULL,     -- sayımın yapıldığı an (sn)
  tier INTEGER,            -- o anki kademesi (şema 3; tahmin kademe kademe yapılır)
  PRIMARY KEY (patch, puuid)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS participants (
  match INTEGER NOT NULL,
  slot INTEGER NOT NULL,
  team INTEGER NOT NULL,
  puuid_hash INTEGER,
  tier INTEGER,
  champion INTEGER NOT NULL,
  transform INTEGER NOT NULL,
  position INTEGER NOT NULL,
  win INTEGER NOT NULL,
  kills INTEGER, deaths INTEGER, assists INTEGER,
  level INTEGER, gold INTEGER, minions INTEGER, jungle_minions INTEGER, vision INTEGER,
  dmg_total INTEGER, dmg_physical INTEGER, dmg_magic INTEGER, dmg_true INTEGER,
  dmg_taken INTEGER, dmg_mitigated INTEGER,
  heal INTEGER, heal_allies INTEGER, shield_allies INTEGER, cc_time INTEGER,
  item0 INTEGER, item1 INTEGER, item2 INTEGER, item3 INTEGER, item4 INTEGER, item5 INTEGER, item6 INTEGER,
  spell1 INTEGER, spell2 INTEGER,
  rune_primary INTEGER, rune_sub INTEGER,
  perk0 INTEGER, perk1 INTEGER, perk2 INTEGER, perk3 INTEGER, perk4 INTEGER, perk5 INTEGER,
  shard0 INTEGER, shard1 INTEGER, shard2 INTEGER,
  lane_cs10 REAL, jungle_cs10 REAL, max_cs_adv REAL, lane_adv INTEGER, early_lane_adv INTEGER,
  PRIMARY KEY (match, slot)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS bans (
  match INTEGER NOT NULL,
  team INTEGER NOT NULL,
  turn INTEGER NOT NULL,
  champion INTEGER NOT NULL,
  PRIMARY KEY (match, team, turn)
) WITHOUT ROWID;

-- Günlük sayaçlar (yerel saatle gün).
CREATE TABLE IF NOT EXISTS daily (
  day TEXT NOT NULL,
  route TEXT NOT NULL,
  matches INTEGER NOT NULL DEFAULT 0,
  requests INTEGER NOT NULL DEFAULT 0,
  wire_bytes INTEGER NOT NULL DEFAULT 0,
  match_wire_bytes INTEGER NOT NULL DEFAULT 0,
  match_raw_bytes INTEGER NOT NULL DEFAULT 0,
  limited INTEGER NOT NULL DEFAULT 0,
  timelines INTEGER NOT NULL DEFAULT 0,
  timeline_wire_bytes INTEGER NOT NULL DEFAULT 0,
  timeline_raw_bytes INTEGER NOT NULL DEFAULT 0,
  timeline_stored_bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, route)
) WITHOUT ROWID;

-- Disk sınırı yüzünden ham satırları silinen yamaların özeti.
CREATE TABLE IF NOT EXISTS summary_champions (
  patch TEXT NOT NULL, route TEXT NOT NULL, champion INTEGER NOT NULL, position INTEGER NOT NULL, elo INTEGER NOT NULL,
  games INTEGER NOT NULL, wins INTEGER NOT NULL, duration INTEGER NOT NULL,
  dmg_physical INTEGER NOT NULL, dmg_magic INTEGER NOT NULL, dmg_true INTEGER NOT NULL,
  PRIMARY KEY (patch, route, champion, position, elo)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS summary_lanes (
  patch TEXT NOT NULL, route TEXT NOT NULL, champion INTEGER NOT NULL, position INTEGER NOT NULL, opponent INTEGER NOT NULL, elo INTEGER NOT NULL,
  games INTEGER NOT NULL, wins INTEGER NOT NULL,
  PRIMARY KEY (patch, route, champion, position, opponent, elo)
) WITHOUT ROWID;
`;

/** Eski şemadan yükseltmeden sonra kurulan dizinler (yeni sütunları kullanıyorlar). */
const INDEXES = `
-- Yeniden bakış zamanı gelmiş oyuncular (en çok bekleyen önce).
CREATE INDEX IF NOT EXISTS players_due ON players(route, next_at) WHERE next_at IS NOT NULL;
-- Güncel yamada henüz bakılmamış oyuncular, rastgele sırayla.
CREATE INDEX IF NOT EXISTS players_fresh ON players(route, rnd) WHERE next_at IS NULL;
`;

export interface DailyRow {
  route: string;
  matches: number;
  requests: number;
  wire_bytes: number;
  match_wire_bytes: number;
  match_raw_bytes: number;
  limited: number;
  timelines: number;
  timeline_wire_bytes: number;
  timeline_raw_bytes: number;
  timeline_stored_bytes: number;
}

const DAILY_COLUMNS = [
  'matches',
  'requests',
  'wire_bytes',
  'match_wire_bytes',
  'match_raw_bytes',
  'limited',
  'timelines',
  'timeline_wire_bytes',
  'timeline_raw_bytes',
  'timeline_stored_bytes',
] as const;

export interface PatchBound {
  platform: string;
  patch: string;
  first_num: number;
  first_at: number | null;
  last_num: number;
  last_at: number | null;
  old_num: number | null;
  old_at: number | null;
}

export interface SampleStats {
  platform: string;
  tier: number | null; // örneğe girdiği andaki kademesi (şema 3'ten önceki örneklerde listeden düşmüşse yok)
  players: number;
  games: number;
  exposure: number; // oyuncu x saniye
}

export interface CrawlState {
  platform: string;
  cycle_started: number | null;
  step: number;
  page: number;
  done_at: number | null;
}

export interface DuePlayer {
  puuid: string;
  platform: string;
  checked_at: number | null;
  games: number; // güncel yamada şimdiye kadar bulunan maçları
}

export class ScanDb {
  readonly db: DatabaseSync;
  private st = new Map<string, StatementSync>();

  /** file: ':memory:' testlerde */
  constructor(readonly file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    const fresh = !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get();
    // Silinen satırların yeri diske geri verilebilsin diye; yalnız tablolar oluşmadan önce ayarlanabilir.
    if (fresh) this.db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    const v = fresh ? undefined : (this.db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string } | undefined)?.value;
    if (v && Number(v) > SCHEMA_VERSION) throw new Error(`Veritabanı daha yeni bir Raphael sürümünden (şema ${v})`);
    this.db.exec(SCHEMA);
    if (v && Number(v) < 2) this.migrateTo2();
    if (v && Number(v) < 3) this.migrateTo3();
    this.db.exec(INDEXES);
    this.setMeta('schema', String(SCHEMA_VERSION));
  }

  /**
   * Şema 1 -> 2: günlük sayaçlara zaman çizelgesi sütunları (yeni tablolar SCHEMA'da oluşur).
   * Şema 1'in indirdiği maçların timeline'ı sonradan tamamlanır; remake'lerinki hiç istenmez.
   */
  private migrateTo2() {
    const cols = new Set((this.db.prepare('PRAGMA table_info(daily)').all() as { name: string }[]).map((c) => c.name));
    this.tx(() => {
      for (const c of DAILY_COLUMNS) if (!cols.has(c)) this.db.exec(`ALTER TABLE daily ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`);
      this.db.exec('UPDATE matches SET timeline = 2 WHERE remake = 1 AND timeline = 0');
    });
  }

  /**
   * Şema 2 -> 3 (3 Aralık 2026):
   * - players: ilk bakış sırası rastgele (rnd); next_at yalnız yeniden bakış zamanı (NULL: güncel yamada bakılmadı);
   *   games güncel yamada bulunan maçlar. Eski sıra listeye eklenme anına bağlıydı ve yüksek kademelere kaymıştı:
   *   herkes yeniden, rastgele sıraya girer. Bu yamada bakılmış oyuncuların checked_at'i kalır; sıraları gelince
   *   yalnız son bakıştan sonraki maçları çekilir, örneğe ikinci kez girmezler.
   * - patch_sample: oyuncunun kademesi (oynanan maç tahmini kademe kademe yapılır).
   * - Timeline politikası: timeline'ı bekleyen maçlardan seçilmeyenler 3 (istenmedi) olur.
   */
  private migrateTo3() {
    const sampleCols = new Set((this.db.prepare('PRAGMA table_info(patch_sample)').all() as { name: string }[]).map((c) => c.name));
    this.tx(() => {
      this.db.exec(`
        CREATE TABLE players_v3 (${PLAYERS_COLUMNS}) WITHOUT ROWID;
        INSERT INTO players_v3(puuid, platform, route, tier, lp, seen_at, checked_at, next_at, rnd, games)
          SELECT puuid, platform, route, tier, lp, seen_at, checked_at, NULL, ${RANDOM_KEY_SQL}, 0 FROM players;
        DROP TABLE players;
        ALTER TABLE players_v3 RENAME TO players;
      `);
      if (!sampleCols.has('tier')) this.db.exec('ALTER TABLE patch_sample ADD COLUMN tier INTEGER');
      this.db.exec('UPDATE patch_sample SET tier = (SELECT p.tier FROM players p WHERE p.puuid = patch_sample.puuid) WHERE tier IS NULL');
      // Bu yamada örneğe girmiş oyuncuların maçları (eski sürüm kimseye ikinci kez bakmıyordu; örnekteki sayı hepsi).
      const sampled = this.db
        .prepare('SELECT s.puuid, s.games FROM patch_sample s JOIN patch_bounds b ON b.platform = s.platform AND b.patch = s.patch')
        .all() as { puuid: string; games: number }[];
      const setGames = this.db.prepare('UPDATE players SET games = ? WHERE puuid = ?');
      for (const s of sampled) setGames.run(Number(s.games), s.puuid);
      const pending = this.db.prepare('SELECT id, match_id, elo_known FROM matches WHERE timeline = 0').all() as { id: number; match_id: string; elo_known: number }[];
      const notWanted = this.db.prepare('UPDATE matches SET timeline = 3 WHERE id = ?');
      for (const m of pending) if (!wantsTimeline(m.match_id, Number(m.elo_known))) notWanted.run(m.id);
    });
  }

  private q(sql: string): StatementSync {
    let s = this.st.get(sql);
    if (!s) this.st.set(sql, (s = this.db.prepare(sql)));
    return s;
  }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  close() {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // önemsiz
    }
    this.db.close();
  }

  getMeta(key: string): string | undefined {
    return (this.q('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  }

  setMeta(key: string, value: string) {
    this.q('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  // ---- Oyuncu listesi ----

  upsertPlayers(rows: { puuid: string; platform: string; route: RouteId; tier: number; lp: number }[], nowSec: number, random: () => number) {
    const ins = this.q(`INSERT INTO players(puuid, platform, route, tier, lp, seen_at, checked_at, next_at, rnd, games) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, 0)
      ON CONFLICT(puuid) DO UPDATE SET platform = excluded.platform, route = excluded.route, tier = excluded.tier, lp = excluded.lp, seen_at = excluded.seen_at`);
    this.tx(() => {
      // İlk bakış sırası rastgele bir sayı: listeye eklenme sırasından (önce yüksek kademeler) bağımsız.
      // Eski sürümde sıra eklenme anına bağlıydı; listenin küçük bir kısmına bakıldığı için örnek yüksek kademelere kaymıştı.
      for (const r of rows) ins.run(r.puuid, r.platform, r.route, r.tier, r.lp, nowSec, Math.floor(random() * 2 ** 31));
    });
  }

  playerTier(puuid: string): number | undefined {
    return (this.q('SELECT tier FROM players WHERE puuid = ?').get(puuid) as { tier: number } | undefined)?.tier;
  }

  /**
   * Sıradaki oyuncu: önce yeniden bakış zamanı gelmiş olanlar (en çok bekleyen önce), yoksa güncel yamada henüz
   * bakılmamışlardan rastgele sıradaki. Böylece bakılan oyuncuların yama boyunca bütün maçları toplanır; yeni
   * oyunculara kota artınca bakılır.
   */
  duePlayer(route: RouteId, nowSec: number): DuePlayer | undefined {
    const row = (this.q('SELECT puuid, platform, checked_at, games FROM players WHERE route = ? AND next_at <= ? ORDER BY next_at LIMIT 1').get(route, nowSec) ??
      this.q('SELECT puuid, platform, checked_at, games FROM players WHERE route = ? AND next_at IS NULL ORDER BY rnd LIMIT 1').get(route)) as DuePlayer | undefined;
    return row && { ...row, games: Number(row.games) };
  }

  /** Maç listesi çekildi: bir sonraki bakış zamanı ve (verildiyse) güncel yamada bulunan maç sayısı. */
  markChecked(puuid: string, nowSec: number, nextSec: number, games?: number) {
    this.q('UPDATE players SET checked_at = ?, next_at = ?, games = COALESCE(?, games) WHERE puuid = ?').run(nowSec, nextSec, games ?? null, puuid);
  }

  /**
   * Bu sunucuya yeni yama geldi: herkese yeni yamada ilk kez bakılacak, yeniden çekilen rastgele bir sırayla
   * (her yamanın örneği öncekinden bağımsız olsun).
   */
  resetVisits(platform: string): number {
    return Number(this.q(`UPDATE players SET next_at = NULL, games = 0, rnd = ${RANDOM_KEY_SQL} WHERE platform = ?`).run(platform).changes);
  }

  /** Maç listesi en erken bu zamanda tekrar denenir (geçici hata). */
  postponePlayer(puuid: string, nextSec: number) {
    this.q('UPDATE players SET next_at = ? WHERE puuid = ?').run(nextSec, puuid);
  }

  deletePlayer(puuid: string) {
    this.q('DELETE FROM players WHERE puuid = ?').run(puuid);
  }

  /** Bu turda listede görünmeyen (Zümrüt altına düşmüş ya da derecesiz kalmış) oyuncuları siler. */
  prunePlayers(platform: string, olderThanSec: number): number {
    return Number(this.q('DELETE FROM players WHERE platform = ? AND seen_at < ?').run(platform, olderThanSec).changes);
  }

  /** puuid'ler başka bir projenin şifrelemesiyle: oyuncu listesi baştan çekilmeli. */
  resetPlayers() {
    this.tx(() => {
      this.db.exec('DELETE FROM players; DELETE FROM league_crawl;');
    });
  }

  playerCounts(): Map<string, number> {
    const rows = this.q('SELECT route, COUNT(*) AS n FROM players GROUP BY route').all() as { route: string; n: number }[];
    return new Map(rows.map((r) => [r.route, Number(r.n)]));
  }

  /** Sunucu ve kademe başına listedeki oyuncu sayısı. */
  playerCountsByTier(): { platform: string; tier: number; n: number }[] {
    const rows = this.q('SELECT platform, tier, COUNT(*) AS n FROM players GROUP BY platform, tier').all() as { platform: string; tier: number; n: number }[];
    return rows.map((r) => ({ platform: r.platform, tier: Number(r.tier), n: Number(r.n) }));
  }

  crawlState(platform: string): CrawlState {
    const row = this.q('SELECT platform, cycle_started, step, page, done_at FROM league_crawl WHERE platform = ?').get(platform) as CrawlState | undefined;
    return row ?? { platform, cycle_started: null, step: 0, page: 1, done_at: null };
  }

  saveCrawl(s: CrawlState) {
    this.q(`INSERT INTO league_crawl(platform, cycle_started, step, page, done_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(platform) DO UPDATE SET cycle_started = excluded.cycle_started, step = excluded.step, page = excluded.page, done_at = excluded.done_at`).run(
      s.platform,
      s.cycle_started,
      s.step,
      s.page,
      s.done_at,
    );
  }

  crawledPlatforms(): Set<string> {
    const rows = this.q('SELECT platform FROM league_crawl WHERE done_at IS NOT NULL').all() as { platform: string }[];
    return new Set(rows.map((r) => r.platform));
  }

  // ---- İndirme kuyruğu ----

  /** Daha önce görülmemiş maçları kuyruğa ekler; kaç tane eklendiğini döner. */
  enqueue(ids: string[], route: RouteId, nowSec: number): number {
    const ins = this.q(`INSERT OR IGNORE INTO queue(match_id, route, found_at)
      SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM matches WHERE match_id = ?) AND NOT EXISTS (SELECT 1 FROM skipped WHERE match_id = ?)`);
    let added = 0;
    this.tx(() => {
      for (const id of ids) added += Number(ins.run(id, route, nowSec, id, id).changes);
    });
    return added;
  }

  nextQueued(route: RouteId): { match_id: string; tries: number } | undefined {
    return this.q('SELECT match_id, tries FROM queue WHERE route = ? ORDER BY seq LIMIT 1').get(route) as { match_id: string; tries: number } | undefined;
  }

  /** Geçici hata: sıranın sonuna at; 3. denemeden sonra vazgeç. */
  requeue(matchId: string, nowSec: number): boolean {
    const row = this.q('SELECT tries FROM queue WHERE match_id = ?').get(matchId) as { tries: number } | undefined;
    if (!row) return false;
    if (row.tries + 1 >= 3) {
      this.skip(matchId, 'hata', nowSec);
      return false;
    }
    this.q('UPDATE queue SET tries = tries + 1, seq = (SELECT MAX(seq) + 1 FROM queue) WHERE match_id = ?').run(matchId);
    return true;
  }

  queueCounts(): Map<string, number> {
    const rows = this.q('SELECT route, COUNT(*) AS n FROM queue GROUP BY route').all() as { route: string; n: number }[];
    return new Map(rows.map((r) => [r.route, Number(r.n)]));
  }

  queueSize(route: RouteId): number {
    return Number((this.q('SELECT COUNT(*) AS n FROM queue WHERE route = ?').get(route) as { n: number }).n);
  }

  skip(matchId: string, reason: string, nowSec: number) {
    this.tx(() => {
      this.q('INSERT OR REPLACE INTO skipped(match_id, reason, at) VALUES (?, ?, ?)').run(matchId, reason, nowSec);
      this.q('DELETE FROM queue WHERE match_id = ?').run(matchId);
    });
  }

  /** Çok eski atlanan kayıtlar artık listelerde çıkmaz (en fazla birkaç günlük maç listesi çekiliyor). */
  cleanSkipped(olderThanSec: number) {
    this.q('DELETE FROM skipped WHERE at < ?').run(olderThanSec);
  }

  hasMatch(matchId: string): boolean {
    return !!this.q('SELECT 1 FROM matches WHERE match_id = ?').get(matchId);
  }

  // ---- Maçlar ----

  /**
   * Maçı yazar; yeni satırın kimliğini döner (zaten varsa undefined). Remake maçlarının zaman çizelgesi istenmez;
   * meta.timeline false ise de istenmez (tarayıcı timeline'ı maçların yalnız bir kısmında indirir).
   */
  insertMatch(m: MatchRow, parts: ParticipantRow[], bans: BanRow[], meta: { wireBytes: number; rawBytes: number; nowSec: number; timeline?: boolean }): number | undefined {
    return this.tx(() => {
      const r = this.q(`INSERT OR IGNORE INTO matches(match_id, platform, route, patch, version, started_at, duration, winner, remake, elo_known, elo_avg, wire_bytes, raw_bytes, scanned_at, timeline)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        m.matchId,
        m.platform,
        m.route,
        m.patch,
        m.version,
        m.startedAt,
        m.duration,
        m.winner,
        m.remake,
        m.eloKnown,
        m.eloAvg,
        meta.wireBytes,
        meta.rawBytes,
        meta.nowSec,
        m.remake ? 2 : meta.timeline === false ? 3 : 0,
      );
      this.q('DELETE FROM queue WHERE match_id = ?').run(m.matchId);
      if (!Number(r.changes)) return undefined;
      const id = Number(r.lastInsertRowid);
      const ins = this.q(`INSERT INTO participants VALUES (${Array(PARTICIPANT_COLUMNS).fill('?').join(', ')})`);
      for (const p of parts) {
        ins.run(
          id, p.slot, p.team, p.puuidHash, p.tier, p.champion, p.transform, p.position, p.win,
          p.kills, p.deaths, p.assists, p.level, p.gold, p.minions, p.jungleMinions, p.vision,
          p.dmgTotal, p.dmgPhysical, p.dmgMagic, p.dmgTrue, p.dmgTaken, p.dmgMitigated,
          p.heal, p.healAllies, p.shieldAllies, p.ccTime,
          ...p.items, p.spell1, p.spell2, p.runePrimary, p.runeSub, ...p.perks, ...p.shards,
          p.laneCs10, p.jungleCs10, p.maxCsAdvantage, p.laneAdvantage, p.earlyLaneAdvantage,
        );
      }
      const ban = this.q('INSERT OR IGNORE INTO bans(match, team, turn, champion) VALUES (?, ?, ?, ?)');
      for (const b of bans) ban.run(id, b.team, b.turn, b.champion);
      return id;
    });
  }

  // ---- Zaman çizelgeleri ----

  /** Zaman çizelgesi eksik, verilen yamalardan bir maç (remake'lerinki hiç istenmez). */
  nextMissingTimeline(route: RouteId, patches: string[]): { id: number; match_id: string } | undefined {
    const r = this.q('SELECT id, match_id FROM matches WHERE route = ? AND patch IN (SELECT value FROM json_each(?)) AND timeline = 0 ORDER BY id LIMIT 1').get(
      route,
      JSON.stringify(patches),
    ) as
      | { id: number; match_id: string }
      | undefined;
    return r && { id: Number(r.id), match_id: r.match_id };
  }

  /** data yoksa: Riot'ta yok ya da bozuk; bir daha denenmez. */
  saveTimeline(matchRow: number, data: Buffer | null) {
    this.tx(() => {
      if (data) this.q('INSERT OR REPLACE INTO timelines(match, data) VALUES (?, ?)').run(matchRow, data);
      this.q('UPDATE matches SET timeline = ? WHERE id = ?').run(data ? 1 : 2, matchRow);
    });
  }

  timeline(matchId: string): Buffer | undefined {
    const r = this.q('SELECT t.data FROM timelines t JOIN matches m ON m.id = t.match WHERE m.match_id = ?').get(matchId) as { data: Uint8Array } | undefined;
    return r ? Buffer.from(r.data) : undefined;
  }

  dictEntries(): { id: number; s: string }[] {
    return (this.q('SELECT id, s FROM dict').all() as { id: number; s: string }[]).map((r) => ({ id: Number(r.id), s: r.s }));
  }

  dictAdd(s: string): number {
    this.q('INSERT OR IGNORE INTO dict(s) VALUES (?)').run(s);
    return Number((this.q('SELECT id FROM dict WHERE s = ?').get(s) as { id: number }).id);
  }

  // ---- Yama sınırları ve oynanan maç tahmini ----

  patchBounds(): PatchBound[] {
    return (this.q('SELECT * FROM patch_bounds').all() as unknown as PatchBound[]).map((b) => ({
      ...b,
      first_num: Number(b.first_num),
      last_num: Number(b.last_num),
      old_num: b.old_num === null ? null : Number(b.old_num),
    }));
  }

  savePatchBound(b: PatchBound) {
    this.q(`INSERT INTO patch_bounds(platform, patch, first_num, first_at, last_num, last_at, old_num, old_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(platform) DO UPDATE SET patch = excluded.patch, first_num = excluded.first_num, first_at = excluded.first_at,
        last_num = excluded.last_num, last_at = excluded.last_at, old_num = excluded.old_num, old_at = excluded.old_at`).run(
      b.platform,
      b.patch,
      b.first_num,
      b.first_at,
      b.last_num,
      b.last_at,
      b.old_num,
      b.old_at,
    );
  }

  /** Örneğe ekler (oyuncunun yama başından beri eksiksiz sayılan maçları); kademesi listeden okunur. */
  addSample(patch: string, puuid: string, platform: string, games: number, since: number, at: number) {
    this.q('INSERT OR IGNORE INTO patch_sample(patch, puuid, platform, games, since, at, tier) VALUES (?, ?, ?, ?, ?, ?, (SELECT tier FROM players WHERE puuid = ?))').run(
      patch,
      puuid,
      platform,
      games,
      since,
      at,
      puuid,
    );
  }

  /** Örnek, sunucu ve kademe başına: oyuncu sayısı, maçları ve toplam süreleri. */
  sampleStats(patch: string): SampleStats[] {
    const rows = this.q(
      'SELECT platform, tier, COUNT(*) AS players, SUM(games) AS games, SUM(at - since) AS exposure FROM patch_sample WHERE patch = ? GROUP BY platform, tier',
    ).all(patch) as { platform: string; tier: number | null; players: number; games: number; exposure: number }[];
    return rows.map((r) => ({
      platform: r.platform,
      tier: r.tier === null ? null : Number(r.tier),
      players: Number(r.players),
      games: Number(r.games),
      exposure: Number(r.exposure),
    }));
  }

  /**
   * Bu yamanın bu sunucudaki maçlarında listede bilinen (Zümrüt+) oyuncu sayısının dağılımı: k -> maç sayısı.
   * Yalnız oyuncu listesi tamamlandıktan sonra inen maçlar sayılır (öncesinde bilinen oyuncu sayısı eksik kalır).
   */
  knownDistribution(patch: string, platform: string, sinceSec: number): Map<number, number> {
    const rows = this.q('SELECT elo_known AS k, COUNT(*) AS n FROM matches WHERE patch = ? AND platform = ? AND elo_known > 0 AND scanned_at >= ? GROUP BY elo_known').all(
      patch,
      platform.toUpperCase(),
      sinceSec,
    ) as { k: number; n: number }[];
    return new Map(rows.map((r) => [Number(r.k), Number(r.n)]));
  }

  /** Bu yamada sunucu başına indirilen maç, analize giren maç (en az 4 Zümrüt+) ve saklanan zaman çizelgesi. */
  patchMatchCounts(patch: string): Map<string, { matches: number; eligible: number; timelines: number }> {
    const rows = this.q(`SELECT platform, COUNT(*) AS n, SUM(elo_known >= ${ELO_MIN_KNOWN}) AS el, SUM(timeline = 1) AS tl FROM matches WHERE patch = ? GROUP BY platform`).all(
      patch,
    ) as {
      platform: string;
      n: number;
      el: number;
      tl: number;
    }[];
    return new Map(rows.map((r) => [r.platform.toLowerCase(), { matches: Number(r.n), eligible: Number(r.el ?? 0), timelines: Number(r.tl ?? 0) }]));
  }

  /** Yama ve bölge başına maç sayısı (matches_patch dizininden; tabloya inmez). */
  private patchRouteCounts(): { patch: string; route: string; n: number }[] {
    return (this.q('SELECT patch, route, COUNT(*) AS n FROM matches GROUP BY patch, route').all() as { patch: string; route: string; n: number }[]).map((r) => ({
      ...r,
      n: Number(r.n),
    }));
  }

  matchCounts(): Map<string, number> {
    const out = new Map<string, number>();
    for (const r of this.patchRouteCounts()) out.set(r.route, (out.get(r.route) ?? 0) + r.n);
    return out;
  }

  patchCounts(): { patch: string; matches: number }[] {
    const out = new Map<string, number>();
    for (const r of this.patchRouteCounts()) out.set(r.patch, (out.get(r.patch) ?? 0) + r.n);
    return [...out].map(([patch, matches]) => ({ patch, matches })).sort((a, b) => comparePatch(b.patch, a.patch));
  }

  // ---- Günlük sayaçlar ----

  addDaily(day: string, route: string, d: Partial<Omit<DailyRow, 'route'>>) {
    this.q(`INSERT INTO daily(day, route, ${DAILY_COLUMNS.join(', ')}) VALUES (?, ?, ${DAILY_COLUMNS.map(() => '?').join(', ')})
      ON CONFLICT(day, route) DO UPDATE SET ${DAILY_COLUMNS.map((c) => `${c} = ${c} + excluded.${c}`).join(', ')}`).run(
      day,
      route,
      ...DAILY_COLUMNS.map((c) => d[c] ?? 0),
    );
  }

  daily(day: string): DailyRow[] {
    const rows = this.q(`SELECT route, ${DAILY_COLUMNS.join(', ')} FROM daily WHERE day = ?`).all(day) as Record<string, unknown>[];
    return rows.map((r) => {
      const out = { route: String(r.route) } as DailyRow;
      for (const c of DAILY_COLUMNS) out[c] = Number(r[c] ?? 0);
      return out;
    });
  }

  // ---- Disk ----

  /** Veritabanı dosyası ve WAL günlüğü birlikte. */
  sizeBytes(): number {
    const pages = Number((this.db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count);
    const pageSize = Number((this.db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size);
    let wal = 0;
    if (this.file !== ':memory:') {
      try {
        wal = fs.statSync(`${this.file}-wal`).size;
      } catch {
        // WAL yok
      }
    }
    return pages * pageSize + wal;
  }

  summarizedPatches(): string[] {
    try {
      return JSON.parse(this.getMeta('summarized') ?? '[]') as string[];
    } catch {
      return [];
    }
  }

  /**
   * Bir yamayı özetleyip ham satırlarını siler (disk sınırına gelince en eski yama için).
   * Özet: şampiyon x rol x bölge x kademe başına maç/galibiyet ve hasar türleri, ayrıca koridor eşleşmeleri.
   */
  summarizeAndDropPatch(patch: string): number {
    this.tx(() => {
      this.q(`INSERT INTO summary_champions(patch, route, champion, position, elo, games, wins, duration, dmg_physical, dmg_magic, dmg_true)
        SELECT m.patch, m.route, p.champion, p.position, ${ELO_BUCKET_SQL}, COUNT(*), SUM(p.win), SUM(m.duration), SUM(p.dmg_physical), SUM(p.dmg_magic), SUM(p.dmg_true)
        FROM matches m JOIN participants p ON p.match = m.id
        WHERE m.patch = ? AND m.remake = 0
        GROUP BY 1, 2, 3, 4, 5
        ON CONFLICT(patch, route, champion, position, elo) DO UPDATE SET games = games + excluded.games, wins = wins + excluded.wins,
          duration = duration + excluded.duration, dmg_physical = dmg_physical + excluded.dmg_physical,
          dmg_magic = dmg_magic + excluded.dmg_magic, dmg_true = dmg_true + excluded.dmg_true`).run(patch);
      this.q(`INSERT INTO summary_lanes(patch, route, champion, position, opponent, elo, games, wins)
        SELECT m.patch, m.route, a.champion, a.position, b.champion, ${ELO_BUCKET_SQL}, COUNT(*), SUM(a.win)
        FROM matches m JOIN participants a ON a.match = m.id JOIN participants b ON b.match = m.id AND b.position = a.position AND b.team <> a.team
        WHERE m.patch = ? AND m.remake = 0 AND a.position > 0
        GROUP BY 1, 2, 3, 4, 5, 6
        ON CONFLICT(patch, route, champion, position, opponent, elo) DO UPDATE SET games = games + excluded.games, wins = wins + excluded.wins`).run(patch);
    });
    let dropped = 0;
    for (;;) {
      const ids = (this.q('SELECT id FROM matches WHERE patch = ? LIMIT 2000').all(patch) as { id: number }[]).map((r) => Number(r.id));
      if (!ids.length) break;
      const list = JSON.stringify(ids);
      this.tx(() => {
        this.q('DELETE FROM participants WHERE match IN (SELECT value FROM json_each(?))').run(list);
        this.q('DELETE FROM bans WHERE match IN (SELECT value FROM json_each(?))').run(list);
        this.q('DELETE FROM timelines WHERE match IN (SELECT value FROM json_each(?))').run(list);
        this.q('DELETE FROM matches WHERE id IN (SELECT value FROM json_each(?))').run(list);
      });
      dropped += ids.length;
    }
    const done = this.summarizedPatches();
    if (!done.includes(patch)) this.setMeta('summarized', JSON.stringify([...done, patch].sort(comparePatch)));
    this.db.exec('PRAGMA incremental_vacuum;');
    return dropped;
  }
}

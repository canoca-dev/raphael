import type { ChampionTable } from '../shared/champtable';
import { analyzeComposition, isSummonersRift } from '../shared/composition';
import type { AppState, ChampSelectState, GameState, PlayerStats } from '../shared/types';
import { buildChampSelect } from './champselect';
import type { DDragon } from './ddragon';
import { buildGameState, rosterFromSpectator } from './game';
import type { LcuChampSelectSession, LcuCredentials, LcuGameflowSession, LcuLobby, LcuSummoner } from './lcu';
import { playerRiotId, type LiveAllGameData } from './live';
import { dumpJson, log } from './log';
import { RiotError, type RiotApi, type SpectatorGame } from './riot';
import type { MatchStore } from './matchstore';
import { Cached, MY_MATCH_COUNT, OTHERS_MATCH_COUNT, StatsService } from './stats';

// Uygulamanın beyni: client'ı, oyunu ve Riot API'yi okur, arayüze gidecek durumu üretir.
// Electron'dan bağımsızdır; testlerde sahte client ve sahte API ile çalıştırılır.

export interface LcuLike {
  get<T>(path: string): Promise<T>;
}

export interface EngineDeps {
  ddragon: DDragon;
  findLcu: (allowProcessQuery: boolean) => Promise<LcuCredentials | null>;
  makeLcu: (c: LcuCredentials) => LcuLike;
  fetchLive: () => Promise<LiveAllGameData>;
  onState: (s: AppState) => void;
  matchStore?: MatchStore;
  /** Kompozisyon analizi için şampiyon sınıf tablosu (data/champions.csv). Yoksa analiz kapalı. */
  champions?: ChampionTable;
  debugDir?: string;
  now?: () => number;
}

const GAME_PHASES = new Set(['GameStart', 'InProgress', 'Reconnect']);
const SPECTATOR_RETRY_MS = 10_000;
// Seçim ekranında her seçim ve yasaklamadan sonra analiz 1 saniye içinde yenilenmeli:
// seçim oturumu 500 ms'de bir okunur. Kuyruk ve grup bilgisi seçim boyunca değişmediği için seyrek okunur.
const CHAMP_SELECT_POLL_MS = 500;
const SELECT_META_MS = 5000;

// İki ayrı kimlik var:
// - Client'ın (LCU) PUUID'i: UUID biçiminde (36 karakter). Yalnız client'a sorulur.
// - Riot API PUUID'i: anahtarın projesine göre şifreli, 78 karakter. Riot API yalnız bunu tanır;
//   client'ınkini gönderince 400 döner. Riot ID'den (Ad#Etiket, account-v1) ya da spectator'dan gelir.

/** Riot API kimliği beklenirken (ya da bulunamazken) kartın durumu. */
function waitingStats(error?: string): PlayerStats {
  return {
    loading: !error,
    recentLoading: !error,
    error,
    recent: [],
    recentGames: 0,
    recentWins: 0,
    recentKda: 0,
    championGames: 0,
    championWins: 0,
    tags: [],
  };
}

export class Engine {
  private lcu: LcuLike | null = null;
  private riot: RiotApi | null = null;
  private stats: StatsService | null = null;
  private apiError?: string;

  private phase = 'None';
  private me?: { puuid: string; riotId?: string }; // puuid: client'ın (LCU) kimliği, Riot API'de geçmez
  private meChecked = false;
  private queueId?: number;
  private mapId?: number;
  private selectMetaAt = -Infinity;
  private tableCheckedFor?: string;
  private champSelect?: LcuChampSelectSession;
  private partyPuuids = new Set<string>();
  private names = new Map<string, string>(); // yalnızca açık oyuncular: puuid -> Riot ID
  private nameLookups = new Cached<string | null>(60 * 60_000, () => this.scheduleRender());
  private live?: LiveAllGameData;
  // puuid: Riot API kimliği. note: günlüğe son yazılan sonuç (aynısı her denemede yeniden yazılmaz).
  private spectator?: { puuid: string; game: SpectatorGame | null; checkedAt: number; pending: boolean; note?: string };
  // Riot ID (küçük harfle) -> Riot API PUUID'i. Yalnız anahtar değişince temizlenir: kimlikler anahtarın projesine göre şifreli.
  private riotIdPuuid = new Cached<string | null>(60 * 60_000, () => this.scheduleRender());

  private polling = false;
  private renderTimer?: ReturnType<typeof setTimeout>;
  private now: () => number;
  state: AppState = { client: 'disconnected', phase: 'None', hasApiKey: false };

  constructor(private deps: EngineDeps) {
    this.now = deps.now ?? Date.now;
  }

  get inGame() {
    return GAME_PHASES.has(this.phase) || !!this.live;
  }

  /** Bir sonraki okumaya kadar beklenecek süre. */
  get pollIntervalMs() {
    if (this.phase === 'ChampSelect') return CHAMP_SELECT_POLL_MS;
    return this.inGame ? 1000 : this.lcu ? 2000 : 3000;
  }

  setRiot(riot: RiotApi | null) {
    this.riot = riot;
    this.apiError = undefined;
    this.riotIdPuuid.clear();
    this.spectator = undefined;
    this.stats = riot
      ? new StatsService(riot, () => this.scheduleRender(), (id) => this.deps.ddragon.champion(id)?.key, this.deps.matchStore)
      : null;
    this.render();
  }

  /** RiotApi her yanıttan sonra bunu çağırır. */
  reportApiResult(err?: RiotError) {
    const next = err && err.status !== 404 ? err.message : undefined;
    if (next !== this.apiError) {
      if (next) log('warn', `Riot API: ${err!.status} ${next}`);
      this.apiError = next;
      this.scheduleRender();
    }
  }

  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await this.pollClient();
      await this.pollLive();
      this.pollSpectator();
      this.render();
    } catch (e) {
      log('error', `poll: ${(e as Error).stack ?? e}`);
    } finally {
      this.polling = false;
    }
  }

  private async pollClient() {
    if (!this.lcu) {
      // Oyun sürerken client kapalıysa yalnızca lockfile'a bakılır (PowerShell çalıştırılmaz).
      const creds = await this.deps.findLcu(!this.live);
      if (creds) {
        this.lcu = this.deps.makeLcu(creds);
        log('info', `LoL client bulundu (port ${creds.port})`);
      }
    }
    if (!this.lcu) {
      this.setPhase('None');
      this.champSelect = undefined;
      return;
    }

    try {
      this.setPhase(await this.lcu.get<string>('/lol-gameflow/v1/gameflow-phase'));
    } catch {
      log('info', 'LoL client bağlantısı kapandı');
      this.lcu = null;
      this.meChecked = false;
      this.setPhase('None');
      this.champSelect = undefined;
      return;
    }

    // Her yeni bağlantıda bir kez: hangi hesapla girildiğini öğren.
    if (!this.meChecked) {
      try {
        const s = await this.lcu.get<LcuSummoner>('/lol-summoner/v1/current-summoner');
        if (s.puuid) {
          const riotId = s.gameName ? `${s.gameName}#${s.tagLine ?? ''}` : undefined;
          this.me = { puuid: s.puuid, riotId };
          if (riotId) this.names.set(s.puuid, riotId);
          this.meChecked = true;
        }
      } catch {
        // client henüz giriş yapmamış olabilir, bir sonraki turda tekrar denenir
      }
    }

    // Seçim ekranında kuyruk ve grup birkaç saniyede bir okunur (seçimin kendisi her turda).
    const inSelect = this.phase === 'ChampSelect';
    const metaDue = !inSelect || this.now() - this.selectMetaAt >= SELECT_META_MS;
    if (!inSelect) this.selectMetaAt = -Infinity;
    if ((inSelect || GAME_PHASES.has(this.phase)) && metaDue) {
      try {
        const session = await this.lcu.get<LcuGameflowSession>('/lol-gameflow/v1/session');
        const q = session.gameData?.queue?.id;
        const m = session.map?.id ?? session.gameData?.queue?.mapId;
        this.queueId = typeof q === 'number' && q > 0 ? q : undefined;
        this.mapId = typeof m === 'number' && m > 0 ? m : undefined;
        if (this.deps.debugDir) dumpJson(this.deps.debugDir, 'gameflow-session', session);
      } catch {
        // kuyruğu bilemezsek seçim ekranında en sıkı kural uygulanır
      }
    } else if (!inSelect && !GAME_PHASES.has(this.phase) && !this.live) {
      this.queueId = undefined;
      this.mapId = undefined;
    }

    if (inSelect) {
      try {
        this.champSelect = await this.lcu.get<LcuChampSelectSession>('/lol-champ-select/v1/session');
        if (this.deps.debugDir) dumpJson(this.deps.debugDir, 'champ-select-session', this.champSelect);
      } catch {
        this.champSelect = undefined;
      }
      if (metaDue) {
        this.selectMetaAt = this.now();
        try {
          const lobby = await this.lcu.get<LcuLobby>('/lol-lobby/v2/lobby');
          this.partyPuuids = new Set((lobby.members ?? []).map((m) => m.puuid).filter((p): p is string => !!p));
        } catch {
          this.partyPuuids = new Set(); // grup bilgisi yoksa yalnızca kendin görünürsün
        }
      }
    } else {
      this.champSelect = undefined;
    }
  }

  private setPhase(phase: string) {
    if (phase !== this.phase) {
      log('info', `Aşama: ${this.phase} -> ${phase}`);
      this.phase = phase;
    }
  }

  private async pollLive() {
    // Client oyun sırasında kapanmış olabilir; o yüzden client yoksa da oyuna bakılır.
    if (this.lcu && !GAME_PHASES.has(this.phase)) {
      this.live = undefined;
      return;
    }
    try {
      const data = await this.deps.fetchLive();
      this.live = data.allPlayers?.length ? data : undefined;
      if (this.live && this.deps.debugDir) dumpJson(this.deps.debugDir, 'live-allgamedata', this.live);
    } catch {
      this.live = undefined; // oyun yok ya da henüz yükleniyor
    }
  }

  /** Kendi Riot API kimliğin: önce client'taki Riot ID'nden, yoksa oyundaki Riot ID'nden bulunur. */
  private myApiPuuid(): string | undefined {
    const fromClient = this.me?.riotId ? this.apiPuuid(this.me.riotId) : undefined;
    if (fromClient) return fromClient;
    const riotId = this.live ? playerRiotId(this.live.activePlayer) : '';
    return riotId ? this.apiPuuid(riotId) : undefined;
  }

  private pollSpectator() {
    if (!this.inGame) {
      this.spectator = undefined;
      return;
    }
    const riot = this.riot;
    const puuid = this.myApiPuuid();
    if (!riot || !puuid) return;
    const cur = this.spectator;
    if (cur && cur.puuid === puuid && (cur.pending || cur.game || this.now() - cur.checkedAt < SPECTATOR_RETRY_MS)) return;

    this.spectator = { puuid, game: cur?.game ?? null, checkedAt: this.now(), pending: true, note: cur?.note };
    // Maç bulunana kadar 10 sn'de bir denenir; aynı sonuç günlüğe her seferinde değil, değişince yazılır.
    riot
      .activeGame(puuid)
      .then((game) => {
        const note = game ? 'bulundu' : 'yok';
        this.spectator = { puuid, game, checkedAt: this.now(), pending: false, note };
        if (game) log('info', `Aktif maç bulundu (${game.participants.length} oyuncu, kuyruk ${game.gameQueueConfigId})`);
        else if (cur?.note !== note) log('info', 'Aktif maç henüz yok');
      })
      .catch((e: Error) => {
        this.spectator = { puuid, game: null, checkedAt: this.now(), pending: false, note: e.message };
        if (cur?.note !== e.message) log('warn', `Aktif maç okunamadı: ${e.message}`);
      })
      .finally(() => this.scheduleRender());
  }

  /**
   * Riot ID'den (Ad#Etiket) Riot API kimliği (account-v1). Riot API'ye giden her oyuncu kimliği
   * buradan ya da spectator'dan gelir; client'ın PUUID'i hiçbir zaman Riot API'ye gitmez.
   * Hata olursa Cached 30 sn bekleyip yeniden dener; böylece API'ye yüklenmeyiz.
   */
  private lookupRiotId(riotId: string) {
    const riot = this.riot;
    const [name, tag] = riotId.split('#').map((s) => s?.trim());
    if (!riot || !name || !tag) return undefined;
    return this.riotIdPuuid.get(`${name}#${tag}`.toLowerCase(), async () => {
      try {
        return (await riot.accountByRiotId(name, tag)).puuid;
      } catch (e) {
        if (e instanceof RiotError && e.status === 404) return null; // gerçekten yok
        throw e;
      }
    });
  }

  private apiPuuid(riotId: string): string | undefined {
    return this.lookupRiotId(riotId)?.data ?? undefined;
  }

  /** Yalnızca açık (gizli olmayan) oyuncuların Riot ID'sini client'tan sorar. puuid: client'ın kimliği. */
  private resolveName(puuid: string): { riotId?: string; pending: boolean } {
    const known = this.names.get(puuid);
    if (known) return { riotId: known, pending: false };
    const lcu = this.lcu;
    if (!lcu) return { pending: false };
    const entry = this.nameLookups.get(puuid, async () => {
      const s = await lcu.get<LcuSummoner>(`/lol-summoner/v2/summoners/puuid/${encodeURIComponent(puuid)}`);
      return s.gameName ? `${s.gameName}#${s.tagLine ?? ''}` : null;
    });
    if (entry.data) this.names.set(puuid, entry.data);
    return { riotId: entry.data ?? undefined, pending: entry.pending };
  }

  /**
   * Seçim ekranındaki açık bir oyuncunun istatistikleri: önce Riot ID'den Riot API kimliği bulunur.
   * Kimlik beklenirken kart "yükleniyor" der; bulunamazsa nedenini yazar.
   */
  private statsByRiotId(riotId: string | undefined, namePending: boolean, championId: number): PlayerStats | undefined {
    const stats = this.stats;
    if (!stats) return undefined;
    const account = riotId ? this.lookupRiotId(riotId) : undefined;
    if (account?.data) return stats.get(account.data, championId || undefined, this.queueId, this.matchCount(account.data));
    if (namePending || account?.pending) return waitingStats();
    if (account?.error) return waitingStats(account.error);
    if (account) return waitingStats("Riot API bu oyuncuyu Riot ID'siyle bulamadı.");
    return undefined; // Riot ID bilinmiyor
  }

  /** Kendi maçlarına daha çok, başkalarınınkine daha az bakılır (API sınırı). puuid: Riot API kimliği. */
  private matchCount(puuid: string) {
    return puuid === this.myApiPuuid() ? MY_MATCH_COUNT : OTHERS_MATCH_COUNT;
  }

  scheduleRender() {
    if (this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      this.render();
    }, 150);
  }

  /**
   * Kompozisyon analizi: yalnız şampiyonlara bakar (gizli oyuncuların adı ya da verisi hiç girmez)
   * ve yalnız Sihirdar Vadisi'nde çalışır. Ağ isteği yok, birkaç milisaniyelik bir hesap.
   */
  private addAnalysis(state: ChampSelectState) {
    const table = this.deps.champions;
    if (!isSummonersRift(this.queueId, this.mapId)) {
      state.analysisOff = "Kompozisyon analizi yalnız Sihirdar Vadisi'nde çalışır.";
      return;
    }
    if (!table?.rows.size) {
      state.analysisOff = 'Şampiyon tablosu okunamadı; kompozisyon analizi kapalı. Ayrıntı raphael.log dosyasında.';
      return;
    }
    this.checkTableCoverage(table);
    state.analysis = analyzeComposition({
      table: table.rows,
      us: state.myTeam.map((p) => ({
        cellId: p.cellId,
        championId: p.championId,
        name: p.championName,
        key: p.championKey,
        locked: !!p.locked,
        position: p.position,
      })),
      them: state.theirPicks.map((p) => ({ cellId: p.cellId, championId: p.championId, name: p.championName, key: p.championKey, locked: p.locked ?? true })),
    });
  }

  /** Data Dragon'daki her şampiyonun tabloda satırı olmalı; yeni şampiyon gelince günlüğe yazılır. */
  private checkTableCoverage(table: ChampionTable) {
    const dd = this.deps.ddragon;
    if (!dd.version || this.tableCheckedFor === dd.version) return;
    this.tableCheckedFor = dd.version;
    const missing = dd.champions().filter((c) => !table.rows.has(c.id));
    if (missing.length) log('warn', `Şampiyon tablosunda olmayanlar (${dd.version}): ${missing.map((c) => c.name).join(', ')}`);
  }

  render() {
    const ddragon = this.deps.ddragon;
    let champSelect: ChampSelectState | undefined;
    if (this.champSelect) {
      const { state, revealed } = buildChampSelect(this.champSelect, {
        queueId: this.queueId,
        partyPuuids: this.partyPuuids,
        ddragon,
        names: this.names,
      });
      for (const r of revealed) {
        const player = state.myTeam.find((p) => p.cellId === r.cellId)!;
        const name = r.riotId ? { riotId: r.riotId, pending: false } : this.resolveName(r.puuid);
        player.stats = this.statsByRiotId(name.riotId, name.pending, r.championId);
      }
      this.addAnalysis(state);
      champSelect = state;
    }

    let game: GameState | undefined;
    if (this.inGame) {
      const roster = this.spectator?.game ? rosterFromSpectator(this.spectator.game, this.myApiPuuid()) : [];
      const queueId = this.queueId ?? this.spectator?.game?.gameQueueConfigId;
      const built = buildGameState({
        roster,
        live: this.live,
        queueId,
        ddragon,
        puuidForRiotId: (riotId) => this.apiPuuid(riotId),
      });
      if (built) {
        if (this.stats) {
          for (const l of built.lookups) {
            built.state.players[l.index].stats = this.stats.get(l.puuid, l.championId || undefined, queueId, this.matchCount(l.puuid));
          }
        }
        game = built.state;
      }
    }

    this.state = {
      client: this.lcu ? 'connected' : 'disconnected',
      phase: this.phase,
      hasApiKey: !!this.riot,
      apiError: this.apiError,
      ddragonVersion: ddragon.version,
      champSelect,
      game,
    };
    this.deps.onState(this.state);
  }
}

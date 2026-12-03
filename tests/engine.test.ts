import { describe, expect, it } from 'vitest';
import { loadChampionTable } from '../src/main/champdata';
import { Engine } from '../src/main/engine';
import type { LcuChampSelectSession } from '../src/main/lcu';
import type { LiveAllGameData } from '../src/main/live';
import { RiotApi } from '../src/main/riot';
import { MY_MATCH_COUNT, OTHERS_MATCH_COUNT } from '../src/main/stats';
import type { AppState } from '../src/shared/types';
import { fakeRiot, LCU_PUUID, testDDragon, wait } from './helpers';

// Uçtan uca veri akışı: sahte client + sahte Riot API ile motorun ne gösterdiği
// ve hangi oyuncular için Riot'a istek attığı kontrol edilir.
// Client'ın (LCU) PUUID'leri gerçekteki gibi UUID biçiminde; sahte Riot API bunları tanımaz (400 döner).
// Riot API kimliği Riot ID'den (account-v1) bulunur: sahte API "Ad#Etiket" için "acc-Ad" verir.

const LCU = {
  me: 'a0000000-0000-4000-8000-000000000001',
  duo: 'a0000000-0000-4000-8000-000000000002',
  hidden: 'a0000000-0000-4000-8000-000000000003', // gizli, ama client kimliğini yine de veriyor
  notParty: 'a0000000-0000-4000-8000-000000000004', // adı görünüyor ama grupta değil
  enemy: 'a0000000-0000-4000-8000-000000000005',
};

const champSelect: LcuChampSelectSession = {
  localPlayerCellId: 1,
  myTeam: [
    { cellId: 0, championId: 266, puuid: LCU.hidden, nameVisibilityType: 'HIDDEN' },
    { cellId: 1, championId: 64, puuid: LCU.me, gameName: 'Ben', tagLine: 'TR1' },
    { cellId: 2, championId: 103, puuid: LCU.duo, gameName: 'Duo', tagLine: 'TR1' },
    { cellId: 3, championId: 0, puuid: '' },
    { cellId: 4, championId: 0, puuid: LCU.notParty, gameName: 'X', tagLine: '1' },
  ],
  theirTeam: [{ cellId: 5, championId: 86, puuid: LCU.enemy }],
};

function fakeClient(state: { phase: string; queue: number; live?: LiveAllGameData }) {
  const lcuCalls: string[] = [];
  const lcu = {
    get: async <T,>(path: string): Promise<T> => {
      lcuCalls.push(path);
      const routes: Record<string, unknown> = {
        '/lol-gameflow/v1/gameflow-phase': state.phase,
        '/lol-summoner/v1/current-summoner': { puuid: LCU.me, gameName: 'Ben', tagLine: 'TR1' },
        '/lol-gameflow/v1/session': { gameData: { queue: { id: state.queue } } },
        '/lol-champ-select/v1/session': champSelect,
        '/lol-lobby/v2/lobby': { members: [{ puuid: LCU.me }, { puuid: LCU.duo }] },
      };
      if (path in routes) return routes[path] as T;
      if (path.startsWith('/lol-summoner/v2/summoners/puuid/')) return { puuid: path.split('/').pop(), gameName: 'Isim', tagLine: 'TR1' } as T;
      throw new Error('404 ' + path);
    },
  };
  return { lcu, lcuCalls };
}

const champions = loadChampionTable();

function setup(
  state: { phase: string; queue: number; live?: LiveAllGameData },
  opts: { spectator?: unknown; now?: () => number; missingAccounts?: string[] } = {},
) {
  const { lcu, lcuCalls } = fakeClient(state);
  const riot = fakeRiot({ spectator: opts.spectator, missingAccounts: opts.missingAccounts });
  const states: AppState[] = [];
  const engine = new Engine({
    ddragon: testDDragon(),
    champions,
    now: opts.now,
    findLcu: async () => ({ port: 1, token: 't' }),
    makeLcu: () => lcu,
    fetchLive: async () => {
      if (!state.live) throw new Error('oyun yok');
      return state.live;
    },
    onState: (s) => states.push(s),
  });
  engine.setRiot(new RiotApi('RGAPI-x', { fetchImpl: riot.fetchImpl, baseUrl: () => 'http://riot.test', onResult: (e) => engine.reportApiResult(e) }));
  return { engine, riotCalls: riot.calls, lcuCalls, states };
}

/** Riot API'ye giden ve içinde client'ın (LCU) PUUID'i olan istekler. Hep boş olmalı. */
const lcuIdsSent = (calls: string[]) => calls.filter((c) => LCU_PUUID.test(c));
const accountLookups = (calls: string[]) =>
  calls.filter((c) => c.includes('/accounts/by-riot-id/')).map((c) => decodeURIComponent(c)).sort();
const matchIdsCall = (calls: string[], puuid: string) => calls.find((c) => c.includes(`/matches/by-puuid/${puuid}/ids`));

describe('motor', () => {
  it('dereceli seçim ekranında gizli oyuncular için hiçbir veri çekmez', async () => {
    const { engine, riotCalls, lcuCalls } = setup({ phase: 'ChampSelect', queue: 420 });
    await engine.poll();
    // Önce Riot ID'den Riot API kimliği bulunur; o sırada kart "yükleniyor" der.
    expect(engine.state.champSelect!.myTeam.find((p) => p.isMe)!.stats).toMatchObject({ loading: true });
    await wait(100);
    await engine.poll();
    await wait(100);
    await engine.poll();
    const cs = engine.state.champSelect!;
    expect(cs.anonymous).toBe(true);
    expect(cs.myTeam.filter((p) => p.revealed).map((p) => p.label)).toEqual(['Ben#TR1', 'Duo#TR1']);
    expect(cs.myTeam.find((p) => p.isMe)!.stats).toMatchObject({ loading: false, recentGames: 2 });
    expect(cs.myTeam.find((p) => p.label === 'Duo#TR1')!.stats).toMatchObject({ loading: false, recentGames: 2 });
    const touched = [...riotCalls, ...lcuCalls].join('\n');
    for (const secret of [LCU.hidden, LCU.notParty, LCU.enemy]) expect(touched).not.toContain(secret);
    // Riot API'ye client'ın kimliği hiç gitmez; yalnız açık oyuncuların Riot ID'si sorulur.
    expect(lcuIdsSent(riotCalls)).toEqual([]);
    expect(accountLookups(riotCalls)).toEqual([
      '/riot/account/v1/accounts/by-riot-id/Ben/TR1',
      '/riot/account/v1/accounts/by-riot-id/Duo/TR1',
    ]);
    expect(riotCalls.some((c) => c.includes('/by-puuid/acc-Duo'))).toBe(true);
    // Kendi maçlarına daha çok bakılır.
    expect(matchIdsCall(riotCalls, 'acc-Ben')).toContain(`count=${MY_MATCH_COUNT}&`);
    expect(matchIdsCall(riotCalls, 'acc-Duo')).toContain(`count=${OTHERS_MATCH_COUNT}&`);
    expect(engine.state.apiError).toBeUndefined();
  });

  it('normal oyunda client\'ın gösterdiği takım arkadaşları da gelir', async () => {
    const { engine, riotCalls } = setup({ phase: 'ChampSelect', queue: 400 });
    await engine.poll();
    await wait(100);
    await engine.poll();
    await wait(100);
    expect(riotCalls.some((c) => c.includes('/accounts/by-riot-id/X/1'))).toBe(true);
    expect(riotCalls.some((c) => c.includes('/by-puuid/acc-X'))).toBe(true);
    expect(riotCalls.join('\n')).not.toContain(LCU.hidden);
    expect(lcuIdsSent(riotCalls)).toEqual([]);
    expect(engine.state.champSelect!.anonymous).toBe(false);
  });

  it('Riot API\'de Riot ID\'si bulunamayan oyuncunun kartı nedenini yazar', async () => {
    const { engine, riotCalls } = setup({ phase: 'ChampSelect', queue: 420 }, { missingAccounts: ['Duo'] });
    await engine.poll();
    await wait(100);
    await engine.poll();
    const duo = engine.state.champSelect!.myTeam.find((p) => p.label === 'Duo#TR1')!;
    expect(duo.stats).toMatchObject({ loading: false, error: "Riot API bu oyuncuyu Riot ID'siyle bulamadı." });
    expect(riotCalls.some((c) => c.includes('/by-puuid/acc-Duo'))).toBe(false);
    expect(engine.state.apiError).toBeUndefined(); // 404 anahtar sorunu değil
  });

  it('seçim ekranında kompozisyon analizi yalnız şampiyonlara bakar', async () => {
    const { engine } = setup({ phase: 'ChampSelect', queue: 420 });
    await engine.poll();
    const cs = engine.state.champSelect!;
    expect(cs.analysis).toBeDefined();
    expect(cs.analysis!.us.champions.map((c) => c.name)).toEqual(['Aatrox', 'Lee Sin', 'Ahri']);
    expect(cs.analysis!.them.champions.map((c) => c.name)).toEqual(['Garen']);
    // Gizli oyuncuların kimliği ya da adı analize girmez.
    const json = JSON.stringify(cs.analysis);
    for (const secret of [...Object.values(LCU), 'Ben#TR1', 'Duo#TR1', 'Takım arkadaşı']) expect(json).not.toContain(secret);
  });

  it('Sihirdar Vadisi dışında analiz yok', async () => {
    const { engine } = setup({ phase: 'ChampSelect', queue: 450 });
    await engine.poll();
    expect(engine.state.champSelect!.analysis).toBeUndefined();
    expect(engine.state.champSelect!.analysisOff).toMatch(/Sihirdar Vadisi/);
  });

  it('seçim ekranında oturum her turda, kuyruk ve grup seyrek okunur', async () => {
    let t = 0;
    const { engine, lcuCalls } = setup({ phase: 'ChampSelect', queue: 420 }, { now: () => t });
    expect(engine.pollIntervalMs).toBe(3000);
    for (let i = 0; i < 6; i++) {
      await engine.poll();
      t += 500;
    }
    expect(engine.pollIntervalMs).toBe(500);
    const count = (p: string) => lcuCalls.filter((c) => c === p).length;
    expect(count('/lol-champ-select/v1/session')).toBe(6);
    expect(count('/lol-lobby/v2/lobby')).toBe(1);
    expect(count('/lol-gameflow/v1/session')).toBe(1);
    t += 5000;
    await engine.poll();
    expect(count('/lol-lobby/v2/lobby')).toBe(2);
  });

  it('yükleme ekranında 10 oyuncunun hepsi spectator ile gelir', async () => {
    // Spectator Riot API kimliklerini verir; kendi kimliğin Riot ID'nden (account-v1) bulunur.
    // Kırmızı takımdasın: kim olduğun bulunamazsa takımın da yanlış (mavi) görünürdü.
    const spectator = {
      gameId: 9,
      gameQueueConfigId: 420,
      participants: [
        { puuid: 'acc-Ben', riotId: 'Ben#TR1', teamId: 200, championId: 64 },
        { puuid: 'acc-Rakip', riotId: 'Rakip#TR1', teamId: 100, championId: 86 },
      ],
    };
    const { engine, riotCalls, states } = setup({ phase: 'InProgress', queue: 420 }, { spectator });
    await engine.poll(); // kendi Riot ID'n -> Riot API kimliği
    await wait(100);
    await engine.poll(); // spectator
    await wait(100);
    await engine.poll(); // oyuncuların istatistikleri
    await wait(300);
    const game = states.at(-1)!.game!;
    expect(game.stage).toBe('loading');
    expect(game.players.map((p) => p.riotId)).toEqual(['Ben#TR1', 'Rakip#TR1']);
    expect(game.players.map((p) => p.isMe)).toEqual([true, false]);
    expect(game.myTeam).toBe('CHAOS');
    expect(game.players[1].stats).toMatchObject({ loading: false });
    expect(game.players[1].stats!.mastery).toBeNull(); // 86 için sahte API 404 döner
    expect(riotCalls.filter((c) => c.includes('/spectator/'))).toEqual(['/lol/spectator/v5/active-games/by-summoner/acc-Ben']);
    expect(matchIdsCall(riotCalls, 'acc-Ben')).toContain(`count=${MY_MATCH_COUNT}&`);
    expect(matchIdsCall(riotCalls, 'acc-Rakip')).toContain(`count=${OTHERS_MATCH_COUNT}&`);
    expect(lcuIdsSent(riotCalls)).toEqual([]);
  });

  it('client kapalıyken de oyun verisi gelir ve anahtar hatası gösterilir', async () => {
    const live: LiveAllGameData = {
      activePlayer: { riotId: 'Ben#TR1' },
      allPlayers: [
        { riotId: 'Ben#TR1', championName: 'Ahri', rawChampionName: 'game_character_displayname_Ahri', team: 'ORDER', level: 3, isDead: false, respawnTimer: 0, items: [], scores: { kills: 1, deaths: 0, assists: 0, creepScore: 10, wardScore: 0 } },
      ],
      gameData: { gameTime: 200 },
    };
    const riot = fakeRiot({ failAll: 403 });
    const engine = new Engine({
      ddragon: testDDragon(),
      findLcu: async () => null,
      makeLcu: () => ({ get: async () => undefined as never }),
      fetchLive: async () => live,
      onState: () => undefined,
    });
    engine.setRiot(new RiotApi('RGAPI-x', { fetchImpl: riot.fetchImpl, baseUrl: () => 'http://riot.test', onResult: (e) => engine.reportApiResult(e) }));
    await engine.poll();
    await wait(250);
    await engine.poll();
    await wait(250);
    await engine.poll();
    // Anahtar geçersizken aynı istek döngüye girip API'yi yormamalı.
    expect(riot.calls.filter((c) => c.includes('/accounts/')).length).toBe(1);
    expect(engine.state.client).toBe('disconnected');
    expect(engine.state.game).toMatchObject({ stage: 'live', myTeam: 'ORDER' });
    expect(engine.state.apiError).toMatch(/anahtarı geçersiz/);
  });
});

// Uçtan uca deneme: gerçek Electron uygulamasını sahte LoL client'ı, sahte oyun
// (Live Client Data) ve sahte Riot API ile çalıştırır, ekran görüntüsü alır.
// Kullanım: npm run build && npm run e2e   (Linux'ta: xvfb-run -a npm run e2e)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const outDir = path.join(root, 'tests/e2e/output');
fs.mkdirSync(outDir, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'raphael-e2e-'));

// ---- Kendinden imzalı sertifika (LCU ve oyun API'si gibi) ----
// Windows'ta openssl PATH'te olmayabilir; Git for Windows'un getirdiği kullanılır.
const opensslCandidates = ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\OpenSSL\\bin\\openssl.exe'];
const openssl = opensslCandidates.find((c) => {
  try {
    execFileSync(c, ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
});
if (!openssl) throw new Error('openssl bulunamadı');
execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
  '-keyout', path.join(tmp, 'key.pem'), '-out', path.join(tmp, 'cert.pem')], { stdio: 'ignore' });
const tls = { key: fs.readFileSync(path.join(tmp, 'key.pem')), cert: fs.readFileSync(path.join(tmp, 'cert.pem')) };

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

// ---- Senaryo verisi ----
// İki ayrı kimlik var. Client'ın (LCU) PUUID'i UUID biçimindedir ve yalnız client'ta geçer.
// Riot API kimliği (puuid-...) Riot ID'den (account-v1) ya da spectator'dan gelir.
// Sahte Riot API, gerçeği gibi UUID biçimindeki kimliği 400 ile reddeder.
const ME = 'puuid-me';
const LCU_ME = '6f1c2a9e-0d4b-4c1e-9a77-000000000001';
const LCU_DUO = '6f1c2a9e-0d4b-4c1e-9a77-000000000002';
const LCU_HIDDEN = '6f1c2a9e-0d4b-4c1e-9a77-000000000003';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const team = [
  { puuid: ME, riotId: 'cankut#TR1', championId: 64, teamId: 100 },
  { puuid: 'puuid-duo', riotId: 'Duo#TR1', championId: 103, teamId: 100 },
  { puuid: 'puuid-a3', riotId: 'Kilic#TR1', championId: 266, teamId: 100 },
  { puuid: 'puuid-a4', riotId: 'Ok#TR1', championId: 222, teamId: 100 },
  { puuid: 'puuid-a5', riotId: 'Kanca#TR1', championId: 412, teamId: 100 },
  { puuid: 'puuid-e1', riotId: 'Adalet#TR1', championId: 86, teamId: 200 },
  { puuid: 'puuid-e2', riotId: 'Yumruk#TR1', championId: 254, teamId: 200 },
  { puuid: 'puuid-e3', riotId: 'Golge#TR1', championId: 238, teamId: 200 },
  { puuid: 'puuid-e4', riotId: 'Nisanci#TR1', championId: 51, teamId: 200 },
  { puuid: 'puuid-e5', riotId: 'Isik#TR1', championId: 99, teamId: 200 },
];
const HIDDEN = ['puuid-a3', 'puuid-a4', 'puuid-a5', 'puuid-e1', 'puuid-e2', 'puuid-e3', 'puuid-e4', 'puuid-e5'];
// Seçim ekranında gizli oyuncular için Riot API'ye gitmemesi gerekenler: Riot API kimlikleri, client kimliği ve Riot ID'leri.
const HIDDEN_IN_RIOT_CALLS = [
  ...HIDDEN,
  LCU_HIDDEN,
  ...team.filter((t) => HIDDEN.includes(t.puuid)).map((t) => `/by-riot-id/${encodeURIComponent(t.riotId.split('#')[0])}/`),
];
const champKeys = { 64: ['LeeSin', 'Lee Sin'], 103: ['Ahri', 'Ahri'], 266: ['Aatrox', 'Aatrox'], 222: ['Jinx', 'Jinx'], 412: ['Thresh', 'Thresh'], 86: ['Garen', 'Garen'], 254: ['Vi', 'Vi'], 238: ['Zed', 'Zed'], 51: ['Caitlyn', 'Caitlyn'], 99: ['Lux', 'Lux'] };

const world = { phase: 'Lobby', live: false };

// Seçim ekranı oturumu: kompozisyon analizinin canlı güncellenmesini denemek için adım adım değiştirilir.
const champSelect = {
  localPlayerCellId: 1,
  myTeam: [
    // Gizli oyuncu, client puuid'i sızdırsa bile uygulama kullanmamalı
    { cellId: 0, championId: 266, puuid: LCU_HIDDEN, nameVisibilityType: 'HIDDEN', assignedPosition: 'top' },
    { cellId: 1, championId: 64, puuid: LCU_ME, gameName: 'cankut', tagLine: 'TR1', assignedPosition: 'jungle', nameVisibilityType: 'VISIBLE' },
    { cellId: 2, championId: 0, championPickIntent: 103, puuid: LCU_DUO, gameName: 'Duo', tagLine: 'TR1', assignedPosition: 'middle', nameVisibilityType: 'VISIBLE' },
    { cellId: 3, championId: 0, puuid: '', assignedPosition: 'bottom', nameVisibilityType: 'HIDDEN' },
    { cellId: 4, championId: 412, puuid: '', assignedPosition: 'utility', nameVisibilityType: 'HIDDEN' },
  ],
  theirTeam: [
    { cellId: 5, championId: 86, puuid: '' },
    { cellId: 6, championId: 0, puuid: '' },
    { cellId: 7, championId: 238, puuid: '' },
    { cellId: 8, championId: 0, puuid: '' },
    { cellId: 9, championId: 0, puuid: '' },
  ],
  actions: [[{ actorCellId: 1, championId: 157, type: 'ban', completed: true }]],
};
const extraChamps = { 91: ['Talon', 'Talon'], 134: ['Syndra', 'Syndra'], 89: ['Leona', 'Leona'], 157: ['Yasuo', 'Yasuo'] };

// ---- Sahte LoL client (LCU) ----
const TOKEN = 'e2e-token';
let lcuUnauthorized = 0;
let lcuFirstAt; // uygulamanın client'a ilk ulaştığı an (client bundan hemen sonra "bağlı" sayılır)
const lcu = https.createServer(tls, (req, res) => {
  if (req.headers.authorization !== 'Basic ' + Buffer.from(`riot:${TOKEN}`).toString('base64')) {
    lcuUnauthorized++;
    return send(res, 401, {});
  }
  lcuFirstAt ??= Date.now();
  const url = req.url;
  if (url === '/lol-gameflow/v1/gameflow-phase') return send(res, 200, world.phase);
  if (url === '/lol-summoner/v1/current-summoner') return send(res, 200, { puuid: LCU_ME, gameName: 'cankut', tagLine: 'TR1' });
  if (url === '/lol-gameflow/v1/session') return send(res, 200, { gameData: { queue: { id: 420 } } });
  if (url === '/lol-lobby/v2/lobby') return send(res, 200, { members: [{ puuid: LCU_ME }, { puuid: LCU_DUO }] });
  if (url === '/lol-champ-select/v1/session' && world.phase === 'ChampSelect') return send(res, 200, champSelect);
  if (url.startsWith('/lol-summoner/v2/summoners/puuid/')) return send(res, 200, { puuid: url.split('/').pop(), gameName: 'Sizinti', tagLine: 'X' });
  return send(res, 404, { message: 'yok' });
});
const lcuPort = await listen(lcu);
const lolDir = path.join(tmp, 'lol');
fs.mkdirSync(lolDir);
fs.writeFileSync(path.join(lolDir, 'lockfile'), `LeagueClient:1234:${lcuPort}:${TOKEN}:https`);

// ---- Sahte oyun (Live Client Data) ----
const liveData = () => ({
  activePlayer: { riotId: 'cankut#TR1' },
  allPlayers: team.map((p, i) => ({
    riotId: p.riotId,
    championName: champKeys[p.championId][1],
    rawChampionName: `game_character_displayname_${champKeys[p.championId][0]}`,
    team: p.teamId === 100 ? 'ORDER' : 'CHAOS',
    level: 8 + (i % 4),
    isDead: i === 7,
    respawnTimer: i === 7 ? 12.4 : 0,
    position: '',
    items: [{ itemID: 1055, count: 1, price: 450 }, { itemID: 3031, count: 1, price: 600 }],
    scores: { kills: i % 5, deaths: 2, assists: 3, creepScore: 80 + i * 5, wardScore: 6.2 },
  })),
  events: { Events: [{ EventName: 'GameStart', EventTime: 0 }, { EventName: 'DragonKill', EventTime: 400, DragonType: 'Fire', KillerName: 'cankut' }] },
  gameData: { gameTime: 612.5 },
});
const liveServer = https.createServer(tls, (req, res) => {
  if (!world.live) return send(res, 404, { errorCode: 'RESOURCE_NOT_FOUND' });
  if (req.url === '/liveclientdata/allgamedata') return send(res, 200, liveData());
  return send(res, 404, {});
});
const livePort = await listen(liveServer);

// ---- Sahte dünya (tarayıcı için): her sunucuda birkaç Zümrüt+ oyuncu ve maçları ----
// Tarayıcı istekleri adresin önüne sunucu/bölge adı eklenerek gelir: /europe/lol/match/v5/...
const SCAN_HOSTS = ['americas', 'europe', 'asia', 'sea', 'br1', 'eun1', 'euw1', 'jp1', 'kr', 'la1', 'la2', 'me1', 'na1', 'oc1', 'ru', 'sg2', 'tr1', 'tw2', 'vn2'];
const PLATFORMS = SCAN_HOSTS.slice(4);
const isHome = (host) => host === 'europe' || host === 'tr1'; // senin bölgen ve sunucun
const OTHER_ROUTES = ['americas', 'asia', 'sea'];
// Client açılınca (ya da bilgisayarın başına dönünce) tarayıcı kendi bölgende bir süre hiç istek atmaz. Uygulamada
// 2 dk; test kısa sürsün diye RAPHAEL_RETURN_QUIET_MS ile kısaltılır.
const RETURN_QUIET_MS = 15_000;
const scanCalls = [];
const scanDownloads = new Map();
const scanTimelines = new Map();
let scanLimited = 0;
const scanStamps = new Map();
const worldPlayers = Object.fromEntries(PLATFORMS.map((p) => [p, Array.from({ length: 12 }, (_, i) => `w-${p}-${i}`)]));
const worldMatchesOf = (puuid) => {
  const [, p, i] = puuid.split('-');
  return [0, 1, 2].map((k) => `${p.toUpperCase()}_${5000 + ((Number(i) + k) % 12)}`);
};
const worldMatch = (id) => {
  const [plat, n] = id.split('_');
  const p = plat.toLowerCase();
  const start = Date.now() - 3600_000;
  const players = Array.from({ length: 10 }, (_, k) => `w-${p}-${(Number(n) - 5000 + k) % 12}`);
  return {
    metadata: { matchId: id },
    info: {
      queueId: 420, platformId: plat, gameVersion: '16.3.734.1234', gameDuration: 1700, gameStartTimestamp: start, gameEndTimestamp: start + 1_700_000,
      teams: [100, 200].map((teamId) => ({ teamId, win: teamId === 100, bans: [{ championId: 157, pickTurn: teamId === 100 ? 1 : 6 }] })),
      participants: players.map((puuid, k) => ({
        participantId: k + 1, puuid, teamId: k < 5 ? 100 : 200, championId: [266, 64, 103, 222, 412, 86, 254, 238, 51, 99][k],
        teamPosition: ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'][k % 5], win: k < 5, kills: 5, deaths: 3, assists: 7,
        totalDamageDealtToChampions: 20000, physicalDamageDealtToChampions: 12000, magicDamageDealtToChampions: 7000, trueDamageDealtToChampions: 1000,
        item0: 3031, item6: 3363, summoner1Id: 4, summoner2Id: 14,
        perks: { statPerks: { offense: 5005, flex: 5008, defense: 5011 }, styles: [{ description: 'primaryStyle', style: 8000, selections: [{ perk: 8005 }] }, { description: 'subStyle', style: 8400, selections: [{ perk: 8429 }] }] },
        challenges: { laneMinionsFirst10Minutes: 70 },
      })),
    },
  };
};

// match-v5 timeline biçiminde kısa bir zaman çizelgesi
const worldTimeline = (id) => ({
  metadata: { matchId: id },
  info: {
    frameInterval: 60_000,
    endOfGameResult: 'GameComplete',
    frames: [0, 1, 2].map((m) => ({
      timestamp: m * 60_000,
      participantFrames: Object.fromEntries(
        Array.from({ length: 10 }, (_, k) => [String(k + 1), { participantId: k + 1, totalGold: 500 + m * 400, xp: m * 300, level: 1 + m, minionsKilled: m * 7, jungleMinionsKilled: 0, position: { x: 1000 * k, y: 500 * m }, damageStats: { totalDamageDoneToChampions: m * 100 } }]),
      ),
      events: m === 1 ? [{ type: 'ITEM_PURCHASED', timestamp: 61_000, participantId: 1, itemId: 1055 }, { type: 'SKILL_LEVEL_UP', timestamp: 62_000, participantId: 2, skillSlot: 1, levelUpType: 'NORMAL' }] : [],
    })),
  },
});

function handleScan(req, res, host, p, url) {
  const t = Date.now();
  scanCalls.push({ host, path: p, t });
  // Riot gibi katı kota: adres başına 1 sn'de 20, 2 dk'da 100
  const st = (scanStamps.get(host) ?? []).filter((x) => t - x < 120_000);
  st.push(t);
  scanStamps.set(host, st);
  const c1 = st.filter((x) => t - x < 1000).length;
  const headers = { 'content-type': 'application/json', 'x-app-rate-limit': '20:1,100:120', 'x-app-rate-limit-count': `${c1}:1,${st.length}:120` };
  const reply = (status, body) => {
    res.writeHead(status, headers);
    res.end(JSON.stringify(body));
  };
  if (req.headers['x-riot-token'] !== 'RGAPI-00000000-0000-0000-0000-000000000000') return reply(403, {});
  if (c1 > 20 || st.length > 100) {
    scanLimited++;
    headers['retry-after'] = '1';
    return reply(429, {});
  }
  let m;
  if (p === '/lol/status/v4/platform-data') return reply(200, {});
  if ((m = /^\/lol\/league\/v4\/(challenger|grandmaster|master)leagues\/by-queue\/RANKED_SOLO_5x5$/.exec(p))) {
    const list = m[1] === 'challenger' ? worldPlayers[host].slice(0, 4) : [];
    return reply(200, { tier: m[1].toUpperCase(), entries: list.map((puuid) => ({ puuid, leaguePoints: 900, rank: 'I' })) });
  }
  if ((m = /^\/lol\/league\/v4\/entries\/RANKED_SOLO_5x5\/(DIAMOND|EMERALD)\/(I|II|III|IV)$/.exec(p))) {
    const page = Number(url.searchParams.get('page') ?? 1);
    const list = m[1] === 'DIAMOND' && m[2] === 'I' && page === 1 ? worldPlayers[host].slice(4) : [];
    return reply(200, list.map((puuid) => ({ puuid, tier: 'DIAMOND', rank: 'I', leaguePoints: 50 })));
  }
  if ((m = /^\/lol\/match\/v5\/matches\/by-puuid\/([^/]+)\/ids$/.exec(p))) return reply(200, worldMatchesOf(decodeURIComponent(m[1])));
  if ((m = /^\/lol\/match\/v5\/matches\/([A-Z0-9]+_\d+)$/.exec(p))) {
    scanDownloads.set(m[1], (scanDownloads.get(m[1]) ?? 0) + 1);
    return reply(200, worldMatch(m[1]));
  }
  if ((m = /^\/lol\/match\/v5\/matches\/([A-Z0-9]+_\d+)\/timeline$/.exec(p))) {
    scanTimelines.set(m[1], (scanTimelines.get(m[1]) ?? 0) + 1);
    return reply(200, worldTimeline(m[1]));
  }
  return reply(404, {});
}

// ---- Sahte Riot API + Data Dragon ----
const riotCalls = [];
const lcuIdCalls = []; // Riot API'ye giden client (LCU) kimlikleri: hep boş kalmalı
const riot = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const scan = /^\/([a-z0-9]+)(\/.*)$/.exec(p);
  if (scan && SCAN_HOSTS.includes(scan[1])) return handleScan(req, res, scan[1], scan[2], url);
  riotCalls.push(req.url);
  let m;
  if (p === '/api/versions.json') return send(res, 200, ['15.23.1']);
  if (p.endsWith('/champion.json')) {
    return send(res, 200, { data: Object.fromEntries(Object.entries({ ...champKeys, ...extraChamps }).map(([id, [key, name]]) => [key, { key: id, id: key, name }])) });
  }
  if (p.endsWith('/item.json')) return send(res, 200, { data: { 1055: { gold: { total: 450 } }, 3031: { gold: { total: 3450 } } } });
  if (req.headers['x-riot-token'] !== 'RGAPI-00000000-0000-0000-0000-000000000000') return send(res, 403, {});
  // Gerçek Riot API client'ın (LCU) PUUID'ini tanımaz: 400 döner.
  const idInPath = /\/by-(?:puuid|summoner)\/([^/]+)/.exec(p)?.[1];
  if (idInPath && UUID.test(decodeURIComponent(idInPath))) {
    lcuIdCalls.push(req.url);
    return send(res, 400, { status: { message: 'Bad Request - Exception decrypting', status_code: 400 } });
  }
  if (p === '/lol/status/v4/platform-data') return send(res, 200, { id: 'TR1', name: 'Turkey', maintenances: [], incidents: [] });
  if ((m = /^\/riot\/account\/v1\/accounts\/by-riot-id\/([^/]+)\/([^/]+)$/.exec(p))) {
    const riotId = `${decodeURIComponent(m[1])}#${decodeURIComponent(m[2])}`.toLowerCase();
    const who = team.find((t) => t.riotId.toLowerCase() === riotId);
    if (!who) return send(res, 404, { status: { message: 'Data not found', status_code: 404 } });
    const [gameName, tagLine] = who.riotId.split('#');
    return send(res, 200, { puuid: who.puuid, gameName, tagLine });
  }
  if ((m = /^\/lol\/league\/v4\/entries\/by-puuid\/(.+)$/.exec(p))) {
    const tiers = ['GOLD', 'PLATINUM', 'SILVER', 'EMERALD', 'DIAMOND'];
    const i = team.findIndex((t) => t.puuid === m[1]);
    return send(res, 200, [{ queueType: 'RANKED_SOLO_5x5', tier: tiers[i % 5], rank: 'II', leaguePoints: 10 + i * 7, wins: 40 + i, losses: 35 }]);
  }
  if ((m = /^\/lol\/match\/v5\/matches\/by-puuid\/(.+)\/ids$/.exec(p))) {
    const count = Number(url.searchParams.get('count') ?? 20);
    return send(res, 200, Array.from({ length: Math.min(count, 9) }, (_, i) => `TR1_${m[1]}_${i}`));
  }
  if ((m = /^\/lol\/match\/v5\/matches\/TR1_(.+)_(\d)$/.exec(p))) {
    const who = team.find((t) => t.puuid === m[1]);
    const i = Number(m[2]);
    return send(res, 200, {
      metadata: { matchId: `TR1_${m[1]}_${i}` },
      info: { queueId: 420, gameDuration: i === 5 ? 200 : 1700, participants: [{ puuid: m[1], championId: i % 3 ? who.championId : 103, win: i % 3 !== 1, kills: 4 + i, deaths: 3, assists: 6, gameEndedInEarlySurrender: i === 5 }] },
    });
  }
  if ((m = /^\/lol\/champion-mastery\/v4\/champion-masteries\/by-puuid\/(.+)\/by-champion\/(\d+)$/.exec(p))) {
    if (m[1] === 'puuid-e2') return send(res, 404, {});
    return send(res, 200, { championId: Number(m[2]), championLevel: 9, championPoints: m[1] === ME ? 182000 : 23000, lastPlayTime: 0 });
  }
  if ((m = /^\/lol\/spectator\/v5\/active-games\/by-summoner\/(.+)$/.exec(p))) {
    if (world.phase !== 'InProgress') return send(res, 404, {});
    return send(res, 200, { gameId: 77, gameQueueConfigId: 420, participants: team.map((t) => ({ ...t, bot: false })) });
  }
  return send(res, 404, {});
});
const riotPort = await listen(riot);
const riotBase = `http://127.0.0.1:${riotPort}`;

// ---- Uygulamayı başlat ----
const userData = path.join(tmp, 'userdata');
const electronPath = (await import('electron')).default;
const app = await electron.launch({
  executablePath: electronPath,
  args: ['--no-sandbox', root],
  env: {
    ...process.env,
    // Anahtar verilmez: kullanıcı gibi ayarlar ekranından girilir.
    RIOT_API_KEY: '',
    LOL_PATH: lolDir,
    RAPHAEL_LIVE_PORT: String(livePort),
    RAPHAEL_RIOT_BASE_URL: riotBase,
    RAPHAEL_DDRAGON_BASE_URL: riotBase,
    RAPHAEL_USER_DATA: userData,
    RAPHAEL_RETURN_QUIET_MS: String(RETURN_QUIET_MS),
  },
});

const failures = [];
const check = (ok, msg) => {
  console.log(`${ok ? 'OK  ' : 'HATA'} ${msg}`);
  if (!ok) failures.push(msg);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sec = (ms) => (ms / 1000).toFixed(1);

try {
  // İki pencere var (ana pencere ve oyun içi pencere); ana pencereyi adresinden bul.
  let main;
  for (let i = 0; i < 100 && !main; i++) {
    main = app.windows().find((w) => w.url().includes('index.html') && !w.url().includes('overlay=1'));
    if (!main) await new Promise((r) => setTimeout(r, 200));
  }
  if (!main) throw new Error('Ana pencere açılmadı');
  main.on('console', (m) => m.type() === 'error' && console.log('  [renderer]', m.text()));
  await main.setViewportSize({ width: 1180, height: 800 }).catch(() => undefined);

  // 0) İlk açılış: anahtar yok, ayarlar ekranı kendiliğinden açılır
  const KEY = 'RGAPI-00000000-0000-0000-0000-000000000000';
  await main.locator('.pill', { hasText: 'Anahtar yok' }).waitFor({ timeout: 20_000 });
  check(true, 'Anahtar yokken ayarlar ekranı açıldı');
  const keyInput = main.getByLabel('Riot API anahtarı');
  await keyInput.fill('RGAPI-buraya-anahtarin');
  await main.getByRole('button', { name: 'Kaydet', exact: true }).click();
  await main.getByText('Bu bir Riot API anahtarına benzemiyor').waitFor({ timeout: 10_000 });
  check(true, 'Biçimi bozuk anahtar reddedildi');
  await keyInput.fill('RGAPI-11111111-1111-1111-1111-111111111111');
  await main.getByRole('button', { name: 'Kaydet', exact: true }).click();
  await main.getByText('Riot bu anahtarı kabul etmedi').waitFor({ timeout: 10_000 });
  check(true, 'Riot\'un reddettiği (süresi dolmuş) anahtar kaydedilmedi');
  await app.evaluate(async ({ clipboard }, key) => clipboard.writeText(`Your key: ${key}`), KEY);
  await main.getByRole('button', { name: 'Panodan yapıştır' }).click();
  await main.locator('#anahtar .pill', { hasText: 'Çalışıyor' }).waitFor({ timeout: 10_000 });
  check(true, 'Panodaki anahtar alındı ve çalışıyor');
  const saved = JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8'));
  if (saved.apiKey?.encrypted) check(!JSON.stringify(saved).includes(KEY), 'Anahtar ayar dosyasında şifreli');
  else console.log('     (bu ortamda şifreleme yok; Windows\'ta DPAPI ile şifrelenir)');
  check((await main.locator('main').innerText()).includes('Ctrl + Z'), 'Varsayılan oyun içi pencere kısayolu Ctrl + Z');
  const updateText = await main.locator('#guncelleme').innerText();
  check(updateText.includes('Otomatik güncelleme yok') && updateText.includes('npm start'), 'Kaynak koddan çalışırken güncelleme bölümü kurulum dosyasını anlatıyor');
  check(await main.getByRole('button', { name: 'Güncellemeleri denetle' }).isDisabled(), 'Kaynak koddan çalışırken "Güncellemeleri denetle" kapalı');
  await main.screenshot({ path: path.join(outDir, '0-ayarlar.png') });

  // 0b) Dünya maçları tarayıcısı: anahtar girilince ayrı arka plan işleminde başlar
  const scanPanel = main.locator('#dunya');
  await scanPanel.locator('.pill', { hasText: 'Çalışıyor' }).waitFor({ timeout: 30_000 });
  await main.waitForFunction(() => /Bugün\s+[1-9]/.test(document.querySelector('#dunya')?.textContent ?? ''), null, { timeout: 40_000 });
  check(true, 'Dünya maçları tarayıcısı ayrı işlemde çalıştı ve maç indirdi');
  const dbFile = path.join(userData, 'world', 'matches.db');
  check(fs.existsSync(dbFile), 'Veritabanı %APPDATA%\\raphael\\world\\matches.db altında oluştu');
  check(new Set(scanCalls.map((c) => c.host)).size >= 8, `Tarayıcı birden çok bölgeye istek attı (${new Set(scanCalls.map((c) => c.host)).size} adres)`);
  await main.waitForFunction(() => /Bu yama\s+[\d.]+\s+maç,\s+[1-9]/.test(document.querySelector('#dunya')?.textContent ?? ''), null, { timeout: 40_000 });
  const scanText = await scanPanel.innerText();
  check(/Güncel yama 16\.3/.test(scanText), 'Ayarlar güncel yamayı gösteriyor (16.3)');
  check(true, `Timeline'lar indirilip saklandı (${scanTimelines.size})`);
  await scanPanel.scrollIntoViewIfNeeded();
  await main.screenshot({ path: path.join(outDir, '0b-dunya-maclari.png') });
  await main.getByRole('button', { name: '← Geri' }).click();

  // 1) Lobi
  await main.getByText("Client'a bağlandım").waitFor({ timeout: 20_000 });
  check(true, 'Client bulundu (lockfile ile)');
  const hotkeyRegistered = () => app.evaluate(({ globalShortcut }) => globalShortcut.isRegistered('Control+Z'));
  check(!(await hotkeyRegistered()), 'Oyun dışında Ctrl+Z kaydedilmedi (diğer programlarda geri alma çalışır)');

  // 1b) Client açılınca tarayıcı kendi bölgende RETURN_QUIET_MS boyunca istek atmaz (kota penceresi boşalsın, seçim
  // ekranına kadar sana yer kalsın), diğer bölgelerde hemen başlar. Sonra kendi bölgende de sürer; seçim ekranındaki
  // duruşun görülebilmesi için o istekler başlayana kadar beklenir.
  for (let i = 0; i < 160 && !scanCalls.some((c) => c.host === 'europe' && c.t > Date.now() - 5000); i++) await sleep(250);
  const firstScanAt = Math.min(...scanCalls.map((c) => c.t));
  // Client'ın "bağlı" sayılması ilk yanıttan birkaç ms sonra; havadaki bir istek için 2 sn pay.
  const homeAfterConnect = scanCalls.filter((c) => isHome(c.host) && c.t > lcuFirstAt + 2000).map((c) => c.t);
  const firstHomeAt = homeAfterConnect.length ? Math.min(...homeAfterConnect) : Infinity;
  check(firstScanAt < lcuFirstAt + RETURN_QUIET_MS - 3000, `Tarayıcı client açıldıktan ${sec(firstScanAt - lcuFirstAt)} sn sonra başladı (aşağıdaki kontrol anlamlı)`);
  check(
    Number.isFinite(firstHomeAt) && firstHomeAt >= lcuFirstAt + RETURN_QUIET_MS - 250,
    `Client açılınca tarayıcı kendi bölgende ${sec(RETURN_QUIET_MS)} sn bekledi, sonra devam etti (ilk istek ${sec(firstHomeAt - lcuFirstAt)} sn sonra)`,
  );

  // 2) Dereceli seçim ekranı
  world.phase = 'ChampSelect';
  const champSelectAt = Date.now();
  await main.getByText('cankut#TR1').waitFor({ timeout: 15_000 });
  await main.getByText('Duo#TR1').waitFor({ timeout: 15_000 });
  await main.getByText('Main (182k puan)').waitFor({ timeout: 15_000 });
  const csText = await main.locator('main').innerText();
  check(csText.includes('Takım arkadaşı 1') && csText.includes('Takım arkadaşı 4'), 'Gizli oyuncular "Takım arkadaşı N" olarak görünüyor');
  check(!csText.includes('Sizinti'), 'Gizli oyuncunun adı client\'tan sorulmadı');
  check(!riotCalls.some((c) => HIDDEN_IN_RIOT_CALLS.some((h) => c.includes(h))), 'Seçim ekranında gizli oyuncular için Riot API\'ye hiç istek atılmadı');
  check(riotCalls.some((c) => c.includes('/accounts/by-riot-id/cankut/TR1')), 'Kendi Riot API kimliğin Riot ID\'nden (account-v1) bulundu');
  check(csText.includes('Garen') && csText.includes('Zed'), 'Rakip seçimleri görünüyor');
  check(csText.includes('Yasuo'), 'Yasaklar görünüyor');
  check((await main.locator('.comp h2').count()) === 1 && csText.includes('Üst · Aatrox · Juggernaut'), 'Kompozisyon analizi ve sınıflar görünüyor');
  check(csText.includes('Ahri · Patlama büyücüsü (muhtemel)'), 'Kilitlenmemiş seçim "muhtemel" yazıyor');

  // Seçim sırası: her adımda analiz 1 saniye içinde değişmeli.
  // Arayüzün güvenlik politikası metinden kod çalıştırmayı yasaklıyor; koşullar fonksiyon olarak verilir.
  const timed = async (label, change, condition, arg) => {
    const t0 = Date.now();
    change();
    try {
      await main.waitForFunction(condition, arg, { timeout: 5000, polling: 25 });
      const ms = Date.now() - t0;
      check(ms < 1000, `${label}: ${ms} ms`);
    } catch (e) {
      check(false, `${label}: 5 sn içinde görünmedi (${String(e).slice(0, 120)})`);
    }
  };
  const noteShown = (rule) => !!document.querySelector(`[data-rule="${rule}"]`);
  const noteGone = (rule) => !document.querySelector(`[data-rule="${rule}"]`);
  const textShown = (t) => document.body.innerText.includes(t);
  await timed('Rakip Vi kilitledi, "suikastçı ya da dalıcı" uyarısı çıktı', () => (champSelect.theirTeam[1].championId = 254), noteShown, 'divers');
  await timed(
    'Duo Talon üzerinde, alt Jinx kilitledi, "hasarın çoğu fiziksel" uyarısı çıktı',
    () => {
      champSelect.myTeam[2].championPickIntent = 91;
      champSelect.myTeam[3].championId = 222;
    },
    noteShown,
    'one-damage-type',
  );
  check(await main.locator('[data-rule="one-damage-type"].tentative').count() === 1, 'Kilitlenmemiş seçime dayanan uyarı soluk');
  await main.locator('.comp').screenshot({ path: path.join(outDir, '1a-kompozisyon.png') });
  await timed('Duo Syndra kilitledi, uyarı kalktı', () => (champSelect.myTeam[2].championId = 134), noteGone, 'one-damage-type');
  await timed(
    'Rakip Leona ve Caitlyn kilitledi, roller tahmin edildi',
    () => {
      champSelect.theirTeam[3].championId = 89;
      champSelect.theirTeam[4].championId = 51;
    },
    textShown,
    'Öncü tank · muhtemelen destek',
  );
  const finalText = await main.locator('main').innerText();
  check(finalText.includes('Rakipte 2 suikastçı ya da dalıcı var (Vi, Zed)'), 'Uyarı hangi şampiyonlara dayandığını yazıyor');
  check(finalText.includes('Juggernaut · muhtemelen üst'), 'Rakip Garen için rol tahmini üst');
  const leaked = [...HIDDEN, LCU_HIDDEN, ...team.filter((t) => HIDDEN.includes(t.puuid)).map((t) => t.riotId), 'Sizinti'].filter((x) => finalText.includes(x));
  check(leaked.length === 0, 'Seçim ekranında gizli oyunculardan hiçbir ad ya da kimlik görünmüyor');
  check(!riotCalls.some((c) => HIDDEN_IN_RIOT_CALLS.some((h) => c.includes(h))), 'Seçim sırası boyunca gizli oyuncular için Riot API\'ye istek atılmadı');
  await main.screenshot({ path: path.join(outDir, '1-secim-ekrani.png'), fullPage: true });

  // 2b) Dünya tarayıcısı seçim ekranında kendi bölgendeki kotayı sana bırakır
  await new Promise((r) => setTimeout(r, Math.max(0, champSelectAt + 5000 - Date.now())));
  // Aşama değişikliği ana döngüyle (2 sn'de bir) fark edilir; havadaki bir istek için 3 sn pay.
  check(scanCalls.some((c) => c.host === 'europe' && c.t > champSelectAt - 15_000 && c.t <= champSelectAt), 'Seçimden hemen önce tarayıcı Avrupa\'ya istek atıyordu (aşağıdaki kontrol anlamlı)');
  const homeDuringCs = scanCalls.filter((c) => c.t > champSelectAt + 3000 && (c.host === 'europe' || c.host === 'tr1'));
  check(homeDuringCs.length === 0, `Seçim ekranında tarayıcı kendi bölgene (Avrupa/TR) istek atmadı (${homeDuringCs.length})`);

  // 3) Yükleme ekranı (oyun API'si henüz kapalı)
  world.phase = 'InProgress';
  const gameAt = Date.now();
  const loadStart = Date.now();
  await main.locator('.notice', { hasText: 'Yükleme ekranı' }).waitFor({ timeout: 15_000 });
  await main.getByText('Golge#TR1').waitFor({ timeout: 15_000 });
  await main.waitForFunction(
    () => !document.body.innerText.includes('Yükleniyor...') && ![...document.querySelectorAll('.stat .value')].some((e) => e.textContent === '...'),
    null,
    { timeout: 60_000 },
  );
  const loadSecs = (Date.now() - loadStart) / 1000;
  check(loadSecs < 30, `10 oyuncunun tüm verisi ${loadSecs.toFixed(1)} sn'de geldi (API sınırına takılmadan)`);
  const loadText = await main.locator('main').innerText();
  check(team.every((t) => loadText.includes(t.riotId)), 'Yükleme ekranında 10 oyuncunun hepsi görünüyor');
  check(loadText.includes('Bu şampiyonu hiç oynamamış'), 'Ustalık 404 ise "hiç oynamamış" etiketi');
  check(riotCalls.filter((c) => c.includes('/spectator/')).length >= 1, 'Spectator ile maç bulundu');
  await main.screenshot({ path: path.join(outDir, '2-yukleme-ekrani.png') });

  // 4) Oyun başladı
  world.live = true;
  await main.getByText('Eşya altını farkı').waitFor({ timeout: 15_000 });
  const liveText = await main.locator('main').innerText();
  check(liveText.includes('10:12'), 'Oyun saati görünüyor');
  // Son ejderha 400. sn'de öldü, 5 dk sonra (700. sn) doğar; oyun 612,5. sn'de: 1:27 kaldı.
  check(liveText.includes('Ejderha: 1:27'), 'Ejderha sayacı doğru (1:27)');
  await main.screenshot({ path: path.join(outDir, '3-oyun-ici.png') });

  // Oyun içi pencere
  await new Promise((r) => setTimeout(r, 1500));
  check(await hotkeyRegistered(), 'Oyun sırasında Ctrl+Z oyun içi pencere için kaydedildi');
  const overlayVisible = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => !w.isFocusable() && w.isVisible()));
  check(overlayVisible, 'Oyun içi pencere oyun başlayınca açıldı');
  const overlay = app.windows().find((w) => w.url().includes('overlay=1'));
  if (overlay) {
    await overlay.getByText('Rakipler').waitFor({ timeout: 10_000 });
    const ovText = await overlay.locator('body').innerText();
    check(ovText.includes('Garen') && ovText.includes('13 sn'), 'Oyun içi pencerede rakipler ve ölüm sayacı (12,4 sn → 13 sn) var');
    await overlay.screenshot({ path: path.join(outDir, '4-oyun-ici-pencere.png') });
  } else check(false, 'Oyun içi pencere bulunamadı');

  // Maç sırasında kendi bölgen durur; diğer bölgelerin kotası seninkinden ayrı, onlar sürer (3 Aralık kararı).
  for (let i = 0; i < 40 && !scanCalls.some((c) => c.t > gameAt + 3000 && OTHER_ROUTES.includes(c.host)); i++) await sleep(250);
  const scanInGame = scanCalls.filter((c) => c.t > gameAt + 3000);
  const homeInGame = scanInGame.filter((c) => isHome(c.host));
  check(homeInGame.length === 0, `Maç sırasında tarayıcı kendi bölgene (Avrupa/TR) istek atmadı (${homeInGame.length})`);
  const otherInGame = scanInGame.filter((c) => OTHER_ROUTES.includes(c.host));
  check(otherInGame.length > 0, `Maç sırasında diğer bölgeler taramaya devam etti (${otherInGame.length} istek)`);

  // 5) Oyun bitti
  world.live = false;
  world.phase = 'EndOfGame';
  await main.getByText("Client'a bağlandım").waitFor({ timeout: 15_000 });
  const hidden = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => w.isFocusable() || !w.isVisible()));
  check(hidden, 'Oyun bitince oyun içi pencere kapandı');
  await new Promise((r) => setTimeout(r, 2500));
  check(!(await hotkeyRegistered()), 'Oyun bitince Ctrl+Z bırakıldı');
  const endAt = Date.now();
  for (let i = 0; i < 40 && !scanCalls.some((c) => c.t > endAt && c.host === 'europe'); i++) await new Promise((r) => setTimeout(r, 250));
  check(scanCalls.some((c) => c.t > endAt && c.host === 'europe'), 'Maç bitince tarayıcı kendi bölgende devam etti');

  // Pencereyi kapatınca uygulama sistem tepsisinde çalışmaya devam eder (tepsi olan ortamlarda)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isFocusable())?.close());
  await new Promise((r) => setTimeout(r, 500));
  const mainAlive = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.isFocusable()).map((w) => w.isVisible()));
  console.log(`     Ana pencere kapatılınca: ${mainAlive.length ? (mainAlive[0] ? 'açık' : 'gizlendi, tepside çalışıyor') : 'uygulama kapandı (bu ortamda tepsi yok)'}`);

  check(lcuUnauthorized === 0, 'Client\'a her istekte doğru şifre gönderildi');
  check(lcuIdCalls.length === 0, `Riot API'ye client'ın (LCU) PUUID'i hiç gitmedi (${lcuIdCalls.length})`);
  check(scanLimited === 0, `Tarayıcı hiç kota aşımı (429) almadı (${scanCalls.length} istek)`);
  check(scanDownloads.size > 0 && Math.max(...scanDownloads.values()) === 1, `Her maç bir kez indirildi (${scanDownloads.size} maç)`);
  check(scanTimelines.size > 0 && Math.max(...scanTimelines.values()) === 1, `Her timeline bir kez indirildi (${scanTimelines.size} timeline)`);
  check([...scanTimelines.keys()].every((id) => scanDownloads.has(id)), "Timeline'ı yalnız indirilen maçların istendi");
  const log = fs.readFileSync(path.join(userData, 'raphael.log'), 'utf8');
  check(!log.includes('ERROR'), 'Günlükte hata yok');
  check(log.includes('bilgisayarın uykuya geçmesi engellendi'), 'Tarama sürerken bilgisayarın uykuya geçmesi engellendi');
  check(!log.includes('RGAPI-'), 'API anahtarı günlüğe yazılmadı');
  console.log(`Riot API isteği: ${riotCalls.filter((c) => c.startsWith('/lol') || c.startsWith('/riot')).length}`);
} catch (e) {
  failures.push(String(e));
  console.error(e);
  try {
    const w = app.windows().find((x) => !x.url().includes('overlay=1'));
    console.log(await w.locator('body').innerText());
    await w.screenshot({ path: path.join(outDir, 'hata.png'), timeout: 5000 });
  } catch {
    // önemsiz
  }
} finally {
  await app.evaluate(({ app: a }) => a.quit()).catch(() => undefined);
  await app.close().catch(() => undefined);
  lcu.close();
  liveServer.close();
  riot.close();
}

console.log(failures.length ? `\n${failures.length} kontrol başarısız` : '\nTüm kontroller geçti');
process.exit(failures.length ? 1 : 0);

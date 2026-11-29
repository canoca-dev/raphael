import {
  app,
  BrowserWindow,
  clipboard,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  safeStorage,
  screen,
  shell,
  Tray,
  type NativeImage,
  type Rectangle,
} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_OVERLAY_HOTKEY, hotkeyProblem, MOVE_HOTKEY, normalizeHotkey } from '../shared/hotkey';
import { RIOT_PORTAL_URL } from '../shared/riot';
import { isRouteId, normalizeScannerSettings, type ScannerSettings } from '../shared/scanner';
import type { ActionResult, AppInfo, AppOptions, AppState, GameWindowMode, KeyStatus, UpdateInfo } from '../shared/types';
import { loadChampionTable } from './champdata';
import { DDragon } from './ddragon';
import { Engine } from './engine';
import { buildConfig, cleanKey, findKeyInText, loadEnv, type Config } from './env';
import { Lcu, LcuLocator } from './lcu';
import { fetchLiveData } from './live';
import { initLog, log, logFile } from './log';
import { MatchStore } from './matchstore';
import { RiotApi, type RiotError } from './riot';
import { ScannerHost } from './scanner/host';
import { maskKey, SettingsStore } from './settings';
import { RELEASES_URL, UpdateManager } from './updater';
import { readGameWindowMode, WINDOW_MODE_NAMES } from './windowmode';

const APP_ID = 'com.canoca.raphael';
const OVERLAY_SIZE = { width: 340, height: 470 };
// Oyun içi pencere açıkken en üste yeniden alınma aralığı (bkz. raiseOverlay).
const OVERLAY_RAISE_MS = 2000;
const KEY_CHECK_INTERVAL_MS = 30 * 60_000;
// Windows açılışında --hidden ile başlatılır: pencere açılmaz, sistem tepsisinde bekler.
// Arka plandayken kendiliğinden kurulan güncellemeden sonra da yine gizli açılır (bkz. HIDDEN_MARKER).
let startHidden = process.argv.includes('--hidden');
const HIDDEN_MARKER = 'start-hidden-after-update';
// Güncellemeyi kendiliğinden kurmak için uygun client ekranları (sıra, seçim, oyun ve yükleme değil).
const UPDATE_SAFE_PHASES = new Set(['None', 'Lobby', 'EndOfGame']);

let settings: SettingsStore;
let envConfig: Config;
let locator: LcuLocator;
const ddragon = new DDragon();
let lastDdragonAttempt = -Infinity;
let engine: Engine;
let matchStore: MatchStore | undefined;
let scanner: ScannerHost | undefined;

let mainWindow: BrowserWindow | null = null;
let overlayWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let overlayEnabled = true;
let overlayMoving = false;
let wasInGame = false;
let overlayRaiseTimer: ReturnType<typeof setInterval> | undefined;
// Oyunun pencere modu: Tam ekranda oyun içi pencere oyunun arkasında kalır (bkz. windowmode.ts).
let lolInstallDir: string | undefined;
let gameWindowMode: GameWindowMode = 'unknown';
let windowModeReading = false;
let fullscreenNotified = false; // bu oyunda Tam ekran bildirimi gösterildi mi
let lastPhase = 'None';
let lastClient: AppState['client'] = 'disconnected';

// Riot API anahtarı
let riot: RiotApi | null = null;
let apiKey: string | undefined;
let keySource: 'settings' | 'env' | undefined;
let keySavedAt: number | undefined;
let keyStatus: KeyStatus = 'none';
let keyNotice: string | undefined;
let keyNoticeTimer: ReturnType<typeof setTimeout> | undefined;
let notifiedInvalidKey: string | undefined;
let rejectedClipboardKey: string | undefined;
let clipboardBusy = false;

// Oyun içi pencere kısayolu: yalnızca oyun sırasında kaydedilir, böylece Ctrl+Z
// oyun dışında diğer programlarda geri alma olarak çalışmaya devam eder.
let hotkey = DEFAULT_OVERLAY_HOTKEY;
let hotkeyActive = false;
let hotkeyError: string | undefined;
let hotkeyRetryAt = 0;

let updates: UpdateManager | undefined;
let update: UpdateInfo = { state: 'idle' };

// ---- Ayarlar ve anahtar ----

function loadEnvConfig() {
  const { values, file, raw } = loadEnv([app.getAppPath(), process.cwd(), app.getPath('userData')]);
  envConfig = buildConfig(values, process.env, file, raw);
  log('info', `.env: ${file ?? 'yok'}, bölge ${envConfig.platform}/${envConfig.region}`);
}

function makeRiot(key: string, report: boolean): RiotApi {
  const testBase = process.env.RAPHAEL_RIOT_BASE_URL; // yalnızca otomatik testler için
  return new RiotApi(key, {
    platform: envConfig.platform,
    region: envConfig.region,
    baseUrl: testBase ? () => testBase : undefined,
    onResult: report ? onRiotResult : undefined,
  });
}

function onRiotResult(err?: RiotError) {
  engine.reportApiResult(err);
  if (!err || err.status === 404) setKeyStatus('ok');
  else if (err.status === 401 || err.status === 403) {
    if (keySource === 'settings' && envFallbackTried !== apiKey) void checkActiveKey();
    else setKeyStatus('invalid');
  }
}

/**
 * Ayarlardaki anahtar önceliklidir; yoksa .env kullanılır. İkisi farklıysa ve .env, anahtar Ayarlar'a
 * kaydedildikten sonra değiştiyse .env'deki daha yenidir (ör. kalıcı anahtar .env'e yazıldı).
 */
async function loadKey() {
  const stored = await settings.getApiKey();
  const savedAt = settings.get('apiKey')?.savedAt;
  if (stored && !(envConfig.apiKey && envConfig.apiKey !== stored && envChangedAfter(savedAt))) applyKey(stored, 'settings', savedAt);
  else applyKey(envConfig.apiKey, envConfig.apiKey ? 'env' : undefined);
}

function envChangedAfter(ms: number | undefined): boolean {
  if (!envConfig.envFile || !ms) return false;
  try {
    return fs.statSync(envConfig.envFile).mtimeMs > ms;
  } catch {
    return false;
  }
}

function applyKey(key: string | undefined, source: 'settings' | 'env' | undefined, savedAt?: number, knownStatus?: KeyStatus) {
  apiKey = key;
  keySource = key ? source : undefined;
  keySavedAt = key ? savedAt : undefined;
  riot = key ? makeRiot(key, true) : null;
  engine.setRiot(riot);
  syncScanner();
  log('info', `Riot API anahtarı: ${key ? (source === 'settings' ? 'ayarlarda' : '.env içinde') : 'yok'}`);
  if (!key) setKeyStatus('none');
  else if (knownStatus) setKeyStatus(knownStatus);
  else void checkActiveKey(true);
}

async function checkActiveKey(showChecking = false) {
  if (!riot) return;
  const current = riot;
  if (showChecking) setKeyStatus('checking');
  const r = await current.checkKey();
  if (current !== riot) return; // bu sırada anahtar değişti
  if (r === 'invalid' && (await useEnvKeyInstead())) return;
  setKeyStatus(r === 'ok' ? 'ok' : r === 'invalid' ? 'invalid' : r === 'offline' ? 'offline' : 'unknown');
}

/**
 * Ayarlardaki anahtar reddedildiyse ve .env'de çalışan başka bir anahtar varsa ona geçer.
 * Örnek: günlük anahtar Ayarlar'a kaydedilmişti, sonra kalıcı (Personal) anahtar .env'e yazıldı.
 */
let envFallbackTried: string | undefined;
async function useEnvKeyInstead(): Promise<boolean> {
  if (keySource !== 'settings' || !apiKey || envFallbackTried === apiKey) return false;
  const rejected = apiKey;
  envFallbackTried = rejected;
  loadEnvConfig(); // .env uygulama açıkken düzenlenmiş olabilir
  const envKey = envConfig.apiKey;
  if (!envKey || envKey === rejected) return false;
  if ((await makeRiot(envKey, false).checkKey()) !== 'ok' || apiKey !== rejected) return false;
  await settings.setApiKey(undefined);
  applyKey(envKey, 'env', undefined, 'ok');
  log('info', 'Ayarlardaki anahtar reddedildi; .env içindeki çalışan anahtara geçildi');
  setKeyNotice(".env dosyasındaki anahtar çalışıyor ve kullanılıyor; Ayarlar'daki süresi dolmuş anahtar silindi.");
  return true;
}

function setKeyStatus(s: KeyStatus) {
  if (s === keyStatus) return;
  keyStatus = s;
  log('info', `Anahtar durumu: ${s}`);
  syncScanner();
  if (s === 'invalid' && apiKey && notifiedInvalidKey !== apiKey) {
    notifiedInvalidKey = apiKey;
    notify('Riot API anahtarı çalışmıyor', 'Süresi dolmuş olabilir. Yenilemek için tıkla.', () => showMain(true));
  }
  pushApp();
}

function setKeyNotice(text: string | undefined) {
  keyNotice = text;
  clearTimeout(keyNoticeTimer);
  if (text) keyNoticeTimer = setTimeout(() => setKeyNotice(undefined), 20_000);
  pushApp();
}

async function saveKey(input: string): Promise<ActionResult> {
  const key = cleanKey(input);
  if (!key) return { ok: false, message: 'Bu bir Riot API anahtarına benzemiyor. Anahtar "RGAPI-" ile başlar.' };
  const probe = await makeRiot(key, false).checkKey();
  if (probe === 'invalid') {
    return { ok: false, message: 'Riot bu anahtarı kabul etmedi: geçersiz ya da süresi dolmuş. Riot sitesinden yeni anahtar al.' };
  }
  await settings.setApiKey(key);
  rejectedClipboardKey = undefined;
  applyKey(key, 'settings', settings.get('apiKey')?.savedAt, probe === 'ok' ? 'ok' : probe === 'offline' ? 'offline' : 'unknown');
  if (probe === 'offline') return { ok: true, message: "Anahtar kaydedildi. Riot'a şu an ulaşılamadı; internet gelince kullanılacak." };
  if (probe === 'error') return { ok: true, message: 'Anahtar kaydedildi. Riot şu an hata veriyor, birazdan tekrar denenecek.' };
  return { ok: true, message: 'Anahtar çalışıyor ve kaydedildi.' };
}

/**
 * Panodaki anahtarı alır. Anahtar yokken ya da süresi dolmuşken pencere her öne geldiğinde
 * kendiliğinden denenir: kullanıcı Riot sitesinde anahtarı kopyalayıp geri dönünce yeter.
 */
async function takeKeyFromClipboard(manual: boolean): Promise<ActionResult> {
  let text = '';
  try {
    text = await clipboard.readText();
  } catch {
    // pano okunamadı
  }
  const key = findKeyInText(text);
  if (!key) return { ok: false, message: 'Panoda Riot API anahtarı yok. Riot sitesinde anahtarın yanındaki kopyala düğmesine bas.' };
  if (!manual && (key === apiKey || key === rejectedClipboardKey)) return { ok: false };
  if (manual && key === apiKey) return { ok: true, message: 'Panodaki anahtar zaten kullanılıyor.' };
  const result = await saveKey(key);
  if (!result.ok) rejectedClipboardKey = key;
  log('info', `Panodaki anahtar ${result.ok ? 'alındı' : 'çalışmadı'}`);
  if (!manual) setKeyNotice(result.ok ? 'Panodaki yeni anahtar alındı ve çalışıyor.' : 'Panodaki anahtar çalışmıyor; süresi dolmuş olabilir.');
  return result;
}

function maybeTakeKeyFromClipboard() {
  if (clipboardBusy || (keyStatus !== 'none' && keyStatus !== 'invalid')) return;
  clipboardBusy = true;
  void takeKeyFromClipboard(false).finally(() => (clipboardBusy = false));
}

function appInfo(): AppInfo {
  return {
    version: app.getVersion(),
    packaged: app.isPackaged,
    key: { status: keyStatus, masked: maskKey(apiKey), source: keySource, savedAt: keySavedAt, notice: keyNotice },
    hotkey,
    hotkeyActive,
    hotkeyError,
    gameWindowMode,
    openAtLogin: settings.get('openAtLogin') ?? true,
    showOnChampSelect: settings.get('showOnChampSelect') ?? true,
    autoInstallUpdates: settings.get('autoInstallUpdates') ?? true,
    update,
    scanner: { settings: scannerSettings(), status: scanner?.status },
  };
}

// ---- Arayüze durum gönderme ----

function push(state: AppState) {
  const full: AppState = { ...state, overlayMoving, app: appInfo() };
  for (const w of [mainWindow, overlayWindow]) {
    if (w && !w.isDestroyed()) w.webContents.send('state', full);
  }
  updateOverlay(state);
  onTransitions(state);
}

function pushApp() {
  if (engine) push(engine.state);
}

function onTransitions(state: AppState) {
  // Tarayıcı sıra, seçim ve maç sırasında kendi bölgendeki kotayı sana bırakır.
  scanner?.activity({ phase: state.phase, client: state.client, inGame: engine.inGame });
  // Client açıldı: oynamaya başlamadan anahtarı kontrol et, süresi dolduysa hemen haber ver.
  if (state.client === 'connected' && lastClient !== 'connected') void checkActiveKey();
  if (state.phase === 'ChampSelect' && lastPhase !== 'ChampSelect') revealMainWindow();
  // Pencere modu oyun ayarlarından değişebilir; client açılınca ve her ekran değişiminde yeniden okunur.
  if (state.client === 'connected' && (lastClient !== 'connected' || state.phase !== lastPhase)) void refreshWindowMode();
  lastClient = state.client;
  lastPhase = state.phase;
}

function updateOverlay(state: AppState) {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  const shouldShow = overlayMoving || (overlayEnabled && state.game?.stage === 'live');
  if (shouldShow && !overlayWindow.isVisible()) {
    overlayWindow.showInactive();
    raiseOverlay();
  }
  if (!shouldShow && overlayWindow.isVisible()) overlayWindow.hide();
  if (shouldShow && !overlayRaiseTimer) overlayRaiseTimer = setInterval(raiseOverlay, OVERLAY_RAISE_MS);
  if (!shouldShow && overlayRaiseTimer) {
    clearInterval(overlayRaiseTimer);
    overlayRaiseTimer = undefined;
  }
}

/**
 * Oyun içi pencereyi odağı almadan "her zaman üstte" pencerelerin de en üstüne koyar.
 * Oyun penceresinin kendisi de her zaman üstte olabilir; o zaman Windows sırayı en son öne
 * gelen pencereye göre dizer ve gizliyken oluşturulmuş bu pencere oyunun arkasında kalır.
 * Bu yüzden her açılışta ve açıkken birkaç saniyede bir yeniden en üste alınır.
 * Tam ekran (exclusive fullscreen) oyunda bu da yetmez; orada Windows hiçbir pencereyi oyunun
 * üstüne çizmez, oyunun Kenarlıksız modda olması gerekir (bkz. windowmode.ts).
 */
function raiseOverlay() {
  if (!overlayWindow || overlayWindow.isDestroyed() || !overlayWindow.isVisible()) return;
  overlayWindow.setAlwaysOnTop(true, 'screen-saver');
  overlayWindow.moveTop();
}

function toggleOverlay() {
  overlayEnabled = !overlayEnabled;
  updateOverlay(engine.state);
  // Tam ekranda pencere görünmez; kullanıcı kısayola bastığında nedenini bir kez söyle.
  void refreshWindowMode().then(() => {
    if (gameWindowMode !== 'fullscreen' || fullscreenNotified) return;
    fullscreenNotified = true;
    notify(
      'Oyun içi pencere oyunun arkasında kalıyor',
      'Oyun Tam ekran modunda; Windows bu modda başka pencereyi oyunun üstüne çizmiyor. Oyunda Esc ile ayarlara girip görüntü ayarlarında Pencere modunu Kenarlıksız yap.',
      () => showMain(),
    );
  });
}

/** Oyunun pencere modunu kurulum klasöründeki ayar dosyasından okur (yalnız okur). */
async function refreshWindowMode() {
  const dir = lolInstallDir ?? settings.get('lolDir') ?? envConfig.lolPath;
  if (!dir || windowModeReading) return;
  windowModeReading = true;
  try {
    const mode = await readGameWindowMode(dir);
    if (mode !== gameWindowMode) {
      log('info', `Oyunun pencere modu: ${WINDOW_MODE_NAMES[mode]}${mode === 'fullscreen' ? ' (oyun içi pencere oyunun üstünde görünmez)' : ''}`);
      gameWindowMode = mode;
      pushApp();
    }
  } finally {
    windowModeReading = false;
  }
}

// ---- Oyun içi pencere kısayolu ----

/** Electron geçersiz bir kısayolda hata fırlatır; bu durumda da yalnızca false döner. */
function registerShortcut(acc: string, cb: () => void): boolean {
  try {
    return globalShortcut.register(acc, cb);
  } catch (e) {
    log('warn', `Kısayol geçersiz: ${acc} (${(e as Error).message})`);
    return false;
  }
}

function syncOverlayHotkey() {
  const want = engine.inGame;
  if (want && !hotkeyActive && Date.now() >= hotkeyRetryAt) {
    hotkeyActive = registerShortcut(hotkey, toggleOverlay);
    const error = hotkeyActive ? undefined : 'Kısayol kaydedilemedi; başka bir program kullanıyor olabilir. Ayarlar\'dan başka bir tuş seç.';
    if (error && error !== hotkeyError) log('warn', `Kısayol kaydedilemedi: ${hotkey}`);
    hotkeyError = error;
    if (!hotkeyActive) hotkeyRetryAt = Date.now() + 10_000;
    pushApp();
  } else if (!want && hotkeyActive) {
    globalShortcut.unregister(hotkey);
    hotkeyActive = false;
    pushApp();
  }
}

function setHotkey(acc: string): ActionResult {
  const problem = hotkeyProblem(acc);
  if (problem) return { ok: false, message: problem };
  if (acc === hotkey) return { ok: true };
  const wasActive = hotkeyActive;
  if (wasActive) globalShortcut.unregister(hotkey);
  hotkeyActive = false;
  // Kaydedilebiliyor mu diye dene; oyunda değilsek hemen bırak.
  if (!registerShortcut(acc, toggleOverlay)) {
    if (wasActive) hotkeyActive = registerShortcut(hotkey, toggleOverlay);
    return { ok: false, message: 'Bu kısayolu başka bir program kullanıyor, başka bir tuş seç.' };
  }
  if (engine.inGame) hotkeyActive = true;
  else globalShortcut.unregister(acc);
  hotkey = acc;
  hotkeyError = undefined;
  hotkeyRetryAt = 0;
  settings.set({ hotkey: acc });
  log('info', `Oyun içi pencere kısayolu: ${acc}`);
  pushApp();
  return { ok: true };
}

// ---- Oyun içi pencerenin konumu (kullanıcı taşıyabilir, konum saklanır) ----

function loadOverlayBounds(): Rectangle {
  const { workArea } = screen.getPrimaryDisplay();
  const fallback = {
    ...OVERLAY_SIZE,
    x: workArea.x + workArea.width - OVERLAY_SIZE.width - 12,
    y: workArea.y + 120,
  };
  const saved = settings.get('overlayBounds');
  if (saved && screen.getAllDisplays().some((d) => rectInside(saved, d.workArea))) return { ...saved, ...OVERLAY_SIZE };
  return fallback;
}

function rectInside(r: Rectangle, area: Rectangle) {
  return r.x >= area.x - 50 && r.y >= area.y - 50 && r.x + 50 <= area.x + area.width && r.y + 50 <= area.y + area.height;
}

function setOverlayMoving(moving: boolean) {
  if (!overlayWindow) return;
  overlayMoving = moving;
  overlayWindow.setIgnoreMouseEvents(!moving);
  overlayWindow.setFocusable(moving);
  if (!moving) settings.set({ overlayBounds: overlayWindow.getBounds() });
  updateTrayMenu();
  pushApp();
}

// ---- Pencereler, sistem tepsisi, bildirimler ----

function assetPath(name: string) {
  return path.join(app.getAppPath(), 'assets', name);
}

function loadImage(name: string, retina?: string): NativeImage {
  try {
    // fs ile okunur: kurulu uygulamada dosyalar app.asar arşivinin içinde.
    const img = nativeImage.createFromBuffer(fs.readFileSync(assetPath(name)));
    if (retina) img.addRepresentation({ scaleFactor: 2, buffer: fs.readFileSync(assetPath(retina)) });
    return img;
  } catch {
    return nativeImage.createEmpty();
  }
}

function harden(win: BrowserWindow) {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

function loadPage(win: BrowserWindow, query: Record<string, string> = {}) {
  void win.loadFile(path.join(__dirname, '../../dist/index.html'), { query });
}

function createWindows() {
  const webPreferences = {
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  };

  mainWindow = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 760,
    minHeight: 520,
    show: !startHidden,
    backgroundColor: '#0f1419',
    title: 'Raphael',
    icon: loadImage('icon.png'),
    autoHideMenuBar: true,
    webPreferences,
  });
  harden(mainWindow);
  loadPage(mainWindow);
  // Kapatınca uygulama arka planda (sistem tepsisinde) çalışmaya devam eder.
  mainWindow.on('close', (e) => {
    if (quitting || !tray) return;
    e.preventDefault();
    mainWindow?.hide();
    if (!settings.get('trayHintShown')) {
      settings.set({ trayHintShown: true });
      notify('Raphael arka planda çalışıyor', 'Saatin yanındaki simgeden açabilirsin. Tamamen kapatmak için simgeye sağ tıklayıp Çıkış de.');
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    if (!quitting) app.quit();
  });
  mainWindow.on('focus', maybeTakeKeyFromClipboard);

  // Oyun içi pencere: her zaman üstte, tıklamalar oyuna geçer.
  // Tam ekran modda oyunun üstünde görünmez; oyunu "Kenarlıksız" modda açmak gerekir.
  // Raphael oyunun Config klasöründen modu okuyup Tam ekransa uyarır (refreshWindowMode).
  overlayWindow = new BrowserWindow({
    ...loadOverlayBounds(),
    frame: false,
    transparent: true,
    resizable: false,
    skipTaskbar: true,
    focusable: false,
    show: false,
    alwaysOnTop: true,
    hasShadow: false,
    webPreferences,
  });
  overlayWindow.setAlwaysOnTop(true, 'screen-saver');
  overlayWindow.setIgnoreMouseEvents(true);
  harden(overlayWindow);
  loadPage(overlayWindow, { overlay: '1' });
}

function showMain(openSettings = false) {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (openSettings) mainWindow.webContents.send('ui:open-settings');
}

/** Şampiyon seçimi başlayınca pencereyi öne getirir (odağı client'tan çalmadan). */
function revealMainWindow() {
  if (!mainWindow || !(settings.get('showOnChampSelect') ?? true)) return;
  if (!mainWindow.isVisible() || mainWindow.isMinimized()) {
    mainWindow.showInactive();
    mainWindow.moveTop();
  }
}

function createTray() {
  try {
    tray = new Tray(loadImage('tray.png', 'tray@2x.png'));
  } catch (e) {
    log('warn', `Sistem tepsisi simgesi oluşturulamadı: ${(e as Error).message}`);
    tray = null;
    return;
  }
  tray.setToolTip('Raphael');
  tray.on('click', () => showMain());
  updateTrayMenu();
}

function updateTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Raphael'i aç", click: () => showMain() },
      { label: 'Ayarlar', click: () => showMain(true) },
      { label: overlayMoving ? 'Oyun içi pencereyi taşımayı bitir' : 'Oyun içi pencereyi taşı', click: () => setOverlayMoving(!overlayMoving) },
      ...(update.state === 'ready'
        ? [{ label: `Güncellemeyi kur (${update.version})`, click: () => updates?.install() }]
        : updates
          ? [{ label: 'Güncellemeleri denetle', enabled: update.state !== 'checking' && update.state !== 'downloading', click: checkUpdatesFromTray }]
          : []),
      { type: 'separator' as const },
      {
        label: 'Çıkış',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
}

function notify(title: string, body: string, onClick?: () => void) {
  try {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title, body, icon: loadImage('icon.png') });
    if (onClick) n.on('click', onClick);
    n.show();
  } catch (e) {
    log('warn', `Bildirim gösterilemedi: ${(e as Error).message}`);
  }
}

// ---- Windows açılışında başlama ----

function applyLoginItem() {
  if (!app.isPackaged || process.platform !== 'win32') return;
  const openAtLogin = settings.get('openAtLogin') ?? true;
  try {
    app.setLoginItemSettings({ openAtLogin, path: process.execPath, args: ['--hidden'], name: 'Raphael' });
  } catch (e) {
    log('warn', `Otomatik başlatma ayarlanamadı: ${(e as Error).message}`);
  }
}

function setOptions(o: AppOptions) {
  const patch: Partial<{ openAtLogin: boolean; showOnChampSelect: boolean; autoInstallUpdates: boolean }> = {};
  if (typeof o?.openAtLogin === 'boolean') patch.openAtLogin = o.openAtLogin;
  if (typeof o?.showOnChampSelect === 'boolean') patch.showOnChampSelect = o.showOnChampSelect;
  if (typeof o?.autoInstallUpdates === 'boolean') patch.autoInstallUpdates = o.autoInstallUpdates;
  settings.set(patch);
  if ('openAtLogin' in patch) applyLoginItem();
  pushApp();
}

// ---- Dünya maçları tarayıcısı (ayrı arka plan işlemi) ----

function scannerSettings(): ScannerSettings {
  return normalizeScannerSettings(settings.get('scanner'));
}

function scannerDir() {
  return path.join(app.getPath('userData'), 'world');
}

function startScanner() {
  scanner = new ScannerHost({
    modulePath: path.join(__dirname, 'scanner', 'worker.js'),
    init: {
      type: 'init',
      dbPath: path.join(scannerDir(), 'matches.db'),
      home: { platform: envConfig.platform, region: envConfig.region },
      testBaseUrl: process.env.RAPHAEL_RIOT_BASE_URL, // yalnızca otomatik testler için
      debugDir: envConfig.debug ? path.join(app.getPath('userData'), 'debug') : undefined,
    },
    onStatus: pushApp,
    // Tarayıcı 403 aldı ve anahtarı yokladı: ana süreç de kendi kontrolünü yapsın, bildirim göstersin.
    onKeyRejected: () => void checkActiveKey(true).finally(syncScanner),
    log,
  });
  scanner.start();
  syncScanner();
}

function syncScanner() {
  scanner?.configure(apiKey, scannerSettings(), keyStatus);
}

function setScanner(patch: unknown): ActionResult {
  if (!patch || typeof patch !== 'object') return { ok: false, message: 'Geçersiz ayar.' };
  const p = patch as Record<string, unknown>;
  const cur = scannerSettings();
  const next: Partial<ScannerSettings> = { ...cur };
  if (typeof p.enabled === 'boolean') next.enabled = p.enabled;
  if (typeof p.pauseInGame === 'boolean') next.pauseInGame = p.pauseInGame;
  if (typeof p.keepAwake === 'boolean') next.keepAwake = p.keepAwake;
  if (Array.isArray(p.routes)) next.routes = p.routes.filter(isRouteId);
  if (p.diskLimitGb !== undefined) {
    const gb = Number(p.diskLimitGb);
    if (!Number.isFinite(gb)) return { ok: false, message: 'Disk sınırı bir sayı olmalı.' };
    next.diskLimitGb = gb;
  }
  const normalized = normalizeScannerSettings(next);
  settings.set({ scanner: normalized });
  log('info', `Tarayıcı ayarı: ${normalized.enabled ? 'açık' : 'kapalı'}, bölgeler ${normalized.routes.join(',') || 'yok'}, maçta dur ${normalized.pauseInGame}, uyutma ${normalized.keepAwake}, disk ${normalized.diskLimitGb} GB`);
  syncScanner();
  pushApp();
  return { ok: true };
}

// ---- Otomatik güncelleme (GitHub Releases) ----

/** Güncellemeyi kendiliğinden kurmak için uygun an: oyunda, sırada, seçimde değil; kullanıcı Raphael'e bakmıyor. */
function idleForUpdate() {
  const s = engine.state;
  if (engine.inGame || s.game) return false;
  if (s.client === 'connected' && !UPDATE_SAFE_PHASES.has(s.phase)) return false;
  if (overlayMoving) return false;
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused()) return false;
  return true;
}

function hiddenMarkerPath() {
  return path.join(app.getPath('userData'), HIDDEN_MARKER);
}

/** Güncellemeden sonraki ilk açılışta işaret varsa (10 dakikadan eski değilse) pencere açılmaz. */
function consumeHiddenMarker(): boolean {
  try {
    const at = Number(fs.readFileSync(hiddenMarkerPath(), 'utf8'));
    fs.rmSync(hiddenMarkerPath(), { force: true });
    return Number.isFinite(at) && Date.now() - at < 10 * 60_000;
  } catch {
    return false;
  }
}

/** Kurulu sürüm değiştiyse (güncelleme kurulduysa) bir kez haber verir. */
function noteVersionChange() {
  const current = app.getVersion();
  const previous = settings.get('lastRunVersion');
  if (previous !== current) settings.set({ lastRunVersion: current });
  if (app.isPackaged && previous && previous !== current) {
    log('info', `Güncellendi: ${previous} → ${current}`);
    notify(`Raphael ${current} sürümüne güncellendi`, 'Yenilikleri Ayarlar > Güncelleme bölümünden ya da GitHub sürümler sayfasından görebilirsin.', () => showMain(true));
  }
}

/** Tepsiden denetlenince pencere kapalı olabilir: sonucu bildirimle söyler. */
function checkUpdatesFromTray() {
  void updates?.check(true).then((r) => {
    if (r.message) notify(r.ok ? 'Raphael güncelleme' : 'Güncelleme denetlenemedi', r.message, () => showMain(true));
  });
}

async function initUpdater() {
  if (!app.isPackaged || process.env.RAPHAEL_NO_UPDATE === '1') {
    update = { state: 'unsupported' };
    return;
  }
  try {
    const { autoUpdater } = await import('electron-updater');
    autoUpdater.logger = {
      info: (m: unknown) => log('info', `Güncelleme: ${String(m)}`),
      warn: (m: unknown) => log('warn', `Güncelleme: ${String(m)}`),
      error: (m: unknown) => log('warn', `Güncelleme hatası: ${String(m)}`),
      debug: () => undefined,
    };
    updates = new UpdateManager({
      updater: autoUpdater,
      isIdle: idleForUpdate,
      autoInstall: () => settings.get('autoInstallUpdates') ?? true,
      beforeInstall: () => {
        quitting = true;
        // Pencere gizliyse (Raphael arka plandaysa) yeni sürüm de tepside, pencere açmadan başlasın.
        if (!mainWindow?.isVisible()) {
          try {
            fs.writeFileSync(hiddenMarkerPath(), String(Date.now()));
          } catch (e) {
            log('warn', `Güncelleme işareti yazılamadı: ${(e as Error).message}`);
          }
        }
      },
      installFailed: () => {
        quitting = false;
        fs.rmSync(hiddenMarkerPath(), { force: true });
      },
      lastAutoAttempt: () => settings.get('updateAttempt'),
      saveAutoAttempt: (a) => settings.set({ updateAttempt: a }),
      onChange: (info, stateChanged) => {
        update = info;
        if (stateChanged) updateTrayMenu();
        pushApp();
      },
      log,
    });
    update = updates.info;
    updateTrayMenu();
  } catch (e) {
    update = { state: 'error', error: 'Güncelleyici başlatılamadı; ayrıntı günlükte.' };
    log('warn', `Güncelleyici başlatılamadı: ${(e as Error).message}`);
  }
}

// ---- Ana döngü ----

async function maybeLoadDdragon() {
  if (ddragon.loaded || Date.now() - lastDdragonAttempt < 60_000) return;
  lastDdragonAttempt = Date.now();
  try {
    await ddragon.load();
    log('info', `Data Dragon yüklendi (${ddragon.version})`);
    engine.render();
  } catch (e) {
    log('warn', `Data Dragon yüklenemedi, 1 dk sonra tekrar denenecek: ${(e as Error).message}`);
  }
}

async function loop() {
  try {
    await engine.poll();
    const inGame = engine.inGame;
    if (inGame && !wasInGame) {
      overlayEnabled = true; // her oyunda oyun içi pencere yeniden açık başlar
      fullscreenNotified = false;
    }
    wasInGame = inGame;
    syncOverlayHotkey();
    updates?.tick();
    void maybeLoadDdragon();
  } catch (e) {
    log('error', `Döngü: ${(e as Error).stack ?? e}`);
  } finally {
    // Bir hata olsa da izlemeye devam et.
    setTimeout(loop, engine.pollIntervalMs);
  }
}

function registerIpc() {
  const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
  ipcMain.handle('state:get', () => ({ ...engine.state, overlayMoving, app: appInfo() }));
  ipcMain.handle('key:save', (_e, key: unknown) => saveKey(str(key, 500)));
  ipcMain.handle('key:paste', () => takeKeyFromClipboard(true));
  ipcMain.handle('key:clear', async () => {
    await settings.setApiKey(undefined);
    applyKey(envConfig.apiKey, envConfig.apiKey ? 'env' : undefined);
  });
  ipcMain.handle('key:recheck', async () => {
    if (keySource !== 'settings') {
      loadEnvConfig();
      await loadKey();
    } else await checkActiveKey(true);
  });
  ipcMain.handle('hotkey:set', (_e, acc: unknown) => setHotkey(str(acc, 60)));
  ipcMain.handle('options:set', (_e, o: AppOptions) => setOptions(o));
  ipcMain.handle('portal:open', () => shell.openExternal(RIOT_PORTAL_URL));
  ipcMain.handle('overlay:move', () => setOverlayMoving(!overlayMoving));
  ipcMain.handle('update:check', async (): Promise<ActionResult> => {
    if (!updates) {
      return { ok: false, message: app.isPackaged ? 'Otomatik güncelleme kapalı.' : 'Otomatik güncelleme yalnızca kurulum dosyasıyla kurulan Raphael\'de çalışır.' };
    }
    return updates.check(true);
  });
  ipcMain.handle('update:install', () => {
    updates?.install();
  });
  ipcMain.handle('releases:open', () => shell.openExternal(RELEASES_URL));
  ipcMain.handle('scanner:set', (_e, patch: unknown) => setScanner(patch));
  ipcMain.handle('scanner:folder', () => {
    fs.mkdirSync(scannerDir(), { recursive: true });
    void shell.openPath(scannerDir());
  });
  ipcMain.handle('log:open', () => {
    const f = logFile();
    if (f) void shell.openPath(f);
  });
}

// Otomatik testler ayrı bir ayar klasörü kullanır.
if (process.env.RAPHAEL_USER_DATA) app.setPath('userData', process.env.RAPHAEL_USER_DATA);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Uygulama zaten çalışırken yeniden açılırsa (ör. masaüstü kısayolu) var olan pencereyi göster.
  app.on('second-instance', () => showMain());

  app.whenReady().then(async () => {
    if (process.platform === 'win32') app.setAppUserModelId(APP_ID); // Windows bildirimleri için
    initLog(app.getPath('userData'));
    if (consumeHiddenMarker()) startHidden = true;
    log('info', `Raphael ${app.getVersion()} başladı${startHidden ? ' (arka planda)' : ''}`);
    settings = new SettingsStore(
      path.join(app.getPath('userData'), 'settings.json'),
      {
        available: () => safeStorage.isAsyncEncryptionAvailable(),
        encrypt: (s) => safeStorage.encryptStringAsync(s),
        decrypt: (b) => safeStorage.decryptStringAsync(b),
      },
      (msg) => log('warn', msg),
    );
    noteVersionChange();
    loadEnvConfig();
    hotkey = normalizeHotkey(settings.get('hotkey') ?? envConfig.hotkey);
    if (hotkeyProblem(hotkey)) {
      log('warn', `Kısayol kullanılamıyor (${hotkey}), varsayılana dönüldü: ${DEFAULT_OVERLAY_HOTKEY}`);
      hotkey = DEFAULT_OVERLAY_HOTKEY;
    }
    locator = new LcuLocator([envConfig.lolPath, settings.get('lolDir')]);

    matchStore = new MatchStore(path.join(app.getPath('userData'), 'match-cache.json'));
    log('info', `Maç önbelleği: ${matchStore.size} maç`);
    engine = new Engine({
      ddragon,
      matchStore,
      champions: loadChampionTable(),
      findLcu: async (allowProcessQuery) => {
        const creds = await locator.find(allowProcessQuery);
        if (creds?.installDir) lolInstallDir = creds.installDir;
        if (creds?.installDir && creds.installDir !== settings.get('lolDir') && creds.installDir !== envConfig.lolPath) {
          settings.set({ lolDir: creds.installDir });
        }
        return creds;
      },
      makeLcu: (c) => new Lcu(c),
      fetchLive: fetchLiveData,
      onState: push,
      debugDir: envConfig.debug ? path.join(app.getPath('userData'), 'debug') : undefined,
    });
    await loadKey();
    await initUpdater();
    startScanner();

    registerIpc();
    createWindows();
    createTray();
    applyLoginItem();
    if (!registerShortcut(MOVE_HOTKEY, () => setOverlayMoving(!overlayMoving))) {
      log('warn', `Taşıma kısayolu kaydedilemedi: ${MOVE_HOTKEY}`);
    }
    setInterval(() => void checkActiveKey(), KEY_CHECK_INTERVAL_MS);
    void loop();
  });

  app.on('before-quit', () => {
    quitting = true;
  });

  app.on('will-quit', (e) => {
    globalShortcut.unregisterAll();
    matchStore?.flush();
    // Tarayıcı veritabanını düzgün kapatsın (en fazla 3 sn), sonra çık.
    if (scanner?.running) {
      e.preventDefault();
      const s = scanner;
      void s.stop().finally(() => app.quit());
    }
  });
}

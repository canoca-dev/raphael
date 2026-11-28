// Dünya maçları tarayıcısının arka plan işlemi (Electron utilityProcess).
// Arayüzden ve ana süreçten ayrı çalışır: veritabanı yazarken ya da eski yamayı özetlerken
// uygulamanın geri kalanı takılmaz; çökerse ana süreç yeniden başlatır.

import type { FromWorker, ToWorker } from '../../shared/scanner';
import type { ScanDb } from './db';
import type { Scanner } from './scanner';

const port = process.parentPort;
const send = (m: FromWorker) => port.postMessage(m);
const log = (level: 'info' | 'warn' | 'error', msg: string) => send({ type: 'log', level, msg });

let scanner: Scanner | undefined;
let db: ScanDb | undefined;
let pendingConfig: Extract<ToWorker, { type: 'config' }> | undefined;
let pendingActivity: Extract<ToWorker, { type: 'activity' }> | undefined;
let stopping = false;

async function init(msg: Extract<ToWorker, { type: 'init' }>) {
  try {
    // node:sqlite Electron'un içindeki Node 24 ile gelir; yoksa açık bir hata gösterilir.
    const { ScanDb } = await import('./db');
    db = new ScanDb(msg.dbPath);
  } catch (e) {
    log('error', `Dünya maçları veritabanı açılamadı: ${(e as Error).message}`);
    const { placeholderStatus, DEFAULT_SCANNER_SETTINGS } = await import('../../shared/scanner');
    send({
      type: 'status',
      status: placeholderStatus('unavailable', `Veritabanı açılamadı: ${(e as Error).message}`, pendingConfig?.settings ?? DEFAULT_SCANNER_SETTINGS),
    });
    return;
  }
  const { Scanner } = await import('./scanner');
  const { nodeHttpGet } = await import('./http');
  const base = msg.testBaseUrl;
  scanner = new Scanner({
    db,
    http: nodeHttpGet,
    home: msg.home,
    baseUrl: base ? (host) => `${base}/${host}` : undefined,
    log,
    onStatus: (status) => send({ type: 'status', status }),
    onKeyRejected: () => send({ type: 'key-rejected' }),
    debugDir: msg.debugDir,
    dbPath: msg.dbPath,
  });
  if (pendingConfig) scanner.configure(pendingConfig);
  if (pendingActivity) scanner.setActivity(pendingActivity.activity);
  scanner.start();
}

async function stop() {
  if (stopping) return;
  stopping = true;
  try {
    await scanner?.stop();
    db?.close();
  } catch (e) {
    log('warn', `Tarayıcı kapanırken: ${(e as Error).message}`);
  }
  send({ type: 'stopped' });
  setTimeout(() => process.exit(0), 50);
}

port.on('message', (e) => {
  const msg = e.data as ToWorker;
  switch (msg.type) {
    case 'init':
      void init(msg);
      break;
    case 'config':
      pendingConfig = msg;
      scanner?.configure(msg);
      break;
    case 'activity':
      pendingActivity = msg;
      scanner?.setActivity(msg.activity);
      break;
    case 'stop':
      void stop();
      break;
  }
});

process.on('uncaughtException', (e) => log('error', `Tarayıcı: ${e.stack ?? e}`));
process.on('unhandledRejection', (e) => log('error', `Tarayıcı: ${(e as Error)?.stack ?? e}`));

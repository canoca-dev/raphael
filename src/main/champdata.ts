import fs from 'node:fs';
import path from 'node:path';
import { parseChampionTable, type ChampionTable } from '../shared/champtable';
import { log } from './log';

// data/champions.csv: hem kaynaktan çalışırken (src/main) hem derlenmiş uygulamada
// (dist-electron/main, kurulumda app.asar içinde) iki üst klasörde durur.
export const CHAMPION_TABLE_FILE = path.join(__dirname, '../../data/champions.csv');

/** Tabloyu okur. Dosya yoksa ya da bozuksa uygulama çalışmaya devam eder, yalnız kompozisyon analizi kapanır. */
export function loadChampionTable(file = CHAMPION_TABLE_FILE): ChampionTable {
  try {
    const table = parseChampionTable(fs.readFileSync(file, 'utf8'));
    log('info', `Şampiyon tablosu: ${table.rows.size} şampiyon`);
    for (const e of table.errors) log('warn', `Şampiyon tablosu: ${e}`);
    return table;
  } catch (e) {
    log('warn', `Şampiyon tablosu okunamadı (${file}): ${(e as Error).message}`);
    return { rows: new Map(), errors: ['Şampiyon tablosu okunamadı'] };
  }
}

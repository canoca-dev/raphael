import fs from 'node:fs/promises';
import path from 'node:path';
import type { GameWindowMode } from '../shared/types';

// Oyunun pencere modu (oyun ayarlarında görüntü > Pencere modu).
//
// Neden önemli: oyun "Tam ekran" modundayken Windows oyunun üstüne başka bir pencere
// çizdirmez; Raphael'in oyun içi penceresi açılsa da oyunun arkasında kalır. Porofessor
// gibi Overwolf uygulamaları pencerelerini oyunun kendi görüntüsüne çizer (oyuna enjekte
// olarak); Raphael oyuna dokunmaz, bu yüzden oyunun "Kenarlıksız" ya da "Pencereli"
// modda olması gerekir.
//
// LoL bu ayarı kurulum klasöründeki Config\game.cfg dosyasının [General] bölümüne yazar:
// WindowMode=0 tam ekran, 1 pencereli, 2 kenarlıksız. Aynı dosyanın sunucuda saklanan
// kopyası Config\PersistedSettings.json'dadır (files[] > Game.cfg > sections[] > General).
// İkisi de okunur; ikisinde de varsa en son değişen dosya esas alınır.
// Yalnızca okunur, oyunun dosyalarına yazılmaz.

const MODES: Record<string, GameWindowMode> = { '0': 'fullscreen', '1': 'windowed', '2': 'borderless' };

const mode = (value: unknown): GameWindowMode => MODES[String(value).trim()] ?? 'unknown';

/** game.cfg (ini) içinden [General] WindowMode. Satır yoksa undefined. */
export function windowModeFromGameCfg(text: string): GameWindowMode | undefined {
  let section = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      section = header[1].trim().toLowerCase();
      continue;
    }
    if (section !== 'general') continue;
    const m = /^WindowMode\s*=\s*(.*)$/i.exec(line);
    if (m) return mode(m[1]);
  }
  return undefined;
}

interface PersistedSettings {
  files?: { name?: string; sections?: { name?: string; settings?: { name?: string; value?: unknown }[] }[] }[];
}

/** PersistedSettings.json içinden Game.cfg > General > WindowMode. Yoksa ya da okunamazsa undefined. */
export function windowModeFromPersisted(text: string): GameWindowMode | undefined {
  let data: PersistedSettings;
  try {
    data = JSON.parse(text) as PersistedSettings;
  } catch {
    return undefined;
  }
  const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b;
  for (const file of data?.files ?? []) {
    if (!same(file?.name, 'game.cfg')) continue;
    for (const section of file.sections ?? []) {
      if (!same(section?.name, 'general')) continue;
      const setting = section.settings?.find((s) => same(s?.name, 'windowmode'));
      if (setting) return mode(setting.value);
    }
  }
  return undefined;
}

export interface ConfigFile {
  text: string;
  mtimeMs: number;
}

const readConfigFile = async (p: string): Promise<ConfigFile> => {
  const [text, stat] = await Promise.all([fs.readFile(p, 'utf8'), fs.stat(p)]);
  return { text, mtimeMs: stat.mtimeMs };
};

/** Kurulum klasöründeki ayar dosyalarından oyunun pencere modunu bulur. */
export async function readGameWindowMode(installDir: string, read: (p: string) => Promise<ConfigFile> = readConfigFile): Promise<GameWindowMode> {
  const dir = path.join(installDir, 'Config');
  const sources: [string, (t: string) => GameWindowMode | undefined][] = [
    ['game.cfg', windowModeFromGameCfg],
    ['PersistedSettings.json', windowModeFromPersisted],
  ];
  let best: { mode: GameWindowMode; mtimeMs: number } | undefined;
  for (const [name, parse] of sources) {
    try {
      const file = await read(path.join(dir, name));
      const found = parse(file.text);
      if (found && (!best || file.mtimeMs > best.mtimeMs)) best = { mode: found, mtimeMs: file.mtimeMs };
    } catch {
      // dosya yok ya da okunamadı
    }
  }
  return best?.mode ?? 'unknown';
}

export const WINDOW_MODE_NAMES: Record<GameWindowMode, string> = {
  fullscreen: 'Tam ekran',
  windowed: 'Pencereli',
  borderless: 'Kenarlıksız',
  unknown: 'bilinmiyor',
};

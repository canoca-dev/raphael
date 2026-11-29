import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readGameWindowMode, windowModeFromGameCfg, windowModeFromPersisted } from '../src/main/windowmode';

// LoL'ün yazdığı game.cfg'nin baş kısmı (gerçek dosyalardaki sırayla).
const gameCfg = (mode: string | null, eol = '\r\n') =>
  [
    '[General]',
    ...(mode === null ? [] : [`WindowMode=${mode}`]),
    'Height=1080',
    'Width=1920',
    'Colors=32',
    'CfgVersion=13.21.539.4823',
    '[Sound]',
    'WindowMode=0', // başka bölümdeki aynı isim sayılmaz
    'MasterVolume=0.5',
  ].join(eol);

const persisted = (mode: string) =>
  JSON.stringify({
    description: 'The settings in this file are persisted server-side.',
    files: [
      { name: 'Input.ini', sections: [{ name: 'General', settings: [{ name: 'WindowMode', value: '1' }] }] },
      {
        name: 'Game.cfg',
        sections: [
          { name: 'FloatingText', settings: [{ name: 'Countdown_Enabled', value: '0' }] },
          { name: 'General', settings: [{ name: 'WindowMode', value: mode }, { name: 'Width', value: '1920' }] },
        ],
      },
    ],
  });

describe('oyunun pencere modu', () => {
  it('game.cfg [General] WindowMode: 0 tam ekran, 1 pencereli, 2 kenarlıksız', () => {
    expect(windowModeFromGameCfg(gameCfg('0'))).toBe('fullscreen');
    expect(windowModeFromGameCfg(gameCfg('1'))).toBe('windowed');
    expect(windowModeFromGameCfg(gameCfg('2', '\n'))).toBe('borderless');
    expect(windowModeFromGameCfg(gameCfg(' 2 '))).toBe('borderless');
    expect(windowModeFromGameCfg(gameCfg('7'))).toBe('unknown');
  });

  it('game.cfg: [General] içinde satır yoksa başka bölüme bakmaz', () => {
    expect(windowModeFromGameCfg(gameCfg(null))).toBeUndefined();
    expect(windowModeFromGameCfg('')).toBeUndefined();
  });

  it('PersistedSettings.json: yalnız Game.cfg > General > WindowMode', () => {
    expect(windowModeFromPersisted(persisted('0'))).toBe('fullscreen');
    expect(windowModeFromPersisted(persisted('2'))).toBe('borderless');
    expect(windowModeFromPersisted(JSON.stringify({ files: [{ name: 'Input.ini', sections: [] }] }))).toBeUndefined();
    expect(windowModeFromPersisted('bozuk {')).toBeUndefined();
    expect(windowModeFromPersisted('null')).toBeUndefined();
  });

  it('kurulum klasöründen okur; ikisi de varsa en son değişen dosya esas alınır', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'raphael-wm-'));
    expect(await readGameWindowMode(dir)).toBe('unknown'); // Config klasörü yok

    const config = path.join(dir, 'Config');
    fs.mkdirSync(config);
    fs.writeFileSync(path.join(config, 'game.cfg'), gameCfg('0'));
    expect(await readGameWindowMode(dir)).toBe('fullscreen');

    // game.cfg'de satır yok, PersistedSettings'te var
    fs.writeFileSync(path.join(config, 'game.cfg'), gameCfg(null));
    fs.writeFileSync(path.join(config, 'PersistedSettings.json'), persisted('2'));
    expect(await readGameWindowMode(dir)).toBe('borderless');

    // İkisinde de var: daha yeni olan kazanır
    fs.writeFileSync(path.join(config, 'game.cfg'), gameCfg('0'));
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(config, 'PersistedSettings.json'), old, old);
    expect(await readGameWindowMode(dir)).toBe('fullscreen');
    fs.utimesSync(path.join(config, 'game.cfg'), new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
    expect(await readGameWindowMode(dir)).toBe('borderless');
  });
});

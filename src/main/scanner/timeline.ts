import zlib from 'node:zlib';

// Maç zaman çizelgesinin (match-v5 timeline) sıkıştırılmış saklanması.
//
// Riot'un yanıtı 30 dakikalık bir maç için ~600 KB JSON; olduğu gibi saklansa sıkıştırılmış hâli bile ~55 KB
// tutar. Burada yalnız sayılar ve sözlüğe yazılmış kısa kimlikler saklanır, maç başına ~10 KB.
//
// Saklananlar:
// - Dakikalık kareler: her oyuncu için altın, XP, seviye, CS, orman CS'si, konum, rakibi kontrol süresi ve
//   şampiyonlara verilen/alınan hasar (FRAME_KEYS).
// - Olayların hepsi (eşya alma/satma/geri alma, yetenek, seviye, totem, öldürme, kule, plaka, canavar,
//   ejderha ruhu, başarımlar, oyun sonu...), bütün sayı ve yazı alanlarıyla. Riot yeni bir olay ya da alan
//   eklerse o da kendiliğinden saklanır; anahtar ve yazı değerleri veritabanındaki sözlüğe yazılır.
//
// Saklanmayanlar: karelerdeki şampiyon istatistikleri (eşya ve seviyeden hesaplanabilen zırh, AP vb.),
// öldürmelerdeki "kurbana kim ne kadar hasar verdi" dökümleri ve gerçek saat damgaları.

export const TIMELINE_FORMAT = 1;

/** Dakikalık karelerde oyuncu başına saklanan alanlar (participantFrames içindeki yollar). */
export const FRAME_KEYS = [
  'totalGold',
  'currentGold',
  'xp',
  'level',
  'minionsKilled',
  'jungleMinionsKilled',
  'position.x',
  'position.y',
  'timeEnemySpentControlled',
  'damageStats.totalDamageDoneToChampions',
  'damageStats.physicalDamageDoneToChampions',
  'damageStats.magicDamageDoneToChampions',
  'damageStats.trueDamageDoneToChampions',
  'damageStats.totalDamageTaken',
] as const;

/** Olaylarda saklanmayan alanlar. */
const SKIP_EVENT_KEYS = new Set([
  'timestamp',
  'type',
  'realTimestamp',
  'gameId',
  'victimDamageDealt',
  'victimDamageReceived',
  'victimTeamfightDamageDealt',
  'victimTeamfightDamageReceived',
]);

/** Anahtar ve yazı değerlerini kalıcı kısa kimliklere çevirir (veritabanındaki sözlük). */
export interface Dict {
  id(s: string): number;
  str(id: number): string | undefined;
}

export type TimelineValue = number | string | number[];

export interface TimelineEvent {
  t: number; // oyun içi ms
  type: string;
  [key: string]: TimelineValue;
}

export interface TimelineFrame {
  t: number;
  /** participantId sırasıyla (0: 1. oyuncu); alanlar FRAME_KEYS'teki yollarla. */
  players: Record<string, number>[];
}

export interface Timeline {
  frameInterval: number;
  end?: string;
  frames: TimelineFrame[];
  events: TimelineEvent[];
}

export type EncodeResult = { ok: true; data: Buffer; frames: number; events: number } | { ok: false; reason: string };

// ---- Sayı akışı ----

class Writer {
  private buf = Buffer.alloc(16_384);
  private n = 0;

  private ensure(k: number) {
    if (this.n + k <= this.buf.length) return;
    const next = Buffer.alloc(Math.max(this.buf.length * 2, this.n + k));
    this.buf.copy(next, 0, 0, this.n);
    this.buf = next;
  }

  /** İşaretsiz tam sayı (0 ve üstü). */
  u(v: number) {
    if (!Number.isSafeInteger(v) || v < 0) throw new Error(`geçersiz sayı ${v}`);
    this.ensure(10);
    while (v >= 0x80) {
      this.buf[this.n++] = (v % 0x80) | 0x80;
      v = Math.floor(v / 0x80);
    }
    this.buf[this.n++] = v;
  }

  /** İşaretli tam sayı (zigzag). */
  s(v: number) {
    this.u(v >= 0 ? v * 2 : -v * 2 - 1);
  }

  bytes() {
    return this.buf.subarray(0, this.n);
  }
}

class Reader {
  private i = 0;
  constructor(private buf: Buffer) {}

  u(): number {
    let v = 0;
    let mul = 1;
    for (;;) {
      if (this.i >= this.buf.length) throw new Error('zaman çizelgesi verisi eksik');
      const b = this.buf[this.i++];
      v += (b & 0x7f) * mul;
      if (b < 0x80) return v;
      mul *= 0x80;
    }
  }

  s(): number {
    const v = this.u();
    return v % 2 ? -(v + 1) / 2 : v / 2;
  }
}

// ---- Yardımcılar ----

function num(v: unknown): number | undefined {
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  return Math.round(v);
}

function pick(obj: any, path: string): number {
  let cur = obj;
  for (const k of path.split('.')) cur = cur?.[k];
  return num(cur) ?? 0;
}

/** Bir olayın saklanacak alanları: [anahtar (tür ekiyle), değer] */
function eventPairs(e: Record<string, unknown>, dict: Dict): [number, number][] {
  const out: [number, number][] = [];
  for (const [k, v] of Object.entries(e)) {
    if (SKIP_EVENT_KEYS.has(k) || v === null || v === undefined) continue;
    const n = num(v);
    if (n !== undefined) out.push([dict.id(`${k}:i`), n]);
    else if (typeof v === 'string') out.push([dict.id(`${k}:s`), dict.id(v)]);
    else if (Array.isArray(v) && v.every((x) => Number.isInteger(x) && x >= 1 && x <= 30)) {
      // assistingParticipantIds: oyuncu numaraları bit maskesi olarak
      out.push([dict.id(`${k}:m`), v.reduce((m: number, x: number) => m + 2 ** (x - 1), 0)]);
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      // position {x, y}
      for (const [sk, sv] of Object.entries(o)) {
        const sn = num(sv);
        if (sn !== undefined) out.push([dict.id(`${k}.${sk}:i`), sn]);
      }
    }
  }
  return out;
}

// ---- Kodlama ----

export function encodeTimeline(raw: any, dict: Dict): EncodeResult {
  const info = raw?.info;
  const frames: any[] = Array.isArray(info?.frames) ? info.frames : [];
  if (!frames.length) return { ok: false, reason: 'kare-yok' };
  const pids = new Set<number>();
  for (const f of frames) for (const k of Object.keys(f?.participantFrames ?? {})) pids.add(Number(k));
  const nPlayers = Math.max(0, ...[...pids].filter((x) => Number.isInteger(x) && x > 0 && x <= 30));
  if (nPlayers === 0) return { ok: false, reason: 'oyuncu-yok' };

  const w = new Writer();
  w.u(num(info.frameInterval) ?? 60_000);
  w.u(typeof info.endOfGameResult === 'string' ? dict.id(info.endOfGameResult) : 0);
  w.u(frames.length);
  w.u(nPlayers);
  w.u(FRAME_KEYS.length);
  for (const k of FRAME_KEYS) w.u(dict.id(k));

  let prev = 0;
  for (const f of frames) {
    const t = num(f?.timestamp) ?? 0;
    w.s(t - prev);
    prev = t;
  }
  // Oyuncu ve alan başına zaman içindeki fark: birikimli değerler küçük sayılara iner, iyi sıkışır.
  for (let p = 1; p <= nPlayers; p++) {
    for (const key of FRAME_KEYS) {
      let last = 0;
      for (const f of frames) {
        const v = pick(f?.participantFrames?.[String(p)], key);
        w.s(v - last);
        last = v;
      }
    }
  }

  const events: Record<string, unknown>[] = [];
  for (const f of frames) for (const e of Array.isArray(f?.events) ? f.events : []) if (e && typeof e.type === 'string') events.push(e);
  w.u(events.length);
  prev = 0;
  for (const e of events) {
    const t = num(e.timestamp) ?? 0;
    w.s(t - prev);
    prev = t;
    w.u(dict.id(e.type as string));
    const pairs = eventPairs(e, dict);
    w.u(pairs.length);
    for (const [k, v] of pairs) {
      w.u(k);
      w.s(v);
    }
  }

  const packed = zlib.deflateRawSync(w.bytes(), { level: 9 });
  return { ok: true, data: Buffer.concat([Buffer.from([TIMELINE_FORMAT]), packed]), frames: frames.length, events: events.length };
}

// ---- Çözme (Aşama 5 ve 6 bunu kullanacak) ----

export function decodeTimeline(data: Buffer | Uint8Array, dict: Dict): Timeline {
  const buf = Buffer.from(data);
  if (buf[0] !== TIMELINE_FORMAT) throw new Error(`bilinmeyen zaman çizelgesi biçimi ${buf[0]}`);
  const r = new Reader(zlib.inflateRawSync(buf.subarray(1)));
  const s = (id: number) => {
    const v = dict.str(id);
    if (v === undefined) throw new Error(`sözlükte olmayan kimlik ${id}`);
    return v;
  };
  const frameInterval = r.u();
  const endId = r.u();
  const nFrames = r.u();
  const nPlayers = r.u();
  const nKeys = r.u();
  const keys = Array.from({ length: nKeys }, () => s(r.u()));

  const frames: TimelineFrame[] = [];
  let t = 0;
  for (let i = 0; i < nFrames; i++) {
    t += r.s();
    frames.push({ t, players: Array.from({ length: nPlayers }, () => ({})) });
  }
  for (let p = 0; p < nPlayers; p++) {
    for (const key of keys) {
      let v = 0;
      for (let i = 0; i < nFrames; i++) {
        v += r.s();
        frames[i].players[p][key] = v;
      }
    }
  }

  const events: TimelineEvent[] = [];
  const nEvents = r.u();
  t = 0;
  for (let i = 0; i < nEvents; i++) {
    t += r.s();
    const e: TimelineEvent = { t, type: s(r.u()) };
    const nPairs = r.u();
    for (let j = 0; j < nPairs; j++) {
      const k = s(r.u());
      const v = r.s();
      const name = k.slice(0, -2);
      const kind = k.slice(-1);
      // Konum düz alanlar olarak gelir: position.x, position.y
      if (kind === 's') e[name] = s(v);
      else if (kind === 'm') e[name] = maskToList(v);
      else e[name] = v;
    }
    events.push(e);
  }
  return { frameInterval, end: endId ? s(endId) : undefined, frames, events };
}

function maskToList(m: number): number[] {
  const out: number[] = [];
  for (let i = 1; m > 0; i++) {
    if (m % 2) out.push(i);
    m = Math.floor(m / 2);
  }
  return out;
}

import { useEffect, useState } from 'react';
import { DISK_LIMIT_MAX_GB, DISK_LIMIT_MIN_GB, ROUTES, type RouteId, type RouteStatus, type ScannerSettings, type ScannerState } from '../../shared/scanner';
import type { ActionResult, AppInfo, RaphaelBridge } from '../../shared/types';

const STATE: Record<ScannerState, { text: string; cls: string }> = {
  off: { text: 'Kapalı', cls: 'info' },
  starting: { text: 'Açılıyor…', cls: 'info' },
  running: { text: 'Çalışıyor', cls: 'good' },
  paused: { text: 'Duraklatıldı', cls: 'warn' },
  'no-key': { text: 'Anahtar bekleniyor', cls: 'warn' },
  'key-invalid': { text: 'Anahtar reddedildi', cls: 'bad' },
  'disk-full': { text: 'Disk sınırı doldu', cls: 'bad' },
  error: { text: 'Hata', cls: 'bad' },
  unavailable: { text: 'Çalışamıyor', cls: 'bad' },
};

const ROUTE_STATE: Record<RouteStatus['state'], string> = {
  running: 'İndiriyor',
  paused: 'Senin için duruyor',
  waiting: 'Oyuncu listesi bekleniyor',
  off: 'Kapalı',
};

const n = (v: number) => v.toLocaleString('tr-TR');

export function formatBytes(b: number): string {
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toLocaleString('tr-TR', { maximumFractionDigits: 2 })} GB`;
  if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toLocaleString('tr-TR', { maximumFractionDigits: 1 })} MB`;
  if (b >= 1024) return `${Math.round(b / 1024).toLocaleString('tr-TR')} KB`;
  return `${b} B`;
}

export function ScannerSection({ info, bridge }: { info: AppInfo; bridge: RaphaelBridge }) {
  const sc = info.scanner;
  const [result, setResult] = useState<ActionResult | null>(null);
  const [disk, setDisk] = useState(String(sc?.settings.diskLimitGb ?? 10));
  useEffect(() => setDisk(String(sc?.settings.diskLimitGb ?? 10)), [sc?.settings.diskLimitGb]);
  if (!sc) return null;
  const { settings, status } = sc;
  const state = STATE[status?.state ?? 'starting'];

  const set = (patch: Partial<ScannerSettings>) => {
    setResult(null);
    void bridge.setScanner(patch).then((r) => setResult(r.ok ? null : r));
  };
  const toggleRoute = (id: RouteId, on: boolean) =>
    set({ routes: on ? [...new Set([...settings.routes, id])] : settings.routes.filter((r) => r !== id) });

  return (
    <section className="panel" id="dunya">
      <h2>Dünya maçları</h2>
      <div className="row">
        <span className={`pill ${state.cls}`}>{state.text}</span>
        {status?.message && <span className="small">{status.message}</span>}
      </div>
      {status && (
        <div className="row small scan-summary">
          <span>
            Bugün <b>{n(status.todayMatches)}</b> maç
          </span>
          <span>
            Toplam <b>{n(status.totalMatches)}</b> maç
          </span>
          <span>
            Veritabanı <b>{formatBytes(status.dbBytes)}</b> / {settings.diskLimitGb} GB
          </span>
        </div>
      )}

      <label className="toggle">
        <input type="checkbox" checked={settings.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
        <span>Dünya maçlarını tara (Zümrüt ve üstü, Tek/Çift dereceli)</span>
      </label>
      <label className="toggle">
        <input type="checkbox" checked={settings.pauseInGame} onChange={(e) => set({ pauseInGame: e.target.checked })} />
        <span>
          Maç sırasında bütün bölgelerde dur <span className="muted small">(kendi bölgen sıra, seçim ve maç sırasında her zaman durur)</span>
        </span>
      </label>

      <table className="scan-table">
        <thead>
          <tr>
            <th>Bölge</th>
            <th>Durum</th>
            <th className="num">Bugün</th>
            <th className="num">Toplam</th>
            <th className="num">Sırada</th>
            <th className="num">Zümrüt+ oyuncu</th>
            <th className="num" title="Riot'un kota aşımı (429) yanıtı">Kota aşımı</th>
          </tr>
        </thead>
        <tbody>
          {ROUTES.map((r) => {
            const rs = status?.routes.find((x) => x.id === r.id);
            const on = settings.routes.includes(r.id);
            return (
              <tr key={r.id} className={on ? '' : 'off'}>
                <td>
                  <label className="toggle" title={r.platforms.map((p) => p.label).join(', ')}>
                    <input type="checkbox" checked={on} disabled={!settings.enabled} onChange={(e) => toggleRoute(r.id, e.target.checked)} />
                    <span>{r.label}</span>
                  </label>
                </td>
                <td>
                  {rs ? ROUTE_STATE[rs.state] : '–'}
                  {rs && rs.state === 'running' && rs.share < 0.9 && <span className="muted"> · kotanın %{Math.round(rs.share * 100)}'i</span>}
                  {rs?.lastError && <div className="bad small">{rs.lastError}</div>}
                </td>
                <td className="num">{rs ? n(rs.today) : '–'}</td>
                <td className="num">{rs ? n(rs.total) : '–'}</td>
                <td className="num">{rs ? n(rs.queue) : '–'}</td>
                <td className="num">
                  {rs ? n(rs.players) : '–'}
                  {rs && rs.crawled < rs.platforms && rs.players > 0 && (
                    <div className="muted small">
                      {rs.crawled}/{rs.platforms} sunucu tam
                    </div>
                  )}
                </td>
                <td className={`num ${rs?.limitedToday ? 'bad' : ''}`}>{rs ? n(rs.limitedToday) : '–'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          set({ diskLimitGb: Number(disk) });
        }}
      >
        <span>Disk sınırı:</span>
        <input
          type="number"
          className="short"
          min={DISK_LIMIT_MIN_GB}
          max={DISK_LIMIT_MAX_GB}
          value={disk}
          onChange={(e) => setDisk(e.target.value)}
          aria-label="Disk sınırı (GB)"
        />
        <span>GB</span>
        <button type="submit" disabled={Number(disk) === settings.diskLimitGb}>
          Sınırı kaydet
        </button>
        <span className="spacer" />
        <button type="button" onClick={() => void bridge.openScannerFolder()}>
          Veritabanı klasörünü aç
        </button>
      </form>
      {result?.message && <div className="result bad">{result.message}</div>}

      {status && (
        <details>
          <summary>Ölçümler</summary>
          <ul className="measure small">
            <li>
              Maç başına indirme:{' '}
              {status.matchWireBytes !== undefined
                ? `${formatBytes(status.matchWireBytes)} sıkıştırılmış, ${formatBytes(status.matchRawBytes ?? 0)} açılmış (bugünkü ${n(status.todayMatches)} maçın ortalaması)`
                : 'bugün henüz maç inmedi'}
            </li>
            <li>
              Bugün internet: {formatBytes(status.todayWireBytes)}, {n(status.todayRequests)} istek
            </li>
            <li>
              Kota:{' '}
              {status.quota.verdict === 'separate'
                ? `Riot bölgeleri ayrı sayıyor (${status.quota.samples} örnekle ölçüldü)`
                : status.quota.verdict === 'shared'
                  ? `Riot bütün bölgeleri ortak sayıyor (${status.quota.samples} örnekle ölçüldü)`
                  : `bölgelerin ayrı sayılıp sayılmadığı henüz ölçülmedi (${status.quota.samples} örnek)`}
              {status.quota.appLimit && ` · anahtarın sınırı: ${status.quota.appLimit}`}
            </li>
            <li>
              Yamalar:{' '}
              {status.patches.length ? status.patches.map((p) => `${p.patch} (${n(p.matches)} maç)`).join(', ') : 'henüz yok'}
              {status.summarizedPatches.length > 0 && ` · özetlenen: ${status.summarizedPatches.join(', ')}`}
            </li>
          </ul>
        </details>
      )}

      <div className="help">
        <p className="muted small">
          Raphael dört bölgedeki Zümrüt ve üstü oyuncuların son Tek/Çift dereceli maçlarını indirir ve yalnız bu bilgisayarda saklar; seçim
          önerileri ve build analizi bu veriyle çalışacak. Oyuncuların adları saklanmaz. Sıra, şampiyon seçimi ve maç sırasında kendi
          bölgendeki kota senin isteklerine kalır; client açıkken orada kotanın yarısını kullanır. Disk sınırına gelince en eski yamanın
          özeti tutulur, ham satırları silinir.
        </p>
        <p className="muted small">
          Günlük anahtarla tarama 24 saatte bir durur ve yeni anahtar girilince kaldığı yerden devam eder. Kalıcı (Personal) anahtar
          onaylanınca kesintisiz çalışır; o zaman oyuncu listesi bir kez baştan çekilir, çünkü Riot oyuncu kimliklerini anahtarın
          projesine göre şifreler.
        </p>
      </div>
    </section>
  );
}

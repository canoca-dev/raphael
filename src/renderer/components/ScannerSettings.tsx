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

/** Yaklaşık büyük sayılar: 1,2 milyon, 85 bin, 940 */
function approx(v: number): string {
  if (v >= 1e6) return `${(v / 1e6).toLocaleString('tr-TR', { maximumFractionDigits: 1 })} milyon`;
  if (v >= 1e4) return `${Math.round(v / 1e3).toLocaleString('tr-TR')} bin`;
  if (v >= 1e3) return `${(v / 1e3).toLocaleString('tr-TR', { maximumFractionDigits: 1 })} bin`;
  return n(Math.round(v));
}

function duration(days: number): string {
  if (days < 1) return `~${Math.max(1, Math.round(days * 24))} saat`;
  return `~${Math.round(days).toLocaleString('tr-TR')} gün`;
}

/** Bölgede bu yamanın ne kadarının indirildiği, oynanma ve indirme hızı. */
/** "%50'si", "%70'i" gibi: yüzdeyi Türkçe iyelik ekiyle yazar. */
function percentOf(ratio: number): string {
  const v = Math.round(ratio * 100);
  const ones = ['ı', 'i', 'si', 'ü', 'ü', 'i', 'sı', 'si', 'i', 'u'];
  const tens = ['', 'u', 'si', 'u', 'ı', 'si', 'ı', 'i', 'i', 'ı'];
  const suffix = v === 0 ? 'ı' : v % 100 === 0 ? 'ü' : v % 10 ? ones[v % 10] : tens[(v / 10) % 10];
  return `%${v}'${suffix}`;
}

function pace(rs: RouteStatus): string | undefined {
  const est = rs.estimate;
  if (est && rs.downloadPerDay !== undefined) {
    // Tahmin analize giren (en az 4 Zümrüt+) maçları sayıyor; indirme hızı da yalnız onlarla karşılaştırılır
    // (indirilenlerin bu yamadaki analize giren oranıyla).
    const dl = rs.downloadPerDay * (rs.patchMatches ? rs.patchEligible / rs.patchMatches : 1);
    const left = est.played - rs.patchEligible;
    if (left <= 0) return 'yamanın oynanan maçlarına yetişti';
    if (dl > est.perDay) return `günde ~${approx(est.perDay)} oynanıyor, ~${approx(dl)} iniyor: kalanı ${duration(left / (dl - est.perDay))}`;
    return `günde ~${approx(est.perDay)} oynanıyor, ~${approx(dl)} iniyor (oynananın ~${percentOf(dl / Math.max(1, est.perDay))})`;
  }
  if (est) return `günde ~${approx(est.perDay)} maç oynanıyor`;
  if (rs.downloadPerDay !== undefined) return `şu anki hızla günde ~${approx(rs.downloadPerDay)} maç`;
  return undefined;
}

export function formatBytes(b: number): string {
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toLocaleString('tr-TR', { maximumFractionDigits: 2 })} GB`;
  if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toLocaleString('tr-TR', { maximumFractionDigits: 1 })} MB`;
  if (b >= 1024) return `${Math.round(b / 1024).toLocaleString('tr-TR')} KB`;
  return `${b} B`;
}

export function ScannerSection({ info, bridge }: { info: AppInfo; bridge: RaphaelBridge }) {
  const sc = info.scanner;
  const [result, setResult] = useState<ActionResult | null>(null);
  const [disk, setDisk] = useState(String(sc?.settings.diskLimitGb ?? 40));
  useEffect(() => setDisk(String(sc?.settings.diskLimitGb ?? 40)), [sc?.settings.diskLimitGb]);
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
      {status?.currentPatch && (
        <div className="row small scan-summary">
          <span>
            Güncel yama <b>{status.currentPatch.patch}</b>
            {status.currentPatch.since !== undefined && (
              <>
                {' '}
                · <b>{Math.floor((status.updatedAt - status.currentPatch.since) / 86_400_000) + 1}.</b> gün (
                {new Date(status.currentPatch.since).toLocaleDateString('tr-TR', { day: 'numeric', month: 'long' })}'dan beri)
              </>
            )}
          </span>
          <span title="Timeline (maçın dakika dakika kaydı) analize giren maçların üçte birinde iner">
            Bu yama <b>{n(status.routes.reduce((a, r) => a + r.patchMatches, 0))}</b> maç,{' '}
            <b>{n(status.routes.reduce((a, r) => a + r.patchTimelines, 0))}</b> timeline
          </span>
        </div>
      )}

      <label className="toggle">
        <input type="checkbox" checked={settings.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
        <span>Dünya maçlarını tara (Zümrüt ve üstü, Tek/Çift dereceli)</span>
      </label>
      <label className="toggle">
        <input type="checkbox" checked={settings.pauseAllInGame} onChange={(e) => set({ pauseAllInGame: e.target.checked })} />
        <span>
          Maç sırasında bütün bölgelerde dur{' '}
          <span className="muted small">(kapalıyken yalnız kendi bölgen durur; diğerlerinin kotası ayrı, taramaya devam ederler)</span>
        </span>
      </label>
      <label className="toggle">
        <input type="checkbox" checked={settings.keepAwake} onChange={(e) => set({ keepAwake: e.target.checked })} />
        <span>
          Tarama sürerken bilgisayar uykuya geçmesin <span className="muted small">(ekran yine kapanır; dizüstünde kapağı kapatmak uyutur)</span>
        </span>
      </label>

      <table className="scan-table">
        <thead>
          <tr>
            <th>Bölge</th>
            <th>Durum</th>
            <th className="num">Bugün</th>
            <th className="num" title="Güncel yamada indirilen maç / bu yamada oynanan tahmini maç (en az 4 Zümrüt+ oyunculu, analize giren)">
              Bu yama
            </th>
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
                  {rs && rs.state === 'running' && rs.share < 0.9 && <span className="muted"> · kotanın {percentOf(rs.share)}</span>}
                  {rs && on && pace(rs) && <div className="muted small">{pace(rs)}</div>}
                  {rs?.lastError && <div className="bad small">{rs.lastError}</div>}
                </td>
                <td className="num">{rs ? n(rs.today) : '–'}</td>
                <td className="num">
                  {rs ? n(rs.patchMatches) : '–'}
                  {rs?.estimate && (
                    <div
                      className="muted small"
                      title={`En az 4 Zümrüt+ oyunculu (analize giren) maç: ${n(rs.patchEligible)} indi, bu yamada ~${approx(rs.estimate.played)} oynandı. En az 1 Zümrüt+ oyunculu: ~${approx(rs.estimate.playedAny)}. ${n(rs.estimate.sample)} oyuncunun bu yamadaki maçlarından, kademe kademe tahmin${rs.estimate.partial ? '; bazı sunucular için henüz veri yok' : ''}.`}
                    >
                      / ~{approx(rs.estimate.played)}
                      {rs.estimate.partial ? '+' : ''} oynandı
                    </div>
                  )}
                </td>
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
              Timeline başına:{' '}
              {status.timelineWireBytes !== undefined
                ? `${formatBytes(status.timelineWireBytes)} sıkıştırılmış indirme, ${formatBytes(status.timelineRawBytes ?? 0)} açılmış, ${formatBytes(status.timelineStoredBytes ?? 0)} saklanan (bugünkü ${n(status.todayTimelines)} timeline'ın ortalaması)`
                : 'bugün henüz timeline inmedi'}
            </li>
            <li>
              Bugün internet: {formatBytes(status.todayWireBytes)}, {n(status.todayRequests)} istek
              {status.diskFreeBytes !== undefined && ` · diskte boş: ${formatBytes(status.diskFreeBytes)}`}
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
          Raphael dört bölgedeki Zümrüt ve üstü oyuncuların güncel yamada oynadığı Tek/Çift dereceli maçları indirir ve yalnız bu
          bilgisayarda saklar; analize giren maçların üçte birinde dakika dakika timeline'ı da iner. Seçim önerileri ve build analizi bu veriyle
          çalışacak. Oyuncuların adları saklanmaz. Oyunculara rastgele sırayla, baktıklarına da oyun hızlarına göre yeniden bakar; böylece
          örnek bütün kademeleri nüfusla orantılı kapsar. Yamanın başladığı günü kendisi bulur; yeni yama gelince ona geçer.
        </p>
        <p className="muted small">
          Kendi bölgendeki kota önce senin isteklerine kalır: sıra, şampiyon seçimi ve maç sırasında orada hiç istek atmaz; client açıkken
          kotanın yarısını, bilgisayarın başında değilken tamamını kullanır; başına dönünce 2 dakika bekler. Diğer bölgelerin kotası
          seninkinden ayrı; maç sırasında da devam ederler. Disk sınırına gelince ya da diskte 5 GB'tan az yer kalınca en eski yamanın
          özeti tutulur, ham satırları silinir.
        </p>
        <p className="muted small">
          "Oynandı" sayısı bir tahmindir: en az 4 Zümrüt+ oyunculu (analize giren) maçları sayar; örneklenen oyuncuların yama başından
          beri oynadığı maçlardan kademe kademe hesaplanır ve oyuncu listesi tamamlanınca görünür. Günlük anahtarla tarama 24 saatte bir
          durur; kalıcı (Personal) anahtarla kesintisiz çalışır. Anahtar değişince oyuncu listesi bir kez baştan çekilir, çünkü Riot oyuncu
          kimliklerini anahtarın projesine göre şifreler.
        </p>
      </div>
    </section>
  );
}

import { powerSaveBlocker, utilityProcess, type UtilityProcess } from 'electron';
import { keepsAwake, placeholderStatus, type FromWorker, type ScanActivity, type ScannerSettings, type ScannerStatus, type ToWorker } from '../../shared/scanner';

// Ana süreç tarafı: tarayıcının arka plan işlemini başlatır, ayarları ve client durumunu ona iletir,
// çökerse yeniden başlatır.

type Level = 'info' | 'warn' | 'error';

export interface ScannerHostOptions {
  modulePath: string;
  init: Extract<ToWorker, { type: 'init' }>;
  onStatus: () => void;
  onKeyRejected: () => void;
  log: (level: Level, msg: string) => void;
}

const RESTART_DELAY_MS = 15_000;
const MAX_RESTARTS_PER_HOUR = 5;

export class ScannerHost {
  private child?: UtilityProcess;
  private stopping = false;
  private restarts: number[] = [];
  private restartTimer?: ReturnType<typeof setTimeout>;
  private config?: Extract<ToWorker, { type: 'config' }>;
  private activityMsg?: Extract<ToWorker, { type: 'activity' }>;
  private lastStatus?: ScannerStatus;
  private exited?: () => void;
  private awakeId?: number;

  constructor(private opts: ScannerHostOptions) {}

  get status(): ScannerStatus | undefined {
    return this.lastStatus;
  }

  get running() {
    return !!this.child;
  }

  start() {
    this.stopping = false;
    this.spawn();
  }

  private spawn() {
    let child: UtilityProcess;
    try {
      child = utilityProcess.fork(this.opts.modulePath, [], { serviceName: 'Raphael dünya maçları', stdio: 'pipe' });
    } catch (e) {
      this.opts.log('error', `Tarayıcı işlemi başlatılamadı: ${(e as Error).message}`);
      this.setStatus('error', 'Tarayıcı işlemi başlatılamadı.');
      return;
    }
    this.child = child;
    // Yalnız gerçek hatalar günlüğe; node:sqlite'ın "deneysel" uyarısı değil.
    child.stderr?.on('data', (d: Buffer) => {
      const text = d.toString().trim();
      if (text && !/ExperimentalWarning|--trace-warnings/.test(text)) this.opts.log('warn', `Tarayıcı işlemi: ${text.slice(0, 2000)}`);
    });
    child.stdout?.on('data', () => undefined);
    child.on('message', (m: FromWorker) => this.onMessage(m));
    child.on('exit', (code) => {
      if (this.child === child) this.child = undefined;
      this.exited?.();
      if (this.stopping) return;
      this.opts.log('warn', `Tarayıcı işlemi kapandı (kod ${code})`);
      this.scheduleRestart();
    });
    child.postMessage(this.opts.init);
    if (this.config) child.postMessage(this.config);
    if (this.activityMsg) child.postMessage(this.activityMsg);
  }

  private scheduleRestart() {
    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < 3600_000);
    if (this.restarts.length >= MAX_RESTARTS_PER_HOUR) {
      this.setStatus('error', 'Tarayıcı işlemi art arda çöktü; Raphael yeniden açılınca tekrar denenecek. Ayrıntı günlükte.');
      return;
    }
    this.restarts.push(now);
    this.setStatus('error', 'Tarayıcı işlemi beklenmedik şekilde kapandı; birazdan yeniden başlatılacak.');
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      if (!this.stopping && !this.child) this.spawn();
    }, RESTART_DELAY_MS);
  }

  private setStatus(state: ScannerStatus['state'], message: string) {
    const settings = this.config?.settings;
    if (!settings) return;
    this.lastStatus = { ...placeholderStatus(state, message, settings), dbPath: this.opts.init.dbPath };
    this.syncAwake();
    this.opts.onStatus();
  }

  /** Tarama sürerken Windows'un uykuya geçmesini engeller (ekran yine kapanabilir); durunca bırakır. */
  private syncAwake(force?: boolean) {
    const want = force ?? keepsAwake(this.config?.settings, this.lastStatus?.state);
    if (want && this.awakeId === undefined) {
      this.awakeId = powerSaveBlocker.start('prevent-app-suspension');
      this.opts.log('info', 'Tarama sürüyor: bilgisayarın uykuya geçmesi engellendi');
    } else if (!want && this.awakeId !== undefined) {
      powerSaveBlocker.stop(this.awakeId);
      this.awakeId = undefined;
      this.opts.log('info', 'Tarama durdu: bilgisayar yeniden uyuyabilir');
    }
  }

  private onMessage(m: FromWorker) {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'status') {
      this.lastStatus = m.status;
      this.syncAwake();
      this.opts.onStatus();
    } else if (m.type === 'log') {
      this.opts.log(m.level, `Tarayıcı: ${m.msg}`);
    } else if (m.type === 'key-rejected') {
      this.opts.onKeyRejected();
    }
  }

  configure(key: string | undefined, settings: ScannerSettings, keyStatus?: string) {
    this.config = { type: 'config', key, settings, keyStatus };
    this.child?.postMessage(this.config);
    this.syncAwake();
  }

  activity(a: ScanActivity) {
    const cur = this.activityMsg?.activity;
    if (cur && cur.phase === a.phase && cur.client === a.client && cur.inGame === a.inGame && !!cur.away === !!a.away) return;
    this.activityMsg = { type: 'activity', activity: { ...a } };
    this.child?.postMessage(this.activityMsg);
  }

  /** Veritabanını düzgün kapatması için işleme haber verir; en fazla 3 sn bekler. */
  async stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    this.syncAwake(false);
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill();
        resolve();
      }, 3000);
      this.exited = () => {
        clearTimeout(timer);
        resolve();
      };
      child.postMessage({ type: 'stop' } satisfies ToWorker);
    });
    this.child = undefined;
  }
}

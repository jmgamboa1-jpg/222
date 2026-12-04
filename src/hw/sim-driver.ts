import { simulateShot, QuadripolePoint } from '../utils/ert-math';
import {
  DeviceDriver,
  DriverEvent,
  HW,
  HardwareErrorCode,
  HardwareErrorEvent,
  Reading,
  StartSequence,
  Status,
  clampCurrentMa,
  snapTo20Ms,
  toProtocolArrayName,
} from './driver';

type DriverCallback = (x: unknown) => void;

export class SimDriver implements DeviceDriver {
  readonly driverName = 'SimDriver';
  readonly isSimulator = true;

  private listeners: Record<DriverEvent, Set<DriverCallback>> = {
    reading: new Set(),
    status: new Set(),
    done: new Set(),
    error: new Set(),
  };

  private connected = true;
  private activeCfg: StartSequence | null = null;
  private cursor = 0;
  private timer: NodeJS.Timeout | null = null;
  private readingHistory: Reading[] = [];
  private contactResistance: number[] = [];
  private currentElectrodesCount = 48;

  private statusState: Status = {
    state: 'IDLE',
    progress: 0,
    battery_pct: 88,
    rssi_dbm: -58,
    vbat_mv: 12460,
    vbus_v: 0,
    tap: 1,
    armed: false,
    estop: false,
    sd_ok: true,
    temp_c: 28.4,
    sp_mv: 0,
    connected: true,
    host: '127.0.0.1 (SimDriver)',
    driver: 'SimDriver',
  };

  on(ev: DriverEvent, cb: DriverCallback): void {
    this.listeners[ev].add(cb);
  }

  private emit(ev: DriverEvent, payload: unknown): void {
    this.listeners[ev].forEach((cb) => {
      try {
        cb(payload);
      } catch {
        // isolate listener errors
      }
    });
  }

  getStatus(): Status {
    return { ...this.statusState, contact_kohm_list: [...this.contactResistance] };
  }

  setElectrodesCount(count: number): void {
    if (count > 0) this.currentElectrodesCount = count;
  }

  triggerError(code: HardwareErrorCode, seq?: number): void {
    let evt: HardwareErrorEvent;
    switch (code) {
      case 'E_NOT_ARMED':
        this.statusState = { ...this.statusState, armed: false, state: 'IDLE', vbus_v: 0 };
        this.emit('status', this.getStatus());
        evt = {
          code,
          message: 'E_NOT_ARMED: START recibido con equipo desarmado.',
          action: 'Realice el armado físico (ENABLE TX).',
          fatal: false,
          seq,
        };
        break;
      case 'E_SAT_CURRENT':
        evt = {
          code,
          message: 'E_SAT_CURRENT: duty en límite y ΔI > 5 % > 20 ms tras 3 retaps; fila marcada con Weight = 0.',
          action: 'Fila con Weight = 0; verifique contacto de electrodos.',
          fatal: false,
          seq,
        };
        break;
      case 'E_ADC_CLIP':
        evt = {
          code,
          message: 'E_ADC_CLIP: abs(V) > 4.75 V (95 % de ±5 V FSR).',
          action: 'Reduzca I máx o ganancia de entrada.',
          fatal: false,
          seq,
        };
        break;
      case 'E_ADC_DRDY':
        this.clearTimer();
        this.statusState = { ...this.statusState, armed: false, state: 'IDLE', vbus_v: 0 };
        this.emit('status', this.getStatus());
        evt = {
          code,
          message: 'E_ADC_DRDY: timeout de conversión en controlador tras 1 reintento; secuencia abortada.',
          action: 'Secuencia abortada.',
          fatal: true,
          seq,
        };
        break;
      case 'E_LINK':
        this.statusState = { ...this.statusState, state: 'OFFLINE_BUFFERING', connected: false };
        this.emit('status', this.getStatus());
        evt = {
          code,
          message: 'E_LINK: 3 pongs perdidos (15 s) — modo OFFLINE_BUFFERING activo sin abortar.',
          action: 'Reconectando y ejecutando RESYNC.',
          fatal: false,
          offlineBuffering: true,
          seq,
        };
        break;
      case 'E_SEQ_GONE':
        evt = {
          code,
          message: 'E_SEQ_GONE: secuencia no disponible en controlador; datos irrecuperables.',
          action: 'Verifique respaldo JSONL en disco.',
          fatal: false,
          seq,
        };
        break;
      case 'E_SD':
        this.clearTimer();
        this.statusState = { ...this.statusState, sd_ok: false, armed: false, state: 'IDLE', vbus_v: 0 };
        this.emit('status', this.getStatus());
        evt = {
          code,
          message: 'E_SD: falla de microSD detectada; secuencia detenida.',
          action: 'Secuencia detenida por falla de almacenamiento.',
          fatal: true,
          seq,
        };
        break;
    }
    this.emit('error', evt);
  }

  async connect(): Promise<void> {
    this.connected = true;
    this.statusState = {
      ...this.statusState,
      connected: true,
      estop: false,
    };
    this.emit('status', this.getStatus());
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.clearTimer();
    this.statusState = {
      ...this.statusState,
      connected: false,
      armed: false,
      vbus_v: 0,
      state: this.statusState.state === 'RUNNING' ? 'PAUSED' : this.statusState.state,
    };
    this.emit('status', this.getStatus());
  }

  private clearTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private getIntervalMs(cfg: StartSequence): number {
    const base = 300;
    const tHalfSec = cfg.tHalfMs ? snapTo20Ms(cfg.tHalfMs) / 1000 : cfg.ipCycleSec || 2;
    const timeSec = cfg.isIP ? tHalfSec : cfg.measureTimeSec || 1.2;
    return base + timeSec * 150;
  }

  async start(cfg: StartSequence): Promise<void> {
    if (!this.connected) {
      throw new Error('SimDriver desconectado.');
    }
    this.clearTimer();

    const clampedMa = clampCurrentMa(cfg.maxCurrentMa);
    const normalizedCfg: StartSequence = {
      ...cfg,
      arrayType: toProtocolArrayName(cfg.arrayType),
      maxCurrentMa: clampedMa,
      tHalfMs: snapTo20Ms(cfg.tHalfMs ?? (cfg.ipCycleSec || 2) * 1000),
    };
    const sameSid = this.activeCfg && this.activeCfg.sid === cfg.sid;
    if (!sameSid || this.cursor >= cfg.points.length) {
      this.activeCfg = normalizedCfg;
      this.cursor = Math.max(0, Math.min(cfg.points.length, cfg.fromSeq ?? 0));
      if (!sameSid) {
        this.readingHistory = [];
      }
    } else {
      this.activeCfg = normalizedCfg;
    }

    this.currentElectrodesCount = cfg.electrodes || 48;
    const total = this.activeCfg.points.length;

    this.statusState = {
      ...this.statusState,
      state: 'RUNNING',
      armed: true,
      estop: false,
      sd_ok: true,
      vbus_v: Math.min(HW.VBUS_MAX_V, Math.round(clampedMa * 1.9)),
      tap: clampedMa > 100 ? 2 : 1,
      progress: total > 0 ? Math.min(100, Math.round((this.cursor / total) * 100)) : 0,
    };
    this.emit('status', this.getStatus());

    this.timer = setInterval(() => {
      this.emitNextShot();
    }, this.getIntervalMs(this.activeCfg));
  }

  async stop(): Promise<void> {
    this.clearTimer();
    const total = this.activeCfg?.points.length ?? 0;
    const completed = total > 0 && this.cursor >= total;
    this.statusState = {
      ...this.statusState,
      state: completed ? 'COMPLETED' : this.cursor > 0 ? 'PAUSED' : 'IDLE',
      armed: false,
      vbus_v: 0,
      estop: false,
    };
    this.emit('status', this.getStatus());
  }

  async emergencyStop(): Promise<void> {
    this.clearTimer();
    this.statusState = {
      ...this.statusState,
      state: 'IDLE',
      armed: false,
      estop: true,
      vbus_v: 0,
    };
    this.emit('status', this.getStatus());
  }

  async step(): Promise<void> {
    if (!this.activeCfg) return;
    this.statusState = {
      ...this.statusState,
      state: 'RUNNING',
      armed: true,
      estop: false,
    };
    this.emitNextShot();
    this.clearTimer();
    if (this.statusState.state === 'RUNNING') {
      this.statusState = {
        ...this.statusState,
        state: 'PAUSED',
        armed: false,
        vbus_v: 0,
      };
      this.emit('status', this.getStatus());
    }
  }

  private emitNextShot(): void {
    if (!this.activeCfg || !this.connected) return;
    const cfg = this.activeCfg;

    if (this.cursor >= cfg.points.length) {
      this.clearTimer();
      this.statusState = {
        ...this.statusState,
        state: 'COMPLETED',
        progress: 100,
        armed: false,
        vbus_v: 0,
      };
      this.emit('status', this.getStatus());
      this.emit('done', { sid: cfg.sid, totalSeq: cfg.points.length });
      return;
    }

    const rawPoint: QuadripolePoint = cfg.points[this.cursor];
    const totalLength = (cfg.electrodes - 1) * (cfg.spacing || 5);
    const simulated = simulateShot(rawPoint, {
      totalLength,
      maxCurrent: clampCurrentMa(cfg.maxCurrentMa),
      contactResistance: this.contactResistance,
      stackCycles: cfg.stackCycles || 4,
      isIP: cfg.isIP,
      transmitterPowerW: 84,
      maxVoltageVp: HW.VBUS_MAX_V,
    });

    const seq = this.cursor + 1;
    const txAIdx = Math.max(0, simulated.p[0] - 1);
    const txBIdx = simulated.p[1] > 0 ? simulated.p[1] - 1 : -1;
    const rA = this.contactResistance[txAIdx] ?? 1.2;
    const rB = txBIdx >= 0 ? (this.contactResistance[txBIdx] ?? 1.2) : 0.35;
    const contactKohm = Number((rA + rB).toFixed(2));

    const reading: Reading = {
      sid: cfg.sid,
      seq,
      c1: simulated.p[0],
      c2: simulated.p[1],
      p1: simulated.p[2],
      p2: simulated.p[3],
      v_mv: simulated.v,
      i_ma: Math.min(HW.I_MAX_MA, simulated.i),
      contact_kohm: contactKohm,
      err_pct: simulated.err,
      t_ms: Date.now(),
      ip_mv_v: simulated.ip,
      ip_decay: simulated.ipDecay,
      sp_mv: simulated.sp,
      cycles: simulated.cycles,
    };

    this.readingHistory.push(reading);
    this.cursor += 1;

    const nextBattery = Math.max(5, Number((this.statusState.battery_pct - 0.04).toFixed(2)));
    const nextProgress = Math.min(100, Math.round((this.cursor / cfg.points.length) * 100));

    this.statusState = {
      ...this.statusState,
      battery_pct: Math.round(nextBattery),
      vbat_mv: Math.round(11100 + (nextBattery / 100) * 1650),
      vbus_v: Math.min(HW.VBUS_MAX_V, Math.round(reading.i_ma * Math.max(0.8, contactKohm))),
      progress: nextProgress,
      sp_mv: reading.sp_mv ?? 0,
    };

    this.emit('reading', reading);
    this.emit('status', this.getStatus());
  }

  async electrodeTest(): Promise<void> {
    const count = this.currentElectrodesCount || 48;
    const cr: number[] = [];

    for (let i = 0; i < count; i++) {
      const u1 = Math.max(1e-6, Math.random());
      const u2 = Math.random();
      const gauss = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      let val = Math.exp(Math.log(1.3) + 0.38 * gauss);

      if (i === Math.floor(count * 0.31)) val = 7.4 + Math.random();
      if (i === Math.floor(count * 0.72)) val = 22.5 + Math.random() * 4;

      cr.push(Number(val.toFixed(2)));
    }

    this.contactResistance = cr;
    this.statusState = {
      ...this.statusState,
      contact_kohm_list: [...cr],
    };
    this.emit('status', this.getStatus());
  }

  retestElectrodes(targets: number[]): number[] {
    targets.forEach((elNum) => {
      const idx = elNum - 1;
      if (idx >= 0 && idx < this.contactResistance.length) {
        this.contactResistance[idx] = Number((0.85 + Math.random() * 0.75).toFixed(1));
      }
    });
    this.statusState = { ...this.statusState, contact_kohm_list: [...this.contactResistance] };
    this.emit('status', this.getStatus());
    return [...this.contactResistance];
  }

  fixCriticalElectrodes(): { values: number[]; fixed: number[] } {
    const fixed: number[] = [];
    this.contactResistance.forEach((val, idx) => {
      if (val > 5.0) {
        this.contactResistance[idx] = Number((0.85 + Math.random() * 0.65).toFixed(1));
        fixed.push(idx + 1);
      }
    });
    this.statusState = { ...this.statusState, contact_kohm_list: [...this.contactResistance] };
    this.emit('status', this.getStatus());
    return { values: [...this.contactResistance], fixed };
  }

  async resync(sid: number, lastSeq: number): Promise<void> {
    const missed = this.readingHistory.filter((r) => r.sid === sid && r.seq > lastSeq);
    for (const r of missed) {
      this.emit('reading', { ...r, replay: true });
    }
    this.emit('status', this.getStatus());
  }
}

import {
  simulateShot,
  QuadripolePoint,
  computeDynamicContactThresholds,
  isRemoteElectrode,
  snapToMainsGridMs,
} from '../utils/ert-math';
import {
  CalibrationResult,
  DeviceDriver,
  DriverCapabilities,
  DriverEvent,
  HW,
  HardwareErrorCode,
  HardwareErrorEvent,
  Reading,
  StartSequence,
  Status,
  clampCurrentMa,
  toProtocolArrayName,
} from './driver';

type DriverCallback = (x: unknown) => void;

export class SimDriver implements DeviceDriver {
  readonly driverName = 'SimDriver';
  readonly isSimulator = true;
  readonly experimental = false;
  readonly capabilities: DriverCapabilities = {
    pause: true,
    step: true,
    ipTest: true,
    spTest: true,
    fixCritical: true,
    applyHardwareSettings: true,
    readback: true,
    remeasure: true,
    setGain: true,
    calibrate: true,
    setTime: true,
    emergencyStop: true,
    simPhysicalPanel: true,
  };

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
  private lastISetMa = 200;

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
    local_confirmed: false,
    sd_ok: true,
    sd_free_mb: 982.4,
    temp_c: 28.4,
    sp_mv: 0,
    fw_version: '1.2-sim',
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

  setConfiguredCurrentMa(ma: number): void {
    this.lastISetMa = clampCurrentMa(ma);
  }

  setPhysicalArmed(armed: boolean): void {
    if (this.statusState.estop && armed) {
      this.triggerError('E_ESTOP');
      return;
    }
    this.statusState = {
      ...this.statusState,
      armed: Boolean(armed),
      vbus_v: armed ? Math.max(this.statusState.vbus_v || 0, 120) : 0,
    };
    this.emit('status', this.getStatus());
  }

  setPhysicalEstop(estop: boolean): void {
    if (estop) {
      this.clearTimer();
      this.statusState = {
        ...this.statusState,
        state: 'IDLE',
        armed: false,
        estop: true,
        local_confirmed: false,
        vbus_v: 0,
      };
      this.emit('status', this.getStatus());
      this.triggerError('E_ESTOP');
    } else {
      this.statusState = {
        ...this.statusState,
        estop: false,
      };
      this.emit('status', this.getStatus());
    }
  }

  setLocalConfirmed(confirmed: boolean): void {
    this.statusState = {
      ...this.statusState,
      local_confirmed: Boolean(confirmed),
    };
    this.emit('status', this.getStatus());
  }

  triggerError(code: HardwareErrorCode, seq?: number): void {
    let evt: HardwareErrorEvent;
    switch (code) {
      case 'E_NOT_ARMED':
        this.statusState = { ...this.statusState, armed: false, state: 'IDLE', vbus_v: 0 };
        this.emit('status', this.getStatus());
        evt = {
          code,
          message: 'E_NOT_ARMED: START recibido con equipo desarmado físicamente.',
          action: 'Active el interruptor físico ENABLE TX.',
          fatal: false,
          seq,
        };
        break;
      case 'E_ESTOP':
        this.clearTimer();
        this.statusState = { ...this.statusState, armed: false, estop: true, state: 'IDLE', vbus_v: 0 };
        this.emit('status', this.getStatus());
        evt = {
          code,
          message: 'E_ESTOP: Parada de emergencia física activa; gate-drivers desconectados a 0 V.',
          action: 'Libere el pulsador físico E-STOP antes de continuar.',
          fatal: true,
          seq,
        };
        break;
      case 'E_LOCAL_CONFIRM':
        evt = {
          code,
          message: 'E_LOCAL_CONFIRM: I_set > 50 mA requiere confirmación física local en el equipo (M-05).',
          action: 'Confirme en el panel local o reduzca la corriente a ≤ 50 mA.',
          fatal: false,
          seq,
        };
        break;
      case 'E_UNSUPPORTED':
        evt = {
          code,
          message: 'E_UNSUPPORTED: operación no soportada.',
          action: 'Sin acción.',
          fatal: false,
          seq,
        };
        break;
      case 'E_SAT_CURRENT':
        evt = {
          code,
          message: 'E_SAT_CURRENT: duty en límite y ΔI > 5 % > 20 ms tras 3 retaps; fila marcada con Weight = 0.',
          action: 'Fila con Weight = 0; verifique resistencia de lazo C1-C2.',
          fatal: false,
          seq,
        };
        break;
      case 'E_ADC_CLIP':
        evt = {
          code,
          message: 'E_ADC_CLIP: abs(V) > 4.75 V (95 % de ±5 V FSR); fila marcada con Weight = 0.',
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
    const mainsHz = cfg.mainsHz === 60 ? 60 : 50;
    const tHalfSec = cfg.tHalfMs ? snapToMainsGridMs(cfg.tHalfMs, mainsHz) / 1000 : cfg.ipCycleSec || 2;
    const timeSec = cfg.isIP ? tHalfSec : cfg.measureTimeSec || 1.2;
    return base + timeSec * 150;
  }

  async start(cfg: StartSequence): Promise<void> {
    if (!this.connected) {
      throw new Error('SimDriver desconectado.');
    }
    if (this.statusState.estop) {
      this.triggerError('E_ESTOP');
      throw new Error('E_ESTOP activo.');
    }
    this.clearTimer();

    const clampedMa = clampCurrentMa(cfg.maxCurrentMa);
    this.lastISetMa = clampedMa;
    const mainsHz: 50 | 60 = cfg.mainsHz === 60 ? 60 : 50;
    const normalizedCfg: StartSequence = {
      ...cfg,
      arrayType: toProtocolArrayName(cfg.arrayType),
      maxCurrentMa: clampedMa,
      mainsHz,
      tHalfMs: snapToMainsGridMs(cfg.tHalfMs ?? (cfg.ipCycleSec || 2) * 1000, mainsHz),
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
      local_confirmed: false,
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
    const pA = isRemoteElectrode(simulated.p[0]) ? 0 : (simulated.p[0] as number);
    const pB = isRemoteElectrode(simulated.p[1]) ? 0 : (simulated.p[1] as number);
    const pM = isRemoteElectrode(simulated.p[2]) ? 0 : (simulated.p[2] as number);
    const pN = isRemoteElectrode(simulated.p[3]) ? 0 : (simulated.p[3] as number);

    const rA = pA > 0 ? (this.contactResistance[pA - 1] ?? 0.65) : 0.35;
    const rB = pB > 0 ? (this.contactResistance[pB - 1] ?? 0.65) : 0.35;
    const contactKohm = Number((rA + rB).toFixed(2));
    const nowMs = Date.now();

    const reading: Reading = {
      sid: cfg.sid,
      seq,
      c1: pA,
      c2: pB,
      p1: pM,
      p2: pN,
      v_mv: simulated.v,
      i_ma: Math.min(HW.I_MAX_MA, simulated.i),
      contact_kohm: contactKohm,
      err_pct: simulated.err,
      t_ms: nowMs,
      utc_ms: nowMs,
      saturated: simulated.weight === 0 && simulated.i < clampCurrentMa(cfg.maxCurrentMa) * 0.9,
      ip_mv_v: simulated.ip,
      ip_decay: simulated.ipDecay,
      sp_mv: simulated.sp,
      cycles: simulated.cycles,
    };

    this.readingHistory.push(reading);
    this.cursor += 1;

    const nextBattery = Math.max(5, Number((this.statusState.battery_pct - 0.04).toFixed(2)));
    const nextProgress = Math.min(100, Math.round((this.cursor / cfg.points.length) * 100));
    const nextSdFreeMb = Math.max(0, Number(((this.statusState.sd_free_mb ?? 982.4) - 0.002).toFixed(3)));

    this.statusState = {
      ...this.statusState,
      battery_pct: Math.round(nextBattery),
      vbat_mv: Math.round(11100 + (nextBattery / 100) * 1650),
      vbus_v: Math.min(HW.VBUS_MAX_V, Math.round(reading.i_ma * Math.max(0.8, contactKohm))),
      sd_free_mb: nextSdFreeMb,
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
      // Center simulated single-electrode resistance around ~0.42 kOhm (loop C1+C2 ≈ 0.84 kOhm)
      let val = Math.exp(Math.log(0.42) + 0.35 * gauss);

      if (i === Math.floor(count * 0.31)) val = 2.1 + Math.random() * 0.6;
      if (i === Math.floor(count * 0.72)) val = 6.8 + Math.random() * 2.5;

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
    const dyn = computeDynamicContactThresholds(this.statusState.vbus_v || 420, this.lastISetMa);
    const targetPerElec = Math.max(0.25, dyn.okKohm * 0.42);
    targets.forEach((elNum) => {
      const idx = elNum - 1;
      if (idx >= 0 && idx < this.contactResistance.length) {
        this.contactResistance[idx] = Number((targetPerElec * (0.7 + Math.random() * 0.45)).toFixed(2));
      }
    });
    this.statusState = { ...this.statusState, contact_kohm_list: [...this.contactResistance] };
    this.emit('status', this.getStatus());
    return [...this.contactResistance];
  }

  fixCriticalElectrodes(iSetMa = this.lastISetMa): { values: number[]; fixed: number[] } {
    const dyn = computeDynamicContactThresholds(this.statusState.vbus_v || 420, iSetMa);
    const perElectrodeCeiling = dyn.acceptableKohm / 2;
    const targetPerElec = Math.max(0.22, dyn.okKohm * 0.4);
    const fixed: number[] = [];
    this.contactResistance.forEach((val, idx) => {
      if (val > perElectrodeCeiling) {
        this.contactResistance[idx] = Number((targetPerElec * (0.7 + Math.random() * 0.45)).toFixed(2));
        fixed.push(idx + 1);
      }
    });
    this.statusState = { ...this.statusState, contact_kohm_list: [...this.contactResistance] };
    this.emit('status', this.getStatus());
    return { values: [...this.contactResistance], fixed };
  }

  async setGain(_gain: number): Promise<void> {
    this.emit('status', this.getStatus());
  }

  async setTime(_utcMs = Date.now()): Promise<void> {
    this.emit('status', this.getStatus());
  }

  async ackDone(_sid: number): Promise<void> {
    // no-op in simulator
  }

  async calibrate(resistorOhm = 100): Promise<CalibrationResult> {
    const jitter = (Math.random() - 0.5) * 0.25;
    const measuredOhm = Number((resistorOhm + jitter).toFixed(3));
    const errorPct = Number(((Math.abs(measuredOhm - resistorOhm) / resistorOhm) * 100).toFixed(3));
    const result: CalibrationResult = {
      resistorOhm,
      measuredOhm,
      errorPct,
      passed: errorPct <= 1.0,
      timestamp: new Date().toISOString(),
    };
    this.statusState = { ...this.statusState, last_calibration: result };
    this.emit('status', this.getStatus());
    return result;
  }

  async resync(sid: number, lastSeq: number): Promise<void> {
    const missed = this.readingHistory.filter((r) => r.sid === sid && r.seq > lastSeq);
    for (const r of missed) {
      this.emit('reading', { ...r, replay: true });
    }
    this.emit('status', this.getStatus());
  }
}

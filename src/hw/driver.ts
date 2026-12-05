import {
  QuadripolePoint,
  getMainsDrateCode,
  isRemoteElectrode,
  snapToMainsGridMs,
} from '../utils/ert-math';

// src/hw/driver.ts: frontera única con el hardware
export const HW = {
  I_MAX_MA: 200,
  I_LOCAL_CONFIRM_MA: 50,
  VBUS_MAX_V: 420,
  ADC_FSR_V: 5,
  N_ELEC: [24, 48],
} as const;

export type ProtocolArrayType = 'dd' | 'wenner' | 'wenner_schlumberger' | 'pole_dipole';

export type HardwareErrorCode =
  | 'E_NOT_ARMED'
  | 'E_ESTOP'
  | 'E_LOCAL_CONFIRM'
  | 'E_UNSUPPORTED'
  | 'E_SAT_CURRENT'
  | 'E_ADC_CLIP'
  | 'E_ADC_DRDY'
  | 'E_LINK'
  | 'E_SEQ_GONE'
  | 'E_SD';

export interface DriverCapabilities {
  pause: boolean;
  step: boolean;
  ipTest: boolean;
  spTest: boolean;
  fixCritical: boolean;
  applyHardwareSettings: boolean;
  readback: boolean;
  remeasure: boolean;
  setGain: boolean;
  calibrate: boolean;
  setTime: boolean;
  emergencyStop: boolean;
  simPhysicalPanel: boolean;
}

export interface CalibrationResult {
  resistorOhm: number;
  measuredOhm: number;
  errorPct: number;
  passed: boolean;
  timestamp: string;
}

export interface HardwareErrorEvent {
  code?: HardwareErrorCode;
  message: string;
  action?: string;
  fatal?: boolean;
  offlineBuffering?: boolean;
  seq?: number;
}

export interface Reading {
  sid: number;
  seq: number;
  c1: number;
  c2: number;
  p1: number;
  p2: number;
  v_mv: number;
  i_ma: number;
  contact_kohm: number;
  err_pct: number;
  t_ms: number;
  utc_ms?: number;
  replay?: boolean;
  saturated?: boolean;
  error_code?: HardwareErrorCode;
  ip_mv_v?: number;
  ip_decay?: number[];
  sp_mv?: number;
  cycles?: number;
}

export interface Status {
  state: string;
  progress: number;
  battery_pct: number;
  rssi_dbm: number;
  // extensión propuesta (spec rev 1.2):
  vbat_mv?: number;
  vbus_v?: number;
  tap?: number;
  armed?: boolean;
  estop?: boolean;
  local_confirmed?: boolean;
  sd_ok?: boolean;
  sd_free_mb?: number;
  temp_c?: number;
  sp_mv?: number;
  fw_version?: string;
  // metadatos opcionales del enlace / prueba de contacto:
  connected?: boolean;
  host?: string;
  driver?: string;
  contact_kohm_list?: number[];
  last_calibration?: CalibrationResult;
}

export interface StartSequenceRowSpec {
  seq: number;
  c1: number;
  c2: number;
  p1: number;
  p2: number;
  action?: 'measure' | 'remeasure' | 'skip';
}

export interface StartSequence {
  sid: number;
  jobName: string;
  arrayType: string;
  electrodes: number;
  spacing: number;
  nMin?: number;
  nMax: number;
  maxCurrentMa: number;
  measureTimeSec: number;
  isIP: boolean;
  ipCycleSec: number;
  tHalfMs?: number;
  ipWindows?: number[];
  mainsHz?: 50 | 60;
  stackCycles: number;
  minStacks: number;
  maxStacks: number;
  stackErrorThreshold: number;
  activeMultipliers?: number[];
  points: QuadripolePoint[];
  rows?: StartSequenceRowSpec[];
  fromSeq?: number;
}

export type DriverEvent = 'reading' | 'status' | 'done' | 'error';

export interface DeviceDriver {
  readonly driverName?: string;
  readonly isSimulator?: boolean;
  readonly experimental?: boolean;
  readonly capabilities: DriverCapabilities;
  connect(): Promise<void>;
  disconnect?(): Promise<void>;
  start(cfg: StartSequence): Promise<void>; // {"cmd":"START_SEQUENCE",...}
  stop(): Promise<void>; // {"cmd":"STOP"}: NO es E-stop de seguridad
  emergencyStop?(): Promise<void>; // {"cmd":"ESTOP"}: parada de seguridad 0 V
  step?(): Promise<void>; // disparo individual opcional (solo si capabilities.step)
  electrodeTest(): Promise<void>;
  resync(sid: number, lastSeq: number): Promise<void>;
  setGain?(gain: number): Promise<void>;
  calibrate?(resistorOhm?: number): Promise<CalibrationResult>;
  setTime?(utcMs?: number): Promise<void>;
  ackDone?(sid: number): Promise<void>;
  on(ev: DriverEvent, cb: (x: unknown) => void): void;
}

export type DriverKind = 'sim' | 'esp32' | 'rpi';

export function isDriverEnvExplicit(raw?: string): boolean {
  const val = raw ?? process.env.ERT_DRIVER;
  return typeof val === 'string' && val.trim().length > 0;
}

export function resolveDriverKind(raw?: string): DriverKind {
  const source = raw ?? process.env.ERT_DRIVER ?? '';
  const norm = source.trim().toLowerCase();
  if (!norm) return 'sim';
  if (norm === 'esp32' || norm === 'ws' || norm === 'esp32ws') return 'esp32';
  if (norm === 'rpi' || norm === 'pi' || norm === 'spi' || norm === 'pispi') return 'rpi';
  if (norm === 'sim' || norm === 'simulator') return 'sim';
  throw new Error(
    `ERT_DRIVER="${source.trim()}" no es válido. Use 'esp32', 'sim' o 'rpi' (o revise su archivo .env).`
  );
}

export function clampCurrentMa(ma: number): number {
  if (!Number.isFinite(ma)) return HW.I_MAX_MA;
  return Math.max(1, Math.min(HW.I_MAX_MA, Math.round(ma)));
}

export function isSupportedElectrodeCount(n: number): n is 24 | 48 {
  return (HW.N_ELEC as readonly number[]).includes(n);
}

export function toProtocolArrayName(arrayType: string): ProtocolArrayType {
  const norm = (arrayType || 'dd').trim().toLowerCase();
  if (norm === 'wenner' || norm === 'wenner-alpha') return 'wenner';
  if (norm === 'wenner_schlumberger' || norm === 'schlumberger' || norm.includes('schlumberger')) {
    return 'wenner_schlumberger';
  }
  if (norm === 'pole_dipole' || norm === 'pole-dipole' || norm === 'p-dd') {
    return 'pole_dipole';
  }
  return 'dd';
}

export function snapTo20Ms(ms: number): number {
  const safe = Number.isFinite(ms) ? Math.max(20, ms) : 2000;
  return Math.max(20, Math.round(safe / 20) * 20);
}

export const DEFAULT_IP_WINDOWS_MS = [100, 200, 400, 400, 400, 400] as const;

export function getHardwareCapabilities() {
  return {
    electrodes: [...HW.N_ELEC],
    arrays: ['dd', 'wenner', 'wenner_schlumberger', 'pole_dipole'] as ProtocolArrayType[],
    i_max_ma: HW.I_MAX_MA,
    i_local_confirm_ma: HW.I_LOCAL_CONFIRM_MA,
    vbus_max_v: HW.VBUS_MAX_V,
    adc_fsr_v: HW.ADC_FSR_V,
    pole_dipole_n_max: 10,
    ip_half_period_step_ms: 20,
    ip_windows_default_ms: [...DEFAULT_IP_WINDOWS_MS],
    mains_hz_supported: [50, 60] as const,
  };
}

export function buildStartSequencePayload(cfg: StartSequence): Record<string, unknown> {
  const protocolArray = toProtocolArrayName(cfg.arrayType);
  const currentMa = clampCurrentMa(cfg.maxCurrentMa);
  const nMin = Math.max(1, Math.min(10, Math.round(cfg.nMin ?? 1)));
  const rawNMax = Math.max(nMin, Math.round(cfg.nMax));
  const nMax = Math.min(10, rawNMax);
  const mainsHz: 50 | 60 = cfg.mainsHz === 60 ? 60 : 50;
  const aMult =
    cfg.activeMultipliers && cfg.activeMultipliers.length > 0
      ? cfg.activeMultipliers
      : [1, 2, 3];
  const tHalfMs = snapToMainsGridMs(cfg.tHalfMs ?? Math.round((cfg.ipCycleSec || 2.0) * 1000), mainsHz);
  const ipWindows =
    cfg.ipWindows && cfg.ipWindows.length > 0 ? cfg.ipWindows : [...DEFAULT_IP_WINDOWS_MS];

  const mappedPoints = cfg.points.map((pt, idx) => ({
    seq: idx + 1,
    c1: isRemoteElectrode(pt.p[0]) ? 0 : (pt.p[0] as number),
    c2: isRemoteElectrode(pt.p[1]) ? 0 : (pt.p[1] as number),
    p1: isRemoteElectrode(pt.p[2]) ? 0 : (pt.p[2] as number),
    p2: isRemoteElectrode(pt.p[3]) ? 0 : (pt.p[3] as number),
  }));

  const rows: StartSequenceRowSpec[] =
    cfg.rows && cfg.rows.length > 0
      ? cfg.rows
      : mappedPoints.map((p) => ({ ...p, action: 'measure' }));

  return {
    cmd: 'START_SEQUENCE',
    sid: cfg.sid,
    job_name: cfg.jobName,
    array: protocolArray,
    electrodes: isSupportedElectrodeCount(cfg.electrodes) ? cfg.electrodes : 48,
    spacing_m: cfg.spacing,
    a_mult: aMult,
    n_min: nMin,
    n_max: nMax,
    current_ma: currentMa,
    local_confirm_required: currentMa > HW.I_LOCAL_CONFIRM_MA,
    vbus_max_v: HW.VBUS_MAX_V,
    measure_time_s: cfg.measureTimeSec,
    mains_hz: mainsHz,
    drate: getMainsDrateCode(mainsHz),
    stacks: cfg.stackCycles,
    stacks_min: cfg.minStacks,
    stacks_max: cfg.maxStacks,
    err_thr: cfg.stackErrorThreshold,
    is_ip: cfg.isIP,
    t_half_ms: tHalfMs,
    ip_windows: ipWindows,
    from_seq: cfg.fromSeq ?? 0,
    utc_ms: Date.now(),
    rows,
    points: mappedPoints,
  };
}

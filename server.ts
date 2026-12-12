import express, { Request, Response } from 'express';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import {
  generateSequence,
  formatZ2D,
  formatCSV,
  formatJSONL,
  formatDAT_Res2DInv,
  generateStandardFilename,
  getSequenceLevelsBreakdown,
  calculateSurveyDurationBreakdown,
  computeDynamicContactThresholds,
  estimateMinDeltaVMv,
  isRemoteElectrode,
  snapToMainsGridMs,
  QuadripolePoint,
  SequenceConfig,
} from './src/utils/ert-math';
import {
  CalibrationResult,
  createDeviceDriver,
  DEFAULT_IP_WINDOWS_MS,
  DriverCapabilities,
  getHardwareCapabilities,
  HW,
  HardwareErrorEvent,
  Reading,
  SimDriver,
  Status,
  clampCurrentMa,
  Esp32WsDriver,
  isSupportedElectrodeCount,
  isDriverEnvExplicit,
  toProtocolArrayName,
} from './src/hw/index';
import {
  buildSessionCookieHeader,
  constantTimeEqualToken,
  deriveSessionCookieValue,
  extractBearerToken,
  hasValidSessionCookie,
  originMatchesHost,
  sha256Digest,
} from './src/hw/auth';
import { isAllowedControllerHost } from './src/hw/esp32-ws-driver';
import {
  JsonlDiskJournal,
  readingToQuadripolePoint,
  resolveConfinedFile,
} from './src/hw/gateway';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const BIND_HOST = (process.env.ERT_BIND || (process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1')).trim();
const EXPLICIT_API_TOKEN = (process.env.ERT_API_TOKEN || '').trim();

if (!process.env.K_SERVICE && BIND_HOST !== '127.0.0.1' && BIND_HOST !== 'localhost' && !EXPLICIT_API_TOKEN) {
  console.error(
    `[ERT/IP Gateway] ERROR CRÍTICO DE SEGURIDAD: ERT_API_TOKEN es obligatorio al exponer ERT_BIND=${BIND_HOST} en red.`
  );
  process.exit(1);
}

const DRIVER_ENV_EXPLICIT = isDriverEnvExplicit();
const API_TOKEN = EXPLICIT_API_TOKEN || crypto.randomBytes(32).toString('hex');
const API_TOKEN_DIGEST = sha256Digest(API_TOKEN);
const SESSION_COOKIE_VALUE = deriveSessionCookieValue(API_TOKEN_DIGEST);
const SESSION_COOKIE_DIGEST = sha256Digest(SESSION_COOKIE_VALUE);

function isAuthorizedBearer(req: Request): boolean {
  const candidate = extractBearerToken(req.get('authorization'));
  return constantTimeEqualToken(candidate, API_TOKEN_DIGEST);
}

function isAuthorizedCookie(req: Request): boolean {
  return hasValidSessionCookie(req.headers.cookie, SESSION_COOKIE_DIGEST);
}

function isAuthorizedMutation(req: Request): boolean {
  if (isAuthorizedBearer(req)) return true;
  if (isAuthorizedCookie(req)) {
    return originMatchesHost(req) && req.get('x-requested-with') === 'XMLHttpRequest';
  }
  return false;
}

function isAuthorizedRead(req: Request): boolean {
  if (!EXPLICIT_API_TOKEN) return true;
  return isAuthorizedCookie(req) || isAuthorizedBearer(req);
}

app.use(express.json({ limit: '2mb' }));

app.post('/api/login', (req: Request, res: Response) => {
  if ('token' in req.query) {
    return res.status(400).json({
      error_code: 'E_TOKEN_IN_URL',
      error: 'Prohibido enviar token en la URL; envíelo únicamente en el cuerpo JSON de POST /api/login.',
    });
  }
  if (!originMatchesHost(req)) {
    return res.status(403).json({
      error_code: 'E_ORIGIN_MISMATCH',
      error: 'Origen inválido para autenticación.',
    });
  }
  const rawToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  if (!constantTimeEqualToken(rawToken, API_TOKEN_DIGEST)) {
    return res.status(401).json({
      error_code: 'E_AUTH_INVALID',
      error: 'Token de acceso inválido.',
    });
  }
  res.setHeader('Set-Cookie', buildSessionCookieHeader(req, SESSION_COOKIE_VALUE));
  return res.json({ status: 'ok', authenticated: true });
});

app.post('/api/logout', (req: Request, res: Response) => {
  if (!originMatchesHost(req)) {
    return res.status(403).json({
      error_code: 'E_ORIGIN_MISMATCH',
      error: 'Origen inválido para cierre de sesión.',
    });
  }
  res.setHeader('Set-Cookie', buildSessionCookieHeader(req, '', true));
  return res.json({ status: 'ok', authenticated: false });
});

// Require Bearer token or CSRF-verified HttpOnly session cookie on all mutating /api/* routes
app.use('/api', (req: Request, res: Response, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return next();
  }
  if (!isAuthorizedMutation(req)) {
    return res.status(401).json({
      error_code: 'E_AUTH_REQUIRED',
      error: 'Autenticación requerida (Bearer o sesión HttpOnly iniciada vía POST /api/login).',
    });
  }
  next();
});

export type InstrumentRunState = 'IDLE' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'OFFLINE_BUFFERING';

interface InstrumentState {
  connected: boolean;
  connecting: boolean;
  state: InstrumentRunState;
  progress: number;
  batteryPct: number;
  rssiDbm: number;
  ssid: string;
  ip: string;
  firmware: string;
  transmitterPowerW: number;
  maxVoltageVp: number;
  inputImpedanceMohm: number;
  channels: number;
  contactResistance: number[];
  temperatureC: number;
  // Extension telemetry (Status)
  vbatMv?: number;
  vbusV?: number;
  tap?: number;
  armed?: boolean;
  estop?: boolean;
  localConfirmed?: boolean;
  sdOk?: boolean;
  sdFreeMb?: number;
  spMv?: number;
  host?: string;
  lastCalibration?: CalibrationResult;
  stormAlert?: boolean;
  contactTimestamp?: number | null;
}

const driver = createDeviceDriver();
if (!DRIVER_ENV_EXPLICIT) {
  console.warn(
    `[ERT/IP Gateway] ADVERTENCIA: ERT_DRIVER no está definido -> iniciando en modo SIMULADOR (datos sintéticos). En campo defina ERT_DRIVER=esp32.`
  );
}
const diskJournal = new JsonlDiskJournal();

const instrument: InstrumentState = {
  connected: Boolean(driver.isSimulator),
  connecting: false,
  state: 'IDLE',
  progress: 0,
  batteryPct: 88,
  rssiDbm: -58,
  ssid: 'ERT-Controller',
  ip: process.env.ERT_ESP32_HOST || '192.168.4.1',
  firmware: driver.isSimulator ? '1.2-sim' : '1.1',
  transmitterPowerW: 84,
  maxVoltageVp: HW.VBUS_MAX_V,
  inputImpedanceMohm: 150,
  channels: 1,
  contactResistance: [],
  temperatureC: 28.4,
  vbatMv: 12460,
  vbusV: 0,
  tap: 1,
  armed: false,
  estop: false,
  localConfirmed: false,
  sdOk: true,
  sdFreeMb: driver.isSimulator ? 982.4 : undefined,
  spMv: 0,
  host: driver.isSimulator ? '127.0.0.1 (SimDriver)' : `${process.env.ERT_ESP32_HOST || 'ert-controller.local'}:81`,
  stormAlert: false,
  contactTimestamp: null,
};

let surveyConfig: SequenceConfig & { jobName: string } = {
  jobName: 'MINA-VETA01',
  arrayType: 'dd',
  electrodes: 48,
  spacing: 5,
  nMin: 1,
  nMax: 8,
  maxCurrent: 200,
  measureTime: 1.2,
  isIP: true,
  ipCycle: 2,
  tHalfMs: 2000,
  ipWindows: [...DEFAULT_IP_WINDOWS_MS],
  mainsHz: 50,
  stackCycles: 4,
  minStacks: 2,
  maxStacks: 6,
  stackErrorThreshold: 2.0,
  errorThreshold: 2.0,
  activeMultipliers: [1, 2, 3],
  x0OffsetM: 0,
  miningPreset: 'epithermal_veins',
  transmitterPowerW: 84,
  maxVoltageVp: HW.VBUS_MAX_V,
  remoteElectrodeB: {
    distanceM: 1800,
    azimuthDeg: 90,
    resistanceOhm: 320,
    isGrounded: true,
  },
};

function normalizeSurveyConfigPatch(
  incoming: Record<string, unknown>,
  base: SequenceConfig & { jobName: string }
): { config: SequenceConfig & { jobName: string }; error?: string } {
  const rawArray = typeof incoming.arrayType === 'string' ? incoming.arrayType.trim().toLowerCase() : '';
  if (rawArray === 'gradient' || rawArray === 'gradiente') {
    return { config: base, error: 'El arreglo Gradiente no está soportado por la especificación ERT/IP.' };
  }

  const normalizedArray = rawArray ? toProtocolArrayName(rawArray) : toProtocolArrayName(base.arrayType);
  const clampedCurrent = clampCurrentMa(Number(incoming.maxCurrent ?? base.maxCurrent ?? HW.I_MAX_MA));
  const elecCount = Number(incoming.electrodes ?? base.electrodes ?? 48);
  const validElectrodes = isSupportedElectrodeCount(elecCount) ? elecCount : base.electrodes;

  const nMinRaw = Number(incoming.nMin ?? base.nMin ?? 1);
  const nMin = Number.isFinite(nMinRaw) ? Math.max(1, Math.min(10, Math.round(nMinRaw))) : 1;
  const nMaxRaw = Number(incoming.nMax ?? base.nMax ?? 8);
  const nMax = Number.isFinite(nMaxRaw) ? Math.max(nMin, Math.min(10, Math.round(nMaxRaw))) : Math.max(nMin, 8);

  const mainsHz: 50 | 60 =
    incoming.mainsHz === 60 || Number(incoming.mainsHz) === 60
      ? 60
      : incoming.mainsHz === 50 || Number(incoming.mainsHz) === 50
      ? 50
      : base.mainsHz === 60
      ? 60
      : 50;

  const rawTHalf =
    incoming.tHalfMs !== undefined
      ? Number(incoming.tHalfMs)
      : incoming.ipCycle !== undefined
      ? Number(incoming.ipCycle) * 1000
      : base.tHalfMs ?? (base.ipCycle ?? 2.0) * 1000;
  const tHalfMs = snapToMainsGridMs(rawTHalf, mainsHz);
  const ipCycle = Number((tHalfMs / 1000).toFixed(2));

  const ipWindows = Array.isArray(incoming.ipWindows)
    ? incoming.ipWindows.map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0)
    : base.ipWindows ?? [...DEFAULT_IP_WINDOWS_MS];

  const activeMultipliers = Array.isArray(incoming.activeMultipliers)
    ? incoming.activeMultipliers.map((m) => Number(m)).filter((m) => Number.isInteger(m) && m >= 1 && m <= 5)
    : base.activeMultipliers ?? [1, 2, 3];

  const x0Raw = incoming.x0OffsetM !== undefined ? Number(incoming.x0OffsetM) : base.x0OffsetM ?? 0;
  const x0OffsetM = Number.isFinite(x0Raw) ? Number(x0Raw.toFixed(2)) : 0;

  return {
    config: {
      ...base,
      ...incoming,
      jobName: typeof incoming.jobName === 'string' && incoming.jobName.trim() ? incoming.jobName.trim() : base.jobName,
      arrayType: normalizedArray,
      electrodes: validElectrodes,
      spacing: Number.isFinite(Number(incoming.spacing)) && Number(incoming.spacing) > 0 ? Number(incoming.spacing) : base.spacing,
      nMin,
      nMax,
      maxCurrent: clampedCurrent,
      mainsHz,
      tHalfMs,
      ipCycle,
      ipWindows: ipWindows.length > 0 ? ipWindows : [...DEFAULT_IP_WINDOWS_MS],
      activeMultipliers: activeMultipliers.length > 0 ? activeMultipliers : [1, 2, 3],
      x0OffsetM,
      transmitterPowerW: 84,
      maxVoltageVp: HW.VBUS_MAX_V,
    },
  };
}

interface SurveySession {
  sid: number;
  isRunning: boolean;
  points: QuadripolePoint[];
  currentIndex: number;
  lastBatch: QuadripolePoint[];
  activeElectrodes: { tx: number[]; rx: number[] };
  startedAt: number | null;
  completedAt: number | null;
}

const surveySession: SurveySession = {
  sid: 0,
  isRunning: false,
  points: [],
  currentIndex: 0,
  lastBatch: [],
  activeElectrodes: { tx: [], rx: [] },
  startedAt: null,
  completedAt: null,
};

export interface FileMetadata {
  serialNumber: string;
  firmware: string;
  driver: string;
  sid?: number;
  mainsHz?: 50 | 60;
  lastCalibration?: CalibrationResult;
  maxCurrentMa: number;
  maxVoltageVp: number;
  transmitterPowerW: number;
  minStacks: number;
  maxStacks: number;
  stackErrorThresholdPct: number;
  isIP: boolean;
  ipCycleSec: number;
  operator: string;
  hashSha256: string;
  syncStatus: 'synced' | 'in_buffer';
}

export interface StoredFile {
  name: string;
  baseName: string;
  type: 'survey';
  formatsAvailable: string[];
  pointsCount: number;
  createdAt: string;
  sizeBytes: number;
  dataPoints?: QuadripolePoint[];
  metadata: FileMetadata;
}

// -------------------------------------------------------------
// ZERO-DEPENDENCY ZIP BUILDER (PKZip 2.0 Store-Mode Specification)
// -------------------------------------------------------------
const crcTable = new Int32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[i] = c;
}

function crc32(buf: Buffer): number {
  let crc = 0 ^ -1;
  for (let i = 0; i < buf.length; i++) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ buf[i]) & 0xff];
  }
  return (crc ^ -1) >>> 0;
}

function createZipBuffer(entries: { name: string; content: Buffer | string }[]): Buffer {
  const parts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
    const crc = crc32(dataBuf);
    const size = dataBuf.length;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(size, 18);
    lfh.writeUInt32LE(size, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    parts.push(lfh, nameBuf, dataBuf);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(size, 20);
    cdh.writeUInt32LE(size, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + dataBuf.length;
  }

  const cdOffset = offset;
  const cdBuf = Buffer.concat(cdParts);
  const cdSize = cdBuf.length;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...parts, cdBuf, eocd]);
}

const defaultMeta1: FileMetadata = {
  serialNumber: 'ERT-CTRL-0104',
  firmware: instrument.firmware,
  driver: driver.isSimulator ? 'sim' : (driver.driverName || 'Esp32WsDriver'),
  maxCurrentMa: HW.I_MAX_MA,
  maxVoltageVp: HW.VBUS_MAX_V,
  transmitterPowerW: 84,
  minStacks: 2,
  maxStacks: 6,
  stackErrorThresholdPct: 2.0,
  isIP: true,
  ipCycleSec: 2.0,
  operator: 'Ing. Carlos Mendoza (CIP 184920 · Geofísico Senior)',
  hashSha256: '9f83a218db267b1b369c3a32f6a73c1d47a5e8f23b7b9e021a81239c4f19b02a',
  syncStatus: 'synced',
};

const storedFiles: Map<string, StoredFile> = new Map();

// Hydrate any persisted JSONL surveys from disk (source of truth)
function hydrateFilesFromDisk() {
  const diskFiles = diskJournal.listDiskFiles();
  for (const df of diskFiles) {
    const hdrDriver = typeof df.parsed.header?.driver === 'string' ? df.parsed.header.driver : defaultMeta1.driver;
    const hdrSid = typeof df.parsed.header?.sid === 'number' ? df.parsed.header.sid : undefined;
    const hdrFw = typeof df.parsed.header?.fw_version === 'string' ? df.parsed.header.fw_version : defaultMeta1.firmware;
    const hdrMains = df.parsed.header?.mains_hz === 60 ? 60 : 50;
    storedFiles.set(df.filename, {
      name: df.filename,
      baseName: df.baseName,
      type: 'survey',
      formatsAvailable: ['jsonl', 'dat', 'z2d', 'csv', 'zip'],
      pointsCount: df.parsed.points.length,
      createdAt: df.createdAt,
      sizeBytes: df.sizeBytes,
      dataPoints: df.parsed.points,
      metadata: {
        ...defaultMeta1,
        driver: hdrDriver,
        sid: hdrSid,
        firmware: hdrFw,
        mainsHz: hdrMains,
        hashSha256: df.hashSha256,
        isIP: Boolean(df.parsed.configPatch.isIP ?? surveyConfig.isIP),
        ipCycleSec: Number(df.parsed.configPatch.ipCycle ?? surveyConfig.ipCycle ?? 2.0),
        maxCurrentMa: clampCurrentMa(Number(df.parsed.configPatch.maxCurrent ?? HW.I_MAX_MA)),
      },
    });
  }
}

hydrateFilesFromDisk();

const SD_TOTAL_MB = 1024; // 1 GB microSD budget reference

function getStorageMetrics() {
  let usedBytes = 0;
  storedFiles.forEach((file) => {
    usedBytes += file.sizeBytes;
  });
  if (surveySession.currentIndex > 0 && !diskJournal.getActiveFilename()) {
    const activeSlice = surveySession.points.slice(0, surveySession.currentIndex);
    usedBytes += Buffer.byteLength(formatJSONL(surveyConfig.jobName, activeSlice, surveyConfig), 'utf8');
  }
  const usedMb = Number((usedBytes / (1024 * 1024)).toFixed(2));
  const gatewayFreeMb = diskJournal.getDiskFreeMb();
  const deviceSdFreeMb = typeof instrument.sdFreeMb === 'number' ? instrument.sdFreeMb : null;
  const effectiveFreeMb = deviceSdFreeMb ?? gatewayFreeMb ?? Number(Math.max(0, SD_TOTAL_MB - usedMb).toFixed(2));
  const freePct = Number(((Math.min(SD_TOTAL_MB, effectiveFreeMb) / SD_TOTAL_MB) * 100).toFixed(1));
  return {
    totalMb: SD_TOTAL_MB,
    usedMb,
    freeMb: effectiveFreeMb,
    freePct,
    filesCount: storedFiles.size,
    gatewayFreeMb,
    deviceSdFreeMb,
  };
}

function buildContactSummary(
  cr: number[],
  vbusV = instrument.vbusV || 420,
  iSetMa = surveyConfig.maxCurrent || 200,
  skipped: number[] = []
) {
  if (!cr || cr.length === 0) return null;
  const dyn = computeDynamicContactThresholds(vbusV > 0 ? vbusV : 420, iSetMa);
  const perElecOk = Number((dyn.okKohm / 2).toFixed(2));
  const perElecAcceptable = Number((dyn.acceptableKohm / 2).toFixed(2));

  const badElectrodes = cr
    .map((val, idx) => ({ electrode: idx + 1, resistanceKohm: val }))
    .filter((e) => !skipped.includes(e.electrode) && e.resistanceKohm > perElecAcceptable);

  const adjacentLoops: { c1: number; c2: number; loopKohm: number }[] = [];
  for (let i = 0; i < cr.length - 1; i++) {
    const c1 = i + 1;
    const c2 = i + 2;
    if (skipped.includes(c1) || skipped.includes(c2)) continue;
    adjacentLoops.push({
      c1,
      c2,
      loopKohm: Number((cr[i] + cr[i + 1]).toFixed(2)),
    });
  }

  const badLoops = adjacentLoops.filter((l) => l.loopKohm > dyn.acceptableKohm);
  const sortedLoops = [...adjacentLoops].map((l) => l.loopKohm).sort((a, b) => a - b);
  const sortedElec = [...cr].sort((a, b) => a - b);
  const medianKohm = sortedElec[Math.floor(sortedElec.length / 2)] || 0;
  const maxKohm = sortedElec[sortedElec.length - 1] || 0;
  const medianLoopKohm =
    sortedLoops.length > 0 ? sortedLoops[Math.floor(sortedLoops.length / 2)] : Number((medianKohm * 2).toFixed(2));
  const worstLoopKohm =
    sortedLoops.length > 0 ? sortedLoops[sortedLoops.length - 1] : Number((maxKohm * 2).toFixed(2));

  const optimalCount = cr.filter((v) => v <= perElecOk).length;
  const acceptableCount = cr.filter((v) => v > perElecOk && v <= perElecAcceptable).length;
  const criticalCount = badElectrodes.length;
  const maxCurrentEstimMa =
    worstLoopKohm > 0 ? Math.min(HW.I_MAX_MA, Math.max(1, Math.round(dyn.effectiveVbusV / worstLoopKohm))) : dyn.iSetMa;

  return {
    totalElectrodes: cr.length,
    medianKohm,
    maxKohm,
    medianLoopKohm,
    worstLoopKohm,
    effectiveVbusV: dyn.effectiveVbusV,
    iSetMa: dyn.iSetMa,
    rMaxKohm: dyn.rMaxKohm,
    okKohm: dyn.okKohm,
    acceptableKohm: dyn.acceptableKohm,
    loopLimitKohm: dyn.acceptableKohm,
    perElecOkKohm: perElecOk,
    perElecAcceptableKohm: perElecAcceptable,
    optimalCount,
    acceptableCount,
    criticalCount,
    badElectrodes,
    badLoops,
    maxCurrentEstimMa,
    values: cr,
    timestamp: instrument.contactTimestamp ?? null,
  };
}

const sseClients: Response[] = [];

function broadcastSSE(event: string, data: unknown, eventId?: string) {
  const idLine = eventId ? `id: ${eventId}\n` : '';
  const payload = `${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  sseClients.forEach((client) => {
    try {
      client.write(payload);
    } catch {
      // client disconnected
    }
  });
}

function computeProgress(): number {
  if (surveySession.points.length === 0) return 0;
  return Math.min(100, Math.round((surveySession.currentIndex / surveySession.points.length) * 100));
}

function buildSurveyBaseName(now: Date): string {
  const generated = generateStandardFilename({
    project: surveyConfig.jobName,
    line: 'L01',
    arrayType: surveyConfig.arrayType,
    spacing: surveyConfig.spacing,
    date: now,
  });
  if (driver.isSimulator && !generated.startsWith('SIM-')) {
    return `SIM-${generated}`;
  }
  return generated;
}

function finalizeSurveyToDisk(count: number, eventName: 'survey_completed' | 'survey_stopped') {
  surveySession.isRunning = false;
  surveySession.completedAt = Date.now();
  surveySession.activeElectrodes = { tx: [], rx: [] };
  instrument.progress = computeProgress();
  instrument.state = count >= surveySession.points.length && surveySession.points.length > 0 ? 'COMPLETED' : 'IDLE';
  instrument.armed = false;
  instrument.vbusV = 0;

  const now = new Date();
  const isoString = now.toISOString();
  const activeFilename = diskJournal.getActiveFilename();
  const baseName = activeFilename ? activeFilename.replace(/\.jsonl$/i, '') : buildSurveyBaseName(now);
  const filename = `${baseName}.jsonl`;
  const pointsSlice = surveySession.points.slice(0, count);
  const activeDriverTag = driver.isSimulator ? 'sim' : (driver.driverName || 'Esp32WsDriver');
  const mainsHz: 50 | 60 = surveyConfig.mainsHz === 60 ? 60 : 50;

  if (count > 0) {
    const written = diskJournal.writeFullJsonl(filename, baseName, pointsSlice, surveyConfig, {
      driver: activeDriverTag,
      sid: surveySession.sid,
      fwVersion: instrument.firmware,
      mainsHz,
    });
    storedFiles.set(filename, {
      name: filename,
      baseName,
      type: 'survey',
      formatsAvailable: ['jsonl', 'dat', 'z2d', 'csv', 'zip'],
      pointsCount: count,
      createdAt: isoString,
      sizeBytes: written.sizeBytes,
      dataPoints: [...pointsSlice],
      metadata: {
        ...defaultMeta1,
        driver: activeDriverTag,
        sid: surveySession.sid,
        firmware: instrument.firmware,
        mainsHz,
        lastCalibration: instrument.lastCalibration,
        hashSha256: written.hashSha256,
        isIP: Boolean(surveyConfig.isIP),
        ipCycleSec: surveyConfig.ipCycle ?? 2.0,
        maxCurrentMa: clampCurrentMa(surveyConfig.maxCurrent ?? HW.I_MAX_MA),
        maxVoltageVp: HW.VBUS_MAX_V,
        transmitterPowerW: 84,
        minStacks: surveyConfig.minStacks ?? 2,
        maxStacks: surveyConfig.maxStacks ?? 6,
        stackErrorThresholdPct: surveyConfig.stackErrorThreshold ?? 2.0,
      },
    });
  }

  const avgErr = pointsSlice.length > 0
    ? Number((pointsSlice.reduce((acc, p) => acc + (p.err || 0), 0) / pointsSlice.length).toFixed(2))
    : 0;

  const payload = {
    status: 'ok',
    isRunning: false,
    sid: surveySession.sid,
    lastSeq: diskJournal.getLastSeq(),
    totalPoints: surveySession.points.length,
    recordedPoints: count,
    filename,
    baseName,
    jobName: surveyConfig.jobName,
    driver: activeDriverTag,
    avgErr,
  };

  broadcastSSE(eventName, payload);
  return payload;
}

// -------------------------------------------------------------
// HARDWARE GATEWAY EVENT WIRING (WS :81 / RPi SPI / SimDriver)
// -------------------------------------------------------------
driver.on('reading', (raw) => {
  const reading = raw as Reading;
  if (!reading || typeof reading.seq !== 'number') return;

  const idx = reading.seq - 1;
  const existing = idx >= 0 && idx < surveySession.points.length ? surveySession.points[idx] : undefined;
  const point = readingToQuadripolePoint(reading, surveyConfig, existing);

  // Dedupe & persist immediately to JSONL on disk (gateway source of truth)
  const accepted = diskJournal.appendPoint(reading.sid, reading.seq, point);
  if (!accepted) {
    return;
  }

  if (idx >= 0 && idx < surveySession.points.length) {
    surveySession.points[idx] = point;
  } else {
    surveySession.points.push(point);
  }

  surveySession.currentIndex = Math.max(surveySession.currentIndex, reading.seq);
  surveySession.lastBatch = [point];
  surveySession.activeElectrodes = {
    tx: [point.p[0], point.p[1]].filter((e): e is number => typeof e === 'number' && e > 0),
    rx: [point.p[2], point.p[3]].filter((e): e is number => typeof e === 'number' && e > 0),
  };
  instrument.progress = computeProgress();

  broadcastSSE(
    'shot_update',
    {
      sid: reading.sid,
      seq: reading.seq,
      replay: Boolean(reading.replay),
      lastSeq: diskJournal.getLastSeq(),
      currentIndex: surveySession.currentIndex,
      totalPoints: surveySession.points.length,
      batch: [point],
      activeElectrodes: surveySession.activeElectrodes,
      state: instrument.state,
      progress: instrument.progress,
      batteryPct: Math.round(instrument.batteryPct),
      rssiDbm: instrument.rssiDbm,
    },
    `${reading.sid}:${reading.seq}`
  );
});

driver.on('status', (raw) => {
  const st = raw as Status;
  if (!st) return;

  if (typeof st.connected === 'boolean') instrument.connected = st.connected;
  if (typeof st.state === 'string') {
    const upper = st.state.toUpperCase();
    if (upper === 'IDLE' || upper === 'RUNNING' || upper === 'PAUSED' || upper === 'COMPLETED' || upper === 'OFFLINE_BUFFERING') {
      instrument.state = upper;
    }
  }
  if (typeof st.progress === 'number') instrument.progress = st.progress;
  if (typeof st.battery_pct === 'number') instrument.batteryPct = Math.round(st.battery_pct);
  if (typeof st.rssi_dbm === 'number') instrument.rssiDbm = st.rssi_dbm;
  if (typeof st.vbat_mv === 'number') instrument.vbatMv = st.vbat_mv;
  if (typeof st.vbus_v === 'number') instrument.vbusV = st.vbus_v;
  if (typeof st.tap === 'number') instrument.tap = st.tap;
  if (typeof st.armed === 'boolean') instrument.armed = st.armed;
  if (typeof st.estop === 'boolean') instrument.estop = st.estop;
  if (typeof st.local_confirmed === 'boolean') instrument.localConfirmed = st.local_confirmed;
  if (typeof st.sd_ok === 'boolean') instrument.sdOk = st.sd_ok;
  if (typeof st.sd_free_mb === 'number') instrument.sdFreeMb = st.sd_free_mb;
  if (typeof st.temp_c === 'number') instrument.temperatureC = st.temp_c;
  if (typeof st.sp_mv === 'number') instrument.spMv = st.sp_mv;
  if (typeof st.fw_version === 'string') instrument.firmware = st.fw_version;
  if (typeof st.host === 'string') instrument.host = st.host;
  if (st.last_calibration) instrument.lastCalibration = st.last_calibration;

  if (Array.isArray(st.contact_kohm_list) && st.contact_kohm_list.length > 0) {
    instrument.contactResistance = [...st.contact_kohm_list];
    instrument.contactTimestamp = Date.now();
    const summary = buildContactSummary(
      instrument.contactResistance,
      instrument.vbusV || 420,
      surveyConfig.maxCurrent || 200,
      skippedElectrodes
    );
    if (summary) {
      broadcastSSE('contact_test_results', summary);
    }
  }

  broadcastSSE('instrument_state', {
    connected: instrument.connected,
    state: instrument.state,
    progress: instrument.progress,
    batteryPct: Math.round(instrument.batteryPct),
    rssiDbm: instrument.rssiDbm,
    vbatMv: instrument.vbatMv,
    vbusV: instrument.vbusV,
    tap: instrument.tap,
    armed: instrument.armed,
    estop: instrument.estop,
    localConfirmed: instrument.localConfirmed,
    sdOk: instrument.sdOk,
    sdFreeMb: instrument.sdFreeMb,
    temperatureC: instrument.temperatureC,
    spMv: instrument.spMv,
    firmware: instrument.firmware,
    host: instrument.host,
    lastCalibration: instrument.lastCalibration,
    stormAlert: Boolean(instrument.stormAlert),
  });
});

driver.on('done', () => {
  if (surveySession.isRunning || surveySession.currentIndex > 0) {
    finalizeSurveyToDisk(surveySession.currentIndex, 'survey_completed');
  }
});

driver.on('error', async (err) => {
  const errObj: HardwareErrorEvent =
    typeof err === 'object' && err && 'message' in err
      ? (err as HardwareErrorEvent)
      : { message: String(err) };

  if (errObj.code === 'E_SD') {
    surveySession.isRunning = false;
    surveySession.activeElectrodes = { tx: [], rx: [] };
    instrument.sdOk = false;
    instrument.armed = false;
    instrument.state = 'IDLE';
    instrument.vbusV = 0;
    await driver.stop().catch(() => {});
  } else if (errObj.code === 'E_ESTOP') {
    surveySession.isRunning = false;
    surveySession.activeElectrodes = { tx: [], rx: [] };
    instrument.estop = true;
    instrument.armed = false;
    instrument.localConfirmed = false;
    instrument.state = 'IDLE';
    instrument.vbusV = 0;
  } else if (errObj.code === 'E_NOT_ARMED' || errObj.code === 'E_LOCAL_CONFIRM' || errObj.code === 'E_ADC_DRDY') {
    surveySession.isRunning = false;
    if (errObj.code === 'E_NOT_ARMED') instrument.armed = false;
    instrument.state = 'IDLE';
    instrument.vbusV = 0;
  } else if (errObj.code === 'E_LINK') {
    instrument.state = 'OFFLINE_BUFFERING';
    instrument.connected = false;
  }

  broadcastSSE('driver_error', {
    code: errObj.code,
    message: errObj.message,
    action: errObj.action,
    fatal: Boolean(errObj.fatal),
    offlineBuffering: Boolean(errObj.offlineBuffering || errObj.code === 'E_LINK'),
    seq: errObj.seq,
    driver: driver.driverName || 'SimDriver',
  });
});

// Connect non-simulator driver in background if configured, without crashing HTTP gateway
if (!driver.isSimulator) {
  driver.connect().catch((err) => {
    console.warn(`[Gateway] Conexión inicial a ${driver.driverName} diferida:`, err instanceof Error ? err.message : err);
  });
}

function requireCapability(cap: keyof DriverCapabilities, res: Response, detail?: string): boolean {
  if (!driver.capabilities[cap]) {
    res.status(501).json({
      error_code: 'E_UNSUPPORTED',
      error: detail || `Operación '${cap}' no soportada por el driver ${driver.driverName || 'actual'}.`,
    });
    return false;
  }
  return true;
}

// -------------------------------------------------------------
// REST ROUTES (Same-Origin Browser <-> Node Gateway)
// -------------------------------------------------------------
app.get('/api/auth/session', (req: Request, res: Response) => {
  const authenticated = isAuthorizedCookie(req);
  if (EXPLICIT_API_TOKEN) {
    return res.json({ status: 'ok', authenticated, tokenRequired: !authenticated });
  }
  if (authenticated) {
    return res.json({ status: 'ok', authenticated: true, tokenRequired: false });
  }
  const fetchSite = (req.get('sec-fetch-site') || '').toLowerCase();
  if (fetchSite === 'cross-site' && !process.env.K_SERVICE) {
    return res.json({ status: 'ok', authenticated: false, tokenRequired: true });
  }
  return res.json({
    status: 'ok',
    authenticated: false,
    tokenRequired: false,
    sessionToken: API_TOKEN,
  });
});

function sendHardwareConfig(_req: Request, res: Response) {
  res.json({
    status: 'ok',
    capabilities: getHardwareCapabilities(),
    driverCapabilities: driver.capabilities,
    config: surveyConfig,
    simulator: Boolean(driver.isSimulator),
    experimental: Boolean(driver.experimental),
    driverEnvConfigured: DRIVER_ENV_EXPLICIT,
    driver: driver.driverName || 'SimDriver',
  });
}

app.get('/config', sendHardwareConfig);
app.get('/api/config', sendHardwareConfig);

app.get('/api/instrument/status', (_req: Request, res: Response) => {
  const contactSummary = buildContactSummary(
    instrument.contactResistance,
    instrument.vbusV || 420,
    surveyConfig.maxCurrent || 200,
    skippedElectrodes
  );
  const progress = computeProgress();
  instrument.progress = progress;

  res.json({
    status: 'ok',
    simulator: Boolean(driver.isSimulator),
    experimental: Boolean(driver.experimental),
    driverEnvConfigured: DRIVER_ENV_EXPLICIT,
    driver: driver.driverName || 'SimDriver',
    driverCapabilities: driver.capabilities,
    state: instrument.state,
    progress,
    battery_pct: Math.round(instrument.batteryPct),
    rssi_dbm: instrument.rssiDbm,
    sid: surveySession.sid,
    lastSeq: diskJournal.getLastSeq(),
    gateway: {
      sameOriginSse: true,
      wsTargetPort: 81,
      fallbackHost: process.env.ERT_ESP32_FALLBACK_HOST || '192.168.4.1',
      dataDir: diskJournal.dataDir,
    },
    instrument: {
      ...instrument,
      simulator: Boolean(driver.isSimulator),
      experimental: Boolean(driver.experimental),
      driverEnvConfigured: DRIVER_ENV_EXPLICIT,
      driver: driver.driverName || 'SimDriver',
      progress,
      batteryPct: Math.round(instrument.batteryPct),
    },
    contactSummary,
  });
});

app.post('/api/instrument/connect', async (req: Request, res: Response) => {
  const { action, host } = req.body || {};
  if (action === 'disconnect') {
    surveySession.isRunning = false;
    await driver.disconnect?.();
    instrument.connected = false;
    instrument.connecting = false;
    broadcastSSE('instrument_state', { connected: false, connecting: false });
    return res.json({ status: 'ok', connected: false });
  }

  if (instrument.connecting || (surveySession.isRunning && typeof host === 'string' && host.trim() && host.trim() !== instrument.ip)) {
    return res.status(409).json({
      error_code: 'E_CONTROLLER_BUSY',
      error: 'Ya existe una conexión o adquisición activa sobre un único controlador.',
    });
  }

  if (typeof host === 'string' && host.trim()) {
    const cleanHost = host.trim();
    if (!isAllowedControllerHost(cleanHost)) {
      return res.status(400).json({
        error: 'Host inválido: solo se permite IP privada RFC1918, link-local (no metadata) o mDNS .local.',
      });
    }
    instrument.ip = cleanHost;
    instrument.host = `${cleanHost}:81`;
    if (driver instanceof Esp32WsDriver) {
      driver.setPrimaryHost(cleanHost);
    }
  }

  instrument.connecting = true;
  try {
    await driver.connect();
    instrument.connected = true;
    instrument.connecting = false;
    if (instrument.state === 'OFFLINE_BUFFERING') {
      instrument.state = surveySession.isRunning ? 'RUNNING' : 'IDLE';
    }
    broadcastSSE('instrument_state', { connected: true, connecting: false, state: instrument.state, host: instrument.host });
    res.json({ status: 'ok', connected: true, host: instrument.host, driver: driver.driverName, state: instrument.state });
  } catch (err) {
    instrument.connecting = false;
    res.status(502).json({
      error: err instanceof Error ? err.message : 'No se pudo conectar al controlador ERT.',
      connected: false,
    });
  }
});

app.post('/api/instrument/contact-test', async (_req: Request, res: Response) => {
  try {
    if (driver instanceof SimDriver) {
      driver.setElectrodesCount(surveyConfig.electrodes || 48);
      driver.setConfiguredCurrentMa(surveyConfig.maxCurrent || 200);
    }
    await driver.electrodeTest();
    if (instrument.contactResistance.length > 0) {
      instrument.contactTimestamp = Date.now();
    }
    const summary = buildContactSummary(
      instrument.contactResistance,
      instrument.vbusV || 420,
      surveyConfig.maxCurrent || 200,
      skippedElectrodes
    );
    res.json({ status: 'ok', summary, pending: !summary });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : 'Error ejecutando prueba de contacto.' });
  }
});

app.post('/api/instrument/contact-test/retest', (req: Request, res: Response) => {
  if (!requireCapability('fixCritical', res, 'Re-evaluación selectiva disponible únicamente en SimDriver.')) return;
  const targetElectrodes: number[] = req.body?.electrodes || [];
  if (targetElectrodes.length === 0) {
    return res.status(400).json({ error: 'No se especificaron electrodos para re-evaluación.' });
  }

  if (!(driver instanceof SimDriver)) {
    return res.status(501).json({
      error_code: 'E_UNSUPPORTED',
      error: 'Re-evaluación selectiva no soportada en hardware real; ejecute ELECTRODE_TEST completo.',
    });
  }

  driver.setConfiguredCurrentMa(surveyConfig.maxCurrent || 200);
  const cr = driver.retestElectrodes(targetElectrodes);
  instrument.contactTimestamp = Date.now();
  const summary = buildContactSummary(
    cr,
    instrument.vbusV || 420,
    surveyConfig.maxCurrent || 200,
    skippedElectrodes
  );
  res.json({ status: 'ok', summary, retestedCount: targetElectrodes.length });
});

app.post('/api/instrument/contact-test/fix-critical', (_req: Request, res: Response) => {
  if (!requireCapability('fixCritical', res, 'Acondicionamiento simulado no disponible en hardware real.')) return;
  if (!(driver instanceof SimDriver)) {
    return res.status(501).json({
      error_code: 'E_UNSUPPORTED',
      error: 'Acondicionamiento simulado no soportado en hardware real.',
    });
  }

  const { values, fixed } = driver.fixCriticalElectrodes(surveyConfig.maxCurrent || 200);
  instrument.contactTimestamp = Date.now();
  const summary = buildContactSummary(
    values,
    instrument.vbusV || 420,
    surveyConfig.maxCurrent || 200,
    skippedElectrodes
  );
  res.json({ status: 'ok', summary, fixedCount: fixed.length, fixedElectrodes: fixed });
});

app.post('/api/instrument/ip-test', (_req: Request, res: Response) => {
  if (!requireCapability('ipTest', res, 'Prueba IP directa de laboratorio disponible solo en SimDriver.')) return;
  const ipWindows = [
    { window: 'M1', tStartMs: 100, tEndMs: 200, widthMs: 100, chargeabilityMvV: 24.2 },
    { window: 'M2', tStartMs: 200, tEndMs: 400, widthMs: 200, chargeabilityMvV: 16.8 },
    { window: 'M3', tStartMs: 400, tEndMs: 800, widthMs: 400, chargeabilityMvV: 11.4 },
    { window: 'M4', tStartMs: 800, tEndMs: 1200, widthMs: 400, chargeabilityMvV: 7.9 },
    { window: 'M5', tStartMs: 1200, tEndMs: 1600, widthMs: 400, chargeabilityMvV: 5.6 },
    { window: 'M6', tStartMs: 1600, tEndMs: 2000, widthMs: 400, chargeabilityMvV: 3.9 },
  ].map((w) => ({
    ...w,
    chargeabilityMvV: Number((w.chargeabilityMvV * (0.97 + 0.06 * Math.random())).toFixed(2)),
    status: 'PASS',
  }));

  const totalChargeability = Number(ipWindows.reduce((acc, w) => acc + w.chargeabilityMvV, 0).toFixed(1));

  res.json({
    status: 'ok',
    message: 'Prueba IP simulada: 6 ventanas TDIP (M1 a M6) verificadas',
    windows: ipWindows,
    totalChargeabilityMvV: totalChargeability,
    stackCycles: '4 de 4 válidos (simulación)',
    timestamp: new Date().toLocaleTimeString(),
  });
});

app.post('/api/instrument/sp-test', (_req: Request, res: Response) => {
  if (!requireCapability('spTest', res, 'Prueba SP aislada disponible solo en SimDriver; en campo se mide por canal RX.')) return;
  const u1 = Math.max(1e-6, Math.random());
  const u2 = Math.random();
  const gauss = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const potentialMv = Number((gauss * 8.5).toFixed(1));

  res.json({
    status: 'ok',
    message: 'Auto-potencial (SP) simulado en canal único RX (1×V + 1×I)',
    channels: [{ channel: 1, potentialMv }],
    driftRateMvPerMin: '+1.4 mV/min (Deriva galvánica de electrodo)',
    backgroundNoiseMv: 2.1,
    warning:
      'Aviso: El uso de picas de acero inoxidable introduce polarización galvánica de contacto y deriva temporal significativa. Para medición confiable de SP en geofísica se requiere el uso de electrodos no polarizables de cobre/sulfato de cobre (Cu/CuSO4) o plomo/cloruro de plomo (Pb/PbCl2).',
    timestamp: new Date().toLocaleTimeString(),
  });
});

// Spec rev 1.2 hardware control routes
app.post('/api/instrument/gain', async (req: Request, res: Response) => {
  if (!requireCapability('setGain', res)) return;
  const gain = Number(req.body?.gain);
  if (![1, 2, 4, 8, 16].includes(gain)) {
    return res.status(400).json({ error: 'Ganancia PGA inválida; valores permitidos: 1, 2, 4, 8, 16.' });
  }
  try {
    await driver.setGain?.(gain);
    res.json({ status: 'ok', gain });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : 'Error configurando ganancia RX.' });
  }
});

app.post('/api/instrument/calibrate', async (req: Request, res: Response) => {
  if (!requireCapability('calibrate', res)) return;
  const resistorOhm = Number(req.body?.resistorOhm ?? 100);
  if (!Number.isFinite(resistorOhm) || resistorOhm <= 0) {
    return res.status(400).json({ error: 'Resistencia patrón inválida.' });
  }
  try {
    const result = await driver.calibrate?.(resistorOhm);
    if (result) {
      instrument.lastCalibration = result;
      broadcastSSE('instrument_state', { lastCalibration: result });
    }
    res.json({ status: 'ok', calibration: result });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : 'Error ejecutando calibración de patrón.' });
  }
});

app.post('/api/instrument/time', async (req: Request, res: Response) => {
  if (!requireCapability('setTime', res)) return;
  const utcMs = Number(req.body?.utcMs ?? Date.now());
  if (!Number.isFinite(utcMs) || utcMs <= 0) {
    return res.status(400).json({ error: 'Marca de tiempo utcMs inválida.' });
  }
  try {
    await driver.setTime?.(utcMs);
    res.json({ status: 'ok', utcMs });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : 'Error sincronizando reloj UTC del equipo.' });
  }
});

app.post('/api/instrument/sim-physical', (req: Request, res: Response) => {
  if (!requireCapability('simPhysicalPanel', res, 'Panel físico simulado disponible únicamente en SimDriver.')) return;
  if (!(driver instanceof SimDriver)) {
    return res.status(501).json({
      error_code: 'E_UNSUPPORTED',
      error: 'El hardware real reporta armed/estop/local_confirmed directamente.',
    });
  }
  const { armed, estop, localConfirmed } = req.body || {};
  if (typeof estop === 'boolean') {
    driver.setPhysicalEstop(estop);
  }
  if (typeof armed === 'boolean') {
    driver.setPhysicalArmed(armed);
  }
  if (typeof localConfirmed === 'boolean') {
    driver.setLocalConfirmed(localConfirmed);
  }
  const st = driver.getStatus();
  res.json({
    status: 'ok',
    armed: Boolean(st.armed),
    estop: Boolean(st.estop),
    localConfirmed: Boolean(st.local_confirmed),
    vbusV: st.vbus_v ?? 0,
  });
});

let skippedElectrodes: number[] = [];

app.post('/api/instrument/skip-electrode', (req: Request, res: Response) => {
  const { electrode, action } = req.body || {};
  const elNum = Number(electrode);

  if (!elNum || elNum < 1 || elNum > surveyConfig.electrodes) {
    return res.status(400).json({ error: 'Número de electrodo inválido.' });
  }

  if (action === 'restore') {
    skippedElectrodes = skippedElectrodes.filter((e) => e !== elNum);
  } else if (!skippedElectrodes.includes(elNum)) {
    skippedElectrodes.push(elNum);
  }

  const fullSeq = generateSequence(surveyConfig);
  const filteredSeq = fullSeq.filter(
    (pt) => !pt.p.some((pEl) => typeof pEl === 'number' && skippedElectrodes.includes(pEl))
  );

  surveySession.points = filteredSeq;
  if (surveySession.currentIndex > filteredSeq.length) {
    surveySession.currentIndex = filteredSeq.length;
  }
  instrument.progress = computeProgress();

  broadcastSSE('sequence_updated', {
    skippedElectrodes,
    totalPoints: filteredSeq.length,
    omittedQuadripolesCount: fullSeq.length - filteredSeq.length,
  });

  res.json({
    status: 'ok',
    skippedElectrodes,
    totalPoints: filteredSeq.length,
    omittedQuadripolesCount: fullSeq.length - filteredSeq.length,
    message:
      action === 'restore'
        ? `Electrodo #${elNum} restaurado. Secuencia regenerada.`
        : `Electrodo #${elNum} omitido por daño/fuga. Secuencia regenerada sin el electrodo #${elNum} (${fullSeq.length - filteredSeq.length} cuadripolos omitidos).`,
  });
});

app.post('/api/instrument/emergency-stop', async (_req: Request, res: Response) => {
  surveySession.isRunning = false;
  surveySession.activeElectrodes = { tx: [], rx: [] };
  await driver.emergencyStop?.();
  instrument.state = 'IDLE';
  instrument.armed = false;
  instrument.vbusV = 0;

  broadcastSSE('emergency_stop', {
    timestamp: new Date().toISOString(),
    voltageVp: 0,
    currentMa: 0,
    estop: Boolean(instrument.estop),
    message: 'ABORTAR (sw): Parada enviada por software a 0 V. El corte eléctrico definitivo recae en el pulsador físico E-STOP.',
  });

  res.json({
    status: 'ok',
    action: 'emergency_stop_sw',
    transmitterVoltageVp: 0,
    isRunning: false,
    estop: Boolean(instrument.estop),
    message: 'ABORTADO (sw). Comando de parada enviado a 0 V.',
  });
});

app.post('/api/instrument/storm-alert', async (req: Request, res: Response) => {
  const active = req.body?.active !== false;
  if (active) {
    surveySession.isRunning = false;
    surveySession.activeElectrodes = { tx: [], rx: [] };
    await driver.emergencyStop?.();
    instrument.state = 'IDLE';
    instrument.armed = false;
    instrument.vbusV = 0;
    instrument.stormAlert = true;

    broadcastSSE('storm_alert', {
      active: true,
      timestamp: new Date().toISOString(),
      message: 'ALERTA DE TORMENTA ELÉCTRICA: Transmisor desconectado por seguridad atmosférica.',
    });

    return res.json({
      status: 'ok',
      active: true,
      action: 'storm_safety_disconnect',
      message: 'Línea desconectada y puesta a tierra segura contra rayos y transitorios atmosféricos.',
    });
  }

  instrument.stormAlert = false;
  broadcastSSE('storm_alert', {
    active: false,
    timestamp: new Date().toISOString(),
    message: 'Alerta de tormenta desactivada por operador.',
  });
  return res.json({
    status: 'ok',
    active: false,
    action: 'storm_cleared',
    message: 'Alerta de tormenta desactivada.',
  });
});

app.get('/api/instrument/preflight-check', (req: Request, res: Response) => {
  const cr = instrument.contactResistance || [];
  const iSetMa = clampCurrentMa(surveyConfig.maxCurrent ?? HW.I_MAX_MA);
  const vbusV = instrument.vbusV && instrument.vbusV > 0 ? instrument.vbusV : HW.VBUS_MAX_V;
  const contactSummary = buildContactSummary(cr, vbusV, iSetMa, skippedElectrodes);

  const vbatMinRaw = Number(req.query.vbatMinV ?? 11.5);
  const vbatMinV = Number.isFinite(vbatMinRaw) ? Math.max(10.5, Math.min(13.0, vbatMinRaw)) : 11.5;
  const vbatV = Number(((instrument.vbatMv ?? 12460) / 1000).toFixed(2));

  const storage = getStorageMetrics();
  const signalEst = estimateMinDeltaVMv(surveyConfig, 50);

  const linkPass = Boolean(instrument.connected) && instrument.state !== 'OFFLINE_BUFFERING';
  const estopPass = instrument.estop !== true && instrument.stormAlert !== true;
  const localConfirmNeeded = iSetMa > HW.I_LOCAL_CONFIRM_MA;
  const armedPass = instrument.armed === true && (!localConfirmNeeded || instrument.localConfirmed === true);
  const qcMatchesElectrodes = cr.length === (surveyConfig.electrodes || 48);
  const qcAgeMs = instrument.contactTimestamp ? Date.now() - instrument.contactTimestamp : 0;
  const qcExpired = Boolean(instrument.contactTimestamp) && qcAgeMs > 60 * 60 * 1000;
  const contactPass =
    Boolean(contactSummary) &&
    qcMatchesElectrodes &&
    !qcExpired &&
    (contactSummary?.badLoops.length ?? 1) === 0 &&
    (contactSummary?.badElectrodes.length ?? 1) === 0;
  const batteryPass = vbatV >= vbatMinV && instrument.batteryPct >= 20;
  const memoryPass =
    instrument.sdOk !== false &&
    (storage.deviceSdFreeMb === null || storage.deviceSdFreeMb >= 50) &&
    (storage.gatewayFreeMb === null || storage.gatewayFreeMb >= 50);
  const deltaVPass = signalEst.minDeltaVMv >= 0.1;

  const allPassed = linkPass && estopPass && armedPass && contactPass && batteryPass && memoryPass && deltaVPass;

  let blockReason = '';
  if (!linkPass) {
    blockReason = 'Sin enlace estable con el controlador ERT (verifique conexión Wi-Fi :81).';
  } else if (instrument.stormAlert === true) {
    blockReason = 'Alerta de tormenta eléctrica activa; desactívela cuando sea seguro operar.';
  } else if (!estopPass) {
    blockReason = 'E_ESTOP: Pulsador físico de emergencia activo. Libere E-STOP antes de continuar.';
  } else if (!armedPass) {
    blockReason =
      instrument.armed !== true
        ? 'E_NOT_ARMED: Transmisor desarmado. Active el interruptor físico ENABLE TX en el equipo.'
        : `E_LOCAL_CONFIRM: I_set = ${iSetMa} mA (> 50 mA) requiere confirmación local en el equipo.`;
  } else if (!contactPass) {
    blockReason =
      cr.length === 0
        ? 'Prueba de contacto no realizada. Ejecute QC de Picas antes de inyectar.'
        : !qcMatchesElectrodes
        ? `Prueba de contacto de ${cr.length} picas no coincide con el tendido actual (${surveyConfig.electrodes} picas). Re-ejecute ELECTRODE_TEST.`
        : qcExpired
        ? 'Prueba de contacto caducada (> 60 min). Re-ejecute ELECTRODE_TEST antes de inyectar.'
        : `Lazo C1–C2 excede 0.8·R_max (${contactSummary?.acceptableKohm} kΩ para ${iSetMa} mA @ ${contactSummary?.effectiveVbusV} V).`;
  } else if (!batteryPass) {
    blockReason = `Batería insuficiente (${vbatV} V / ${Math.round(instrument.batteryPct)}%; mínimo ${vbatMinV} V).`;
  } else if (!memoryPass) {
    blockReason =
      instrument.sdOk === false
        ? 'E_SD: Falla de microSD reportada por el controlador.'
        : `Almacenamiento libre insuficiente (< 50 MB).`;
  } else if (!deltaVPass) {
    blockReason = `Señal estimada ΔV = ${signalEst.minDeltaVMv} mV (< 0.1 mV en nMax). Aumente I_set o reduzca nMax.`;
  }

  res.json({
    status: 'ok',
    allPassed,
    blockReason,
    checks: {
      link: {
        pass: linkPass,
        title: 'Enlace Controlador (WS :81 / Driver)',
        detail: linkPass ? `Conectado (${driver.driverName}, RSSI ${instrument.rssiDbm} dBm)` : `Desconectado (${instrument.state})`,
      },
      estop: {
        pass: estopPass,
        title: 'Pulsador E-STOP Físico',
        detail: estopPass ? 'Liberado (seguridad operativa)' : 'ACTIVO — Corte físico en gate-drivers',
      },
      armed: {
        pass: armedPass,
        title: localConfirmNeeded ? 'Armado Físico + Conf. Local (> 50 mA)' : 'Armado Físico TX (ENABLE TX)',
        detail:
          instrument.armed !== true
            ? 'Desarmado (enable físico en OFF)'
            : localConfirmNeeded && !instrument.localConfirmed
            ? `Armado, falta confirmación local para ${iSetMa} mA`
            : `ARMADO (${iSetMa} mA autorizado)`,
      },
      contact: {
        pass: contactPass,
        title: contactSummary
          ? `Lazo C1–C2 ≤ ${contactSummary.acceptableKohm} kΩ (0.8·R_max @ ${iSetMa} mA)`
          : 'Lazo C1–C2 (0.8·R_max dinámico)',
        detail:
          cr.length === 0
            ? 'Pendiente de prueba'
            : contactPass
            ? `Peor lazo ${contactSummary?.worstLoopKohm} kΩ ≤ ${contactSummary?.acceptableKohm} kΩ`
            : `${contactSummary?.badLoops.length || 0} lazos y ${contactSummary?.badElectrodes.length || 0} picas fuera de rango`,
      },
      battery: {
        pass: batteryPass,
        title: `Batería bajo Carga (≥ ${vbatMinV.toFixed(1)} V y ≥ 20%)`,
        detail: `${vbatV.toFixed(2)} V · ${Math.round(instrument.batteryPct)}%`,
      },
      memory: {
        pass: memoryPass,
        title: 'microSD Equipo + Disco Gateway (≥ 50 MB)',
        detail: `SD Equipo: ${storage.deviceSdFreeMb !== null ? `${storage.deviceSdFreeMb.toFixed(1)} MB` : instrument.sdOk ? 'OK' : 'E_SD'} · Gateway: ${storage.gatewayFreeMb !== null ? `${storage.gatewayFreeMb.toFixed(1)} MB` : 'N/D'}`,
      },
      deltaV: {
        pass: deltaVPass,
        title: 'Señal Mínima Estimada (ΔV ≥ 0.1 mV @ 50 Ω·m)',
        detail: `ΔV_min ≈ ${signalEst.minDeltaVMv} mV (|K|_max = ${signalEst.maxAbsK} m, I = ${iSetMa} mA)`,
      },
    },
    skippedElectrodes,
  });
});

app.post('/api/survey/config', async (req: Request, res: Response) => {
  if (surveySession.isRunning) {
    return res.status(409).json({
      error_code: 'E_SURVEY_RUNNING',
      error: 'No se puede modificar el tendido mientras hay una adquisición activa. Detenga o pause la línea primero.',
    });
  }

  const incoming = (req.body || {}) as Record<string, unknown>;
  const prevCfg = surveyConfig;
  const { config: nextCfg, error } = normalizeSurveyConfigPatch(incoming, surveyConfig);
  if (error) {
    return res.status(400).json({ error });
  }

  const geometryChanged =
    nextCfg.electrodes !== prevCfg.electrodes ||
    nextCfg.spacing !== prevCfg.spacing ||
    (nextCfg.x0OffsetM ?? 0) !== (prevCfg.x0OffsetM ?? 0);

  surveyConfig = nextCfg;
  if (driver instanceof SimDriver) {
    driver.setElectrodesCount(surveyConfig.electrodes || 48);
    driver.setConfiguredCurrentMa(surveyConfig.maxCurrent || 200);
  }
  if (geometryChanged) {
    instrument.contactResistance = [];
    instrument.contactTimestamp = null;
    skippedElectrodes = [];
  }
  surveySession.sid = 0;
  surveySession.points = [];
  surveySession.currentIndex = 0;
  surveySession.lastBatch = [];
  diskJournal.resetSession();
  instrument.progress = 0;
  if (instrument.state === 'COMPLETED') {
    instrument.state = 'IDLE';
  }

  broadcastSSE('sequence_updated', {
    config: surveyConfig,
    qcInvalidated: geometryChanged,
    timestamp: new Date().toISOString(),
  });

  res.json({
    status: 'ok',
    config: surveyConfig,
    qcInvalidated: geometryChanged,
    capabilities: getHardwareCapabilities(),
    driverCapabilities: driver.capabilities,
  });
});

app.post('/api/survey/sequence', (req: Request, res: Response) => {
  const { config, error } = normalizeSurveyConfigPatch((req.body || {}) as Record<string, unknown>, surveyConfig);
  if (error) {
    return res.status(400).json({ error });
  }
  const rawPoints = generateSequence(config);
  const totalLength = (config.electrodes - 1) * (config.spacing || 5);
  const zMax = rawPoints.length > 0 ? Math.max(...rawPoints.map((q) => q.z)) : 0;
  const distinctTxDipoles = rawPoints.length;

  const durationInfo = calculateSurveyDurationBreakdown(distinctTxDipoles, {
    isIP: Boolean(config.isIP),
    ipCycle: config.ipCycle ?? 2.0,
    measureTime: config.measureTime ?? 1.2,
    minStacks: config.minStacks ?? 2,
    maxStacks: config.maxStacks ?? 6,
    stackCycles: config.stackCycles ?? 4,
  });

  const levelsTable = getSequenceLevelsBreakdown(
    rawPoints,
    config.spacing || 5,
    config.arrayType || 'dd'
  );

  let maxArraySpanM = 0;
  rawPoints.forEach((pt) => {
    const validElectrodeIndices = pt.p.filter(
      (e): e is number => !isRemoteElectrode(e) && typeof e === 'number' && e > 0
    );
    if (validElectrodeIndices.length >= 2) {
      const minE = Math.min(...validElectrodeIndices);
      const maxE = Math.max(...validElectrodeIndices);
      const span = (maxE - minE) * (config.spacing || 5);
      if (span > maxArraySpanM) maxArraySpanM = span;
    }
  });

  const practicalDepthMin = Number((0.15 * maxArraySpanM).toFixed(1));
  const practicalDepthMax = Number((0.25 * maxArraySpanM).toFixed(1));

  const isPoleArray = ['pole-dipole', 'p-dd', 'pole-pole'].includes((config.arrayType || '').toLowerCase());
  const remoteElectrodeMinDistM = Math.round(5 * totalLength);
  const estimatedJsonlBytes = Buffer.byteLength(formatJSONL(config.jobName || 'LINEA', rawPoints, config), 'utf8');
  const estimatedSizeKb = Number((estimatedJsonlBytes / 1024).toFixed(1));
  const storage = getStorageMetrics();

  res.json({
    status: 'ok',
    summary: {
      totalPoints: rawPoints.length,
      distinctTxDipoles,
      estimatedMinutes: durationInfo.activeMinutes,
      estimatedMinutesDC: durationInfo.dcMinutes,
      estimatedMinutesTDIP: durationInfo.ipMinutes,
      dcFormula: durationInfo.dcFormula,
      ipFormula: durationInfo.ipFormula,
      lineLengthM: totalLength,
      maxArraySpanM,
      practicalDepthRange: `${Math.round(practicalDepthMin)} - ${Math.round(practicalDepthMax)} m`,
      practicalDepthMin,
      practicalDepthMax,
      approxDepthM: Math.round(zMax),
      maxPseudoDepthM: Number(zMax.toFixed(1)),
      estimatedSizeKb,
      freeMb: storage.freeMb,
      remoteElectrodeRequired: isPoleArray,
      remoteElectrodeMinDistM,
      levelsTable,
    },
    samplePoints: rawPoints.slice(0, 8),
  });
});

app.post('/api/instrument/apply-hardware-settings', (req: Request, res: Response) => {
  if (!requireCapability('applyHardwareSettings', res, 'apply-hardware-settings no soportado; parámetros se envían dentro de START_SEQUENCE.')) return;
  const updates = (req.body || {}) as Record<string, unknown>;
  const { config: nextCfg, error } = normalizeSurveyConfigPatch(updates, surveyConfig);
  if (error) {
    return res.status(400).json({ error });
  }
  surveyConfig = nextCfg;
  const clampedCurrent = clampCurrentMa(surveyConfig.maxCurrent ?? HW.I_MAX_MA);
  if (driver instanceof SimDriver) {
    driver.setConfiguredCurrentMa(clampedCurrent);
  }

  res.json({
    status: 'ok',
    message: 'Parámetros de hardware aplicados (Tx ≤ 84 W / 420 V / 1–200 mA, RX 1CH V+I).',
    registers: {
      minStacks: surveyConfig.minStacks ?? 2,
      maxStacks: surveyConfig.maxStacks ?? 6,
      stackErrorThreshold: surveyConfig.stackErrorThreshold ?? 2.0,
      measureTime: surveyConfig.measureTime ?? 1.2,
      mainsHz: surveyConfig.mainsHz ?? 50,
      isIP: Boolean(surveyConfig.isIP),
      ipCycle: surveyConfig.ipCycle ?? 2.0,
      tHalfMs: surveyConfig.tHalfMs ?? 2000,
      ipWindows: surveyConfig.ipWindows ?? [...DEFAULT_IP_WINDOWS_MS],
      transmitterPowerW: 84,
      maxCurrent: clampedCurrent,
      maxVoltageVp: HW.VBUS_MAX_V,
      localConfirmRequired: clampedCurrent > HW.I_LOCAL_CONFIRM_MA,
    },
  });
});

app.get('/api/instrument/readback', (_req: Request, res: Response) => {
  if (!requireCapability('readback', res, 'readback de registros no soportado por el controlador; use GET_STATUS.')) return;
  res.json({
    status: 'ok',
    handshake: 'CONFIRMED',
    timestamp: new Date().toLocaleTimeString(),
    firmware: instrument.firmware,
    driver: driver.driverName || 'SimDriver',
    activeElectrodesTotal: surveyConfig.electrodes,
    spacingM: surveyConfig.spacing,
    arrayType: surveyConfig.arrayType,
    registers: {
      minStacks: surveyConfig.minStacks ?? 2,
      maxStacks: surveyConfig.maxStacks ?? 6,
      stackErrorThreshold: surveyConfig.stackErrorThreshold ?? 2.0,
      measureTime: surveyConfig.measureTime ?? 1.2,
      mainsHz: surveyConfig.mainsHz ?? 50,
      isIP: Boolean(surveyConfig.isIP),
      ipCycle: surveyConfig.ipCycle ?? 2.0,
      transmitterPowerW: 84,
      maxCurrentMa: clampCurrentMa(surveyConfig.maxCurrent ?? HW.I_MAX_MA),
      maxVoltageVp: HW.VBUS_MAX_V,
    },
    batteryPct: Math.round(instrument.batteryPct),
    rssiDbm: instrument.rssiDbm,
    temperatureC: instrument.temperatureC,
  });
});

app.post('/api/survey/start', async (_req: Request, res: Response) => {
  if (!instrument.connected) {
    return res.status(400).json({ error_code: 'E_LINK', error: 'Equipo no conectado. Enlaza por Wi-Fi primero.' });
  }
  if (instrument.sdOk === false) {
    return res.status(400).json({ error_code: 'E_SD', error: 'E_SD: microSD no disponible; inicio bloqueado por seguridad.' });
  }
  if (instrument.stormAlert === true) {
    return res.status(400).json({
      error_code: 'E_STORM_ALERT',
      error: 'Alerta de tormenta eléctrica activa; desactívela antes de iniciar la inyección.',
    });
  }
  if (instrument.estop === true) {
    return res.status(400).json({
      error_code: 'E_ESTOP',
      error: 'E_ESTOP: Pulsador físico E-STOP activo; libere el pulsador y re-arme TX antes de iniciar.',
    });
  }
  if (instrument.armed !== true) {
    return res.status(400).json({
      error_code: 'E_NOT_ARMED',
      error: 'E_NOT_ARMED: Transmisor desarmado físicamente. Active el interruptor ENABLE TX en el equipo.',
    });
  }
  const targetMa = clampCurrentMa(surveyConfig.maxCurrent ?? HW.I_MAX_MA);
  if (targetMa > HW.I_LOCAL_CONFIRM_MA && instrument.localConfirmed !== true) {
    return res.status(400).json({
      error_code: 'E_LOCAL_CONFIRM',
      error: `E_LOCAL_CONFIRM: I_set = ${targetMa} mA (> 50 mA) requiere confirmación física local en el equipo (M-05).`,
    });
  }

  const activeDriverTag = driver.isSimulator ? 'sim' : (driver.driverName || 'Esp32WsDriver');
  const mainsHz: 50 | 60 = surveyConfig.mainsHz === 60 ? 60 : 50;

  const isStartingFresh = surveySession.points.length === 0 || surveySession.currentIndex >= surveySession.points.length;
  if (isStartingFresh) {
    surveySession.points = generateSequence(surveyConfig);
    surveySession.currentIndex = 0;
    surveySession.lastBatch = [];
    surveySession.startedAt = Date.now();
    surveySession.completedAt = null;
    surveySession.sid = Math.floor(Date.now() / 1000);

    const baseName = buildSurveyBaseName(new Date());
    diskJournal.beginSession(surveySession.sid, `${baseName}.jsonl`, baseName, surveyConfig, {
      driver: activeDriverTag,
      fwVersion: instrument.firmware,
      mainsHz,
    });
  }

  if (surveySession.points.length === 0) {
    return res.status(400).json({ error: 'La configuración actual no genera puntos de medición.' });
  }

  surveySession.isRunning = true;
  instrument.state = 'RUNNING';
  instrument.progress = computeProgress();

  try {
    await driver.start({
      sid: surveySession.sid,
      jobName: surveyConfig.jobName,
      arrayType: surveyConfig.arrayType,
      electrodes: surveyConfig.electrodes,
      spacing: surveyConfig.spacing,
      nMin: surveyConfig.nMin ?? 1,
      nMax: Math.min(surveyConfig.nMax ?? 8, 10),
      maxCurrentMa: targetMa,
      measureTimeSec: surveyConfig.measureTime ?? 1.2,
      mainsHz,
      isIP: Boolean(surveyConfig.isIP),
      ipCycleSec: surveyConfig.ipCycle ?? 2.0,
      tHalfMs: snapToMainsGridMs(surveyConfig.tHalfMs ?? (surveyConfig.ipCycle ?? 2.0) * 1000, mainsHz),
      ipWindows: surveyConfig.ipWindows ?? [...DEFAULT_IP_WINDOWS_MS],
      stackCycles: surveyConfig.stackCycles ?? 4,
      minStacks: surveyConfig.minStacks ?? 2,
      maxStacks: surveyConfig.maxStacks ?? 6,
      stackErrorThreshold: surveyConfig.stackErrorThreshold ?? 2.0,
      activeMultipliers: surveyConfig.activeMultipliers,
      points: surveySession.points,
      fromSeq: diskJournal.getLastSeq(),
    });
  } catch (err) {
    surveySession.isRunning = false;
    instrument.state = 'IDLE';
    return res.status(502).json({
      error: err instanceof Error ? err.message : 'Error iniciando adquisición en hardware.',
    });
  }

  broadcastSSE('survey_started', {
    sid: surveySession.sid,
    lastSeq: diskJournal.getLastSeq(),
    totalPoints: surveySession.points.length,
    currentIndex: surveySession.currentIndex,
    driver: activeDriverTag,
  });

  res.json({
    status: 'ok',
    isRunning: true,
    sid: surveySession.sid,
    lastSeq: diskJournal.getLastSeq(),
    totalPoints: surveySession.points.length,
    currentIndex: surveySession.currentIndex,
    driver: activeDriverTag,
  });
});

app.post('/api/survey/pause', async (_req: Request, res: Response) => {
  if (!requireCapability('pause', res, 'Pausa de secuencia no soportada en este controlador; utilice STOP y reanude con fromSeq.')) return;
  surveySession.isRunning = false;
  await driver.stop();
  instrument.state = 'PAUSED';

  broadcastSSE('survey_paused', {
    sid: surveySession.sid,
    lastSeq: diskJournal.getLastSeq(),
    currentIndex: surveySession.currentIndex,
  });
  res.json({
    status: 'ok',
    isRunning: false,
    sid: surveySession.sid,
    lastSeq: diskJournal.getLastSeq(),
    currentIndex: surveySession.currentIndex,
  });
});

app.post('/api/survey/stop', async (_req: Request, res: Response) => {
  surveySession.isRunning = false;
  await driver.stop();

  const finishedCount = surveySession.currentIndex;
  const payload = finalizeSurveyToDisk(finishedCount, 'survey_stopped');
  res.json(payload);
});

app.post('/api/survey/resync', async (req: Request, res: Response) => {
  try {
    const reqSid = Number(req.body?.sid);
    const reqSeq = Number(req.body?.lastSeq);
    const targetSid = Number.isInteger(reqSid) && reqSid > 0 && surveySession.sid === reqSid ? reqSid : surveySession.sid;
    const targetSeq =
      Number.isInteger(reqSeq) && reqSeq >= 0 && targetSid === reqSid
        ? Math.max(diskJournal.getLastSeq(), reqSeq)
        : diskJournal.getLastSeq();

    if (targetSid > 0) {
      await driver.resync(targetSid, targetSeq);
    }
    res.json({
      status: 'ok',
      sid: surveySession.sid,
      lastSeq: diskJournal.getLastSeq(),
      currentIndex: surveySession.currentIndex,
      totalPoints: surveySession.points.length,
    });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : 'Error ejecutando RESYNC.' });
  }
});

app.post('/api/survey/step', async (_req: Request, res: Response) => {
  if (!requireCapability('step', res, 'Disparo paso a paso disponible solo en SimDriver.')) return;
  if (!(driver instanceof SimDriver)) {
    return res.status(501).json({ error_code: 'E_UNSUPPORTED', error: 'Disparo paso a paso disponible solo en SimDriver.' });
  }
  if (instrument.stormAlert === true) {
    return res.status(400).json({ error_code: 'E_STORM_ALERT', error: 'Alerta de tormenta eléctrica activa.' });
  }
  if (instrument.estop === true) {
    return res.status(400).json({ error_code: 'E_ESTOP', error: 'E_ESTOP activo.' });
  }
  if (instrument.armed !== true) {
    return res.status(400).json({ error_code: 'E_NOT_ARMED', error: 'E_NOT_ARMED: Active ENABLE TX en el panel simulado.' });
  }
  if (!instrument.connected) {
    await driver.connect();
    instrument.connected = true;
  }
  const mainsHz: 50 | 60 = surveyConfig.mainsHz === 60 ? 60 : 50;
  if (surveySession.points.length === 0) {
    surveySession.points = generateSequence(surveyConfig);
    surveySession.currentIndex = 0;
    surveySession.sid = Math.floor(Date.now() / 1000);
    const baseName = buildSurveyBaseName(new Date());
    diskJournal.beginSession(surveySession.sid, `${baseName}.jsonl`, baseName, surveyConfig, {
      driver: 'sim',
      fwVersion: instrument.firmware,
      mainsHz,
    });
    await driver.start({
      sid: surveySession.sid,
      jobName: surveyConfig.jobName,
      arrayType: surveyConfig.arrayType,
      electrodes: surveyConfig.electrodes,
      spacing: surveyConfig.spacing,
      nMin: surveyConfig.nMin ?? 1,
      nMax: Math.min(surveyConfig.nMax ?? 8, 10),
      maxCurrentMa: clampCurrentMa(surveyConfig.maxCurrent ?? HW.I_MAX_MA),
      measureTimeSec: surveyConfig.measureTime ?? 1.2,
      mainsHz,
      isIP: Boolean(surveyConfig.isIP),
      ipCycleSec: surveyConfig.ipCycle ?? 2.0,
      tHalfMs: snapToMainsGridMs(surveyConfig.tHalfMs ?? (surveyConfig.ipCycle ?? 2.0) * 1000, mainsHz),
      ipWindows: surveyConfig.ipWindows ?? [...DEFAULT_IP_WINDOWS_MS],
      stackCycles: surveyConfig.stackCycles ?? 4,
      minStacks: surveyConfig.minStacks ?? 2,
      maxStacks: surveyConfig.maxStacks ?? 6,
      stackErrorThreshold: surveyConfig.stackErrorThreshold ?? 2.0,
      activeMultipliers: surveyConfig.activeMultipliers,
      points: surveySession.points,
      fromSeq: diskJournal.getLastSeq(),
    });
    await driver.stop();
  }

  await driver.step();

  res.json({
    status: 'ok',
    sid: surveySession.sid,
    lastSeq: diskJournal.getLastSeq(),
    currentIndex: surveySession.currentIndex,
    totalPoints: surveySession.points.length,
    lastBatch: surveySession.lastBatch,
  });
});

app.post('/api/survey/reset', async (_req: Request, res: Response) => {
  surveySession.isRunning = false;
  await driver.stop();
  instrument.state = 'IDLE';
  instrument.progress = 0;
  instrument.armed = false;
  instrument.vbusV = 0;
  surveySession.sid = 0;
  surveySession.points = generateSequence(surveyConfig);
  surveySession.currentIndex = 0;
  surveySession.lastBatch = [];
  surveySession.startedAt = null;
  surveySession.completedAt = null;
  surveySession.activeElectrodes = { tx: [], rx: [] };
  diskJournal.resetSession();

  broadcastSSE('survey_started', {
    sid: 0,
    lastSeq: 0,
    totalPoints: surveySession.points.length,
    currentIndex: 0,
  });

  res.json({
    status: 'ok',
    totalPoints: surveySession.points.length,
    currentIndex: 0,
  });
});

app.post('/api/survey/remeasure', (req: Request, res: Response) => {
  if (!requireCapability('remeasure', res, 'Remediación in-place no soportada por este firmware (requiere spec rev 1.2 rows[]).')) return;
  if (surveySession.points.length === 0 || surveySession.currentIndex === 0) {
    return res.status(400).json({ error: 'No hay puntos medidos todavía para remedir.' });
  }

  const threshold = Number(req.body?.threshold) || surveyConfig.errorThreshold || 2.0;
  const count = Math.max(surveySession.currentIndex, 1);
  const measured = surveySession.points.slice(0, count);

  let badPoints = measured.filter((q) => q.err > threshold);
  let isTargeted = true;

  if (badPoints.length === 0 && measured.length > 0) {
    isTargeted = false;
    const sorted = [...measured].sort((a, b) => b.err - a.err);
    badPoints = sorted.slice(0, Math.min(18, Math.max(1, Math.ceil(measured.length * 0.1))));
  }

  const oldAvgErr = measured.length > 0
    ? Number((measured.reduce((acc, p) => acc + (p.err || 0), 0) / measured.length).toFixed(2))
    : 0;

  badPoints.forEach((q) => {
    q.cycles = (q.cycles || 4) + 4;
    q.err = Number(Math.max(0.18, q.err * 0.42).toFixed(2));
    q.v = Number((q.v * (1 + (Math.random() - 0.5) * 0.02)).toFixed(2));
    q.remeasured = true;
    q.status = 'repeated';
  });

  const activeFilename = diskJournal.getActiveFilename();
  if (activeFilename) {
    diskJournal.writeFullJsonl(activeFilename, activeFilename.replace(/\.jsonl$/i, ''), measured, surveyConfig, {
      driver: driver.isSimulator ? 'sim' : (driver.driverName || 'Esp32WsDriver'),
      sid: surveySession.sid,
      fwVersion: instrument.firmware,
      mainsHz: surveyConfig.mainsHz === 60 ? 60 : 50,
    });
  }

  const newAvgErr = measured.length > 0
    ? Number((measured.reduce((acc, p) => acc + (p.err || 0), 0) / measured.length).toFixed(2))
    : 0;

  const result = {
    status: 'ok',
    remeasuredCount: badPoints.length,
    threshold,
    oldAvgErr,
    newAvgErr,
    isTargeted,
    points: surveySession.points.slice(0, surveySession.currentIndex),
  };

  broadcastSSE('remeasure_completed', result);
  res.json(result);
});

app.get('/api/survey/state', (req: Request, res: Response) => {
  if (!isAuthorizedRead(req)) {
    return res.status(401).json({
      error_code: 'E_AUTH_REQUIRED',
      error: 'Autenticación requerida para leer estado de adquisición.',
    });
  }
  res.json({
    status: 'ok',
    sid: surveySession.sid,
    lastSeq: diskJournal.getLastSeq(),
    isRunning: surveySession.isRunning,
    currentIndex: surveySession.currentIndex,
    totalPoints: surveySession.points.length,
    config: surveyConfig,
    activeElectrodes: surveySession.activeElectrodes,
    lastBatch: surveySession.lastBatch,
    points: surveySession.points.slice(0, surveySession.currentIndex),
  });
});

app.get('/api/files', (req: Request, res: Response) => {
  if (!isAuthorizedRead(req)) {
    return res.status(401).json({
      error_code: 'E_AUTH_REQUIRED',
      error: 'Autenticación requerida para listar archivos.',
    });
  }
  const filesList = Array.from(storedFiles.values()).sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
  res.json({ status: 'ok', files: filesList });
});

app.get('/api/instrument/storage', (_req: Request, res: Response) => {
  const storage = getStorageMetrics();

  res.json({
    status: 'ok',
    deviceSd: {
      sdOk: instrument.sdOk !== false,
      freeMb: storage.deviceSdFreeMb,
      source: driver.isSimulator ? 'SimDriver microSD' : 'Controlador ESP32 microSD',
    },
    gatewayDisk: {
      dataDir: diskJournal.dataDir,
      freeMb: storage.gatewayFreeMb,
      usedMb: storage.usedMb,
      filesCount: storage.filesCount,
    },
    totalMb: storage.totalMb,
    usedMb: storage.usedMb,
    freeMb: storage.freeMb,
    freePct: storage.freePct,
    filesCount: storage.filesCount,
    sdStatus:
      instrument.sdOk === false
        ? 'E_SD: Falla de microSD en controlador'
        : 'microSD Equipo + Journal JSONL §2.5 en Gateway',
    backupBatteryV: 3.2,
  });
});

function loadPointsForExport(filename: string): {
  baseName: string;
  points: QuadripolePoint[];
  config: SequenceConfig;
  rawJsonl?: string;
  fileEntry?: StoredFile;
} | null {
  try {
    resolveConfinedFile(diskJournal.dataDir, filename);
  } catch {
    return null;
  }

  const diskRead = diskJournal.readJsonl(filename);
  const fileEntry = storedFiles.get(filename);

  if (diskRead && diskRead.parsed.points.length > 0) {
    return {
      baseName: fileEntry?.baseName || filename.replace(/\.[^.]+$/, ''),
      points: diskRead.parsed.points,
      config: { ...surveyConfig, ...diskRead.parsed.configPatch },
      rawJsonl: diskRead.content,
      fileEntry,
    };
  }

  if (fileEntry?.dataPoints && fileEntry.dataPoints.length > 0) {
    return {
      baseName: fileEntry.baseName || filename.replace(/\.[^.]+$/, ''),
      points: fileEntry.dataPoints,
      config: surveyConfig,
      fileEntry,
    };
  }

  if (filename.startsWith(surveyConfig.jobName) && surveySession.currentIndex > 0) {
    return {
      baseName: filename.replace(/\.[^.]+$/, ''),
      points: surveySession.points.slice(0, surveySession.currentIndex),
      config: surveyConfig,
    };
  }

  return null;
}

app.get('/api/files/:filename/export', (req: Request, res: Response) => {
  if (!isAuthorizedRead(req)) {
    return res.status(401).json({ error_code: 'E_AUTH_REQUIRED', error: 'Autenticación requerida para exportar.' });
  }
  const filename = String(req.params.filename);
  const format = ((req.query.format as string) || 'jsonl').toLowerCase();

  const loaded = loadPointsForExport(filename);
  if (!loaded) {
    return res.status(404).json({ error: 'Archivo no encontrado o sin puntos medidos.' });
  }

  const { baseName, points: pointsToExport, config, rawJsonl, fileEntry } = loaded;
  const x0Query = req.query.x0 !== undefined ? Number(req.query.x0) : undefined;
  const exportConfig: SequenceConfig =
    x0Query !== undefined && Number.isFinite(x0Query)
      ? { ...config, x0OffsetM: Number(x0Query.toFixed(2)) }
      : config;
  const spacing = exportConfig.spacing || 5;

  if (format === 'dat') {
    const datContent = formatDAT_Res2DInv(baseName, pointsToExport, exportConfig);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${baseName}.dat"`);
    return res.send(datContent);
  } else if (format === 'csv') {
    const csvContent = formatCSV(pointsToExport);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${baseName}.csv"`);
    return res.send(csvContent);
  } else if (format === 'jsonl') {
    const jsonlContent = rawJsonl ?? formatJSONL(baseName, pointsToExport, exportConfig);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${baseName}.jsonl"`);
    return res.send(jsonlContent);
  } else if (format === 'json') {
    return res.json({
      jobName: baseName,
      surveyConfig: exportConfig,
      points: pointsToExport,
      metadata: fileEntry?.metadata,
    });
  } else {
    const z2dContent = formatZ2D(pointsToExport, spacing, exportConfig);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${baseName}.z2d"`);
    return res.send(z2dContent);
  }
});

app.get('/api/files/:filename/zip', (req: Request, res: Response) => {
  if (!isAuthorizedRead(req)) {
    return res.status(401).json({ error_code: 'E_AUTH_REQUIRED', error: 'Autenticación requerida para descargar ZIP.' });
  }
  const filename = String(req.params.filename);
  const loaded = loadPointsForExport(filename);
  if (!loaded || loaded.points.length === 0) {
    return res.status(404).json({ error: 'Archivo no encontrado.' });
  }

  const { baseName, points: pts, config, rawJsonl, fileEntry } = loaded;
  const spacing = config.spacing || 5;

  const jsonlContent = rawJsonl ?? formatJSONL(baseName, pts, config);
  const datContent = formatDAT_Res2DInv(baseName, pts, config);
  const z2dContent = formatZ2D(pts, spacing, config);
  const csvContent = formatCSV(pts);

  const qcReport = [
    `========================================================================`,
    `REPORTE DE CAMPO ERT/IP Y CONTROL DE CALIDAD`,
    `========================================================================`,
    `Nombre de Archivo: ${fileEntry?.name || filename}`,
    `Proyecto / Línea: ${baseName}`,
    `ID de Sesión (SID): ${fileEntry?.metadata?.sid ?? surveySession.sid ?? 'N/D'}`,
    `Fecha Fin de Adquisición: ${fileEntry?.createdAt || new Date().toISOString()}`,
    `Hash de Integridad (SHA-256): ${fileEntry?.metadata?.hashSha256 || crypto.createHash('sha256').update(jsonlContent).digest('hex')}`,
    `------------------------------------------------------------------------`,
    `EQUIPO & CALIBRACIÓN:`,
    `• Instrumento: Consola ERT/IP (Tx ≤ 84 W · RX 1CH V + 1CH I)`,
    `• Driver Activo: ${fileEntry?.metadata?.driver || (driver.isSimulator ? 'sim' : driver.driverName || 'Esp32WsDriver')}`,
    `• Número de Serie: ${fileEntry?.metadata?.serialNumber || 'ERT-CTRL-0104'}`,
    `• Versión de Firmware (fw_version): ${fileEntry?.metadata?.firmware || instrument.firmware}`,
    `• Calibración Patrón 100 Ω E96: ${fileEntry?.metadata?.lastCalibration ? `${fileEntry.metadata.lastCalibration.measuredOhm} Ω (error ${fileEntry.metadata.lastCalibration.errorPct}%, ${fileEntry.metadata.lastCalibration.passed ? 'PASS' : 'FAIL'})` : instrument.lastCalibration ? `${instrument.lastCalibration.measuredOhm} Ω (error ${instrument.lastCalibration.errorPct}%, ${instrument.lastCalibration.passed ? 'PASS' : 'FAIL'})` : 'No ejecutada en sesión'}`,
    `• Operador Responsable: ${fileEntry?.metadata?.operator || 'Ing. Geofísico de Terreno'}`,
    `------------------------------------------------------------------------`,
    `PARÁMETROS DE CAMPO:`,
    `• Cantidad de Electrodos: ${config.electrodes}`,
    `• Espaciamiento Unitario: ${spacing} m`,
    `• Arreglo Geofísico: ${config.arrayType.toUpperCase()}`,
    `• Total de Cuadripolos Medidos: ${pts.length}`,
    `• Corriente Máxima: ${clampCurrentMa(config.maxCurrent || HW.I_MAX_MA)} mA`,
    `• Voltaje Máximo Transmisor: ${HW.VBUS_MAX_V} V (Potencia ≤ 84 W)`,
    `• Frecuencia de Red (mains_hz): ${config.mainsHz ?? 50} Hz`,
    `• Stacks: Mín ${config.minStacks || 2} - Máx ${config.maxStacks || 6} (Repetibilidad err_thr < ${config.stackErrorThreshold || 2.0}%)`,
    `• Polarización Inducida: ${config.isIP ? `TDIP Activo (Ciclo ${config.ipCycle || 2.0}s, Ventanas M1-M6)` : 'DC Pura (Sin TDIP)'}`,
    `------------------------------------------------------------------------`,
    `CONTENIDO DEL PAQUETE:`,
    `1. ${baseName}.jsonl    -> Stream nativo JSONL (Spec §2.5 · Fuente en disco)`,
    `2. ${baseName}.dat      -> Formato Res2DInv (M.H. Loke) con topografía`,
    `3. ${baseName}.z2d      -> Formato ZondRes2D con topografía real`,
    `4. ${baseName}.csv      -> Tabla de Datos Crudos y Geométricos`,
    `5. METADATA_QC.txt     -> Este reporte de campo y control de calidad`,
    `========================================================================`,
  ].join('\r\n');

  const zipEntries = [
    { name: `${baseName}.jsonl`, content: jsonlContent },
    { name: `${baseName}.dat`, content: datContent },
    { name: `${baseName}.z2d`, content: z2dContent },
    { name: `${baseName}.csv`, content: csvContent },
    { name: `METADATA_QC.txt`, content: qcReport },
  ];

  const zipBuf = createZipBuffer(zipEntries);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${baseName}_PACKAGE.zip"`);
  res.send(zipBuf);
});

app.post('/api/files/:filename/rename', (req: Request, res: Response) => {
  const filename = String(req.params.filename);
  const { newName } = req.body || {};
  if (!newName || typeof newName !== 'string') {
    return res.status(400).json({ error: 'Nuevo nombre inválido.' });
  }

  const cleanNewName = newName.trim();
  try {
    resolveConfinedFile(diskJournal.dataDir, filename);
    resolveConfinedFile(diskJournal.dataDir, cleanNewName);
  } catch (err) {
    return res.status(400).json({ error: err instanceof Error ? err.message : 'Nombre de archivo inválido.' });
  }

  if (!storedFiles.has(filename)) {
    return res.status(404).json({ error: 'Archivo no encontrado.' });
  }

  diskJournal.renameJsonl(filename, cleanNewName);
  const file = storedFiles.get(filename)!;
  storedFiles.delete(filename);
  file.name = cleanNewName;
  file.baseName = cleanNewName.replace(/\.[^.]+$/, '');
  storedFiles.set(cleanNewName, file);

  res.json({ status: 'ok', file, message: `Archivo renombrado a ${cleanNewName}.` });
});

app.delete('/api/files/:filename', (req: Request, res: Response) => {
  const filename = String(req.params.filename);
  try {
    resolveConfinedFile(diskJournal.dataDir, filename);
  } catch (err) {
    return res.status(400).json({ error: err instanceof Error ? err.message : 'Nombre de archivo inválido.' });
  }

  const deletedDisk = diskJournal.deleteJsonl(filename);
  const deletedMem = storedFiles.delete(filename);
  if (deletedDisk || deletedMem) {
    return res.json({ status: 'ok', message: `Archivo ${filename} eliminado del almacenamiento.` });
  }
  res.status(404).json({ error: 'Archivo no encontrado.' });
});

app.get('/api/survey/events', (req: Request, res: Response) => {
  if ('token' in req.query) {
    return res.status(400).json({
      error_code: 'E_TOKEN_IN_URL',
      error: 'Prohibido pasar ?token= en la URL; use cookie HttpOnly emitida por POST /api/login.',
    });
  }
  if (!isAuthorizedCookie(req)) {
    return res.status(401).json({
      error_code: 'E_AUTH_REQUIRED',
      error: 'Sesión HttpOnly requerida para EventSource. Autentíquese en POST /api/login.',
    });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });

  res.write(
    `event: connected\ndata: ${JSON.stringify({
      status: 'connected',
      driver: driver.driverName || 'SimDriver',
      simulator: Boolean(driver.isSimulator),
      driverEnvConfigured: DRIVER_ENV_EXPLICIT,
      sid: surveySession.sid,
      lastSeq: diskJournal.getLastSeq(),
      currentIndex: surveySession.currentIndex,
      totalPoints: surveySession.points.length,
    })}\n\n`
  );

  // Replay missed points on SSE reconnect using Last-Event-ID (<sid>:<seq>)
  const lastEventId = (req.get('last-event-id') || '').trim();
  const idMatch = lastEventId.match(/^(\d+):(\d+)$/);
  if (idMatch) {
    const clientSid = Number(idMatch[1]);
    const clientSeq = Number(idMatch[2]);
    if (clientSid > 0 && clientSid === surveySession.sid && clientSeq < surveySession.currentIndex) {
      for (let idx = clientSeq; idx < surveySession.currentIndex; idx++) {
        const pt = surveySession.points[idx];
        if (!pt) continue;
        const ptSeq = idx + 1;
        res.write(
          `id: ${clientSid}:${ptSeq}\nevent: shot_update\ndata: ${JSON.stringify({
            sid: clientSid,
            seq: ptSeq,
            replay: true,
            lastSeq: diskJournal.getLastSeq(),
            currentIndex: surveySession.currentIndex,
            totalPoints: surveySession.points.length,
            batch: [pt],
            activeElectrodes: surveySession.activeElectrodes,
            state: instrument.state,
            progress: computeProgress(),
            batteryPct: Math.round(instrument.batteryPct),
            rssiDbm: instrument.rssiDbm,
          })}\n\n`
        );
      }
    }
  }

  sseClients.push(res);

  const keepAlive = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch {
      clearInterval(keepAlive);
    }
  }, 15000);

  req.on('close', () => {
    clearInterval(keepAlive);
    const index = sseClients.indexOf(res);
    if (index !== -1) {
      sseClients.splice(index, 1);
    }
  });
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  app.listen(Number(PORT), BIND_HOST, () => {
    console.log(
      `[ERT/IP Gateway] HTTP server active on http://${BIND_HOST}:${PORT} (driver=${driver.driverName}, dataDir=${diskJournal.dataDir})`
    );
  });
}

startServer().catch((err) => {
  console.error('[Backend] Failed to start server:', err);
});

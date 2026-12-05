import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  ElectrodeRef,
  QuadripolePoint,
  SequenceConfig,
  calculateGeometricFactor,
  computeReadingWeight,
  formatJSONL,
  getEdwardsDepthCoefficient,
  isRemoteElectrode,
} from '../utils/ert-math';
import { HW, Reading } from './driver';

export interface ParsedJSONLSurvey {
  header: Record<string, unknown> | null;
  points: QuadripolePoint[];
  configPatch: Partial<SequenceConfig & { jobName: string }>;
  tornLinesDiscarded?: number;
}

/**
 * Normalizes and confines a filename strictly inside baseDir to prevent path traversal.
 */
export function resolveConfinedFile(baseDir: string, filename: string): string {
  const baseResolved = path.resolve(baseDir);
  if (
    !filename ||
    typeof filename !== 'string' ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes('..') ||
    filename.includes('\0')
  ) {
    throw new Error('Nombre de archivo inválido.');
  }
  const cleanName = path.basename(filename).trim();
  if (!cleanName || cleanName !== filename.trim() || !/^[a-zA-Z0-9._-]+$/.test(cleanName)) {
    throw new Error('Caracteres no permitidos en nombre de archivo.');
  }
  const resolved = path.resolve(baseResolved, cleanName);
  if (!resolved.startsWith(baseResolved + path.sep)) {
    throw new Error('Ruta fuera del directorio de datos no permitida.');
  }
  return resolved;
}

function toElectrodeRef(raw: unknown): ElectrodeRef {
  if (raw === null || raw === undefined || raw === '*' || raw === '*C2') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Parses a JSONL stream (Spec §2.5) back into header metadata + QuadripolePoints.
 * Safely discards any torn partial line at EOF.
 */
export function parseJSONL(content: string): ParsedJSONLSurvey {
  const rawLines = content.split(/\r?\n/);
  const lines = rawLines.map((l) => l.trim()).filter(Boolean);

  let header: Record<string, unknown> | null = null;
  const points: QuadripolePoint[] = [];
  const configPatch: Partial<SequenceConfig & { jobName: string }> = {};
  let tornLinesDiscarded = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      tornLinesDiscarded += 1;
      continue;
    }

    if (parsed.recordType === 'survey_header' || parsed.type === 'header') {
      header = parsed;
      if (typeof parsed.jobName === 'string') configPatch.jobName = parsed.jobName;
      if (typeof parsed.electrodes === 'number') configPatch.electrodes = parsed.electrodes;
      if (typeof parsed.spacingM === 'number') configPatch.spacing = parsed.spacingM;
      if (typeof parsed.arrayType === 'string') configPatch.arrayType = parsed.arrayType;
      if (typeof parsed.isIP === 'boolean') configPatch.isIP = parsed.isIP;
      if (typeof parsed.ipCycleSec === 'number') configPatch.ipCycle = parsed.ipCycleSec;
      if (typeof parsed.maxCurrentMa === 'number') configPatch.maxCurrent = parsed.maxCurrentMa;
      if (parsed.mains_hz === 50 || parsed.mains_hz === 60) configPatch.mainsHz = parsed.mains_hz;
      continue;
    }

    if (parsed.recordType === 'quadripole' || parsed.type === 'shot' || typeof parsed.rho_ohm_m === 'number') {
      const a = toElectrodeRef(parsed.a ?? parsed.c1);
      const b = toElectrodeRef(parsed.b ?? parsed.c2);
      const m = toElectrodeRef(parsed.m ?? parsed.p1);
      const n = toElectrodeRef(parsed.n ?? parsed.p2);
      const vMv = Number(parsed.v_mv ?? 0);
      const iMa = Number(parsed.i_ma ?? 0);
      const kM = Number(parsed.k_m ?? 1);
      const rOhm = Number(parsed.r_ohm ?? (iMa > 0 ? vMv / iMa : 0));
      const rho = Number(parsed.rho_ohm_m ?? kM * rOhm);

      const errPct = Number(parsed.err_pct ?? 0);
      const isSaturated = Boolean(parsed.saturated) || parsed.error_code === 'E_SAT_CURRENT';
      const isAdcClip = parsed.error_code === 'E_ADC_CLIP' || Math.abs(vMv) > 4750;
      const weight =
        typeof parsed.weight === 'number'
          ? parsed.weight
          : computeReadingWeight(errPct, {
              saturated: isSaturated,
              adcClipped: isAdcClip,
              k: kM,
              r: rOhm,
              vMv,
            });

      points.push({
        id: Number(parsed.id ?? parsed.seq ?? points.length + 1),
        p: [a, b, m, n],
        x: Number(parsed.x_m ?? 0),
        z: Number(parsed.z_m ?? 0),
        v: Number(vMv.toFixed(2)),
        i: Number(iMa.toFixed(2)),
        k: Number(kM.toFixed(2)),
        r: Number(rOhm.toFixed(5)),
        rho: Number(rho.toFixed(2)),
        err: errPct,
        weight,
        cycles: Number(parsed.cycles ?? 4),
        utcMs: typeof parsed.utc_ms === 'number' ? parsed.utc_ms : undefined,
        ip: typeof parsed.ip_mv_v === 'number' ? parsed.ip_mv_v : undefined,
        ipDecay: Array.isArray(parsed.ip_decay) ? parsed.ip_decay.map(Number) : undefined,
        sp: typeof parsed.sp_mv === 'number' ? parsed.sp_mv : undefined,
        channel: 1,
        status: (parsed.status as QuadripolePoint['status']) || (weight === 0 ? 'rejected' : 'measured'),
      });
    }
  }

  return { header, points, configPatch, tornLinesDiscarded };
}

/**
 * Converts a hardware Reading (ESP32 WS / SimDriver) into a physical QuadripolePoint.
 * Enforces signed K, signed R, and Weight = 0 for E_SAT_CURRENT, E_ADC_CLIP (> 4.75 V), and K·R < 0 (M-04).
 */
export function readingToQuadripolePoint(
  reading: Reading,
  config: SequenceConfig,
  existingPoint?: QuadripolePoint
): QuadripolePoint {
  const spacing = config.spacing || 5;
  const a = toElectrodeRef(reading.c1);
  const b = toElectrodeRef(reading.c2);
  const m = toElectrodeRef(reading.p1);
  const n = toElectrodeRef(reading.p2);

  const k = existingPoint?.k ?? Number(calculateGeometricFactor(a, b, m, n, spacing).toFixed(2));
  const iMa = Math.min(HW.I_MAX_MA, Math.max(0, reading.i_ma));
  const rOhm = iMa > 0 ? reading.v_mv / iMa : 0;
  const rho = k * rOhm;

  let xMid = existingPoint?.x;
  let zDepth = existingPoint?.z;
  if (xMid === undefined || zDepth === undefined) {
    const numA = a ?? 0;
    const numB = b ?? 0;
    const numM = m ?? 0;
    const numN = n ?? 0;
    if (isRemoteElectrode(b)) {
      const rxMid = (numM + numN) / 2;
      xMid = Number((((numA + rxMid) / 2 - 1) * spacing).toFixed(2));
      const aDip = Math.max(1, Math.abs(numM - numN));
      const nFac = Math.max(1, Math.round(Math.abs(numM - numA) / aDip));
      zDepth = Number((getEdwardsDepthCoefficient('pole-dipole', nFac) * aDip * spacing).toFixed(2));
    } else {
      xMid = Number((((numA + numB + numM + numN) / 4 - 1) * spacing).toFixed(2));
      const aDip = Math.max(1, Math.abs(numB - numA));
      const nFac = Math.max(1, Math.round(Math.abs(numM - numB) / aDip));
      zDepth = Number((getEdwardsDepthCoefficient(config.arrayType || 'dd', nFac) * aDip * spacing).toFixed(2));
    }
  }

  const errThresh = config.stackErrorThreshold ?? config.errorThreshold ?? 2.0;
  const isSaturated = Boolean(reading.saturated) || reading.error_code === 'E_SAT_CURRENT';
  const isAdcClipped = Math.abs(reading.v_mv) > 4750 || reading.error_code === 'E_ADC_CLIP';
  const isNegativeKr = k * rOhm < 0;
  const weight = computeReadingWeight(reading.err_pct, {
    saturated: isSaturated,
    adcClipped: isAdcClipped,
    negativeKr: isNegativeKr,
    k,
    r: rOhm,
    vMv: reading.v_mv,
  });

  const rejected = isSaturated || isAdcClipped || isNegativeKr || reading.err_pct > errThresh;

  return {
    id: reading.seq,
    p: [a, b, m, n],
    x: xMid,
    z: zDepth,
    v: Number(reading.v_mv.toFixed(2)),
    i: Number(iMa.toFixed(2)),
    k,
    r: Number(rOhm.toFixed(5)),
    rho: Number(rho.toFixed(2)),
    err: Number(reading.err_pct.toFixed(2)),
    weight,
    cycles: reading.cycles ?? config.stackCycles ?? 4,
    utcMs: reading.utc_ms ?? Date.now(),
    ip: typeof reading.ip_mv_v === 'number' ? reading.ip_mv_v : undefined,
    ipDecay: reading.ip_decay,
    sp: reading.sp_mv,
    channel: 1,
    status: rejected ? 'rejected' : 'measured',
  };
}

function writeAndFsync(filePath: string, content: string, flags: 'w' | 'a'): void {
  const fd = fs.openSync(filePath, flags);
  try {
    fs.writeSync(fd, content, undefined, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Truncates a torn partial trailing line if power was lost mid-write.
 */
function repairTornTrailingLine(filePath: string): string {
  const content = fs.readFileSync(filePath, 'utf8');
  if (!content) return content;

  const trimmedEnd = content.replace(/[\r\n]+$/, '');
  const lastNewline = trimmedEnd.lastIndexOf('\n');
  if (lastNewline === -1) {
    try {
      JSON.parse(trimmedEnd);
      return content;
    } catch {
      return content;
    }
  }

  const lastLine = trimmedEnd.slice(lastNewline + 1).trim();
  if (!lastLine) return content;

  try {
    JSON.parse(lastLine);
    return content;
  } catch {
    const repaired = trimmedEnd.slice(0, lastNewline + 1);
    writeAndFsync(filePath, repaired, 'w');
    return repaired;
  }
}

/**
 * Manages gateway-level deduplication (sid + seq) and persistent JSONL storage on disk
 * with fsyncSync durability and torn-last-line recovery.
 */
export class JsonlDiskJournal {
  readonly dataDir: string;
  private activeFilename: string | null = null;
  private activeSid = 0;
  private lastSeq = 0;
  private seenSeqs = new Set<number>();

  constructor(dataDir?: string) {
    this.dataDir = path.resolve(dataDir || process.env.ERT_DATA_DIR || path.join(process.cwd(), 'data'));
    fs.mkdirSync(this.dataDir, { recursive: true });
  }

  getActiveFilename(): string | null {
    return this.activeFilename;
  }

  getActiveSid(): number {
    return this.activeSid;
  }

  getLastSeq(): number {
    return this.lastSeq;
  }

  getSeenCount(): number {
    return this.seenSeqs.size;
  }

  beginSession(
    sid: number,
    filename: string,
    baseName: string,
    config: SequenceConfig,
    meta?: { driver?: string; fwVersion?: string; mainsHz?: 50 | 60 }
  ): string {
    const filePath = resolveConfinedFile(this.dataDir, filename);
    this.activeSid = sid;
    this.activeFilename = path.basename(filePath);
    this.lastSeq = 0;
    this.seenSeqs.clear();

    // Write JSONL header (Spec §2.5) immediately to disk with fsync
    const headerOnly = formatJSONL(baseName, [], config, {
      ...meta,
      sid,
    });
    writeAndFsync(filePath, `${headerOnly}\n`, 'w');
    return filePath;
  }

  isDuplicate(sid: number, seq: number): boolean {
    if (this.activeSid !== 0 && sid !== this.activeSid) return true;
    return this.seenSeqs.has(seq);
  }

  appendPoint(sid: number, seq: number, pt: QuadripolePoint): boolean {
    if (this.isDuplicate(sid, seq)) {
      return false;
    }

    this.seenSeqs.add(seq);
    if (seq > this.lastSeq) {
      this.lastSeq = seq;
    }

    if (this.activeFilename) {
      const filePath = resolveConfinedFile(this.dataDir, this.activeFilename);
      const utcMs = pt.utcMs ?? Date.now();
      const line = JSON.stringify({
        recordType: 'quadripole',
        sid,
        seq,
        id: pt.id,
        utc_ms: utcMs,
        a: isRemoteElectrode(pt.p[0]) ? null : pt.p[0],
        b: isRemoteElectrode(pt.p[1]) ? null : pt.p[1],
        m: isRemoteElectrode(pt.p[2]) ? null : pt.p[2],
        n: isRemoteElectrode(pt.p[3]) ? null : pt.p[3],
        x_m: pt.x,
        z_m: pt.z,
        v_mv: pt.v,
        i_ma: pt.i,
        k_m: pt.k,
        r_ohm: pt.r,
        rho_ohm_m: pt.rho,
        err_pct: pt.err,
        weight:
          typeof pt.weight === 'number'
            ? pt.weight
            : computeReadingWeight(pt.err, { vMv: pt.v, k: pt.k, r: pt.r }),
        cycles: pt.cycles,
        ip_mv_v: pt.ip ?? null,
        ip_decay: pt.ipDecay ?? null,
        sp_mv: pt.sp ?? null,
        status: pt.status ?? 'measured',
      });
      writeAndFsync(filePath, `${line}\n`, 'a');
    }

    return true;
  }

  writeFullJsonl(
    filename: string,
    baseName: string,
    points: QuadripolePoint[],
    config: SequenceConfig,
    meta?: { driver?: string; sid?: number; fwVersion?: string; mainsHz?: 50 | 60 }
  ): {
    filePath: string;
    content: string;
    sizeBytes: number;
    hashSha256: string;
  } {
    const filePath = resolveConfinedFile(this.dataDir, filename);
    const content = formatJSONL(baseName, points, config, meta) + '\n';
    writeAndFsync(filePath, content, 'w');
    const hashSha256 = crypto.createHash('sha256').update(content).digest('hex');
    return {
      filePath,
      content,
      sizeBytes: Buffer.byteLength(content, 'utf8'),
      hashSha256,
    };
  }

  readJsonl(filename: string): { content: string; parsed: ParsedJSONLSurvey; sizeBytes: number; hashSha256: string } | null {
    const filePath = resolveConfinedFile(this.dataDir, filename);
    if (!fs.existsSync(filePath)) return null;
    const content = repairTornTrailingLine(filePath);
    const hashSha256 = crypto.createHash('sha256').update(content).digest('hex');
    return {
      content,
      parsed: parseJSONL(content),
      sizeBytes: Buffer.byteLength(content, 'utf8'),
      hashSha256,
    };
  }

  renameJsonl(oldFilename: string, newFilename: string): string {
    const oldPath = resolveConfinedFile(this.dataDir, oldFilename);
    const newPath = resolveConfinedFile(this.dataDir, newFilename);
    if (fs.existsSync(oldPath)) {
      fs.renameSync(oldPath, newPath);
    }
    if (this.activeFilename === oldFilename) {
      this.activeFilename = path.basename(newPath);
    }
    return newPath;
  }

  deleteJsonl(filename: string): boolean {
    const filePath = resolveConfinedFile(this.dataDir, filename);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      if (this.activeFilename === filename) {
        this.activeFilename = null;
      }
      return true;
    }
    return false;
  }

  listDiskFiles(): {
    filename: string;
    baseName: string;
    createdAt: string;
    sizeBytes: number;
    hashSha256: string;
    parsed: ParsedJSONLSurvey;
  }[] {
    if (!fs.existsSync(this.dataDir)) return [];
    const entries = fs.readdirSync(this.dataDir).filter((f) => f.endsWith('.jsonl'));
    const results: {
      filename: string;
      baseName: string;
      createdAt: string;
      sizeBytes: number;
      hashSha256: string;
      parsed: ParsedJSONLSurvey;
    }[] = [];

    for (const filename of entries) {
      try {
        const filePath = resolveConfinedFile(this.dataDir, filename);
        const content = repairTornTrailingLine(filePath);
        const stat = fs.statSync(filePath);
        const parsed = parseJSONL(content);
        if (parsed.points.length === 0) continue; // skip empty in-progress journals on cold boot
        const hashSha256 = crypto.createHash('sha256').update(content).digest('hex');
        const exportedAt = typeof parsed.header?.exportedAt === 'string'
          ? parsed.header.exportedAt
          : stat.mtime.toISOString();
        results.push({
          filename,
          baseName: filename.replace(/\.jsonl$/i, ''),
          createdAt: exportedAt,
          sizeBytes: stat.size,
          hashSha256,
          parsed,
        });
      } catch {
        // skip unreadable files
      }
    }

    return results;
  }

  getDiskFreeMb(): number | null {
    try {
      const st = fs.statfsSync(this.dataDir);
      const freeBytes = Number(st.bavail) * Number(st.bsize);
      return Number((freeBytes / (1024 * 1024)).toFixed(1));
    } catch {
      return null;
    }
  }

  resetSession(): void {
    this.activeSid = 0;
    this.activeFilename = null;
    this.lastSeq = 0;
    this.seenSeqs.clear();
  }
}

export interface SequenceConfig {
  jobName: string;
  arrayType: 'dd' | 'wenner' | 'wenner_schlumberger' | 'pole_dipole' | 'schlumberger' | 'pole-dipole' | string;
  electrodes: number;
  spacing: number;
  nMin?: number;
  nMax?: number;
  maxCurrent?: number;
  measureTime?: number;
  isIP?: boolean;
  ipCycle?: number;
  tHalfMs?: number; // TDIP half-period in ms (multiple of 20 ms)
  ipWindows?: number[]; // TDIP window widths in ms
  stackCycles?: number;
  errorThreshold?: number;
  topographyEnabled?: boolean;
  miningPreset?: 'custom' | 'epithermal_veins' | 'massive_sulfides' | 'dc_fast';
  transmitterPowerW?: number;
  maxVoltageVp?: number;
  // Hardware Acquisition Settings
  minStacks?: number; // Minimum stacks before checking error threshold (default 2)
  maxStacks?: number; // Maximum stacks (default 4-8)
  stackErrorThreshold?: number; // Stack repeatability RMS error threshold in % (default 2.0%)
  activeMultipliers?: number[]; // Multiples of "a" to include in sequence: [1, 2, 3]
  x0OffsetM?: number; // Client-only Roll-Along starting station offset x0 (meters) applied on .z2d export
  remoteElectrodeB?: {
    distanceM: number;
    azimuthDeg: number;
    resistanceOhm: number;
    isGrounded: boolean;
  };
}

export interface QuadripolePoint {
  id: number;
  p: [number, number, number, number]; // [A, B, M, N] 1-indexed electrode numbers (0 for infinity)
  x: number; // Midpoint distance in meters
  z: number; // Effective pseudo-depth in meters
  rho: number; // Apparent resistivity (Ohm-m)
  v: number; // Potential difference Vmn (mV)
  i: number; // Injected current Iab (mA)
  k: number; // Geometric factor (m)
  r: number; // Apparent resistance (Ohm)
  err: number; // Measurement error (%)
  weight?: number; // Quality weight = 1 - min(err_pct / 10, 1); 0 on E_SAT_CURRENT
  cycles: number; // Stack cycles
  ip?: number; // Total chargeability (mV/V)
  ipDecay?: number[]; // Time windows [M1, M2, M3, M4, M5, M6] in mV/V
  sp?: number; // Self potential (mV)
  channel?: number; // Single-channel RX (1xV + 1xI)
  topoZ?: number; // Surface elevation at midpoint (m)
  trueRho?: number; // Heuristic contrast-adjusted resistivity (Ohm-m)
  trueIP?: number; // Heuristic contrast-adjusted chargeability (mV/V)
  status?: 'measured' | 'repeated' | 'rejected' | 'pending';
  remeasured?: boolean;
}

export function computeReadingWeight(errPct: number, saturated = false): number {
  if (saturated) return 0;
  const safeErr = Math.max(0, Number.isFinite(errPct) ? errPct : 0);
  return Number((1 - Math.min(safeErr / 10, 1)).toFixed(3));
}

export const IP_TIME_WINDOWS = [
  { name: 'M1', tStart: 100, tEnd: 200, label: '100-200ms' },
  { name: 'M2', tStart: 200, tEnd: 400, label: '200-400ms' },
  { name: 'M3', tStart: 400, tEnd: 800, label: '400-800ms' },
  { name: 'M4', tStart: 800, tEnd: 1200, label: '800-1200ms' },
  { name: 'M5', tStart: 1200, tEnd: 1600, label: '1.2-1.6s' },
  { name: 'M6', tStart: 1600, tEnd: 2000, label: '1.6-2.0s' },
];

/**
 * Geometric factor calculation for arbitrary quadripole (A, B, M, N)
 * K = 2 * PI / (1/rAM - 1/rBM - 1/rAN + 1/rBN)
 * If B is at infinity (0 or -1), terms with B drop to 0 (Pole-Dipole)
 */
export function calculateGeometricFactor(a: number, b: number, m: number, n: number, spacing: number): number {
  const isBInfinity = b <= 0;
  const isAInfinity = a <= 0;

  let factor = 0;

  if (!isAInfinity) {
    const rAM = Math.abs(a - m) * spacing;
    const rAN = Math.abs(a - n) * spacing;
    if (rAM > 0) factor += 1 / rAM;
    if (rAN > 0) factor -= 1 / rAN;
  }

  if (!isBInfinity) {
    const rBM = Math.abs(b - m) * spacing;
    const rBN = Math.abs(b - n) * spacing;
    if (rBM > 0) factor -= 1 / rBM;
    if (rBN > 0) factor += 1 / rBN;
  }

  if (Math.abs(factor) < 1e-7) return 1.0;
  return (2 * Math.PI) / Math.abs(factor);
}

/**
 * Exact Edwards (1977) Median Depth of Investigation (ze / a)
 * Lloyd S. Edwards, 1977, "A modified pseudosection for resistivity and IP", Geophysics, 42(5), 1020-1036.
 *
 * For Dipole-Dipole:
 *   n=1: ze = 0.416 * a (Point #273 n=1, a=5m => z = 2.08m)
 *   n=2: ze = 0.697 * a
 *   n=3: ze = 0.962 * a
 *   n=4: ze = 1.220 * a
 *   n=5: ze = 1.476 * a
 *   n=6: ze = 1.730 * a
 *   n=7: ze = 1.983 * a
 *   n=8: ze = 2.236 * a (a=15m, n=8 => z = 33.54m)
 */
export function getEdwardsDepthCoefficient(arrayType: string, n: number): number {
  const normType = arrayType.toLowerCase();
  if (normType.includes('wenner') && !normType.includes('schlumberger')) {
    // Wenner Alpha: median depth ze = 0.519 * a
    return 0.519;
  }
  if (normType.includes('pole-dipole') || normType.includes('pole_dipole') || normType.includes('p-dd')) {
    // Edwards (1977) for Pole-Dipole array (n <= 10 per Loke, tesis §2.1.3.3)
    const clampedN = Math.min(10, Math.max(1, n));
    const pdTable: Record<number, number> = {
      1: 0.490, 2: 0.750, 3: 1.000, 4: 1.240,
      5: 1.480, 6: 1.710, 7: 1.940, 8: 2.160,
      9: 2.380, 10: 2.600,
    };
    return pdTable[clampedN] ?? (0.490 + (clampedN - 1) * 0.23);
  }
  if (normType.includes('schlumberger')) {
    // Schlumberger: total array length L = (2n + 1) * a; ze = 0.190 * L
    return 0.190 * (2 * n + 1);
  }

  // Default Dipole-Dipole: Exact Edwards (1977) ze / a table
  const ddTable: Record<number, number> = {
    1: 0.416, 2: 0.697, 3: 0.962, 4: 1.220,
    5: 1.476, 6: 1.730, 7: 1.983, 8: 2.236,
    9: 2.487, 10: 2.738,
  };
  return ddTable[n] ?? (0.416 + (n - 1) * 0.255);
}

/**
 * Generates an ERT measurement sequence for single-channel RX acquisition (1xV + 1xI)
 * Uses exact electrode spatial indexing: electrode 1 is at X = 0 m; electrode i is at (i - 1) * spacing.
 * Supported electrode counts: N = 24 (96 relays) or N = 48 (192 relays).
 * Pole-Dipole enforces n <= 10 (Loke, tesis §2.1.3.3).
 */
export function generateSequence(config: SequenceConfig): QuadripolePoint[] {
  const totalElectrodes = config.electrodes || 48;
  const spacing = config.spacing || 5;
  const nMin = Math.max(1, Math.min(10, config.nMin ?? 1));
  const nMax = Math.max(nMin, Math.min(config.nMax || 8, 10));
  const arrayType = (config.arrayType || 'dd').toLowerCase();

  const points: QuadripolePoint[] = [];
  let id = 1;

  const allowedMultipliers =
    config.activeMultipliers && config.activeMultipliers.length > 0
      ? config.activeMultipliers.filter((m) => m >= 1 && m <= 5)
      : [1, 2, 3];

  if (arrayType === 'dd' || arrayType === 'dipole-dipole') {
    // Dipole-Dipole: high horizontal and vertical resolution for veins, faults and contacts
    for (const aSpacing of allowedMultipliers) {
      for (let txA = 1; txA <= totalElectrodes - (aSpacing + 1); txA += aSpacing) {
        const txB = txA + aSpacing;
        for (let n = nMin; n <= nMax; n++) {
          const rxM = txB + n * aSpacing;
          const rxN = rxM + aSpacing;
          if (rxN > totalElectrodes) break;

          // Spatial midpoint: electrode 1 is at 0m, so electrode i is at (i - 1) * spacing
          // For quadripole 35-36 / 37-38: ((35+36+37+38)/4 - 1) * 5 = 177.5m (no +5m offset)
          const xMid = (((txA + txB + rxM + rxN) / 4) - 1) * spacing;
          // Edwards (1977) Median Depth of Investigation
          const zeCoeff = getEdwardsDepthCoefficient('dd', n);
          const zDepth = zeCoeff * aSpacing * spacing;
          const k = calculateGeometricFactor(txA, txB, rxM, rxN, spacing);

          points.push({
            id: id++,
            p: [txA, txB, rxM, rxN],
            x: Number(xMid.toFixed(2)),
            z: Number(zDepth.toFixed(2)),
            rho: 0,
            v: 0,
            i: 0,
            k: Number(k.toFixed(2)),
            r: 0,
            err: 0,
            cycles: config.stackCycles || 4,
            ip: config.isIP ? 0 : undefined,
            channel: 1,
          });
        }
      }
    }
  } else if (arrayType === 'pole-dipole' || arrayType === 'pole_dipole' || arrayType === 'p-dd') {
    // Pole-Dipole: deeper penetration; n <= 10 enforced per Loke (tesis §2.1.3.3)
    // Transmitter A is on-line, B is at remote infinity (electrode 0)
    const pdNMax = Math.min(nMax, 10);
    for (const aSpacing of allowedMultipliers) {
      for (let txA = 1; txA <= totalElectrodes - (aSpacing * 2); txA += aSpacing) {
        for (let n = nMin; n <= pdNMax; n++) {
          const rxM = txA + n * aSpacing;
          const rxN = rxM + aSpacing;
          if (rxN > totalElectrodes) break;

          // Midpoint between Tx A and Rx dipole MN
          const rxMidIndex = (rxM + rxN) / 2;
          const xMid = (((txA + rxMidIndex) / 2) - 1) * spacing;
          // Pole-dipole Edwards (1977) median depth of investigation
          const zeCoeff = getEdwardsDepthCoefficient('pole-dipole', n);
          const zDepth = zeCoeff * aSpacing * spacing;
          const k = calculateGeometricFactor(txA, 0, rxM, rxN, spacing);

          points.push({
            id: id++,
            p: [txA, 0, rxM, rxN],
            x: Number(xMid.toFixed(2)),
            z: Number(zDepth.toFixed(2)),
            rho: 0,
            v: 0,
            i: 0,
            k: Number(k.toFixed(2)),
            r: 0,
            err: 0,
            cycles: config.stackCycles || 4,
            ip: config.isIP ? 0 : undefined,
            channel: 1,
          });
        }
      }
    }
  } else if (arrayType === 'wenner' || arrayType === 'wenner-alpha') {
    for (let a = 1; a <= Math.floor((totalElectrodes - 1) / 3); a++) {
      for (let txA = 1; txA + 3 * a <= totalElectrodes; txA++) {
        const rxM = txA + a;
        const rxN = rxM + a;
        const txB = rxN + a;

        const xMid = (((txA + txB) / 2) - 1) * spacing;
        // Edwards (1977) Wenner Alpha median depth
        const zDepth = 0.519 * a * spacing;
        const k = 2 * Math.PI * a * spacing;

        points.push({
          id: id++,
          p: [txA, txB, rxM, rxN],
          x: Number(xMid.toFixed(2)),
          z: Number(zDepth.toFixed(2)),
          rho: 0,
          v: 0,
          i: 0,
          k: Number(k.toFixed(2)),
          r: 0,
          err: 0,
          cycles: config.stackCycles || 4,
          ip: config.isIP ? 0 : undefined,
          channel: 1,
        });
      }
    }
  } else {
    // Schlumberger / Wenner-Schlumberger
    for (let a = 1; a <= Math.min(4, Math.floor(totalElectrodes / 8)); a++) {
      for (let n = 1; n <= nMax; n++) {
        for (let m = 1; m <= totalElectrodes; m++) {
          const rxM = m;
          const rxN = rxM + a;
          const txA = rxM - n * a;
          const txB = rxN + n * a;

          if (txA >= 1 && txB <= totalElectrodes) {
            const xMid = (((txA + txB) / 2) - 1) * spacing;
            // Edwards (1977) Schlumberger median depth
            const zeCoeff = getEdwardsDepthCoefficient('schlumberger', n);
            const zDepth = zeCoeff * a * spacing;
            const k = calculateGeometricFactor(txA, txB, rxM, rxN, spacing);

            points.push({
              id: id++,
              p: [txA, txB, rxM, rxN],
              x: Number(xMid.toFixed(2)),
              z: Number(zDepth.toFixed(2)),
              rho: 0,
              v: 0,
              i: 0,
              k: Number(k.toFixed(2)),
              r: 0,
              err: 0,
              cycles: config.stackCycles || 4,
              ip: config.isIP ? 0 : undefined,
              channel: 1,
            });
          }
        }
      }
    }
  }

  return points;
}

/**
 * Simulates geophysical shot measurement with realistic mining ore bodies,
 * hydrothermal alteration halos, high dynamic resistivity range (0.5 to >8,000 Ohm-m),
 * IP chargeability, and natural Self-Potential (SP).
 */
export function simulateShot(
  point: QuadripolePoint,
  env: {
    totalLength: number;
    maxCurrent: number;
    contactResistance: number[];
    stackCycles: number;
    isIP: boolean;
    preset?: string;
    transmitterPowerW?: number;
    maxVoltageVp?: number;
  }
): QuadripolePoint {
  const { totalLength, maxCurrent, contactResistance, stackCycles, isIP } = env;
  const x = point.x;
  const z = point.z;

  const normX = totalLength > 0 ? x / totalLength : 0.5;

  // Background host rock geology: volcanic/intrusive complex (andesite/granodiorite)
  let trueRho = 450 + 80 * Math.sin(normX * 6.28);
  if (z <= 4) trueRho = 140 + 35 * Math.cos(normX * 5); // Regolith / Colluvium
  if (z > 4 && z < 14) trueRho = 280 + 50 * Math.sin(normX * 4); // Altered volcanic bedrock
  if (z >= 14) trueRho = 1200 + 400 * Math.sin(normX * 3.14); // Fresh intrusive basement

  let trueIP = 3.5 + Math.random() * 1.0;
  let trueSP = (Math.random() - 0.5) * 8; // baseline self potential in mV

  // MINING ANOMALY 1: Massive Sulfide Lens (Cu-Pb-Zn-Ag / VMS body)
  // Location: x ~ 32% of line, depth 10m - 22m
  // Characterized by extreme conductivity (< 15 Ohm-m), massive IP (45 - 75 mV/V), and strong negative SP anomaly (-65 to -110 mV)
  const sulfideDist = Math.hypot(x - totalLength * 0.32, (z - 15) * 1.4);
  if (sulfideDist < 18) {
    const factor = Math.exp(-(sulfideDist * sulfideDist) / 65);
    trueRho = trueRho * (1 - 0.94 * factor) + 4.2 * factor; // drops down to 4 - 15 Ohm-m
    trueIP += 54.0 * factor; // climbs to 55 - 75 mV/V
    trueSP -= 82.0 * factor; // negative oxidation redox potential
  }

  // MINING ANOMALY 2: Subvertical Silicified Quartz Vein with Au-Ag Pyrite Halo
  // Location: x ~ 72% of line, depth 2m - 35m
  // Characterized by very high resistivity (> 3,500 - 8,500 Ohm-m) and chargeability halo along vein boundaries
  const veinDx = Math.abs(x - (totalLength * 0.72 + (z - 15) * 0.15)); // dipping 80 degrees
  if (veinDx < 12) {
    const veinFactor = Math.exp(-(veinDx * veinDx) / 28);
    trueRho = trueRho * (1 + 7.5 * veinFactor); // shoots up to 3,500 - 8,500 Ohm-m
    // Auriferous pyrite / sulfosalt halo at borders of the quartz vein
    if (veinDx > 2.5 && veinDx < 9) {
      trueIP += 32.0 * Math.exp(-Math.pow(veinDx - 5.5, 2) / 8);
    }
  }

  // MINING ANOMALY 3: Hydrothermal Argillic Alteration & Fault Breccia (Clay halo)
  // Location: x ~ 50% of line
  const faultDist = Math.hypot(x - totalLength * 0.50, (z - 10) * 1.8);
  if (faultDist < 14) {
    const clayFactor = Math.exp(-(faultDist * faultDist) / 45);
    trueRho = trueRho * (1 - 0.75 * clayFactor); // conductive clay cap 20 - 45 Ohm-m
    trueIP += 12.0 * clayFactor; // moderate clay membrane polarization
  }

  // MINING ANOMALY 4: Disseminated Porphyry Stockwork (Cu-Au)
  // Location: x ~ 86% of line, deep > 18m
  const porphyryDist = Math.hypot(x - totalLength * 0.86, (z - 24) * 1.2);
  if (porphyryDist < 16) {
    const porphFactor = Math.exp(-(porphyryDist * porphyryDist) / 80);
    trueRho = trueRho * (1 - 0.40 * porphFactor);
    trueIP += 38.0 * porphFactor; // classic disseminated sulfide IP response
  }

  // Contact resistance impact at electrodes A & B (converted from kOhm to Ohm)
  const [eA, eB] = point.p;
  const crA = contactResistance[eA - 1] ?? 1.4; // kOhm
  const crB = (eB > 0 ? contactResistance[eB - 1] : 0.8) ?? 1.4; // kOhm
  const totalRContactKohm = crA + crB;
  const totalRContactOhm = totalRContactKohm * 1000;

  // Ground resistance component through subsurface
  const theoreticalR = trueRho / (point.k || 1.0);
  const totalLoopROhm = Math.max(10, totalRContactOhm + theoreticalR);

  // Hardware transmitter physics: <= 84 W (420 V x 0.2 A), 1 - 200 mA
  const txPowerW = Math.min(84, env.transmitterPowerW || 84);
  const maxVoltageV = Math.min(420, env.maxVoltageVp || 420);
  const maxUserCurrentMa = Math.min(200, Math.max(1, maxCurrent || 200));

  // 1. Current limit governed by Ohm's Law (compliance voltage limit: I <= V / R)
  const maxCurrentByVoltageMa = (maxVoltageV / totalLoopROhm) * 1000;

  // 2. Current limit governed by Joule's Law (transmitter wattage limit: P = I^2 * R => I <= sqrt(P / R))
  const maxCurrentByPowerMa = Math.sqrt(txPowerW / totalLoopROhm) * 1000;

  // The actual injected current is constrained by user setpoint (1-200 mA), voltage compliance (420 V), and transmitter power (84 W)
  const maxAvailableMa = Math.min(maxUserCurrentMa, maxCurrentByVoltageMa, maxCurrentByPowerMa);
  const currentNoise = (Math.random() - 0.5) * Math.min(1.0, maxAvailableMa * 0.015);
  const simulatedI = Math.min(200, Math.max(1.0, Number((maxAvailableMa + currentNoise).toFixed(1))));

  // Measured voltage difference at receiver dipoles M-N
  const theoreticalV = theoreticalR * simulatedI;

  // Multi-cycle stacking noise attenuation: error is proportional to 1/sqrt(stacks)
  const noiseLevelMv = (0.05 + totalRContactKohm * 0.015) / Math.sqrt(Math.max(1, stackCycles));
  const u1 = Math.max(1e-6, Math.random());
  const u2 = Math.random();
  const gauss = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const measuredV = Math.max(0.01, theoreticalV + gauss * noiseLevelMv);

  const measuredR = measuredV / simulatedI;
  const appRho = Math.max(0.5, measuredR * point.k);

  const err = Math.min(8.5, Math.max(0.08, (noiseLevelMv / (theoreticalV + 0.04)) * 100));

  let appIP: number | undefined;
  let ipDecay: number[] | undefined;

  if (isIP) {
    appIP = Number(Math.max(0.2, trueIP + (Math.random() - 0.5) * 0.5).toFixed(2));

    // Multi-window spectral decay (M1 to M6) following Cole-Cole relaxation model
    const decayRatios = [1.78, 1.28, 0.88, 0.60, 0.42, 0.30];
    ipDecay = decayRatios.map((ratio) =>
      Number((appIP! * ratio * (0.96 + 0.08 * Math.random())).toFixed(2))
    );
  }

  // Apparent points carry raw volumetric data; true formation classification is deferred to 2D inversion
  return {
    ...point,
    rho: Number(appRho.toFixed(2)),
    v: Number(measuredV.toFixed(3)),
    i: simulatedI,
    r: Number(measuredR.toFixed(5)),
    err: Number(err.toFixed(2)),
    cycles: stackCycles,
    ip: appIP,
    ipDecay,
    sp: Number((trueSP + (Math.random() - 0.5) * 3).toFixed(1)),
  };
}

/**
 * Heuristic visual contrast model for field preview only.
 * Not a formal inverse solver; true 2D inversion must be run externally
 * in ZondRes2D or Res2DInv from exported .z2d / .dat files.
 */
export function computeHeuristicModel(
  points: QuadripolePoint[]
): {
  points: (QuadripolePoint & { trueRho: number; trueIP: number; depthZ: number })[];
} {
  if (points.length === 0) {
    return { points: [] };
  }

  const adjusted = points.map((pt) => {
    let factor = 1.0;
    if (pt.rho < 25) {
      factor = 0.55;
    } else if (pt.rho < 65) {
      factor = 0.72;
    } else if (pt.rho > 2200) {
      factor = 1.58;
    } else if (pt.rho > 800) {
      factor = 1.25;
    }

    const trueRho = Math.max(0.5, pt.rho * factor);

    const measuredIP = pt.ip ?? 0;
    let trueIP = measuredIP;
    if (measuredIP > 25) {
      trueIP = measuredIP * 1.18;
    } else if (measuredIP < 5) {
      trueIP = Math.max(0.1, measuredIP * 0.85);
    }

    const depthZ = Number((pt.z * 1.08).toFixed(2));

    return {
      ...pt,
      trueRho: Number(trueRho.toFixed(1)),
      trueIP: Number(trueIP.toFixed(1)),
      depthZ,
    };
  });

  return { points: adjusted };
}

// -------------------------------------------------------------
// EXACT MINING COLOR ENGINE & CALIBRATED SCIENTIFIC PALETTES
// -------------------------------------------------------------

export interface ColorScaleConfig {
  palette: 'geophysical_mining' | 'sulfide_metallic' | 'turbo' | 'viridis';
  isLog: boolean;
  minVal: number;
  maxVal: number;
  discreteSteps?: number; // 0 for smooth, e.g. 10 or 16 for standard EarthImager/Res2DInv contour steps
}

// 1. EarthImager 2D / Res2DInv Standard Geophysical Colormap (Exact 10-Color Calibrated Anchor Points)
const GEOPHYSICAL_ANCHORS = [
  { t: 0.00, r: 10,  g: 34,  b: 140 }, // Deep Navy (Massive Sulfides / Graphite)
  { t: 0.12, r: 14,  g: 92,  b: 230 }, // Pure Blue
  { t: 0.25, r: 6,   g: 182, b: 212 }, // Cyan / Aqua (Argillic / Brines)
  { t: 0.38, r: 16,  g: 185, b: 129 }, // Emerald Green
  { t: 0.50, r: 132, g: 204, b: 22  }, // Yellow-Green
  { t: 0.62, r: 245, g: 158, b: 11  }, // Gold / Amber
  { t: 0.75, r: 239, g: 68,  b: 68  }, // Vivid Red
  { t: 0.88, r: 217, g: 20,  b: 90  }, // Crimson
  { t: 1.00, r: 147, g: 51,  b: 234 }, // Royal Magenta / Purple (Quartz Veins / Granites)
];

// 2. High-Contrast Sulfide & Metallic Ore Colormap
const SULFIDE_ANCHORS = [
  { t: 0.00, r: 2,   g: 6,   b: 38  }, // Near Black Conductive
  { t: 0.10, r: 37,  g: 99,  b: 235 }, // Blue
  { t: 0.25, r: 14,  g: 165, b: 233 }, // Sky Blue
  { t: 0.40, r: 20,  g: 184, b: 166 }, // Teal
  { t: 0.55, r: 234, g: 179, b: 8   }, // Gold
  { t: 0.70, r: 249, g: 115, b: 22  }, // Bright Orange
  { t: 0.85, r: 225, g: 29,  b: 72  }, // Red
  { t: 1.00, r: 216, g: 180, b: 254 }, // Bright Quartz White-Purple
];

function interpolateAnchors(tNorm: number, anchors: { t: number; r: number; g: number; b: number }[]): string {
  const clamped = Math.max(0, Math.min(1, tNorm));
  for (let i = 0; i < anchors.length - 1; i++) {
    const a1 = anchors[i];
    const a2 = anchors[i + 1];
    if (clamped >= a1.t && clamped <= a2.t) {
      const s = (clamped - a1.t) / (a2.t - a1.t);
      const r = Math.round(a1.r + s * (a2.r - a1.r));
      const g = Math.round(a1.g + s * (a2.g - a1.g));
      const b = Math.round(a1.b + s * (a2.b - a1.b));
      return `rgb(${r}, ${g}, ${b})`;
    }
  }
  const last = anchors[anchors.length - 1];
  return `rgb(${last.r}, ${last.g}, ${last.b})`;
}

/**
 * Turbo Colormap (Google Research polynomial approximation)
 */
function getTurboColor(tNorm: number): string {
  const x = Math.max(0, Math.min(1, tNorm));
  const r = 34.61 + x * (1172.42 - x * (10793.56 - x * (33300.12 - x * (38394.49 - x * 14825.25))));
  const g = 23.31 + x * (557.33 + x * (1225.33 - x * (3574.96 - x * (1073.77 - x * 707.56))));
  const b = 27.2 + x * (3211.1 - x * (15327.97 - x * (27814.0 - x * (22569.18 - x * 6838.66))));
  return `rgb(${Math.max(0, Math.min(255, Math.round(r)))}, ${Math.max(0, Math.min(255, Math.round(g)))}, ${Math.max(0, Math.min(255, Math.round(b)))})`;
}

/**
 * Viridis Colormap
 */
function getViridisColor(tNorm: number): string {
  const t = Math.max(0, Math.min(1, tNorm));
  if (t < 0.33) {
    const s = t / 0.33;
    return `rgb(${Math.round(68 - s * 20)}, ${Math.round(1 + s * 80)}, ${Math.round(84 + s * 60)})`;
  } else if (t < 0.66) {
    const s = (t - 0.33) / 0.33;
    return `rgb(${Math.round(48 + s * 2)}, ${Math.round(81 + s * 95)}, ${Math.round(144 - s * 30)})`;
  } else {
    const s = (t - 0.66) / 0.34;
    return `rgb(${Math.round(50 + s * 203)}, ${Math.round(176 + s * 55)}, ${Math.round(114 - s * 78)})`;
  }
}

/**
 * Evaluates the exact calibrated color for a given value, logarithmic/linear scale,
 * and optional discrete contour steps.
 */
export function getCalibratedColor(
  val: number,
  config: ColorScaleConfig,
  isSunlight = false
): string {
  if (val === undefined || isNaN(val) || val === null) {
    return isSunlight ? '#94a3b8' : '#334155';
  }

  const { palette, isLog, minVal, maxVal, discreteSteps = 0 } = config;

  let tNorm: number;
  if (isLog) {
    const safeMin = Math.max(0.1, minVal);
    const safeMax = Math.max(safeMin * 1.5, maxVal);
    const safeVal = Math.max(safeMin, Math.min(safeMax, val));
    const logMin = Math.log10(safeMin);
    const logMax = Math.log10(safeMax);
    tNorm = (Math.log10(safeVal) - logMin) / (logMax - logMin);
  } else {
    const safeMin = minVal;
    const safeMax = Math.max(safeMin + 1, maxVal);
    const safeVal = Math.max(safeMin, Math.min(safeMax, val));
    tNorm = (safeVal - safeMin) / (safeMax - safeMin);
  }

  tNorm = Math.max(0, Math.min(1, tNorm));

  // If discrete contour interval mode is active, quantize tNorm into exact step bins
  if (discreteSteps > 0) {
    tNorm = Math.floor(tNorm * discreteSteps) / (discreteSteps - 1);
    tNorm = Math.max(0, Math.min(1, tNorm));
  }

  if (palette === 'turbo') {
    return getTurboColor(tNorm);
  }
  if (palette === 'viridis') {
    return getViridisColor(tNorm);
  }
  if (palette === 'sulfide_metallic') {
    return interpolateAnchors(tNorm, SULFIDE_ANCHORS);
  }
  return interpolateAnchors(tNorm, GEOPHYSICAL_ANCHORS);
}

/**
 * Generates exact contour tick values across the logarithmic or linear colorbar
 */
export function getContourTickValues(minVal: number, maxVal: number, count = 8, isLog = true): number[] {
  if (count <= 1) return [minVal, maxVal];
  const ticks: number[] = [];

  if (isLog) {
    const logMin = Math.log10(Math.max(0.1, minVal));
    const logMax = Math.log10(Math.max(minVal * 1.5, maxVal));
    const step = (logMax - logMin) / (count - 1);
    for (let i = 0; i < count; i++) {
      const v = Math.pow(10, logMin + i * step);
      ticks.push(v >= 100 ? Math.round(v) : v >= 10 ? Number(v.toFixed(1)) : Number(v.toFixed(2)));
    }
  } else {
    const step = (maxVal - minVal) / (count - 1);
    for (let i = 0; i < count; i++) {
      const v = minVal + i * step;
      ticks.push(Number(v.toFixed(1)));
    }
  }
  return ticks;
}

/**
 * Standard Export Formats: ZondRes2D / EarthImager 2D (.z2d)
 * Includes real surface topography block and client-side Roll-Along x0 offset.
 */
export function formatZ2D(points: QuadripolePoint[], spacing: number, config?: SequenceConfig): string {
  const x0 = Number.isFinite(config?.x0OffsetM) ? (config?.x0OffsetM as number) : 0;
  const lines: string[] = [];
  lines.push('// ZondRes2D / EarthImager 2D format export');
  lines.push(`// Spacing: ${spacing}m, Origin offset x0: ${x0.toFixed(2)}m, Total points: ${points.length}`);
  lines.push('// Format: ID A B M N V I R AppRho Error% IP Weight');
  points.forEach((pt) => {
    const w = typeof pt.weight === 'number' ? pt.weight : computeReadingWeight(pt.err);
    lines.push(
      `${pt.id}\t${pt.p[0]}\t${pt.p[1]}\t${pt.p[2]}\t${pt.p[3]}\t${pt.v.toFixed(3)}\t${pt.i.toFixed(1)}\t${pt.r.toFixed(5)}\t${pt.rho.toFixed(2)}\t${pt.err.toFixed(2)}\t${(pt.ip ?? 0).toFixed(2)}\t${w.toFixed(3)}`
    );
  });

  // Topography block (ZondRes2D standard format; flat 0.00 m unless real elevation points are provided)
  const totalElectrodes = config?.electrodes || 48;
  lines.push('');
  lines.push('// TOPOGRAPHY DATA (ZondRes2D format)');
  lines.push(`// Number of topography points: ${totalElectrodes}`);
  lines.push('// X(m)\tElevation(m)');
  for (let i = 1; i <= totalElectrodes; i++) {
    const xM = (i - 1) * spacing;
    const xExport = xM + x0;
    const match = points.find((pt) => typeof pt.topoZ === 'number' && Math.abs(pt.x - xM) < spacing * 0.5);
    const elev = match?.topoZ ?? 0;
    lines.push(`${xExport.toFixed(2)}\t${elev.toFixed(2)}`);
  }
  return lines.join('\n');
}

/**
 * Export format: Res2DInv (.dat format by M.H. Loke)
 * Full specification including topography block
 */
export function formatDAT_Res2DInv(jobName: string, points: QuadripolePoint[], config: SequenceConfig): string {
  const spacing = config.spacing || 5.0;
  const totalElectrodes = config.electrodes || 48;
  const x0 = Number.isFinite(config?.x0OffsetM) ? (config?.x0OffsetM as number) : 0;
  const isIP = Boolean(config.isIP);
  const arrType = (config.arrayType || 'dd').toLowerCase();

  // Res2DInv array index: 1=Wenner Alpha, 3=Dipole-Dipole, 6=Pole-Dipole, 7=Schlumberger
  let arrayNum = 3;
  if (arrType.includes('wenner') && !arrType.includes('schlumberger')) arrayNum = 1;
  else if (arrType.includes('pole-dipole') || arrType.includes('pole_dipole') || arrType.includes('p-dd')) arrayNum = 6;
  else if (arrType.includes('schlumberger')) arrayNum = 7;

  const lines: string[] = [];
  lines.push(`${jobName || 'MINAVETA'} - Res2DInv format`);
  lines.push(`${spacing.toFixed(1)}`);
  lines.push(`${arrayNum}`);
  lines.push('0'); // Sub-array
  lines.push('0'); // Apparent resistivity
  lines.push(`${points.length}`);
  lines.push('1'); // Midpoint location x
  lines.push(isIP ? '1' : '0'); // IP flag
  if (isIP) {
    lines.push('Chargeability');
    lines.push('mV/V');
    lines.push('0.1, 0.2');
  }

  // Data points
  points.forEach((pt) => {
    const aElectrodeDiff = Math.abs(pt.p[0] - pt.p[1]) || 1;
    const aMult = pt.p[1] === 0 ? Math.abs(pt.p[2] - pt.p[3]) : aElectrodeDiff;
    const aM = aMult * spacing;
    let n = 1;
    if (pt.p[1] === 0) {
      n = Math.max(1, Math.round(Math.abs(pt.p[2] - pt.p[0]) / aMult));
    } else {
      n = Math.max(1, Math.round(Math.abs(pt.p[2] - pt.p[1]) / aMult));
    }

    const xOut = pt.x + x0;
    if (isIP) {
      lines.push(`${xOut.toFixed(2)}\t${aM.toFixed(1)}\t${n}\t${pt.rho.toFixed(2)}\t${(pt.ip ?? 0).toFixed(2)}`);
    } else {
      lines.push(`${xOut.toFixed(2)}\t${aM.toFixed(1)}\t${n}\t${pt.rho.toFixed(2)}`);
    }
  });

  // Topography block (Res2DInv standard: flat 0.00 m unless real elevation points are provided)
  lines.push('Topography in separate list');
  lines.push('2'); // Topography format flag
  lines.push(`${totalElectrodes}`);
  for (let i = 1; i <= totalElectrodes; i++) {
    const xM = (i - 1) * spacing;
    const xExport = xM + x0;
    const match = points.find((pt) => typeof pt.topoZ === 'number' && Math.abs(pt.x - xM) < spacing * 0.5);
    const elev = match?.topoZ ?? 0;
    lines.push(`${xExport.toFixed(2)}\t${elev.toFixed(2)}`);
  }
  lines.push('1'); // Index of first electrode with topography

  return lines.join('\n');
}

/**
 * Mining Exploration Standard Filename Generator:
 * PROYECTO_LINEA_ARREGLO_aXX_AAAAMMDD_HHMM
 */
export function generateStandardFilename(params: {
  project?: string;
  line?: string;
  arrayType?: string;
  spacing?: number;
  date?: Date | string;
}): string {
  const proj = (params.project || 'MINAVETA').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12).toUpperCase();
  const line = params.line || 'L01';
  let arr = 'DD';
  const aNorm = (params.arrayType || 'dd').toLowerCase();
  if (aNorm.includes('pole-dipole') || aNorm.includes('pole_dipole') || aNorm.includes('p-dd')) arr = 'PD';
  else if (aNorm.includes('schlumberger')) arr = 'WS';
  else if (aNorm.includes('wenner')) arr = 'WN';

  const sp = params.spacing || 5;
  const aStr = `a${String(Math.round(sp)).padStart(2, '0')}`;

  const d = params.date ? new Date(params.date) : new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  const dateStr = `${yyyy}${mm}${dd}_${hh}${min}`;

  return `${proj}_${line}_${arr}_${aStr}_${dateStr}`;
}

/**
 * Native hardware stream format: JSONL (Spec §2.5)
 * One JSON header record followed by one JSON quadripole record per line.
 */
export function formatJSONL(jobName: string, points: QuadripolePoint[], config: SequenceConfig): string {
  const header = JSON.stringify({
    recordType: 'survey_header',
    schema: 'ert-ip-jsonl-v1',
    jobName,
    electrodes: config.electrodes,
    spacingM: config.spacing,
    arrayType: config.arrayType,
    isIP: Boolean(config.isIP),
    ipCycleSec: config.ipCycle ?? 2.0,
    tHalfMs: config.tHalfMs ?? Math.round((config.ipCycle ?? 2.0) * 1000),
    ipWindows: config.ipWindows ?? [100, 200, 400, 400, 400, 400],
    maxCurrentMa: Math.min(200, config.maxCurrent ?? 200),
    maxVoltageVp: 420,
    transmitterPowerW: 84,
    rxChannels: '1xV+1xI',
    pointsCount: points.length,
    exportedAt: new Date().toISOString(),
  });

  const rows = points.map((p) =>
    JSON.stringify({
      recordType: 'quadripole',
      id: p.id,
      a: p.p[0],
      b: p.p[1],
      m: p.p[2],
      n: p.p[3],
      x_m: p.x,
      z_m: p.z,
      v_mv: p.v,
      i_ma: p.i,
      k_m: p.k,
      r_ohm: p.r,
      rho_ohm_m: p.rho,
      err_pct: p.err,
      weight: typeof p.weight === 'number' ? p.weight : computeReadingWeight(p.err),
      cycles: p.cycles,
      ip_mv_v: p.ip ?? null,
      ip_decay: p.ipDecay ?? null,
      sp_mv: p.sp ?? null,
      status: p.status ?? 'measured',
    })
  );

  return [header, ...rows].join('\n');
}

/**
 * Export format: CSV standard table
 */
export function formatCSV(points: QuadripolePoint[]): string {
  const headers = ['ID', 'A', 'B', 'M', 'N', 'X_mid_m', 'Z_depth_m', 'V_mV', 'I_mA', 'K_factor', 'R_ohm', 'App_Rho_OhmM', 'Error_pct', 'Weight', 'Cycles', 'IP_mV_V', 'SP_mV'];
  const rows = points.map((p) => [
    p.id,
    p.p[0],
    p.p[1],
    p.p[2],
    p.p[3],
    p.x,
    p.z,
    p.v,
    p.i,
    p.k,
    p.r,
    p.rho,
    p.err,
    typeof p.weight === 'number' ? p.weight : computeReadingWeight(p.err),
    p.cycles,
    p.ip ?? '',
    p.sp ?? '',
  ]);
  return [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

export interface SequenceLevelRow {
  aMultiplier: number;
  aMeters: number;
  n: number;
  pointsCount: number;
  zeEdwardsM: number;
  maxArraySpanM: number;
  distinctTxDipoles: number;
}

/**
 * Computes the Edwards level breakdown table (a, n, points, ze, array span, Tx dipoles)
 */
export function getSequenceLevelsBreakdown(
  points: QuadripolePoint[],
  unitSpacing: number,
  arrayType = 'dd'
): SequenceLevelRow[] {
  // Map of `${aMult}-${n}` -> points
  const groupMap = new Map<string, QuadripolePoint[]>();

  points.forEach((pt) => {
    const aElectrodeDiff = Math.abs(pt.p[0] - pt.p[1]) || 1;
    // For pole-dipole where B=0, rx dipole length is |M - N|
    const aMult = pt.p[1] === 0 ? Math.abs(pt.p[2] - pt.p[3]) : aElectrodeDiff;
    let n = 1;
    if (pt.p[1] === 0) {
      n = Math.max(1, Math.round(Math.abs(pt.p[2] - pt.p[0]) / aMult));
    } else {
      n = Math.max(1, Math.round(Math.abs(pt.p[2] - pt.p[1]) / aMult));
    }

    const key = `${aMult}-${n}`;
    if (!groupMap.has(key)) {
      groupMap.set(key, []);
    }
    groupMap.get(key)!.push(pt);
  });

  const rows: SequenceLevelRow[] = [];
  groupMap.forEach((pts, key) => {
    const [aStr, nStr] = key.split('-');
    const aMult = Number(aStr);
    const n = Number(nStr);
    const aMeters = aMult * unitSpacing;
    const zeEdwardsM = Number((getEdwardsDepthCoefficient(arrayType, n) * aMeters).toFixed(1));

    // Calculate max array span for this level
    let maxSpan = 0;
    const txSet = new Set<string>();
    pts.forEach((p) => {
      txSet.add(`${p.p[0]}-${p.p[1]}`);
      const valid = p.p.filter((e) => e > 0);
      if (valid.length >= 2) {
        const span = (Math.max(...valid) - Math.min(...valid)) * unitSpacing;
        if (span > maxSpan) maxSpan = span;
      }
    });

    rows.push({
      aMultiplier: aMult,
      aMeters,
      n,
      pointsCount: pts.length,
      zeEdwardsM,
      maxArraySpanM: maxSpan,
      distinctTxDipoles: txSet.size,
    });
  });

  return rows.sort((a, b) => {
    if (a.aMultiplier !== b.aMultiplier) return a.aMultiplier - b.aMultiplier;
    return a.n - b.n;
  });
}

/**
 * Calculates physical, realistic acquisition time for DC resistivity and TDIP
 */
export function calculateSurveyDurationBreakdown(
  distinctTxDipoles: number,
  options: {
    isIP: boolean;
    ipCycle?: number;
    measureTime?: number;
    minStacks?: number;
    maxStacks?: number;
    stackCycles?: number;
  }
) {
  const avgStacks = options.stackCycles || Math.round(((options.minStacks || 2) + (options.maxStacks || 6)) / 2) || 4;
  const measureTime = options.measureTime || 1.2;
  const ipCycle = options.ipCycle || 2.0;
  const relaySwitchTimeSec = 0.8;

  // DC Resistivity mode:
  // Each stack: positive + negative pulse to cancel natural SP = 2 pulses
  const dcSecPerTx = avgStacks * measureTime + relaySwitchTimeSec;
  const dcTotalSec = distinctTxDipoles * dcSecPerTx;
  const dcMinutes = Number((dcTotalSec / 60).toFixed(1));

  // TDIP mode: 50% duty cycle square wave: T_on(+), T_off, T_on(-), T_off = 4 * ipCycle per stack
  const ipSecPerStack = 4 * ipCycle;
  const ipSecPerTx = avgStacks * ipSecPerStack + 1.0; // 1s relay switch & auto-calibration
  const ipTotalSec = distinctTxDipoles * ipSecPerTx;
  const ipMinutes = Number((ipTotalSec / 60).toFixed(1));

  return {
    distinctTxDipoles,
    avgStacks,
    dcMinutes,
    ipMinutes,
    activeMinutes: options.isIP ? ipMinutes : dcMinutes,
    dcFormula: `${distinctTxDipoles} disparos × (${avgStacks} stacks × ${measureTime}s + 0.8s conmutación) = ${Math.round(dcTotalSec)}s`,
    ipFormula: `${distinctTxDipoles} disparos × (${avgStacks} stacks × [4 × ${ipCycle}s] + 1.0s conmutación) = ${Math.round(ipTotalSec)}s`,
  };
}

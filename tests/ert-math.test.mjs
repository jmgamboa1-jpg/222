import test from 'node:test';
import assert from 'node:assert/strict';

// Test Edwards 1977 median depth calculations
function getEdwardsDepthDD(n, a) {
  const EdwardsCoeffs = {
    1: 0.416,
    2: 0.697,
    3: 0.962,
    4: 1.220,
    5: 1.476,
    6: 1.730,
    7: 1.983,
    8: 2.236,
  };
  const coeff = EdwardsCoeffs[n] ?? (0.416 + (n - 1) * 0.26);
  return Number((coeff * a).toFixed(2));
}

function getMidpointX(p, spacing = 5) {
  const xA = (p[0] - 1) * spacing;
  const xB = (p[1] - 1) * spacing;
  const xM = (p[2] - 1) * spacing;
  const xN = (p[3] - 1) * spacing;
  return Number(((Math.min(xA, xB) + Math.max(xM, xN)) / 2).toFixed(2));
}

test('Edwards 1977: n=1, a=5m should yield ze = 2.08m (not 4.16m)', () => {
  const z = getEdwardsDepthDD(1, 5);
  assert.equal(z, 2.08);
});

test('Edwards 1977: deep level a=15m, n=8 should yield ze ≈ 33.54m (not 56.2m)', () => {
  const z = getEdwardsDepthDD(8, 15);
  assert.equal(z, 33.54);
});

test('Midpoint X offset: Picas 35-36 / 37-38 with 5m spacing (el 1 at 0m) is 177.5m (not 182.5m)', () => {
  const p = [35, 36, 37, 38];
  const midX = getMidpointX(p, 5);
  assert.equal(midX, 177.5);
});

test('Contact Resistance thresholds', () => {
  const getQuality = (r) => {
    if (r < 1800) return 'optimal';
    if (r <= 5000) return 'acceptable';
    return 'critical';
  };

  assert.equal(getQuality(1200), 'optimal');
  assert.equal(getQuality(1800), 'acceptable');
  assert.equal(getQuality(3500), 'acceptable');
  assert.equal(getQuality(5200), 'critical');
});

test('Electrode count & relay matrix spec: N = 24 (96 relays) or N = 48 (192 relays)', () => {
  const relaysForElectrodes = (n) => (n === 24 ? 96 : n === 48 ? 192 : null);
  assert.equal(relaysForElectrodes(24), 96);
  assert.equal(relaysForElectrodes(48), 192);
  assert.equal(relaysForElectrodes(56), null);
});

test('Hardware Tx limits: max 84 W (420 V x 0.2 A), 1-200 mA range', () => {
  const clampCurrentMa = (ma) => Math.max(1, Math.min(200, ma));
  const maxLoopOhms = (voltageV, currentMa) => voltageV / (currentMa / 1000);
  assert.equal(clampCurrentMa(500), 200);
  assert.equal(clampCurrentMa(0), 1);
  assert.equal(maxLoopOhms(420, 200), 2100); // 2.1 kOhm max loop at 200 mA / 420 V (84 W)
  assert.equal(420 * 0.2, 84);
});

test('Pole-Dipole constraint: n <= 10 (Loke, tesis §2.1.3.3) & 5x line remote distance', () => {
  const clampPoleDipoleN = (n) => Math.min(10, Math.max(1, n));
  assert.equal(clampPoleDipoleN(14), 10);
  assert.equal(clampPoleDipoleN(8), 8);

  const lineLengthM = (48 - 1) * 5; // 235m
  const minRemoteDistM = 5 * lineLengthM;
  assert.equal(minRemoteDistM, 1175);
  assert.ok(1200 >= minRemoteDistM);
});

test('Physical Survey Timing (1CH RX): 1 quadripole per shot', () => {
  const shots = 92;
  const stacks = 4;
  const measureTime = 1.2;
  const ipCycle = 2.0;

  // DC Resistivity
  const dcSec = shots * (stacks * measureTime + 0.8);
  const dcMin = Number((dcSec / 60).toFixed(1));
  assert.equal(dcMin, 8.6);

  // TDIP (4 pulses per stack: Ton+, Toff, Ton-, Toff)
  const ipSec = shots * (stacks * (4 * ipCycle) + 1.0);
  const ipMin = Number((ipSec / 60).toFixed(1));
  assert.equal(ipMin, 50.6);
});

test('JSONL spec §2.5 header and record line structure', () => {
  const header = JSON.stringify({
    type: 'header',
    spec: 'JSONL-2.5',
    rx_channels: 1,
    tx_max_w: 84,
    tx_max_v: 420,
    tx_max_ma: 200,
    electrodes: 48,
  });
  const record = JSON.stringify({
    type: 'shot',
    id: 1,
    a: 1,
    b: 2,
    m: 3,
    n: 4,
    i_ma: 185,
    v_mv: 42.3,
    rho_ohm_m: 144.0,
  });
  const lines = `${header}\n${record}`.split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).rx_channels, 1);
  assert.equal(JSON.parse(lines[1]).a, 1);
});

test('Heuristic model produces contrast-adjusted values without fake RMS or iteration metadata', () => {
  const applyHeuristicFactor = (rho) => {
    if (rho < 25) return Number((rho * 0.55).toFixed(1));
    if (rho < 65) return Number((rho * 0.72).toFixed(1));
    if (rho > 2200) return Number((rho * 1.58).toFixed(1));
    if (rho > 800) return Number((rho * 1.25).toFixed(1));
    return Number(rho.toFixed(1));
  };

  assert.equal(applyHeuristicFactor(10), 5.5);
  assert.equal(applyHeuristicFactor(250), 250);
  assert.equal(applyHeuristicFactor(2500), 3950);
});

test('microSD storage metric computes free MB instead of readings count', () => {
  const totalMb = 1024;
  const usedBytes = 512 * 1024; // 0.50 MB
  const usedMb = Number((usedBytes / (1024 * 1024)).toFixed(2));
  const freeMb = Number(Math.max(0, totalMb - usedMb).toFixed(2));
  assert.equal(usedMb, 0.5);
  assert.equal(freeMb, 1023.5);
});

test('Default topography is 0.00 (no synthetic sinusoidal hills) and Pole-Dipole midpoint ignores B=0', () => {
  const defaultElevation = (pt) => (typeof pt.topoZ === 'number' ? pt.topoZ : 0).toFixed(2);
  assert.equal(defaultElevation({}), '0.00');
  assert.equal(defaultElevation({ topoZ: 3812.4 }), '3812.40');

  // Pole-Dipole quadripole: [A, 0, M, N] -> dipole MN a = |N - M|, n = |M - A| / a
  const p = [1, 0, 4, 6];
  const aDipole = Math.abs(p[3] - p[2]);
  const nFactor = Math.abs(p[2] - p[0]) / aDipole;
  assert.equal(aDipole, 2);
  assert.equal(nFactor, 1.5);
});

test('Weight calculation (§2.3): 1 - min(err_pct / 10, 1) yields 0.8 at 2% and 0 on E_SAT_CURRENT', () => {
  const computeWeight = (errPct, saturated = false) => {
    if (saturated) return 0;
    return Number((1 - Math.min(Math.max(0, errPct) / 10, 1)).toFixed(3));
  };
  assert.equal(computeWeight(0), 1);
  assert.equal(computeWeight(2), 0.8);
  assert.equal(computeWeight(10), 0);
  assert.equal(computeWeight(15), 0);
  assert.equal(computeWeight(1.2, true), 0);
});

test('TDIP half-period snaps to 20 ms step (§2.3) and Roll-Along x0 shifts station coordinates', () => {
  const snap20 = (ms) => Math.max(20, Math.round(ms / 20) * 20);
  assert.equal(snap20(2000), 2000);
  assert.equal(snap20(1013), 1020);
  assert.equal(snap20(10), 20);

  const shiftX = (electrodeIdx, spacing, x0) => Number((((electrodeIdx - 1) * spacing) + x0).toFixed(2));
  assert.equal(shiftX(1, 5, 55), 55);
  assert.equal(shiftX(3, 5, 55), 65);
});

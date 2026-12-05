import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateGeometricFactor,
  calculateSurveyDurationBreakdown,
  computeDynamicContactThresholds,
  computeReadingWeight,
  generateSequence,
  getMainsDrateCode,
  formatZ2D,
  snapToMainsGridMs,
  QuadripolePoint,
  SequenceConfig,
} from '../src/utils/ert-math';

/**
 * Validador de formato .z2d (ZondRes2D / spec §3.2)
 * Soporta electrodos finitos y electrodo remoto al infinito ('*' / '*C2').
 */
function validarZ2D(z2dText: string, expectedRows: number, expectedElectrodes: number) {
  const lines = z2dText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0);

  assert.ok(lines.length >= 3 + expectedRows + 3 + expectedElectrodes, 'El archivo .z2d debe incluir cabecera, datos y topografía');
  assert.ok(lines[0].includes('ZondRes2D'), 'Cabecera .z2d inválida (línea 1)');
  assert.ok(lines[1].includes(`Total points: ${expectedRows}`), 'Total points .z2d inválido');
  assert.ok(lines[2].includes('ID A B M N V I R AppRho Error% IP Weight'), 'Formato de columnas .z2d inválido');

  const dataRows = lines.slice(3, 3 + expectedRows);
  assert.equal(dataRows.length, expectedRows, 'Cantidad de filas de datos .z2d no coincide');

  for (const row of dataRows) {
    const cols = row.split('\t');
    assert.equal(cols.length, 12, `Se esperaban 12 columnas en fila .z2d: ${row}`);
    cols.forEach((col, idx) => {
      if (idx >= 1 && idx <= 4 && (col === '*' || col === '*C2')) {
        return;
      }
      const val = Number(col);
      assert.ok(Number.isFinite(val), `Valor no finito en columna ${idx}: ${col}`);
    });
  }

  const row0Cols = dataRows[0].split('\t').map(Number);
  assert.ok(Math.abs(row0Cols[8] - 29.14) < 0.05, `AppRho fila 1 en .z2d esperado ≈ 29.14, obtenido ${row0Cols[8]}`);

  const topoHeaderIdx = 3 + expectedRows;
  assert.ok(lines[topoHeaderIdx].includes('TOPOGRAPHY DATA'), 'Falta bloque de topografía en .z2d');
  assert.ok(lines[topoHeaderIdx + 1].includes(`Number of topography points: ${expectedElectrodes}`), 'Número de nodos topográficos inválido');
  assert.ok(lines[topoHeaderIdx + 2].includes('X(m)\tElevation(m)'), 'Cabecera de topografía inválida');
  const topoRows = lines.slice(topoHeaderIdx + 3);
  assert.equal(topoRows.length, expectedElectrodes, 'Faltan filas de elevación topográfica en .z2d');
  for (const tRow of topoRows) {
    const cols = tRow.split('\t');
    assert.equal(cols.length, 2, `Fila topográfica inválida: ${tRow}`);
    assert.ok(Number.isFinite(Number(cols[0])) && Number.isFinite(Number(cols[1])), `Topografía no finita: ${tRow}`);
  }
}

test('P0 tesis: DD N=20, a=3 m, n=1..10 genera 125 cuadripolos, K con signo exacto, ρa fila 1 ≈ 29.1 Ω·m y pasa validar_z2d', () => {
  const cfg: SequenceConfig = {
    jobName: 'TESIS_DD20',
    arrayType: 'dd',
    electrodes: 20,
    spacing: 3,
    nMin: 1,
    nMax: 10,
    activeMultipliers: [1],
    isIP: false,
  };

  const seq = generateSequence(cfg);
  assert.equal(seq.length, 125);

  const kN1 = calculateGeometricFactor(1, 2, 3, 4, 3);
  const kN10 = calculateGeometricFactor(1, 2, 12, 13, 3);

  // K con signo según convención 2π / (1/rAM - 1/rAN - 1/rBM + 1/rBN): DD directo tiene K negativo
  assert.ok(Math.abs(kN1 + 56.5487) < 0.001, `K(n=1, a=3) esperado ≈ -56.5487, obtenido ${kN1}`);
  assert.ok(Math.abs(kN10 + 12440.71) < 0.05, `K(n=10, a=3) esperado ≈ -12440.71, obtenido ${kN10}`);

  // Fila 1 de tesis: ΔV = -67 mV (-0.067 V, signo opuesto a K negativo), I = 130 mA (0.130 A) => ρa ≈ +29.1 Ω·m
  const vVolts = -0.067;
  const iAmps = 0.13;
  const rhoRow1 = kN1 * (vVolts / iAmps);
  assert.ok(Math.abs(rhoRow1 - 29.14) < 0.05, `ρa fila 1 esperado ≈ 29.1 Ω·m, obtenido ${rhoRow1}`);

  const populated: QuadripolePoint[] = seq.map((pt, idx) =>
    idx === 0
      ? {
          ...pt,
          v: -67.0,
          i: 130.0,
          r: vVolts / iAmps,
          rho: Number(rhoRow1.toFixed(2)),
          err: 0.5,
          weight: 0.95,
          status: 'measured',
        }
      : {
          ...pt,
          v: -12.5,
          i: 130.0,
          r: -0.0125 / iAmps,
          rho: Number((pt.k * (-0.0125 / iAmps)).toFixed(2)),
          err: 0.8,
          weight: 0.92,
          status: 'measured',
        }
  );

  const z2d = formatZ2D(populated, cfg.spacing, cfg);
  validarZ2D(z2d, 125, 20);
});

test('P0 geometrías de referencia: Wenner N=24 => 84, DD N=24 (n≤6) => 111, Schlumberger AB=3 MN=0.5 => K ≈ 13.744 m', () => {
  const wenner24 = generateSequence({
    jobName: 'WENNER24',
    arrayType: 'wenner',
    electrodes: 24,
    spacing: 5,
    isIP: false,
  });
  assert.equal(wenner24.length, 84);

  const dd24n6 = generateSequence({
    jobName: 'DD24_N6',
    arrayType: 'dd',
    electrodes: 24,
    spacing: 5,
    nMin: 1,
    nMax: 6,
    activeMultipliers: [1],
    isIP: false,
  });
  assert.equal(dd24n6.length, 111);

  // Schlumberger AB = 3 m (A=0 m, B=3 m -> idx 1, 13 @ spacing=0.25 m), MN = 0.5 m (M=1.25 m, N=1.75 m -> idx 6, 8)
  const kSchlum = calculateGeometricFactor(1, 13, 6, 8, 0.25);
  assert.ok(Math.abs(kSchlum - 13.744) < 0.002, `K Schlumberger (AB=3, MN=0.5) esperado 13.744 m, obtenido ${kSchlum}`);
});

test('#5 ETA RX 1CH: 668 lecturas × 8.0 s ≈ 89.1 min en calculateSurveyDurationBreakdown', () => {
  const breakdown = calculateSurveyDurationBreakdown(668, {
    isIP: false,
    measureTime: 1.2,
    stackCycles: 6,
  });
  // 668 * (6 * 1.2 + 0.8) = 668 * 8.0 = 5344 s => 89.066... => 89.1 min
  assert.equal(breakdown.dcMinutes, 89.1);
  assert.equal(breakdown.activeMinutes, 89.1);
});

test('#8 Pole-Dipole remoto usa null interno, K > 0 y *C2 en .z2d', () => {
  const pdSeq = generateSequence({
    jobName: 'PD24',
    arrayType: 'pole_dipole',
    electrodes: 24,
    spacing: 5,
    nMin: 1,
    nMax: 10,
    activeMultipliers: [1],
    isIP: false,
  });
  assert.ok(pdSeq.length > 0);
  assert.equal(pdSeq[0].p[1], null);

  const kPd = calculateGeometricFactor(1, null, 2, 3, 5);
  assert.ok(kPd > 0, `K Pole-Dipole (A=1, B=inf, M=2, N=3) debe ser positivo, obtenido ${kPd}`);

  const samplePoint: QuadripolePoint = {
    ...pdSeq[0],
    v: 35,
    i: 100,
    r: 0.35,
    rho: Number((kPd * 0.35).toFixed(2)),
    err: 0.5,
    weight: 0.95,
    status: 'measured',
  };
  const z2d = formatZ2D([samplePoint], 5, {
    jobName: 'PD24',
    arrayType: 'pole_dipole',
    electrodes: 24,
    spacing: 5,
    isIP: false,
  });
  const firstDataLine = z2d.split('\n')[3];
  const cols = firstDataLine.split('\t');
  assert.equal(cols[1], '1');
  assert.equal(cols[2], '*C2');
});

test('#8 Reglas de Weight = 0 (E_SAT_CURRENT, E_ADC_CLIP |V|>4750 mV, K·R < 0) y lectura válida', () => {
  assert.equal(computeReadingWeight(2.0), 0.8);
  assert.equal(computeReadingWeight(1.0, { saturated: true }), 0);
  assert.equal(computeReadingWeight(0.5, { vMv: 4800 }), 0);
  assert.equal(computeReadingWeight(0.5, { vMv: -4900 }), 0);
  assert.equal(computeReadingWeight(0.5, { k: -56.5, r: 0.42 }), 0);
  assert.equal(computeReadingWeight(2.0, { k: -56.5, r: -0.42, vMv: -42 }), 0.8);
});

test('#2 Umbrales dinámicos de contacto sobre lazo C1–C2 (R_max = V_bus / I_set)', () => {
  const at200Ma = computeDynamicContactThresholds(420, 200);
  assert.equal(at200Ma.rMaxKohm, 2.1);
  assert.equal(at200Ma.okKohm, 1.05);
  assert.equal(at200Ma.acceptableKohm, 1.68);

  const at20Ma = computeDynamicContactThresholds(420, 20);
  assert.equal(at20Ma.rMaxKohm, 21);
  assert.equal(at20Ma.okKohm, 10.5);
  assert.equal(at20Ma.acceptableKohm, 16.8);
});

test('#13 Frecuencia de red 50/60 Hz: código DRATE y grilla de rechazo', () => {
  assert.equal(getMainsDrateCode(50), '0x63');
  assert.equal(getMainsDrateCode(60), '0x72');
  assert.equal(snapToMainsGridMs(1015, 50), 1020);
  assert.equal(snapToMainsGridMs(1000, 60), 1000);
  assert.equal(snapToMainsGridMs(505, 60), 500);
});

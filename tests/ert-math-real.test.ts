import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateGeometricFactor,
  generateSequence,
  formatZ2D,
  QuadripolePoint,
  SequenceConfig,
} from '../src/utils/ert-math';

/**
 * Validador de formato .z2d (ZondRes2D / spec §3.2)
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

test('P0 tesis: DD N=20, a=3 m, n=1..10 genera 125 cuadripolos, K exacto, ρa fila 1 ≈ 29.1 Ω·m y pasa validar_z2d', () => {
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

  assert.ok(Math.abs(kN1 - 56.5487) < 0.001, `K(n=1, a=3) esperado ≈ 56.5487, obtenido ${kN1}`);
  assert.ok(Math.abs(kN10 - 12440.71) < 0.05, `K(n=10, a=3) esperado ≈ 12440.71, obtenido ${kN10}`);

  // Fila 1 de tesis: ΔV = 67 mV (0.067 V), I = 130 mA (0.130 A) => ρa ≈ 29.1 Ω·m
  const vVolts = 0.067;
  const iAmps = 0.13;
  const rhoRow1 = kN1 * (vVolts / iAmps);
  assert.ok(Math.abs(rhoRow1 - 29.14) < 0.05, `ρa fila 1 esperado ≈ 29.1 Ω·m, obtenido ${rhoRow1}`);

  const populated: QuadripolePoint[] = seq.map((pt, idx) =>
    idx === 0
      ? {
          ...pt,
          v: 67.0,
          i: 130.0,
          r: vVolts / iAmps,
          rho: Number(rhoRow1.toFixed(2)),
          err: 0.5,
          weight: 0.95,
          status: 'measured',
        }
      : {
          ...pt,
          v: 12.5,
          i: 130.0,
          r: 0.0125 / iAmps,
          rho: Number((pt.k * (0.0125 / iAmps)).toFixed(2)),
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

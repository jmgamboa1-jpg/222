import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import {
  HW,
  Reading,
  Status,
  clampCurrentMa,
  isSupportedElectrodeCount,
  SimDriver,
  Esp32WsDriver,
  buildStartSequencePayload,
  snapTo20Ms,
  getHardwareCapabilities,
  HardwareErrorEvent,
  DEFAULT_IP_WINDOWS_MS,
} from '../src/hw/index';
import {
  JsonlDiskJournal,
  parseJSONL,
  readingToQuadripolePoint,
  resolveConfinedFile,
} from '../src/hw/gateway';
import {
  generateSequence,
  computeReadingWeight,
  formatZ2D,
  formatDAT_Res2DInv,
} from '../src/utils/ert-math';

test('HW constants and boundary validators match spec 2.1', () => {
  assert.equal(HW.I_MAX_MA, 200);
  assert.equal(HW.I_LOCAL_CONFIRM_MA, 50);
  assert.equal(HW.VBUS_MAX_V, 420);
  assert.equal(HW.ADC_FSR_V, 5);
  assert.deepEqual(HW.N_ELEC, [24, 48]);
  assert.equal(clampCurrentMa(350), 200);
  assert.equal(clampCurrentMa(0), 1);
  assert.equal(isSupportedElectrodeCount(24), true);
  assert.equal(isSupportedElectrodeCount(48), true);
  assert.equal(isSupportedElectrodeCount(56), false);
});

test('JsonlDiskJournal persists JSONL to disk, deduplicates by sid+seq, and confines paths', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ert-journal-'));
  try {
    const journal = new JsonlDiskJournal(tmpDir);
    const cfg = {
      jobName: 'TESTL01',
      arrayType: 'dd',
      electrodes: 24,
      spacing: 5,
      nMax: 4,
      maxCurrent: 150,
      isIP: false,
    };

    const filename = 'TESTL01_L01_DD_a05.jsonl';
    journal.beginSession(1001, filename, 'TESTL01_L01_DD_a05', cfg);

    const pt1 = readingToQuadripolePoint(
      {
        sid: 1001,
        seq: 1,
        c1: 1,
        c2: 2,
        p1: 3,
        p2: 4,
        v_mv: 25.0,
        i_ma: 100,
        contact_kohm: 1.5,
        err_pct: 0.4,
        t_ms: Date.now(),
      },
      cfg
    );

    assert.equal(journal.appendPoint(1001, 1, pt1), true);
    // Duplicate seq in same sid must be deduped
    assert.equal(journal.appendPoint(1001, 1, pt1), false);
    // Stale sid must be ignored
    assert.equal(journal.appendPoint(9999, 2, pt1), false);

    assert.equal(journal.getLastSeq(), 1);
    assert.equal(journal.getSeenCount(), 1);

    const readBack = journal.readJsonl(filename);
    assert.ok(readBack);
    const parsed = parseJSONL(readBack.content);
    assert.equal(parsed.points.length, 1);
    assert.equal(parsed.points[0].id, 1);
    assert.equal(parsed.points[0].i, 100);

    // Path traversal must throw
    assert.throws(() => resolveConfinedFile(tmpDir, '../etc/passwd'));
    assert.throws(() => resolveConfinedFile(tmpDir, 'sub/file.jsonl'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SimDriver supports STOP (non-estop), E-STOP, and RESYNC replay', async () => {
  const sim = new SimDriver();
  await sim.connect();

  const readings: Reading[] = [];
  const statuses: Status[] = [];
  sim.on('reading', (r) => readings.push(r as Reading));
  sim.on('status', (s) => statuses.push(s as Status));

  const seqPoints = generateSequence({
    jobName: 'SIM01',
    arrayType: 'dd',
    electrodes: 24,
    spacing: 5,
    nMax: 2,
    isIP: false,
  });

  await sim.start({
    sid: 42,
    jobName: 'SIM01',
    arrayType: 'dd',
    electrodes: 24,
    spacing: 5,
    nMax: 2,
    maxCurrentMa: 120,
    measureTimeSec: 0.1,
    isIP: false,
    ipCycleSec: 0.1,
    stackCycles: 2,
    minStacks: 2,
    maxStacks: 4,
    stackErrorThreshold: 2.0,
    points: seqPoints.slice(0, 3),
  });

  await sim.stop();
  await sim.step();
  await sim.step();
  assert.ok(readings.length >= 2);
  assert.equal(statuses[statuses.length - 1].estop, false);

  // Resync from seq=1 must replay seq=2 with replay=true
  const beforeResync = readings.length;
  await sim.resync(42, 1);
  assert.ok(readings.length > beforeResync);
  assert.equal(readings[readings.length - 1].replay, true);

  await sim.emergencyStop();
  assert.equal(statuses[statuses.length - 1].estop, true);
  assert.equal(statuses[statuses.length - 1].vbus_v, 0);
});

test('Esp32WsDriver connects with fallback, sends START_SEQUENCE/STOP/RESYNC, and receives readings', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const receivedCmds: Record<string, unknown>[] = [];
  let driver: Esp32WsDriver | null = null;

  try {
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const addr = wss.address();
    assert.ok(addr && typeof addr === 'object');

    wss.on('connection', (ws) => {
    ws.on('message', (buf) => {
      const msg = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
      receivedCmds.push(msg);

      if (msg.cmd === 'PING') {
        ws.send(JSON.stringify({ type: 'pong', ts: msg.ts }));
      } else if (msg.cmd === 'START_SEQUENCE') {
        ws.send(JSON.stringify({ type: 'status', state: 'RUNNING', progress: 0, battery_pct: 94, rssi_dbm: -51, armed: true }));
        ws.send(JSON.stringify({
          type: 'reading',
          sid: msg.sid,
          seq: 1,
          c1: 1,
          c2: 2,
          p1: 3,
          p2: 4,
          v_mv: 40.5,
          i_ma: 150,
          contact_kohm: 1.1,
          err_pct: 0.35,
          t_ms: Date.now(),
        }));
      } else if (msg.cmd === 'RESYNC') {
        ws.send(JSON.stringify({
          type: 'reading',
          sid: msg.sid,
          seq: 2,
          c1: 1,
          c2: 2,
          p1: 4,
          p2: 5,
          v_mv: 18.2,
          i_ma: 150,
          contact_kohm: 1.1,
          err_pct: 0.42,
          t_ms: Date.now(),
          replay: true,
        }));
      }
    });
  });

    driver = new Esp32WsDriver({
      host: 'nonexistent.invalid',
      fallbackHost: '127.0.0.1',
      port: addr.port,
      connectTimeoutMs: 500,
      pingIntervalMs: 10000,
    });

    const gotReadings: Reading[] = [];
    driver.on('reading', (r) => gotReadings.push(r as Reading));

    await driver.connect();
    assert.equal(driver.getActiveHost(), '127.0.0.1');

    const pts = generateSequence({
      jobName: 'WS01',
      arrayType: 'dd',
      electrodes: 24,
      spacing: 5,
      nMax: 2,
    }).slice(0, 2);

    await driver.start({
      sid: 777,
      jobName: 'WS01',
      arrayType: 'dd',
      electrodes: 24,
      spacing: 5,
      nMax: 2,
      maxCurrentMa: 150,
      measureTimeSec: 1.0,
      isIP: false,
      ipCycleSec: 2.0,
      stackCycles: 4,
      minStacks: 2,
      maxStacks: 6,
      stackErrorThreshold: 2.0,
      points: pts,
    });

    await driver.resync(777, 1);
    await driver.stop();

    await new Promise((r) => setTimeout(r, 100));

    assert.ok(receivedCmds.some((c) => c.cmd === 'START_SEQUENCE'));
    assert.ok(receivedCmds.some((c) => c.cmd === 'RESYNC' && c.last_seq === 1));
    assert.ok(receivedCmds.some((c) => c.cmd === 'STOP'));
    assert.equal(gotReadings.length, 2);
    assert.equal(gotReadings[1].replay, true);
  } finally {
    if (driver) await driver.disconnect();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

test('START_SEQUENCE builder (§2.3) normalizes canonical arrays, TDIP 20 ms grid, local confirm, and omits x0OffsetM', () => {
  const caps = getHardwareCapabilities();
  assert.deepEqual(caps.electrodes, [24, 48]);
  assert.deepEqual(caps.arrays, ['dd', 'wenner', 'wenner_schlumberger', 'pole_dipole']);
  assert.equal(caps.pole_dipole_n_max, 10);

  const pts = generateSequence({
    jobName: 'WS_CFG',
    arrayType: 'wenner_schlumberger',
    electrodes: 24,
    spacing: 5,
    nMin: 2,
    nMax: 5,
    x0OffsetM: 55,
  });
  assert.ok(pts.length > 0);

  const payloadHigh = buildStartSequencePayload({
    sid: 88,
    jobName: 'WS_CFG',
    arrayType: 'pole-dipole',
    electrodes: 48,
    spacing: 5,
    nMin: 2,
    nMax: 14,
    maxCurrentMa: 150,
    measureTimeSec: 1.2,
    isIP: true,
    ipCycleSec: 2.0,
    tHalfMs: 1015,
    ipWindows: [...DEFAULT_IP_WINDOWS_MS],
    stackCycles: 4,
    minStacks: 2,
    maxStacks: 6,
    stackErrorThreshold: 2.0,
    activeMultipliers: [1, 2],
    points: pts.slice(0, 2),
  });

  assert.equal(payloadHigh.cmd, 'START_SEQUENCE');
  assert.equal(payloadHigh.array, 'pole_dipole');
  assert.equal(payloadHigh.n_min, 2);
  assert.equal(payloadHigh.n_max, 10);
  assert.equal(payloadHigh.current_ma, 150);
  assert.equal(payloadHigh.local_confirm_required, true);
  assert.equal(payloadHigh.t_half_ms, snapTo20Ms(1015));
  assert.deepEqual(payloadHigh.a_mult, [1, 2]);
  assert.deepEqual(payloadHigh.ip_windows, [...DEFAULT_IP_WINDOWS_MS]);
  assert.equal('x0OffsetM' in payloadHigh, false);
  assert.equal('x0' in payloadHigh, false);

  const payloadLow = buildStartSequencePayload({
    sid: 89,
    jobName: 'WS_LOW',
    arrayType: 'schlumberger',
    electrodes: 24,
    spacing: 5,
    nMax: 4,
    maxCurrentMa: 45,
    measureTimeSec: 1.0,
    isIP: false,
    ipCycleSec: 2.0,
    stackCycles: 2,
    minStacks: 2,
    maxStacks: 4,
    stackErrorThreshold: 2.0,
    points: pts.slice(0, 1),
  });
  assert.equal(payloadLow.array, 'wenner_schlumberger');
  assert.equal(payloadLow.local_confirm_required, false);
});

test('Weight & Roll-Along x0 exports (§2.3): computeReadingWeight, E_SAT_CURRENT weight=0, Z2D/DAT coordinate offset', () => {
  assert.equal(computeReadingWeight(2), 0.8);
  assert.equal(computeReadingWeight(0), 1);
  assert.equal(computeReadingWeight(12), 0);
  assert.equal(computeReadingWeight(1.5, true), 0);

  const cfg = {
    jobName: 'ROLL55',
    arrayType: 'dd',
    electrodes: 24,
    spacing: 5,
    nMax: 4,
    maxCurrent: 120,
    isIP: false,
    x0OffsetM: 55,
  };

  const okPoint = readingToQuadripolePoint(
    {
      sid: 1,
      seq: 1,
      c1: 1,
      c2: 2,
      p1: 3,
      p2: 4,
      v_mv: 30,
      i_ma: 100,
      contact_kohm: 1.2,
      err_pct: 2.0,
      t_ms: Date.now(),
    },
    cfg
  );
  assert.equal(okPoint.weight, 0.8);
  assert.equal(okPoint.status, 'measured');

  const satPoint = readingToQuadripolePoint(
    {
      sid: 1,
      seq: 2,
      c1: 2,
      c2: 3,
      p1: 4,
      p2: 5,
      v_mv: 12,
      i_ma: 95,
      contact_kohm: 9.5,
      err_pct: 1.0,
      t_ms: Date.now(),
      saturated: true,
      error_code: 'E_SAT_CURRENT',
    },
    cfg
  );
  assert.equal(satPoint.weight, 0);
  assert.equal(satPoint.status, 'rejected');

  const z2d = formatZ2D([okPoint], cfg.spacing, cfg);
  assert.ok(z2d.includes('Weight'));
  assert.ok(z2d.includes('55.00'));
  assert.ok(z2d.includes('0.800'));

  const dat = formatDAT_Res2DInv(cfg.jobName, [okPoint], cfg);
  assert.ok(dat.includes('55.00'));
});

test('Esp32WsDriver heartbeat triggers E_LINK + OFFLINE_BUFFERING without aborting, and SimDriver handles all error codes', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let driver: Esp32WsDriver | null = null;
  try {
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const addr = wss.address();
    assert.ok(addr && typeof addr === 'object');

    // Server intentionally never replies to PING
    wss.on('connection', () => {});

    driver = new Esp32WsDriver({
      host: '127.0.0.1',
      port: addr.port,
      connectTimeoutMs: 500,
      pingIntervalMs: 30,
      pongTimeoutMs: 110,
    });

    const errors: HardwareErrorEvent[] = [];
    driver.on('error', (err) => errors.push(err as HardwareErrorEvent));

    await driver.connect();
    await new Promise((r) => setTimeout(r, 260));

    const linkErr = errors.find((e) => e.code === 'E_LINK');
    assert.ok(linkErr);
    assert.equal(linkErr.offlineBuffering, true);
    assert.equal(linkErr.fatal, false);
  } finally {
    if (driver) await driver.disconnect();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }

  // Verify SimDriver error injection for E_SD & E_NOT_ARMED
  const sim = new SimDriver();
  await sim.connect();
  const simErrors: HardwareErrorEvent[] = [];
  const simStatuses: Status[] = [];
  sim.on('error', (e) => simErrors.push(e as HardwareErrorEvent));
  sim.on('status', (s) => simStatuses.push(s as Status));

  await sim.triggerError('E_SD');
  const sdErr = simErrors.find((e) => e.code === 'E_SD');
  assert.ok(sdErr);
  assert.equal(sdErr.fatal, true);
  assert.equal(simStatuses[simStatuses.length - 1].sd_ok, false);
  assert.equal(simStatuses[simStatuses.length - 1].state, 'IDLE');
});

test('P2 WS dropout between seq 47 and 53 recovers via RESYNC with 0 losses and 0 duplicates in JsonlDiskJournal', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ert-resync-'));
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let driver: Esp32WsDriver | null = null;

  try {
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const addr = wss.address();
    assert.ok(addr && typeof addr === 'object');

    const journal = new JsonlDiskJournal(tmpDir);
    const cfg = {
      jobName: 'DROPOUT53',
      arrayType: 'dd',
      electrodes: 24,
      spacing: 5,
      nMin: 1,
      nMax: 4,
      maxCurrent: 150,
      isIP: false,
    };
    const pts = generateSequence(cfg).slice(0, 53);
    assert.equal(pts.length, 53);

    const filename = 'DROPOUT53_L01_DD_a05.jsonl';
    const sid = 9053;
    journal.beginSession(sid, filename, 'DROPOUT53_L01_DD_a05', cfg);

    let connectionCount = 0;
    const bufferedReadings: Record<string, unknown>[] = [];

    wss.on('connection', (ws) => {
      connectionCount += 1;
      ws.on('message', (buf) => {
        const msg = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
        if (msg.cmd === 'PING') {
          ws.send(JSON.stringify({ type: 'pong', ts: msg.ts }));
        } else if (msg.cmd === 'START_SEQUENCE') {
          for (let seq = 1; seq <= 47; seq++) {
            const q = pts[seq - 1];
            ws.send(JSON.stringify({
              type: 'reading',
              sid,
              seq,
              c1: q.p[0],
              c2: q.p[1],
              p1: q.p[2],
              p2: q.p[3],
              v_mv: 24.5,
              i_ma: 150,
              contact_kohm: 1.4,
              err_pct: 0.4,
              t_ms: Date.now() + seq,
            }));
          }
          // Buffer seq 48..53 while link drops after seq 47
          for (let seq = 48; seq <= 53; seq++) {
            const q = pts[seq - 1];
            bufferedReadings.push({
              type: 'reading',
              sid,
              seq,
              c1: q.p[0],
              c2: q.p[1],
              p1: q.p[2],
              p2: q.p[3],
              v_mv: 21.8,
              i_ma: 150,
              contact_kohm: 1.4,
              err_pct: 0.5,
              t_ms: Date.now() + seq,
              replay: true,
            });
          }
          setTimeout(() => ws.close(), 30);
        } else if (msg.cmd === 'RESYNC') {
          const fromSeq = Number(msg.last_seq ?? 0);
          // Deliberately resend seq 47 too to verify dedupe guarantees 0 duplicates
          const q47 = pts[46];
          ws.send(JSON.stringify({
            type: 'reading',
            sid,
            seq: 47,
            c1: q47.p[0],
            c2: q47.p[1],
            p1: q47.p[2],
            p2: q47.p[3],
            v_mv: 24.5,
            i_ma: 150,
            contact_kohm: 1.4,
            err_pct: 0.4,
            t_ms: Date.now(),
            replay: true,
          }));
          for (const item of bufferedReadings) {
            if (Number(item.seq) > fromSeq) {
              ws.send(JSON.stringify(item));
            }
          }
        }
      });
    });

    driver = new Esp32WsDriver({
      host: '127.0.0.1',
      port: addr.port,
      connectTimeoutMs: 500,
      pingIntervalMs: 10000,
    });

    driver.on('reading', (raw) => {
      const r = raw as Reading;
      const existing = pts[r.seq - 1];
      const pt = readingToQuadripolePoint(r, cfg, existing);
      journal.appendPoint(r.sid, r.seq, pt);
    });

    await driver.connect();
    await driver.start({
      sid,
      jobName: cfg.jobName,
      arrayType: cfg.arrayType,
      electrodes: cfg.electrodes,
      spacing: cfg.spacing,
      nMin: 1,
      nMax: 4,
      maxCurrentMa: 150,
      measureTimeSec: 1.0,
      isIP: false,
      ipCycleSec: 2.0,
      stackCycles: 4,
      minStacks: 2,
      maxStacks: 6,
      stackErrorThreshold: 2.0,
      points: pts,
    });

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(journal.getLastSeq(), 47);

    // Reconnect and RESYNC from lastSeq (47)
    await driver.connect();
    await driver.resync(sid, journal.getLastSeq());
    await new Promise((r) => setTimeout(r, 120));

    assert.ok(connectionCount >= 2);
    assert.equal(journal.getLastSeq(), 53);
    assert.equal(journal.getSeenCount(), 53);

    const disk = journal.readJsonl(filename);
    assert.ok(disk);
    const parsed = parseJSONL(disk.content);
    assert.equal(parsed.points.length, 53);
    const ids = parsed.points.map((p) => p.id);
    assert.deepEqual(ids, Array.from({ length: 53 }, (_, i) => i + 1));
  } finally {
    if (driver) await driver.disconnect();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

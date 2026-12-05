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
  isDriverEnvExplicit,
  resolveDriverKind,
  SimDriver,
  Esp32WsDriver,
  PiSpiDriver,
  buildStartSequencePayload,
  snapTo20Ms,
  getHardwareCapabilities,
  HardwareErrorEvent,
  DEFAULT_IP_WINDOWS_MS,
} from '../src/hw/index';
import {
  buildSessionCookieHeader,
  constantTimeEqualToken,
  deriveSessionCookieValue,
  hasValidSessionCookie,
  originMatchesHost,
  sha256Digest,
} from '../src/hw/auth';
import { isAllowedControllerHost, isPrivateOrLinkLocalIPv4 } from '../src/hw/esp32-ws-driver';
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
  assert.equal(HW.ADC_FSR_V * 1000 * 0.95, 4750);
  assert.deepEqual(HW.N_ELEC, [24, 48]);
  assert.equal(clampCurrentMa(350), 200);
  assert.equal(clampCurrentMa(0), 1);
  assert.equal(isSupportedElectrodeCount(24), true);
  assert.equal(isSupportedElectrodeCount(48), true);
  assert.equal(isSupportedElectrodeCount(56), false);
});

test('ERT_DRIVER validation detects unset fallback and rejects invalid driver typos', () => {
  assert.equal(isDriverEnvExplicit(''), false);
  assert.equal(isDriverEnvExplicit('esp32'), true);
  assert.equal(resolveDriverKind(''), 'sim');
  assert.equal(resolveDriverKind('esp32'), 'esp32');
  assert.equal(resolveDriverKind('sim'), 'sim');
  assert.equal(resolveDriverKind('rpi'), 'rpi');
  assert.throws(() => resolveDriverKind('esp32-typo'), /no es válido/i);
});

test('Auth timingSafeEqual verification, HttpOnly SameSite=Strict cookie builder, and origin checks', () => {
  const secret = '9a4f3b2c1d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a';
  const digest = sha256Digest(secret);
  assert.equal(constantTimeEqualToken(secret, digest), true);
  assert.equal(constantTimeEqualToken('wrong-token', digest), false);
  assert.equal(constantTimeEqualToken('', digest), false);

  const cookieVal = deriveSessionCookieValue(digest);
  assert.notEqual(cookieVal, secret);
  const cookieDigest = sha256Digest(cookieVal);
  assert.equal(hasValidSessionCookie(`ert_session=${cookieVal}; theme=sun`, cookieDigest), true);
  assert.equal(hasValidSessionCookie(`ert_session=tampered`, cookieDigest), false);

  const httpHeader = buildSessionCookieHeader(
    { secure: false, get: () => undefined },
    cookieVal
  );
  assert.ok(httpHeader.includes('HttpOnly'));
  assert.ok(httpHeader.includes('SameSite=Strict'));
  assert.ok(!httpHeader.includes('SameSite=None'));

  const iframeHeader = buildSessionCookieHeader(
    {
      secure: true,
      get: (h: string) => (h.toLowerCase() === 'sec-fetch-site' ? 'cross-site' : undefined),
    },
    cookieVal
  );
  assert.ok(iframeHeader.includes('HttpOnly'));
  assert.ok(iframeHeader.includes('SameSite=None'));
  assert.ok(iframeHeader.includes('Partitioned'));

  assert.equal(
    originMatchesHost({
      get: (h: string) => {
        if (h.toLowerCase() === 'origin') return 'http://127.0.0.1:3000';
        if (h.toLowerCase() === 'host') return '127.0.0.1:3000';
        return undefined;
      },
    }),
    true
  );
  assert.equal(
    originMatchesHost({
      get: (h: string) => {
        if (h.toLowerCase() === 'origin') return 'https://evil.example';
        if (h.toLowerCase() === 'host') return '127.0.0.1:3000';
        return undefined;
      },
    }),
    false
  );
});

test('SSRF host validation allows private/link-local/mDNS .local and blocks metadata & public hosts', () => {
  assert.equal(isPrivateOrLinkLocalIPv4('192.168.4.1'), true);
  assert.equal(isPrivateOrLinkLocalIPv4('10.0.0.5'), true);
  assert.equal(isPrivateOrLinkLocalIPv4('172.16.10.2'), true);
  assert.equal(isPrivateOrLinkLocalIPv4('169.254.1.10'), true);
  assert.equal(isPrivateOrLinkLocalIPv4('169.254.169.254'), false);
  assert.equal(isPrivateOrLinkLocalIPv4('8.8.8.8'), false);

  assert.equal(isAllowedControllerHost('192.168.4.1'), true);
  assert.equal(isAllowedControllerHost('ert-ctrl.local'), true);
  assert.equal(isAllowedControllerHost('169.254.169.254'), false);
  assert.equal(isAllowedControllerHost('evil.com'), false);
  assert.equal(isAllowedControllerHost('127.0.0.1:8080/evil'), false);
});

test('JsonlDiskJournal persists JSONL, deduplicates by sid+seq, repairs torn trailing line, and confines paths', () => {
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
    const filePath = journal.beginSession(1001, filename, 'TESTL01_L01_DD_a05', cfg, {
      driver: 'sim',
      fwVersion: '1.2-sim',
      mainsHz: 60,
    });

    const pt1 = readingToQuadripolePoint(
      {
        sid: 1001,
        seq: 1,
        c1: 1,
        c2: 2,
        p1: 3,
        p2: 4,
        v_mv: -25.0,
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

    // Simulate power loss mid-write by appending a torn trailing JSON fragment
    fs.appendFileSync(filePath, '{"recordType":"quadripole","sid":1001,"seq":2,"v_mv":12.', 'utf8');

    const readBack = journal.readJsonl(filename);
    assert.ok(readBack);
    assert.equal(readBack.parsed.points.length, 1);
    assert.equal(readBack.parsed.header?.mains_hz, 60);
    assert.equal(readBack.parsed.header?.drate, '0x72');

    const parsed = parseJSONL(readBack.content);
    assert.equal(parsed.points.length, 1);
    assert.equal(parsed.points[0].id, 1);
    assert.equal(parsed.points[0].i, 100);

    // Also confirm parseJSONL counts torn trailing lines cleanly
    const tornParse = parseJSONL(`${readBack.content}\n{"recordType":"quadripole","broken":`);
    assert.equal(tornParse.points.length, 1);
    assert.equal(tornParse.tornLinesDiscarded, 1);

    // Path traversal must throw
    assert.throws(() => resolveConfinedFile(tmpDir, '../etc/passwd'));
    assert.throws(() => resolveConfinedFile(tmpDir, 'sub/file.jsonl'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SimDriver supports physical safety interlocks, STOP (non-estop), E-STOP, and RESYNC replay', async () => {
  const sim = new SimDriver();
  await sim.connect();

  const readings: Reading[] = [];
  const statuses: Status[] = [];
  const errors: HardwareErrorEvent[] = [];
  sim.on('reading', (r) => readings.push(r as Reading));
  sim.on('status', (s) => statuses.push(s as Status));
  sim.on('error', (e) => errors.push(e as HardwareErrorEvent));

  sim.setPhysicalArmed(true);
  assert.equal(sim.getStatus().armed, true);

  sim.setLocalConfirmed(true);
  assert.equal(sim.getStatus().local_confirmed, true);

  // Trigger physical E-STOP while idle blocks armed state
  sim.setPhysicalEstop(true);
  assert.equal(sim.getStatus().estop, true);
  assert.equal(sim.getStatus().armed, false);
  sim.setPhysicalArmed(true);
  assert.equal(sim.getStatus().armed, false);
  assert.ok(errors.some((e) => e.code === 'E_ESTOP'));

  // Release E-STOP and arm physically
  sim.setPhysicalEstop(false);
  sim.setPhysicalArmed(true);
  sim.setLocalConfirmed(true);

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

  // Calibrate 100 Ohm E96 resistor
  const cal = await sim.calibrate(100);
  assert.equal(cal.resistorOhm, 100);
  assert.equal(cal.passed, true);

  await sim.emergencyStop();
  assert.equal(statuses[statuses.length - 1].estop, true);
  assert.equal(statuses[statuses.length - 1].vbus_v, 0);
});

test('PiSpiDriver is marked experimental and fails closed without hardware SPI', async () => {
  const pi = new PiSpiDriver({ busNumber: 9, deviceNumber: 9 });
  assert.equal(pi.experimental, true);
  assert.equal(pi.isSimulator, false);
  assert.equal(pi.capabilities.pause, false);
  assert.equal(pi.capabilities.applyHardwareSettings, false);

  await assert.rejects(() => pi.connect(), /experimental y fail-closed/i);
  await assert.rejects(() => pi.electrodeTest(), /experimental y fail-closed/i);
});

test('Esp32WsDriver advertises rev 1.1/1.2 capabilities and handles START_SEQUENCE/STOP/RESYNC', async () => {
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
            v_mv: -40.5,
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
            v_mv: -18.2,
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

    // Verify capability flags match spec rev 1.1 / rev 1.2 (#5)
    assert.deepEqual(driver.capabilities, {
      pause: false,
      step: false,
      ipTest: false,
      spTest: false,
      fixCritical: false,
      applyHardwareSettings: false,
      readback: false,
      remeasure: false,
      setGain: true,
      calibrate: true,
      setTime: true,
      emergencyStop: true,
      simPhysicalPanel: false,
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

test('START_SEQUENCE builder (§2.3 & rev 1.2) normalizes canonical arrays, mains_hz/drate, local confirm, and omits x0OffsetM', () => {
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
    mainsHz: 50,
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
  assert.equal(payloadHigh.mains_hz, 50);
  assert.equal(payloadHigh.drate, '0x63');
  assert.equal(payloadHigh.t_half_ms, snapTo20Ms(1015));
  assert.deepEqual(payloadHigh.a_mult, [1, 2]);
  assert.deepEqual(payloadHigh.ip_windows, [...DEFAULT_IP_WINDOWS_MS]);
  assert.equal('x0OffsetM' in payloadHigh, false);
  assert.equal('x0' in payloadHigh, false);

  const payload60Hz = buildStartSequencePayload({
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
    tHalfMs: 1000,
    mainsHz: 60,
    stackCycles: 2,
    minStacks: 2,
    maxStacks: 4,
    stackErrorThreshold: 2.0,
    points: pts.slice(0, 1),
  });
  assert.equal(payload60Hz.array, 'wenner_schlumberger');
  assert.equal(payload60Hz.local_confirm_required, false);
  assert.equal(payload60Hz.mains_hz, 60);
  assert.equal(payload60Hz.drate, '0x72');
});

test('Weight & Roll-Along x0 exports (§2.3 & M-04): computeReadingWeight, E_SAT_CURRENT/E_ADC_CLIP/K*R<0 weight=0, Z2D/DAT offset', () => {
  assert.equal(computeReadingWeight(2), 0.8);
  assert.equal(computeReadingWeight(0), 1);
  assert.equal(computeReadingWeight(12), 0);
  assert.equal(computeReadingWeight(1.5, true), 0);
  assert.equal(computeReadingWeight(0.8, { vMv: 4800 }), 0);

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

  // Para c1=1,c2=2,p1=3,p2=4 en DD, K es negativo => v_mv debe ser negativo para que K*R > 0
  const okPoint = readingToQuadripolePoint(
    {
      sid: 1,
      seq: 1,
      c1: 1,
      c2: 2,
      p1: 3,
      p2: 4,
      v_mv: -30,
      i_ma: 100,
      contact_kohm: 1.2,
      err_pct: 2.0,
      t_ms: Date.now(),
    },
    cfg
  );
  assert.equal(okPoint.weight, 0.8);
  assert.equal(okPoint.status, 'measured');

  // K*R < 0 (voltaje positivo con K negativo) fuerza weight = 0
  const negKrPoint = readingToQuadripolePoint(
    {
      sid: 1,
      seq: 2,
      c1: 1,
      c2: 2,
      p1: 3,
      p2: 4,
      v_mv: 30,
      i_ma: 100,
      contact_kohm: 1.2,
      err_pct: 0.5,
      t_ms: Date.now(),
    },
    cfg
  );
  assert.equal(negKrPoint.weight, 0);
  assert.equal(negKrPoint.status, 'rejected');

  // E_ADC_CLIP (> 4750 mV) fuerza weight = 0
  const clipPoint = readingToQuadripolePoint(
    {
      sid: 1,
      seq: 3,
      c1: 1,
      c2: 2,
      p1: 3,
      p2: 4,
      v_mv: -4820,
      i_ma: 100,
      contact_kohm: 1.2,
      err_pct: 0.5,
      t_ms: Date.now(),
    },
    cfg
  );
  assert.equal(clipPoint.weight, 0);
  assert.equal(clipPoint.status, 'rejected');

  const satPoint = readingToQuadripolePoint(
    {
      sid: 1,
      seq: 4,
      c1: 2,
      c2: 3,
      p1: 4,
      p2: 5,
      v_mv: -12,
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

  // Verify SimDriver error injection for E_SD, E_NOT_ARMED, E_LOCAL_CONFIRM, E_ESTOP
  const sim = new SimDriver();
  await sim.connect();
  const simErrors: HardwareErrorEvent[] = [];
  const simStatuses: Status[] = [];
  sim.on('error', (e) => simErrors.push(e as HardwareErrorEvent));
  sim.on('status', (s) => simStatuses.push(s as Status));

  sim.triggerError('E_NOT_ARMED');
  sim.triggerError('E_LOCAL_CONFIRM');
  sim.triggerError('E_ADC_CLIP');
  sim.triggerError('E_SD');

  assert.ok(simErrors.some((e) => e.code === 'E_NOT_ARMED'));
  assert.ok(simErrors.some((e) => e.code === 'E_LOCAL_CONFIRM'));
  assert.ok(simErrors.some((e) => e.code === 'E_ADC_CLIP'));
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
              v_mv: -24.5,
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
              v_mv: -21.8,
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
            v_mv: -24.5,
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

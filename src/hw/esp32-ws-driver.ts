import WebSocket from 'ws';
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
  buildStartSequencePayload,
} from './driver';

type DriverCallback = (x: unknown) => void;

const VALID_ERROR_CODES = new Set<HardwareErrorCode>([
  'E_NOT_ARMED',
  'E_ESTOP',
  'E_LOCAL_CONFIRM',
  'E_UNSUPPORTED',
  'E_SAT_CURRENT',
  'E_ADC_CLIP',
  'E_ADC_DRDY',
  'E_LINK',
  'E_SEQ_GONE',
  'E_SD',
]);

function parseErrorCode(raw: unknown): HardwareErrorCode | undefined {
  if (typeof raw !== 'string') return undefined;
  const upper = raw.trim().toUpperCase() as HardwareErrorCode;
  return VALID_ERROR_CODES.has(upper) ? upper : undefined;
}

export interface Esp32WsDriverOptions {
  host?: string;
  fallbackHost?: string;
  port?: number;
  connectTimeoutMs?: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
}

const HOST_PATTERN = /^[a-zA-Z0-9.-]{1,128}$/;

export function isPrivateOrLinkLocalIPv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (octets.some((o) => o < 0 || o > 255)) return false;
  const [a, b, c, d] = octets;

  // Block cloud metadata IP explicitly
  if (a === 169 && b === 254 && c === 169 && d === 254) return false;
  // 10.0.0.0/8
  if (a === 10) return true;
  // 172.16.0.0/12
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16
  if (a === 192 && b === 168) return true;
  // 169.254.0.0/16 (link-local)
  if (a === 169 && b === 254) return true;
  // 127.0.0.1 loopback (local test/dev)
  if (a === 127 && b === 0 && c === 0 && d === 1) return true;

  return false;
}

export function isAllowedControllerHost(host: string): boolean {
  const clean = host.trim();
  if (!HOST_PATTERN.test(clean)) return false;
  if (/^[0-9.]+$/.test(clean)) {
    return isPrivateOrLinkLocalIPv4(clean);
  }
  // mDNS .local hostnames only
  return /^[a-zA-Z0-9-]{1,63}\.local$/i.test(clean);
}

function validateHost(host: string | undefined, defaultHost: string, allowTestInvalid = false): string {
  const candidate = (host || defaultHost).trim();
  if (!HOST_PATTERN.test(candidate)) {
    throw new Error(`Host ESP32 inválido: ${candidate}`);
  }
  if (allowTestInvalid && candidate.endsWith('.invalid')) {
    return candidate;
  }
  if (!isAllowedControllerHost(candidate)) {
    throw new Error(`Host ESP32 rechazado (solo IP privada, link-local o mDNS .local): ${candidate}`);
  }
  return candidate;
}

function validatePort(port: number | undefined, defaultPort = 81): number {
  const p = Number(port ?? defaultPort);
  if (!Number.isInteger(p) || p < 1 || p > 65535) {
    throw new Error(`Puerto WS ESP32 inválido: ${port}`);
  }
  return p;
}

export class Esp32WsDriver implements DeviceDriver {
  readonly driverName = 'Esp32WsDriver';
  readonly isSimulator = false;
  readonly experimental = false;
  readonly capabilities: DriverCapabilities = {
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
  };

  private primaryHost: string;
  private readonly fallbackHost: string;
  private readonly port: number;
  private readonly connectTimeoutMs: number;
  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;

  private ws: WebSocket | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private shouldStayConnected = false;
  private lastPongAt = 0;
  private missedPongs = 0;
  private awaitingPong = false;
  private connectInFlight: Promise<void> | null = null;
  private pendingCalibrationResolve: ((res: CalibrationResult) => void) | null = null;

  private activeSid = 0;
  private lastSeq = 0;
  private activeHost: string;

  private listeners: Record<DriverEvent, Set<DriverCallback>> = {
    reading: new Set(),
    status: new Set(),
    done: new Set(),
    error: new Set(),
  };

  private statusState: Status = {
    state: 'IDLE',
    progress: 0,
    battery_pct: 100,
    rssi_dbm: -65,
    armed: false,
    estop: false,
    sd_ok: true,
    sd_free_mb: 0,
    fw_version: '1.1',
    connected: false,
    driver: 'Esp32WsDriver',
  };

  constructor(options: Esp32WsDriverOptions = {}) {
    const isTestOverride = typeof options.port === 'number';
    this.primaryHost = validateHost(options.host ?? process.env.ERT_ESP32_HOST, 'ert-controller.local', isTestOverride);
    this.fallbackHost = validateHost(options.fallbackHost ?? process.env.ERT_ESP32_FALLBACK_HOST, '192.168.4.1', isTestOverride);
    this.port = validatePort(options.port ?? (process.env.ERT_ESP32_PORT ? Number(process.env.ERT_ESP32_PORT) : 81));
    this.connectTimeoutMs = options.connectTimeoutMs ?? 2500;
    this.pingIntervalMs = options.pingIntervalMs ?? 5000;
    this.pongTimeoutMs = options.pongTimeoutMs ?? 15000;
    this.activeHost = this.primaryHost;
  }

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

  getActiveHost(): string {
    return this.activeHost;
  }

  setPrimaryHost(host: string): void {
    const validated = validateHost(host, this.fallbackHost, false);
    this.primaryHost = validated;
    this.activeHost = validated;
  }

  async connect(): Promise<void> {
    if (this.connectInFlight) {
      return this.connectInFlight;
    }

    this.connectInFlight = (async () => {
      this.shouldStayConnected = true;
      this.clearReconnectTimer();

      const candidates =
        this.primaryHost === this.fallbackHost
          ? [this.primaryHost]
          : [this.primaryHost, this.fallbackHost];

      let lastError: Error | null = null;
      for (const host of candidates) {
        try {
          await this.openSocket(host);
          this.activeHost = host;
          this.reconnectAttempts = 0;
          const wasOfflineBuffering = this.statusState.state === 'OFFLINE_BUFFERING';
          this.statusState = {
            ...this.statusState,
            state: wasOfflineBuffering ? 'RUNNING' : this.statusState.state,
            connected: true,
            host: `${host}:${this.port}`,
            driver: 'Esp32WsDriver',
          };
          this.emit('status', { ...this.statusState });

          // Synchronize controller UTC clock on connect (ESP32 lacks RTC in SoftAP mode)
          await this.setTime(Date.now()).catch(() => {});

          if (this.activeSid > 0 && (this.statusState.state === 'RUNNING' || wasOfflineBuffering)) {
            await this.resync(this.activeSid, this.lastSeq);
          }
          return;
        } catch (err) {
          lastError = err instanceof Error ? err : new Error(String(err));
        }
      }

      const message = `No se pudo conectar al ESP32 WS :${this.port} (${candidates.join(' -> ')}): ${lastError?.message || 'timeout'}`;
      this.emit('error', { message });
      throw new Error(message);
    })();

    try {
      await this.connectInFlight;
    } finally {
      this.connectInFlight = null;
    }
  }

  async disconnect(): Promise<void> {
    this.shouldStayConnected = false;
    this.clearReconnectTimer();
    this.clearPingTimer();
    if (this.ws) {
      try {
        this.ws.close(1000, 'operator_disconnect');
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
    this.statusState = {
      ...this.statusState,
      connected: false,
      armed: false,
    };
    this.emit('status', { ...this.statusState });
  }

  private openSocket(host: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const url = `ws://${host}:${this.port}`;
      const socket = new WebSocket(url, { handshakeTimeout: this.connectTimeoutMs });
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            socket.terminate();
          } catch {
            // ignore
          }
          reject(new Error(`Timeout conectando a ${url}`));
        }
      }, this.connectTimeoutMs);

      socket.once('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.attachSocket(socket);
        resolve();
      });

      socket.once('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  private attachSocket(socket: WebSocket): void {
    if (this.ws && this.ws !== socket) {
      try {
        this.ws.terminate();
      } catch {
        // ignore
      }
    }

    this.ws = socket;
    this.lastPongAt = Date.now();
    this.missedPongs = 0;
    this.awaitingPong = false;
    this.startHeartbeat();

    socket.on('message', (rawData) => {
      this.handleMessage(rawData.toString('utf8'));
    });

    socket.on('error', (err) => {
      this.emit('error', { message: `ESP32 WS error: ${err.message}` });
    });

    socket.on('close', () => {
      this.clearPingTimer();
      if (this.ws === socket) {
        this.ws = null;
      }
      this.statusState = {
        ...this.statusState,
        connected: false,
      };
      this.emit('status', { ...this.statusState });

      if (this.shouldStayConnected) {
        this.scheduleReconnect();
      }
    });
  }

  private startHeartbeat(): void {
    this.clearPingTimer();
    this.pingTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

      if (this.awaitingPong) {
        this.missedPongs += 1;
      }

      if (this.missedPongs >= 3 || Date.now() - this.lastPongAt >= this.pongTimeoutMs) {
        const errEvt: HardwareErrorEvent = {
          code: 'E_LINK',
          message: 'E_LINK: 3 pongs perdidos (15 s) — modo OFFLINE_BUFFERING activo, sin abortar secuencia.',
          action: 'Reconexión automática y RESYNC al recuperar enlace.',
          fatal: false,
          offlineBuffering: true,
        };
        this.statusState = {
          ...this.statusState,
          state: 'OFFLINE_BUFFERING',
          connected: false,
        };
        this.emit('status', { ...this.statusState });
        this.emit('error', errEvt);
        try {
          this.ws.terminate();
        } catch {
          // ignore
        }
        return;
      }

      try {
        this.awaitingPong = true;
        this.ws.send(JSON.stringify({ cmd: 'PING', ts: Date.now() }));
      } catch {
        // close event will handle reconnect
      }
    }, this.pingIntervalMs);
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    const delayMs = Math.min(8000, 1000 * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts += 1;

    this.reconnectTimer = setTimeout(() => {
      if (!this.shouldStayConnected) return;
      this.connect().catch(() => {
        if (this.shouldStayConnected) {
          this.scheduleReconnect();
        }
      });
    }, delayMs);
  }

  private clearPingTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('ESP32 WS no conectado.');
    }
    this.ws.send(JSON.stringify(payload));
  }

  private buildProtocolError(msg: Record<string, unknown>): HardwareErrorEvent {
    const code = parseErrorCode(msg.code ?? msg.error_code);
    const seq = typeof msg.seq === 'number' ? msg.seq : undefined;
    const rawMsg = String(msg.message || msg.error || '').trim();

    switch (code) {
      case 'E_NOT_ARMED':
        this.statusState = { ...this.statusState, armed: false, state: 'IDLE' };
        this.emit('status', { ...this.statusState });
        return {
          code,
          message: rawMsg || 'E_NOT_ARMED: START recibido con equipo desarmado físicamente.',
          action: 'Active el interruptor físico ENABLE TX en el equipo antes de iniciar.',
          fatal: false,
          seq,
        };
      case 'E_ESTOP':
        this.statusState = { ...this.statusState, armed: false, estop: true, state: 'IDLE', vbus_v: 0 };
        this.emit('status', { ...this.statusState });
        return {
          code,
          message: rawMsg || 'E_ESTOP: pulsador físico de emergencia activo (gate-drivers en shutdown).',
          action: 'Libere el pulsador físico E-STOP antes de rearmar.',
          fatal: true,
          seq,
        };
      case 'E_LOCAL_CONFIRM':
        this.statusState = { ...this.statusState, local_confirmed: false, state: 'IDLE' };
        this.emit('status', { ...this.statusState });
        return {
          code,
          message: rawMsg || 'E_LOCAL_CONFIRM: I > 50 mA requiere confirmación física local en el panel del equipo (M-05).',
          action: 'Confirme físicamente en el panel local del equipo o reduzca I_set ≤ 50 mA.',
          fatal: false,
          seq,
        };
      case 'E_UNSUPPORTED':
        return {
          code,
          message: rawMsg || 'E_UNSUPPORTED: comando no soportado por el controlador físico.',
          action: 'Operación omitida en hardware real.',
          fatal: false,
          seq,
        };
      case 'E_SAT_CURRENT':
        return {
          code,
          message: rawMsg || 'E_SAT_CURRENT: saturación de corriente tras 3 reintentos de tap; fila con Weight = 0.',
          action: 'Fila marcada con Weight = 0; revise resistencia de contacto.',
          fatal: false,
          seq,
        };
      case 'E_ADC_CLIP':
        return {
          code,
          message: rawMsg || 'E_ADC_CLIP: tensión de entrada > 4.75 V (95 % de ±5 V FSR); fila con Weight = 0.',
          action: 'Reduzca I máx o la ganancia del receptor.',
          fatal: false,
          seq,
        };
      case 'E_ADC_DRDY':
        this.statusState = { ...this.statusState, armed: false, state: 'IDLE', vbus_v: 0 };
        this.emit('status', { ...this.statusState });
        return {
          code,
          message: 'E_ADC_DRDY: timeout de conversión en controlador tras 1 reintento; secuencia abortada.',
          action: 'Verifique alimentación del módulo de adquisición y reinicie.',
          fatal: true,
          seq,
        };
      case 'E_LINK':
        this.statusState = { ...this.statusState, state: 'OFFLINE_BUFFERING' };
        this.emit('status', { ...this.statusState });
        return {
          code,
          message: rawMsg || 'E_LINK: pérdida de enlace; equipo en OFFLINE_BUFFERING sin abortar.',
          action: 'Esperando reconexión y RESYNC automático.',
          fatal: false,
          offlineBuffering: true,
          seq,
        };
      case 'E_SEQ_GONE':
        return {
          code,
          message: rawMsg || 'E_SEQ_GONE: secuencia no disponible en búfer; datos irrecuperables.',
          action: 'Inicie un nuevo tendido o continúe desde el último punto guardado en disco.',
          fatal: false,
          seq,
        };
      case 'E_SD':
        this.statusState = { ...this.statusState, sd_ok: false, armed: false, state: 'IDLE', vbus_v: 0 };
        this.emit('status', { ...this.statusState });
        return {
          code,
          message: rawMsg || 'E_SD: falla de microSD en controlador; secuencia detenida.',
          action: 'Secuencia detenida. Verifique la tarjeta microSD antes de reanudar.',
          fatal: true,
          seq,
        };
      default:
        return {
          message: rawMsg || 'Error de controlador ESP32',
          seq,
        };
    }
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      this.emit('error', { message: 'Trama JSON inválida recibida desde ESP32 WS' });
      return;
    }

    const msgType = String(msg.type || msg.event || '').toLowerCase();

    if (msgType === 'pong') {
      this.lastPongAt = Date.now();
      this.missedPongs = 0;
      this.awaitingPong = false;
      return;
    }

    if (msgType === 'calibration') {
      const resistorOhm = Number(msg.resistor_ohm ?? 100);
      const measuredOhm = Number(msg.measured_ohm ?? resistorOhm);
      const errorPct = Number(msg.error_pct ?? (Math.abs(measuredOhm - resistorOhm) / resistorOhm) * 100);
      const result: CalibrationResult = {
        resistorOhm,
        measuredOhm: Number(measuredOhm.toFixed(3)),
        errorPct: Number(errorPct.toFixed(3)),
        passed: Boolean(msg.passed ?? errorPct <= 1.0),
        timestamp: new Date().toISOString(),
      };
      this.statusState = { ...this.statusState, last_calibration: result };
      this.emit('status', { ...this.statusState });
      if (this.pendingCalibrationResolve) {
        const resFn = this.pendingCalibrationResolve;
        this.pendingCalibrationResolve = null;
        resFn(result);
      }
      return;
    }

    if (msgType === 'done' || msgType === 'survey_done') {
      this.statusState = {
        ...this.statusState,
        state: 'COMPLETED',
        progress: 100,
        armed: false,
        vbus_v: 0,
      };
      this.emit('status', { ...this.statusState });
      this.emit('done', msg);
      if (this.activeSid > 0) {
        this.ackDone(this.activeSid).catch(() => {});
      }
      return;
    }

    if (msgType === 'error') {
      this.emit('error', this.buildProtocolError(msg));
      return;
    }

    if (msgType === 'electrode_test' && Array.isArray(msg.values)) {
      this.statusState = {
        ...this.statusState,
        contact_kohm_list: msg.values.map((v) => Number(v)),
      };
      this.emit('status', { ...this.statusState });
      return;
    }

    if (msgType === 'reading' || (typeof msg.seq === 'number' && typeof msg.v_mv === 'number')) {
      const errCode = parseErrorCode(msg.error_code);
      const reading: Reading = {
        sid: Number(msg.sid ?? this.activeSid),
        seq: Number(msg.seq),
        c1: Number(msg.c1),
        c2: Number(msg.c2),
        p1: Number(msg.p1),
        p2: Number(msg.p2),
        v_mv: Number(msg.v_mv),
        i_ma: Math.min(HW.I_MAX_MA, Number(msg.i_ma)),
        contact_kohm: Number(msg.contact_kohm ?? 0),
        err_pct: Number(msg.err_pct ?? 0),
        t_ms: Number(msg.t_ms ?? Date.now()),
        utc_ms: typeof msg.utc_ms === 'number' ? msg.utc_ms : Date.now(),
        replay: Boolean(msg.replay),
        saturated: Boolean(msg.saturated) || errCode === 'E_SAT_CURRENT',
        error_code: errCode,
        ip_mv_v: typeof msg.ip_mv_v === 'number' ? msg.ip_mv_v : undefined,
        ip_decay: Array.isArray(msg.ip_decay) ? msg.ip_decay.map(Number) : undefined,
        sp_mv: typeof msg.sp_mv === 'number' ? msg.sp_mv : undefined,
        cycles: typeof msg.cycles === 'number' ? msg.cycles : undefined,
      };

      if (reading.sid === this.activeSid && reading.seq > this.lastSeq) {
        this.lastSeq = reading.seq;
      }
      this.emit('reading', reading);
      return;
    }

    if (msgType === 'status' || typeof msg.state === 'string') {
      this.statusState = {
        ...this.statusState,
        state: String(msg.state ?? this.statusState.state),
        progress: typeof msg.progress === 'number' ? msg.progress : this.statusState.progress,
        battery_pct: typeof msg.battery_pct === 'number' ? msg.battery_pct : this.statusState.battery_pct,
        rssi_dbm: typeof msg.rssi_dbm === 'number' ? msg.rssi_dbm : this.statusState.rssi_dbm,
        vbat_mv: typeof msg.vbat_mv === 'number' ? msg.vbat_mv : this.statusState.vbat_mv,
        vbus_v: typeof msg.vbus_v === 'number' ? msg.vbus_v : this.statusState.vbus_v,
        tap: typeof msg.tap === 'number' ? msg.tap : this.statusState.tap,
        armed: typeof msg.armed === 'boolean' ? msg.armed : this.statusState.armed,
        estop: typeof msg.estop === 'boolean' ? msg.estop : this.statusState.estop,
        local_confirmed:
          typeof msg.local_confirmed === 'boolean' ? msg.local_confirmed : this.statusState.local_confirmed,
        sd_ok: typeof msg.sd_ok === 'boolean' ? msg.sd_ok : this.statusState.sd_ok,
        sd_free_mb: typeof msg.sd_free_mb === 'number' ? msg.sd_free_mb : this.statusState.sd_free_mb,
        temp_c: typeof msg.temp_c === 'number' ? msg.temp_c : this.statusState.temp_c,
        sp_mv: typeof msg.sp_mv === 'number' ? msg.sp_mv : this.statusState.sp_mv,
        fw_version: typeof msg.fw_version === 'string' ? msg.fw_version : this.statusState.fw_version,
        contact_kohm_list: Array.isArray(msg.contact_kohm_list)
          ? msg.contact_kohm_list.map(Number)
          : this.statusState.contact_kohm_list,
        connected: true,
        host: `${this.activeHost}:${this.port}`,
        driver: 'Esp32WsDriver',
      };
      this.emit('status', { ...this.statusState });
    }
  }

  async start(cfg: StartSequence): Promise<void> {
    this.activeSid = cfg.sid;
    this.lastSeq = cfg.fromSeq ?? 0;
    this.sendJson(buildStartSequencePayload(cfg));
  }

  async stop(): Promise<void> {
    // {"cmd":"STOP"}: NO es E-stop de seguridad
    this.sendJson({ cmd: 'STOP' });
  }

  async emergencyStop(): Promise<void> {
    this.sendJson({ cmd: 'ESTOP' });
  }

  async electrodeTest(): Promise<void> {
    this.sendJson({ cmd: 'ELECTRODE_TEST' });
  }

  async resync(sid: number, lastSeq: number): Promise<void> {
    this.sendJson({ cmd: 'RESYNC', sid, last_seq: lastSeq });
  }

  async setGain(gain: number): Promise<void> {
    const allowed = [1, 2, 4, 8, 16, 32, 64];
    const safeGain = allowed.includes(gain) ? gain : 1;
    this.sendJson({ cmd: 'SET_GAIN', gain: safeGain });
  }

  async setTime(utcMs = Date.now()): Promise<void> {
    this.sendJson({ cmd: 'SET_TIME', utc_ms: Math.round(utcMs) });
  }

  async ackDone(sid: number): Promise<void> {
    this.sendJson({ cmd: 'ACK_DONE', sid });
  }

  async calibrate(resistorOhm = 100): Promise<CalibrationResult> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingCalibrationResolve) {
          this.pendingCalibrationResolve = null;
          reject(new Error('Timeout esperando respuesta CALIBRATE desde ESP32.'));
        }
      }, 4000);

      this.pendingCalibrationResolve = (result) => {
        clearTimeout(timer);
        resolve(result);
      };

      try {
        this.sendJson({ cmd: 'CALIBRATE', resistor_ohm: resistorOhm });
      } catch (err) {
        clearTimeout(timer);
        this.pendingCalibrationResolve = null;
        reject(err);
      }
    });
  }
}

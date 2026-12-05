import fs from 'fs';
import {
  DeviceDriver,
  DriverCapabilities,
  DriverEvent,
  HW,
  StartSequence,
  Status,
} from './driver';

type DriverCallback = (x: unknown) => void;

export interface PiSpiDriverOptions {
  busNumber?: number;
  deviceNumber?: number;
}

/**
 * PiSpiDriver (EXPERIMENTAL · FAIL-CLOSED):
 * Reservado para Raspberry Pi con bus SPI aislado hacia 2×ADS1256
 * (Canal 1 = Vmn diferencial, Canal 2 = corriente shunt Iab).
 * Deshabilitado en producción hasta implementar lectura DMA/DRDY real.
 */
export class PiSpiDriver implements DeviceDriver {
  readonly driverName = 'PiSpiDriver';
  readonly isSimulator = false;
  readonly experimental = true;
  readonly capabilities: DriverCapabilities = {
    pause: false,
    step: false,
    ipTest: false,
    spTest: false,
    fixCritical: false,
    applyHardwareSettings: false,
    readback: false,
    remeasure: false,
    setGain: false,
    calibrate: false,
    setTime: false,
    emergencyStop: true,
    simPhysicalPanel: false,
  };

  private readonly busNumber: number;
  private readonly deviceNumber: number;
  private readonly devicePath: string;

  private listeners: Record<DriverEvent, Set<DriverCallback>> = {
    reading: new Set(),
    status: new Set(),
    done: new Set(),
    error: new Set(),
  };

  private statusState: Status = {
    state: 'IDLE',
    progress: 0,
    battery_pct: 0,
    rssi_dbm: 0,
    vbus_v: 0,
    armed: false,
    estop: true,
    sd_ok: false,
    connected: false,
    driver: 'PiSpiDriver (experimental)',
  };

  constructor(options: PiSpiDriverOptions = {}) {
    this.busNumber = Number(options.busNumber ?? process.env.ERT_SPI_BUS ?? 0);
    this.deviceNumber = Number(options.deviceNumber ?? process.env.ERT_SPI_DEV ?? 0);
    this.devicePath = `/dev/spidev${this.busNumber}.${this.deviceNumber}`;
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

  private failClosed(action: string): never {
    const spiPresent = fs.existsSync(this.devicePath);
    const msg =
      `PiSpiDriver es experimental y fail-closed (${action} bloqueado${spiPresent ? '' : `; ${this.devicePath} ausente`}). ` +
      `La adquisición SPI 2×ADS1256 no está implementada; use ERT_DRIVER=esp32 o ERT_DRIVER=sim.`;
    this.emit('error', { code: 'E_UNSUPPORTED', message: msg, fatal: false });
    throw new Error(msg);
  }

  async connect(): Promise<void> {
    this.failClosed('connect');
  }

  async disconnect(): Promise<void> {
    this.statusState = {
      ...this.statusState,
      connected: false,
      armed: false,
      vbus_v: 0,
    };
    this.emit('status', { ...this.statusState });
  }

  async start(_cfg: StartSequence): Promise<void> {
    this.failClosed('start');
  }

  async stop(): Promise<void> {
    this.statusState = {
      ...this.statusState,
      state: 'IDLE',
      armed: false,
      vbus_v: 0,
    };
    this.emit('status', { ...this.statusState });
  }

  async emergencyStop(): Promise<void> {
    this.statusState = {
      ...this.statusState,
      state: 'IDLE',
      armed: false,
      estop: true,
      vbus_v: 0,
      host: `${this.devicePath} (FSR ±${HW.ADC_FSR_V}V)`,
    };
    this.emit('status', { ...this.statusState });
  }

  async electrodeTest(): Promise<void> {
    this.failClosed('electrodeTest');
  }

  async resync(_sid: number, _lastSeq: number): Promise<void> {
    this.failClosed('resync');
  }
}

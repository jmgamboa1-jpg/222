import fs from 'fs';
import {
  DeviceDriver,
  DriverEvent,
  HW,
  StartSequence,
  Status,
  clampCurrentMa,
} from './driver';

type DriverCallback = (x: unknown) => void;

export interface PiSpiDriverOptions {
  busNumber?: number;
  deviceNumber?: number;
}

/**
 * PiSpiDriver: gateway directo sobre Raspberry Pi con bus SPI aislado hacia 2×ADS1256
 * (Canal 1 = Vmn diferencial, Canal 2 = corriente shunt Iab).
 */
export class PiSpiDriver implements DeviceDriver {
  readonly driverName = 'PiSpiDriver';
  readonly isSimulator = false;

  private readonly busNumber: number;
  private readonly deviceNumber: number;
  private readonly devicePath: string;
  private connected = false;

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
    rssi_dbm: 0,
    vbus_v: 0,
    armed: false,
    estop: false,
    sd_ok: true,
    connected: false,
    driver: 'PiSpiDriver',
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

  async connect(): Promise<void> {
    if (!fs.existsSync(this.devicePath)) {
      const msg = `Interfaz SPI ${this.devicePath} no encontrada. PiSpiDriver requiere Raspberry Pi con 2×ADS1256 habilitado (use ERT_DRIVER=sim o esp32).`;
      this.emit('error', { message: msg });
      throw new Error(msg);
    }

    this.connected = true;
    this.statusState = {
      ...this.statusState,
      connected: true,
      host: `${this.devicePath} (FSR ±${HW.ADC_FSR_V}V)`,
      driver: 'PiSpiDriver',
    };
    this.emit('status', { ...this.statusState });
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.statusState = {
      ...this.statusState,
      connected: false,
      armed: false,
      vbus_v: 0,
    };
    this.emit('status', { ...this.statusState });
  }

  async start(cfg: StartSequence): Promise<void> {
    if (!this.connected) {
      throw new Error('PiSpiDriver no conectado.');
    }
    const clampedMa = clampCurrentMa(cfg.maxCurrentMa);
    this.statusState = {
      ...this.statusState,
      state: 'RUNNING',
      armed: true,
      estop: false,
      tap: clampedMa > HW.I_LOCAL_CONFIRM_MA ? 2 : 1,
    };
    this.emit('status', { ...this.statusState });
  }

  async stop(): Promise<void> {
    this.statusState = {
      ...this.statusState,
      state: 'PAUSED',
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
    };
    this.emit('status', { ...this.statusState });
  }

  async electrodeTest(): Promise<void> {
    if (!this.connected) {
      throw new Error('PiSpiDriver no conectado.');
    }
    this.emit('status', { ...this.statusState });
  }

  async resync(_sid: number, _lastSeq: number): Promise<void> {
    // En bus SPI local no hay transporte remoto con pérdida de tramas; se emite snapshot actual.
    this.emit('status', { ...this.statusState });
  }
}

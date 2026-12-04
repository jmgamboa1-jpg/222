import { DeviceDriver, DriverKind, resolveDriverKind } from './driver';
import { SimDriver } from './sim-driver';
import { Esp32WsDriver } from './esp32-ws-driver';
import { PiSpiDriver } from './pi-spi-driver';

export * from './driver';
export { SimDriver } from './sim-driver';
export { Esp32WsDriver } from './esp32-ws-driver';
export { PiSpiDriver } from './pi-spi-driver';

export function createDeviceDriver(kind?: DriverKind): DeviceDriver {
  const selected = kind ?? resolveDriverKind();
  if (selected === 'esp32') {
    return new Esp32WsDriver();
  }
  if (selected === 'rpi') {
    return new PiSpiDriver();
  }
  return new SimDriver();
}

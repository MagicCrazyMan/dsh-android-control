/**
 * Manual real-device check for android_location on an adb (or APP) device.
 * Prints only a redacted summary so coordinates do not end up in terminal logs.
 *   node tools/location-probe.mjs [--fresh]
 * Env: LOCATION_TIMEOUT_MS (default 10000).
 */
import { fileURLToPath } from 'node:url'
import { AndroidController } from '../plugin/lib/device.js'
import { LocationService } from '../plugin/lib/location.js'

const fresh = process.argv.includes('--fresh')
const controller = new AndroidController({
  stateDir: fileURLToPath(new URL('./state-location/', import.meta.url)),
  logger: console,
})
const service = new LocationService({
  controller,
  jarPath: fileURLToPath(new URL('../plugin/assets/dsh-location-probe.jar', import.meta.url)),
  logger: console,
})
try {
  const result = await service.query({
    fresh,
    timeoutMs: Number(process.env.LOCATION_TIMEOUT_MS) || 10_000,
  })
  const latin = String(result.latitude)
  const lon = String(result.longitude)
  console.log(JSON.stringify({
    serial: result.serial,
    transport: result.transport,
    source: result.source,
    provider: result.provider,
    latitudeDecimals: (latin.split('.')[1] ?? '').length,
    longitudeDecimals: (lon.split('.')[1] ?? '').length,
    hasMaskedCoordinate: latin.includes('*') || lon.includes('*'),
    accuracyMeters: result.accuracyMeters,
    ageMs: result.ageMs,
    fixTime: result.fixTime,
    mock: result.mock,
    freshError: result.freshError ?? null,
  }, null, 2))
} catch (error) {
  console.error('location probe failed:', String(error?.message ?? error))
  process.exitCode = 1
}

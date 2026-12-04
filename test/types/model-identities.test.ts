/* Copyright(C) 2024-2026, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * model-identities.test.ts: product-specific model identities (parity with pySwitchbot 3.0.0)
 */

import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'

import { describe, expect, it } from 'vitest'

import { BLEScanner } from '../../src/ble.js'
import { DEVICE_MODEL_MAP, resolveDeviceClassName } from '../../src/settings.js'
import { SwitchBotBLEModel, SwitchBotBLEModelName } from '../../src/types/ble.js'

function parse(firstByte: number, rest: number[] = [0x00, 0x64, 0x00, 0x00]) {
  const scanner = new BLEScanner({
    noble: new EventEmitter(),
  })
  return (scanner as any).parseServiceData(Buffer.from([firstByte, ...rest]))
}

describe('bLE advertisement model identities', () => {
  it.each([
    ['{', 'Curtain3'],
    ['[', 'Curtain3'],
    ['c', 'Curtain'],
    ['C', 'Curtain'],
    ['g', 'Plug Mini (US)'],
    ['G', 'Plug Mini (US)'],
    ['j', 'Plug Mini (JP)'],
    ['J', 'Plug Mini (JP)'],
    ['i', 'Meter Plus'],
    ['I', 'Meter Plus'],
    ['5', 'Meter Pro (CO2)'],
    ['\x15', 'Meter Pro (CO2)'],
    ['w', 'Indoor/Outdoor Thermo-Hygrometer'],
    ['W', 'Indoor/Outdoor Thermo-Hygrometer'],
    ['q', 'Ceiling Light'],
    ['Q', 'Ceiling Light'],
    ['n', 'Ceiling Light Pro'],
    ['N', 'Ceiling Light Pro'],
    ['r', 'Strip Light'],
    ['R', 'Strip Light'],
  ])('maps model byte %j to %s', (code, displayName) => {
    expect(DEVICE_MODEL_MAP[code]).toBe(displayName)
    expect(parse(code.charCodeAt(0))?.modelName).toBe(displayName)
  })

  it('ignores the encryption/high bit when reading the model byte', () => {
    expect(parse('j'.charCodeAt(0) | 0x80)?.modelName).toBe('Plug Mini (JP)')
  })

  it('distinguishes US and JP Plug Mini advertisements', () => {
    expect(parse('g'.charCodeAt(0))?.modelName).not.toBe(parse('j'.charCodeAt(0))?.modelName)
  })

  it('parses Curtain 3 status from the alternate "[" model byte', () => {
    // Byte 3: bit 7 moving, bits 6-0 position; byte 1 bit 6: calibrated
    const data = parse('['.charCodeAt(0), [0x40, 0x5A, 0xB2, 0x11, 0x04])
    expect(data?.inMotion).toBe(true)
    expect(data?.position).toBe(50)
    expect(data?.calibration).toBe(true)
  })

  it('resolves every advertised display name to a device class', () => {
    for (const displayName of new Set(Object.values(DEVICE_MODEL_MAP))) {
      expect(resolveDeviceClassName(displayName), displayName).toBeDefined()
    }
  })
})

describe('product model codes resolve to device classes', () => {
  it.each([
    ['WoCurtain3', 'WoCurtain'],
    ['WoPlugUS', 'WoPlugMiniUS'],
    ['WoPlugJP', 'WoPlugMiniJP'],
    ['WoMeterPlus', 'WoSensorTHPlus'],
    ['WoCeilingPro', 'WoCeilingLight'],
    ['WoIOSensor', 'WoIOSensorTH'],
    ['Indoor/Outdoor Thermo-Hygrometer', 'WoIOSensorTH'],
    ['Outdoor Meter', 'WoIOSensorTH'],
    ['WoTHPc', 'WoSensorTHProCO2'],
    ['WoLinkMini', 'WoHub2'],
    ['Hub Mini', 'WoHub2'],
    ['WoLinkMatter', 'WoHubMiniMatter'],
    ['HubMini Matter', 'WoHubMiniMatter'],
  ])('%s -> %s', (code, className) => {
    expect(resolveDeviceClassName(code)).toBe(className)
  })

  it('keeps ordinary Hub Mini distinct from HubMini Matter', () => {
    expect(resolveDeviceClassName('WoLinkMini')).not.toBe(resolveDeviceClassName('WoLinkMatter'))
  })
})

describe('deprecated enum aliases', () => {
  it('keeps Plug and OutdoorMeter importable with the new canonical values', () => {
    expect(SwitchBotBLEModel.Plug).toBe(SwitchBotBLEModel.PlugMiniUS)
    expect(SwitchBotBLEModel.PlugMiniUS).not.toBe(SwitchBotBLEModel.PlugMiniJP)
    expect(SwitchBotBLEModel.OutdoorMeter).toBe(SwitchBotBLEModel.IndoorOutdoorThermoHygrometer)
    expect(SwitchBotBLEModelName.OutdoorMeter).toBe(SwitchBotBLEModelName.IndoorOutdoorThermoHygrometer)
  })

  it('uses the pySwitchbot advertisement bytes for the split models', () => {
    expect(SwitchBotBLEModel.MeterProCO2).toBe('5')
    expect(SwitchBotBLEModel.IndoorOutdoorThermoHygrometer).toBe('w')
    expect(SwitchBotBLEModel.CeilingLightPro).toBe('n')
    expect(SwitchBotBLEModel.PlugMiniJP).toBe('j')
  })
})

// Codes follow pySwitchbot's SUPPORTED_TYPES. Several used to map to a different product
// (e.g. 'y' was read as a leak detector, 0x0D as a relay switch), and others were not
// recognised at all, so those devices were ignored or mislabelled over BLE.
describe('bLE model codes match pySwitchbot', () => {
  it.each([
    ['4', 'Meter Pro'],
    ['\x14', 'Meter Pro'],
    [';', 'Relay Switch 1'],
    ['<', 'Relay Switch 1PM'],
    ['=', 'Relay Switch 2PM'],
    ['>', 'Garage Door Opener'],
    ['?', 'Plug Mini (EU)'],
    ['&', 'Water Leak Detector'],
    ['\x06', 'Water Leak Detector'],
    ['y', 'Keypad'],
    ['-', 'Lock Lite'],
    ['\x0D', 'Lock Lite'],
    ['$', 'Lock Pro'],
    ['\x04', 'Lock Pro'],
    ['%', 'HubMini Matter'],
    ['\x05', 'HubMini Matter'],
    ['\x0C', 'Roller Shade'],
    ['#', 'Evaporative Humidifier'],
    ['*', 'Air Purifier'],
    ['7', 'Air Purifier Table'],
    ['v', 'Hub 2'],
    ['~', 'Circulator Fan'],
    ['b', 'Remote'],
    ['z', 'Robot Vacuum Cleaner S10'],
    ['}', 'Robot Vacuum Cleaner K10+'],
    ['.', 'Robot Vacuum Cleaner K20'],
  ])('maps %j to %s', (code, displayName) => {
    expect(DEVICE_MODEL_MAP[code]).toBe(displayName)
    expect(resolveDeviceClassName(displayName), displayName).toBeDefined()
  })

  it('does not label a Universal Remote (0x07) as a humidifier', () => {
    expect(DEVICE_MODEL_MAP['\x07']).toBeUndefined()
  })

  it('reads relay state from the Relay Switch codes, not from Lock Lite', () => {
    expect(parse(';'.charCodeAt(0), [0x03, 0x64, 0x00])?.state).toBe(true)
    expect(parse(0x0D, [0x03, 0x64, 0x00])?.state).toBeUndefined()
  })
})

// SwitchBotBLEModel used to hold codes that now belong to other products (MeterPro 'o' was the
// Lock's code, WaterLeakDetector 'y' the Keypad's, Remote 0x05 HubMini Matter's...).
describe('switchBotBLEModel values', () => {
  it('every value is a known model code that resolves to a device class', () => {
    for (const [name, code] of Object.entries(SwitchBotBLEModel)) {
      const displayName = DEVICE_MODEL_MAP[code]
      expect(displayName, name).toBeDefined()
      expect(resolveDeviceClassName(displayName), `${name} -> ${displayName}`).toBeDefined()
    }
  })

  it.each([
    ['MeterPro', 'Meter Pro'],
    ['WaterLeakDetector', 'Water Leak Detector'],
    ['Keypad', 'Keypad'],
    ['Remote', 'Remote'],
    ['RelaySwitch1PM', 'Relay Switch 1PM'],
    ['AirPurifier', 'Air Purifier'],
    ['BatteryCirculatorFan', 'Circulator Fan'],
    ['Humidifier2', 'Evaporative Humidifier'],
    ['RobotVacuumCleanerK10Plus', 'Robot Vacuum Cleaner K10+'],
  ])('%s names the right product', (name, displayName) => {
    expect(DEVICE_MODEL_MAP[(SwitchBotBLEModel as any)[name]]).toBe(displayName)
  })
})

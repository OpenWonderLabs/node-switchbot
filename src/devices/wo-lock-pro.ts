/* Copyright(C) 2024-2026, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * devices/wo-lock-pro.ts: SwitchBot v4.0.0 - Smart Lock Pro Device
 */

import type { Buffer } from 'node:buffer'

import type { LockCommandSet, LockModel } from '../settings.js'
import type { LockCommands, LockStatus } from '../types/device.js'

import { lockCommandsFor, resolveLockModel } from './lock-model.js'
import { SequenceDevice } from './sequence-device.js'

/** Charge of the Lock Pro's two battery bays; undefined for an empty bay */
export interface LockBatteryBays {
  leftBattery?: number
  rightBattery?: number
}

/** Command status bytes that mean success: 0x01, or 0x06 for success with a low battery */
const LOCK_COMMAND_OK = new Set([0x01, 0x06])

/**
 * Decode the Lock Pro battery bays reply (pySwitchbot `_parse_battery_bays`): bytes 1 and 2 are
 * the left and right bay, bit 7 set when a battery is present and bits 0-6 its level.
 */
export function parseLockBatteryBays(reply: Buffer): LockBatteryBays {
  const bay = (value: number) => (value & 0x80) !== 0
    ? value & 0x7F
    : undefined
  return {
    leftBattery: bay(reply[1]),
    rightBattery: bay(reply[2]),
  }
}

/**
 * Smart Lock Pro Device (with unlatch support)
 */
export class WoSmartLockPro extends SequenceDevice implements LockCommands {
  private lockNotificationHandlers = new Set<(payload: Buffer) => void>()

  /** The lock model used when the device type does not name one */
  protected readonly defaultLockModel: LockModel = 'Lock Pro'

  /** This lock's model, which selects its BLE commands (pySwitchbot's per-model tables) */
  get lockModel(): LockModel {
    return resolveLockModel(this.info.deviceType, this.defaultLockModel)
  }

  protected get lockCommands(): LockCommandSet {
    return lockCommandsFor(this.lockModel)
  }

  /** Lock state comes from the manufacturer data in advertisements, as in pySwitchbot */
  protected override get readsFromAdvertisement(): boolean {
    return true
  }

  /**
   * Lock the lock
   */
  async lock(): Promise<boolean> {
    try {
      const status = await this.getStatus()
      if (status.lockState === 'locked') {
        return true
      }
    } catch {
      // Best effort status check before command
    }

    const result = await this.sendCommand(
      this.lockCommands.lock,
      'lock',
    )
    return result.success
  }

  /**
   * Unlock the lock
   */
  async unlock(): Promise<boolean> {
    try {
      const status = await this.getStatus()
      if (status.lockState === 'unlocked') {
        return true
      }
    } catch {
      // Best effort status check before command
    }

    const result = await this.sendCommand(
      this.lockCommands.unlock,
      'unlock',
    )
    return result.success
  }

  /**
   * Unlock without unlatching the door
   */
  async unlockWithoutUnlatch(): Promise<boolean> {
    const result = await this.sendCommand(
      this.lockCommands.unlockWithoutUnlatch,
      'unlock',
      'withoutUnlatch',
    )
    return result.success
  }

  /**
   * Unlatch the lock. An unlock also unlatches when the lock's unlatch feature is on, so this
   * sends the unlock command (pySwitchbot has no separate unlatch command).
   */
  async unlatch(): Promise<boolean> {
    const result = await this.sendCommand(
      this.lockCommands.unlock,
      'unlock',
    )
    return result.success
  }

  /**
   * Read the level of each battery bay (Lock Pro only, BLE only; pySwitchbot 3.11.0). Returns
   * undefined when the lock refuses the request or the reply is too short.
   */
  async getBatteryBays(): Promise<LockBatteryBays | undefined> {
    const command = this.lockCommands.batteryBays
    if (!command) {
      throw new Error(`Battery bays are not supported on the ${this.lockModel}`)
    }
    const result = await this.sendBLECommand(command, false, { validateResponse: false })
    if (!result.success) {
      throw new Error(`Failed to read battery bays: ${result.error}`)
    }
    const reply: Buffer | undefined = result.data
    if (!reply || !LOCK_COMMAND_OK.has(reply[0])) {
      this.logger.warn('Unable to read battery bays', reply?.toString('hex'))
      return undefined
    }
    if (reply.length < 3) {
      this.logger.warn('Invalid battery bays data received', reply.toString('hex'))
      return undefined
    }
    return parseLockBatteryBays(reply)
  }

  async getLockInfo(): Promise<Record<string, unknown>> {
    if (this.hasAPI()) {
      const status = await this.getAPIStatus()
      return {
        lockState: status.lockState,
        doorState: status.doorState,
        calibrate: status.calibrate,
        battery: status.battery,
        version: status.version,
      }
    }

    const ble = await this.getBLEStatus().catch(() => this.normalizeBLEStatusData(undefined))
    return {
      lockState: ble.lockState,
      doorOpen: ble.doorOpen,
      calibration: ble.calibration,
      battery: ble.battery,
      sequenceNumber: ble.sequenceNumber,
    }
  }

  async onLockNotification(handler: (payload: Buffer) => void): Promise<void> {
    if (!this.hasBLE()) {
      throw new Error('BLE not available for lock notifications')
    }

    const mac = this.bleAddress()
    await this.bleConnection!.subscribeNotifications(mac, handler)
    this.lockNotificationHandlers.add(handler)
  }

  offLockNotification(handler: (payload: Buffer) => void): void {
    if (!this.hasBLE()) {
      return
    }

    const mac = this.bleAddress()
    this.bleConnection?.unsubscribeNotifications(mac, handler)
    this.lockNotificationHandlers.delete(handler)
  }

  /**
   * Get device status (BLE-first, API-fallback)
   */
  async getStatus(): Promise<LockStatus> {
    return this.getStatusWithFallback<LockStatus>(
      bleData => ({
        deviceId: this.info.id,
        connectionType: 'ble',
        lockState: bleData.lockState || 'locked',
        doorState: bleData.doorOpen ? 'opened' : 'closed',
        calibrated: bleData.calibration,
        battery: bleData.battery,
        updatedAt: new Date(),
      }),
      apiStatus => ({
        deviceId: this.info.id,
        connectionType: 'api',
        lockState: apiStatus.lockState || 'locked',
        doorState: apiStatus.doorState,
        calibrated: apiStatus.calibrate,
        battery: apiStatus.battery,
        version: apiStatus.version,
        updatedAt: new Date(),
      }),
    )
  }
}

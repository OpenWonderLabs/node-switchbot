/* Copyright(C) 2024-2026, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * devices/base.ts: SwitchBot v4.0.0 - Base Device Class
 */

import type { OpenAPIClient } from '../api.js'
import type { BLEConnection } from '../ble.js'
import type { CommandResult, ConnectionType, DeviceInfo, DeviceStatus } from '../types/index.js'
import type { CircuitBreakerConfig, FallbackHandler, FallbackHandlerOptions, RetryConfig } from '../utils/index.js' // ms

import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'

import { APINotAvailableError, BLENotAvailableError, DeviceNotFoundError } from '../errors.js'
import { DEVICE_COMMANDS } from '../settings.js'
import {
  CircuitBreaker,

  ConnectionTracker,

  FallbackHandlerManager,

  Logger,

  RetryExecutor,
} from '../utils/index.js'
// Passive polling interval (24 hours)
export const PASSIVE_POLL_INTERVAL = 60 * 60 * 24 * 1000

/**
 * Wait for the next advertisement from a device (by MAC, or `id:<bleId>`); resolves with its parsed
 * service data, or undefined when none arrives in time
 */
export type AdvertisementSource = (address: string, bleId: string | undefined, timeoutMs: number) => Promise<Record<string, unknown> | undefined>

/** Advertisement data newer than this is used as is */
const ADVERTISEMENT_MAX_AGE_MS = 60_000
/** How long to listen for a new advertisement (sensors advertise every few seconds) */
const ADVERTISEMENT_WAIT_MS = 10_000

/**
 * Base class for all SwitchBot devices
 *
 * ## BLE-first, API-fallback Logic
 *
 * This class provides a centralized, robust hybrid connection strategy for all SwitchBot devices:
 *
 * - **BLE-first, API-fallback**: By default, status and command methods attempt BLE first (if available), then fall back to OpenAPI if BLE fails or is unavailable. This is controlled by `preferredConnection` and `enableFallback`.
 * - **Centralized Fallback**: The `getStatusWithFallback()` and `sendCommand()` methods implement this logic. Device subclasses should call these methods and provide normalization/mapping as needed.
 * - **Connection Intelligence**: Tracks connection health and performance, automatically preferring the most reliable connection if enabled.
 * - **Circuit Breaker & Retry**: Both BLE and API commands are protected by circuit breaker and retry logic to handle transient failures gracefully.
 *
 * ### Usage in Subclasses
 *
 * - For status: Call `await this.getStatusWithFallback(normalizeBLE, normalizeAPI)` in your `getStatus()` implementation.
 * - For commands: Use `await this.sendCommand(bleCommand, apiCommand, apiParameter)` to automatically select the best connection and handle fallback.
 * - For custom logic: You may override or extend these methods, but should preserve the fallback and error-handling patterns for consistency.
 *
 * ### Example (in a device subclass)
 *
 * ```typescript
 * async getStatus(): Promise<DeviceStatus> {
 *   return this.getStatusWithFallback(
 *     bleData => ({ ... }), // normalize BLE data
 *     apiData => ({ ... }), // normalize API data
 *   )
 * }
 *
 * async turnOn(): Promise<boolean> {
 *   const result = await this.sendCommand([0x57, 0x01, 0x01], 'turnOn')
 *   return result.success
 * }
 * ```
 *
 * ### Configuration
 *
 * - `preferredConnection`: 'ble' | 'api' (default: 'ble')
 * - `enableFallback`: boolean (default: true)
 * - `enableConnectionIntelligence`: boolean (default: true)
 * - `enableCircuitBreaker`: boolean (default: true)
 * - `enableRetry`: boolean (default: true)
 *
 * ### See Also
 * - `getStatusWithFallback()`
 * - `sendCommand()`
 * - `hasBLE()`, `hasAPI()`
 * - `setPreferredConnection()`, `setFallbackEnabled()`
 *
 * This pattern ensures all device classes benefit from robust, testable, and consistent connection logic.
 */
const ENCRYPTION_KEY_REGEX = /^[0-9a-f]{32}$/i
const KEY_ID_REGEX = /^[0-9a-f]{2}$/i

export abstract class SwitchBotDevice extends EventEmitter {
  protected logger: Logger
  protected bleConnection?: BLEConnection
  private advertisementSource?: AdvertisementSource
  protected apiClient?: OpenAPIClient
  protected enableFallback: boolean
  protected preferredConnection: ConnectionType

  // Advanced features
  protected connectionTracker: ConnectionTracker
  protected circuitBreakerBLE: CircuitBreaker
  protected circuitBreakerAPI: CircuitBreaker
  protected fallbackHandlerManager: FallbackHandlerManager
  protected retryExecutor: RetryExecutor
  protected enableConnectionIntelligence: boolean
  protected enableCircuitBreaker: boolean
  protected enableRetry: boolean
  private bleOperationQueue: Promise<void> = Promise.resolve()

  // Passive polling
  private lastPolledAt?: number

  private defineCompatibilityProperties(): void {
    const properties: Array<'id' | 'name' | 'deviceType' | 'mac' | 'activeConnection'> = [
      'id',
      'name',
      'deviceType',
      'mac',
      'activeConnection',
    ]

    for (const property of properties) {
      Object.defineProperty(this, property, {
        enumerable: true,
        configurable: true,
        get: () => {
          const value = this.info[property]

          if ((property === 'id' || property === 'mac') && typeof value === 'string' && value.length === 0) {
            return undefined
          }

          return value
        },
      })
    }
  }

  constructor(
    protected info: DeviceInfo,
    options: {
      bleConnection?: BLEConnection
      apiClient?: OpenAPIClient
      /** Listen for this device's next BLE advertisement (used by sensors, which are not connected to) */
      advertisementSource?: AdvertisementSource
      enableFallback?: boolean
      preferredConnection?: ConnectionType
      enableConnectionIntelligence?: boolean
      enableCircuitBreaker?: boolean
      enableRetry?: boolean
      retryConfig?: RetryConfig
      circuitBreakerConfig?: CircuitBreakerConfig
      logLevel?: number
    } = {},
  ) {
    super()

    this.defineCompatibilityProperties()

    this.logger = new Logger(`${info.deviceType}:${info.id}`, options.logLevel)
    this.bleConnection = options.bleConnection
    this.advertisementSource = options.advertisementSource
    this.apiClient = options.apiClient
    this.enableFallback = options.enableFallback ?? true
    this.preferredConnection = options.preferredConnection ?? 'ble'

    // Initialize advanced features
    this.enableConnectionIntelligence = options.enableConnectionIntelligence ?? true
    this.enableCircuitBreaker = options.enableCircuitBreaker ?? true
    this.enableRetry = options.enableRetry ?? true

    // Create connection tracker for this device
    this.connectionTracker = new ConnectionTracker(info.id, options.logLevel)

    // Create circuit breakers for each connection type
    this.circuitBreakerBLE = new CircuitBreaker(`${info.deviceType}:${info.id}:BLE`, options.circuitBreakerConfig, options.logLevel)
    this.circuitBreakerAPI = new CircuitBreaker(`${info.deviceType}:${info.id}:API`, options.circuitBreakerConfig, options.logLevel)

    // Create retry executor
    this.retryExecutor = new RetryExecutor(options.retryConfig, options.logLevel)

    // Create fallback handler manager
    this.fallbackHandlerManager = new FallbackHandlerManager(options.logLevel)
  }

  /**
   * Send multiple commands in sequence (all must succeed)
   * Used for Curtain 3, bulbs, strips, and other multi-step devices
   */
  async sendCommandSequence(commands: Array<() => Promise<boolean>>): Promise<boolean> {
    try {
      for (const command of commands) {
        const success = await command()
        if (!success) {
          this.logger.warn('Command in sequence failed, stopping execution')
          return false
        }
        // Small delay between commands for device processing
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      return true
    } catch (error) {
      this.logger.error('Command sequence failed', error)
      return false
    }
  }

  /**
   * Send multiple commands (returns true if any succeed)
   * Used for fallback operations with complex patterns
   */
  async sendMultipleCommands(commands: Array<() => Promise<boolean>>): Promise<boolean> {
    let anySucceeded = false
    for (const command of commands) {
      try {
        const success = await command()
        if (success) {
          anySucceeded = true
        }
        // Small delay between commands
        await new Promise(resolve => setTimeout(resolve, 100))
      } catch (error) {
        this.logger.debug('Command in multi-command attempt failed', error)
        // Continue trying other commands
      }
    }
    return anySucceeded
  }

  /**
   * Returns true if device should be polled (passive polling interval elapsed)
   */
  pollNeeded(interval: number = PASSIVE_POLL_INTERVAL): boolean {
    if (!this.lastPolledAt) {
      return true
    }
    return Date.now() - this.lastPolledAt > interval
  }

  /**
   * Poll device status if needed (passive polling)
   */
  async pollIfNeeded(interval: number = PASSIVE_POLL_INTERVAL): Promise<DeviceStatus | undefined> {
    if (this.pollNeeded(interval)) {
      const status = await this.getStatus()
      this.lastPolledAt = Date.now()
      return status
    }
    return undefined
  }

  /**
   * Get device information
   */
  getInfo(): DeviceInfo {
    return { ...this.info }
  }

  /**
   * Get device ID
   */
  getId(): string {
    return this.info.id
  }

  /**
   * Get device ID (property accessor for convenience)
   */
  get id(): string | undefined {
    return this.info.id.length > 0
      ? this.info.id
      : undefined
  }

  /**
   * Get device name
   */
  getName(): string {
    return this.info.name
  }

  /**
   * Get device name (property accessor for convenience)
   */
  get name(): string {
    return this.info.name
  }

  /**
   * Get device type
   */
  getDeviceType(): string {
    return this.info.deviceType
  }

  /**
   * Get device type (property accessor for convenience)
   */
  get deviceType(): string {
    return this.info.deviceType
  }

  /**
   * Get MAC address (if available)
   */
  getMAC(): string | undefined {
    return this.info.mac && this.info.mac.length > 0
      ? this.info.mac
      : undefined
  }

  /**
   * Get MAC address (property accessor for convenience)
   */
  get mac(): string | undefined {
    return this.info.mac && this.info.mac.length > 0
      ? this.info.mac
      : undefined
  }

  /**
   * Get active connection type
   */
  getActiveConnection(): ConnectionType | undefined {
    return this.info.activeConnection
  }

  /**
   * Get active connection type (property accessor for convenience)
   */
  get activeConnection(): ConnectionType | undefined {
    return this.info.activeConnection
  }

  /**
   * Check if BLE is available for this device
   */
  hasBLE(): boolean {
    return this.info.connectionTypes.includes('ble') && !!this.bleConnection && (!!this.info.mac || !!this.info.bleId)
  }

  /**
   * Check if API is available for this device
   */
  hasAPI(): boolean {
    return this.info.connectionTypes.includes('api') && !!this.apiClient && this.info.cloudServiceEnabled !== false
  }

  protected emitError(payload: Record<string, unknown>): void {
    if (this.listenerCount('error') > 0) {
      this.emit('error', payload)
    }
  }

  /**
   * Get device status (abstract - implemented by subclasses)
   */
  /**
   * Get device status with BLE-first/API-fallback logic (centralized)
   * Subclasses should call this and map/normalize fields as needed.
   */
  protected async getStatusWithFallback<TStatus = DeviceStatus>(
    normalizeBLE?: (bleData: any) => TStatus,
    normalizeAPI?: (apiData: any) => TStatus,
  ): Promise<TStatus> {
    // Determine connection order
    const preferBLE = this.preferredConnection === 'ble'
    const tryBLE = () => this.getBLEStatus().then(normalizeBLE ?? (d => d as TStatus))
    const tryAPI = () => this.getAPIStatus().then(normalizeAPI ?? (d => d as TStatus))

    // BLE-first
    if (preferBLE && this.hasBLE()) {
      try {
        return await tryBLE()
      } catch (err) {
        if (!this.enableFallback || !this.hasAPI()) {
          // Nothing to fall back to: report this failure rather than trying BLE again below
          this.logger?.debug?.('BLE getStatus failed', err)
          throw err
        }
        this.logger?.debug?.('BLE getStatus failed, falling back to API', err)
      }
      return await tryAPI()
    }
    // API-first
    if (!preferBLE && this.hasAPI()) {
      try {
        return await tryAPI()
      } catch (err) {
        if (!this.enableFallback || !this.hasBLE()) {
          // Nothing to fall back to: report this failure rather than trying the API again below
          this.logger?.debug?.('API getStatus failed', err)
          throw err
        }
        this.logger?.debug?.('API getStatus failed, falling back to BLE', err)
      }
      return await tryBLE()
    }
    // Neither preference branch applied, which happens when the preferred
    // transport is unavailable: a BLE-preferring device with no BLE, or an
    // API-preferring device with no API. Use whichever transport the device
    // does have rather than failing. sendCommand() already behaves this way.
    if (this.hasAPI()) {
      return await tryAPI()
    }
    if (this.hasBLE()) {
      return await tryBLE()
    }
    throw new Error('No connection method available for getStatus')
  }

  abstract getStatus(): Promise<DeviceStatus>

  /**
   * Send a command via BLE with circuit breaker and retry logic
   */
  protected async sendBLECommand(
    command: readonly number[] | number[] | Buffer,
    writeOnly = false,
    options: { retry?: boolean, validateResponse?: boolean } = {},
  ): Promise<CommandResult> {
    // `retry: false` sends once, for commands that must not be repeated (pySwitchbot `retry=0`).
    // `validateResponse: false` returns the reply without checking its status byte, for callers
    // that interpret it themselves.
    const retry = options.retry ?? this.enableRetry
    const validateResponse = options.validateResponse ?? true
    if (!this.hasBLE()) {
      return {
        success: false,
        connectionType: 'ble',
        error: 'BLE not available for this device',
      }
    }

    // Check circuit breaker
    // Reject while OPEN, and while HALF_OPEN once its trial request is in use
    if (this.enableCircuitBreaker && !this.circuitBreakerBLE.canExecute()) {
      return {
        success: false,
        connectionType: 'ble',
        error: `BLE circuit breaker is ${this.circuitBreakerBLE.getState()} (too many failures)`,
      }
    }

    const executeCommand = async () => {
      this.logger.debug('Sending BLE command', command)
      const buffer = Buffer.isBuffer(command)
        ? command
        : Buffer.from(command)

      const startTime = Date.now()
      const mac = this.bleAddress()

      let response: Buffer | undefined
      if (this.info.encryptionKey && this.info.keyId && !writeOnly && this.bleConnection?.sendEncryptedCommand) {
        // Encrypted device: pySwitchbot protocol, reply decrypted by the transport
        response = await this.bleConnection.sendEncryptedCommand(mac, buffer, {
          keyId: this.info.keyId,
          encryptionKey: this.info.encryptionKey,
          validateResponse,
          responseTimeoutMs: 5000,
        })
        return this.recordBLESuccess(startTime, response)
      }
      if (this.info.encryptionKey && this.info.encryptionIV && this.bleConnection?.setEncryption) {
        this.bleConnection.setEncryption(
          mac,
          this.info.encryptionKey,
          this.info.encryptionIV,
          this.info.encryptionMode ?? 'auto',
        )
      }

      if (writeOnly) {
        await this.bleConnection!.write(mac, buffer)
      } else if (this.bleConnection?.sendCommand) {
        response = await this.bleConnection.sendCommand(mac, buffer, {
          expectResponse: true,
          validateResponse,
          // Same reply timeout as pySwitchbot
          responseTimeoutMs: 5000,
        })
      } else {
        await this.bleConnection!.write(mac, buffer)
      }
      return this.recordBLESuccess(startTime, response)
    }

    try {
      return await this.runWithBLELock(async () => {
        if (retry) {
          this.circuitBreakerBLE.markHalfOpenAttempt()
          return await this.retryExecutor.executeOrThrow(executeCommand, `BLE command for ${this.info.id}`)
        } else {
          if (this.enableCircuitBreaker) {
            this.circuitBreakerBLE.markHalfOpenAttempt()
          }
          return await executeCommand()
        }
      })
    } catch (error) {
      // Record failure
      if (this.enableConnectionIntelligence) {
        this.connectionTracker.recordFailure('ble')
      }

      if (this.enableCircuitBreaker) {
        this.circuitBreakerBLE.recordFailure()
      }

      this.logger.debug('BLE command failed', error)
      this.emitError({ type: 'ble', error })

      return {
        success: false,
        connectionType: 'ble',
        error: (error as Error).message,
      }
    }
  }

  /**
   * Send a command via OpenAPI with circuit breaker and retry logic
   */
  protected async sendAPICommand(command: string, parameter?: any): Promise<CommandResult> {
    if (!this.hasAPI()) {
      return {
        success: false,
        connectionType: 'api',
        error: 'API not available for this device',
      }
    }

    // Check circuit breaker
    // Reject while OPEN, and while HALF_OPEN once its trial request is in use
    if (this.enableCircuitBreaker && !this.circuitBreakerAPI.canExecute()) {
      return {
        success: false,
        connectionType: 'api',
        error: `API circuit breaker is ${this.circuitBreakerAPI.getState()} (too many failures)`,
      }
    }

    const executeCommand = async () => {
      this.logger.debug('Sending API command', { command, parameter })

      const startTime = Date.now()
      const response = await this.apiClient!.sendCommand(this.info.apiDeviceId ?? this.info.id, command, parameter)
      const latencyMs = Date.now() - startTime

      // Record success
      if (this.enableConnectionIntelligence) {
        this.connectionTracker.recordSuccess('api', latencyMs)
      }

      if (this.enableCircuitBreaker) {
        this.circuitBreakerAPI.recordSuccess()
      }

      this.info.activeConnection = 'api'
      this.emit('command', { type: 'api', success: true })

      return {
        success: true,
        connectionType: 'api' as const,
        data: response,
      }
    }

    try {
      if (this.enableRetry) {
        this.circuitBreakerAPI.markHalfOpenAttempt()
        return await this.retryExecutor.executeOrThrow(executeCommand, `API command for ${this.info.id}`)
      } else {
        if (this.enableCircuitBreaker) {
          this.circuitBreakerAPI.markHalfOpenAttempt()
        }
        return await executeCommand()
      }
    } catch (error) {
      // Record failure
      if (this.enableConnectionIntelligence) {
        this.connectionTracker.recordFailure('api')
      }

      if (this.enableCircuitBreaker) {
        this.circuitBreakerAPI.recordFailure()
      }

      this.logger.debug('API command failed', error)
      this.emitError({ type: 'api', error })

      return {
        success: false,
        connectionType: 'api',
        error: (error as Error).message,
      }
    }
  }

  /**
   * Get best connection type based on intelligence tracking
   */
  private getBestConnection(): ConnectionType {
    if (!this.enableConnectionIntelligence) {
      return this.preferredConnection
    }

    const availableTypes: ConnectionType[] = []
    if (this.hasBLE()) {
      availableTypes.push('ble')
    }
    if (this.hasAPI()) {
      availableTypes.push('api')
    }

    if (availableTypes.length === 0) {
      return this.preferredConnection
    }

    // Get best connection based on statistics
    const best = this.connectionTracker.getBestConnection(availableTypes)

    if (best) {
      return best
    }

    return availableTypes.length > 0
      ? availableTypes[0]
      : this.preferredConnection
  }

  /**
   * Send a command with automatic BLE/API fallback, circuit breaker, and retry logic
   */
  protected async sendCommand(
    bleCommand: readonly number[] | number[] | Buffer,
    apiCommand: string,
    apiParameter?: any,
    writeOnly = false,
  ): Promise<CommandResult> {
    // Determine connection strategy
    let primaryConnection = this.preferredConnection
    let secondaryConnection: ConnectionType | undefined

    if (this.enableConnectionIntelligence) {
      primaryConnection = this.getBestConnection()

      // Fall back to the other transport whichever one intelligence picked. Previously a
      // fallback was only set when the pick differed from the preferred transport, so with
      // BLE preferred and picked, a failed BLE command never reached the API.
      if (primaryConnection === 'ble' && this.hasAPI()) {
        secondaryConnection = 'api'
      } else if (primaryConnection === 'api' && this.hasBLE()) {
        secondaryConnection = 'ble'
      }
    } else {
      // Fallback based on preferred connection
      if (this.preferredConnection === 'ble' && this.hasBLE()) {
        primaryConnection = 'ble'
        if (this.enableFallback && this.hasAPI()) {
          secondaryConnection = 'api'
        }
      } else if (this.preferredConnection === 'api' && this.hasAPI()) {
        primaryConnection = 'api'
        if (this.enableFallback && this.hasBLE()) {
          secondaryConnection = 'ble'
        }
      } else if (this.hasBLE()) {
        primaryConnection = 'ble'
        if (this.enableFallback && this.hasAPI()) {
          secondaryConnection = 'api'
        }
      } else {
        primaryConnection = 'api'
        secondaryConnection = undefined
      }
    }

    // Try primary connection
    let result: CommandResult
    let fallbackUsed = false

    if (primaryConnection === 'ble') {
      result = await this.sendBLECommand(bleCommand, writeOnly)
    } else {
      result = await this.sendAPICommand(apiCommand, apiParameter)
    }

    // Try fallback if primary failed and fallback is enabled
    if (!result.success && this.enableFallback && secondaryConnection) {
      fallbackUsed = true

      this.logger.warn(`${primaryConnection} failed, attempting fallback to ${secondaryConnection}`)

      // Emit fallback event
      const fallbackEvent = {
        deviceId: this.info.id,
        primaryConnection,
        fallbackConnection: secondaryConnection,
        reason: result.error || 'Connection failed',
        timestamp: new Date(),
        totalTimeMs: 0,
      }

      await this.fallbackHandlerManager.emit(fallbackEvent)

      if (secondaryConnection === 'ble') {
        result = await this.sendBLECommand(bleCommand, writeOnly)
      } else {
        result = await this.sendAPICommand(apiCommand, apiParameter)
      }
    }

    if (fallbackUsed) {
      result.usedFallback = true
    }

    return result
  }

  /**
   * Get device status via BLE
   */
  /**
   * Sensors (meters, contact, motion, leak) report their state in BLE advertisements and are not
   * connected to, as in pySwitchbot. Many refuse connections, so connecting to read them fails.
   */
  protected get readsFromAdvertisement(): boolean {
    return false
  }

  /** Read status from the latest advertisement, listening for a new one when it is stale */
  private async getAdvertisedStatus(): Promise<Record<string, unknown>> {
    const startTime = Date.now()
    const age = this.info.bleServiceDataAt
      ? startTime - this.info.bleServiceDataAt
      : Number.POSITIVE_INFINITY
    if (this.info.bleServiceData && age <= ADVERTISEMENT_MAX_AGE_MS) {
      return this.info.bleServiceData
    }

    const address = this.info.mac ?? (this.info.bleId
      ? `id:${this.info.bleId}`
      : undefined)
    if (address && this.advertisementSource) {
      const serviceData = await this.advertisementSource(address, this.info.bleId, ADVERTISEMENT_WAIT_MS).catch((error) => {
        this.logger.debug('Listening for advertisement failed', error)
        return undefined
      })
      if (serviceData) {
        this.updateInfo({
          bleServiceData: serviceData,
          bleServiceDataAt: Date.now(),
          battery: (serviceData.battery as number | undefined) ?? this.info.battery,
        })
        this.recordBLESuccess(startTime, undefined)
        return serviceData
      }
    }

    if (this.info.bleServiceData) {
      this.logger.debug('No new advertisement; using the last one received')
      return this.info.bleServiceData
    }
    throw new DeviceNotFoundError(this.info.mac ?? this.info.id)
  }

  protected async getBLEStatus(): Promise<any> {
    if (!this.hasBLE()) {
      throw new BLENotAvailableError('BLE not available for this device')
    }

    if (this.readsFromAdvertisement) {
      return this.getAdvertisedStatus()
    }

    try {
      this.logger.debug('Reading BLE status')
      const startTime = Date.now()
      const data = await this.bleConnection!.read(this.bleAddress())
      const latencyMs = Date.now() - startTime

      if (this.enableConnectionIntelligence) {
        this.connectionTracker.recordSuccess('ble', latencyMs)
      }

      if (this.enableCircuitBreaker) {
        this.circuitBreakerBLE.recordSuccess()
      }

      this.info.activeConnection = 'ble'
      return this.normalizeBLEStatusData(data)
    } catch (error) {
      if (this.enableConnectionIntelligence) {
        this.connectionTracker.recordFailure('ble')
      }

      if (this.enableCircuitBreaker) {
        this.circuitBreakerBLE.recordFailure()
      }

      this.logger.debug('Failed to read BLE status', error)
      throw error
    }
  }

  private recordBLESuccess(startTime: number, response: Buffer | undefined): CommandResult {
    const latencyMs = Date.now() - startTime
    if (this.enableConnectionIntelligence) {
      this.connectionTracker.recordSuccess('ble', latencyMs)
    }
    if (this.enableCircuitBreaker) {
      this.circuitBreakerBLE.recordSuccess()
    }
    this.info.activeConnection = 'ble'
    this.emit('command', { type: 'ble', success: true })
    return { success: true, connectionType: 'ble', data: response }
  }

  /**
   * Set the BLE encryption key for an encrypted device (relay switches, locks, air purifiers...).
   * Both values come from the SwitchBot account, as for pySwitchbot: `keyId` is 2 hex characters
   * and `encryptionKey` 32.
   */
  setKey(key: { encryptionKey: string, keyId: string }): void {
    const encryptionKey = String(key?.encryptionKey ?? '').trim()
    const keyId = String(key?.keyId ?? '').trim()
    if (!ENCRYPTION_KEY_REGEX.test(encryptionKey)) {
      throw new Error('encryptionKey must be 32 hex characters')
    }
    if (!KEY_ID_REGEX.test(keyId)) {
      throw new Error('keyId must be 2 hex characters')
    }
    this.updateInfo({ encryptionKey, keyId })
  }

  /**
   * The address BLEConnection uses for this device: its MAC, or `id:<bleId>` when there is no
   * MAC (macOS reports a peripheral id instead).
   */
  protected bleAddress(): string {
    return this.info.mac && this.info.mac.length > 0
      ? this.info.mac
      : `id:${this.info.bleId}`
  }

  protected normalizeBLEStatusData(data: any): Record<string, unknown> {
    if (data && typeof data === 'object' && !Buffer.isBuffer(data)) {
      return data as Record<string, unknown>
    }

    return (this.info.bleServiceData ?? {}) as Record<string, unknown>
  }

  private async runWithBLELock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.bleOperationQueue
    let release: () => void = () => {}
    this.bleOperationQueue = new Promise<void>((resolve) => {
      release = resolve
    })

    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }

  /**
   * Get device status via OpenAPI
   */
  protected async getAPIStatus(): Promise<any> {
    if (!this.hasAPI()) {
      throw new APINotAvailableError('API not available for this device')
    }

    try {
      this.logger.debug('Reading API status')
      const startTime = Date.now()
      const data = await this.apiClient!.getStatus(this.info.apiDeviceId ?? this.info.id)
      const latencyMs = Date.now() - startTime

      if (this.enableConnectionIntelligence) {
        this.connectionTracker.recordSuccess('api', latencyMs)
      }

      if (this.enableCircuitBreaker) {
        this.circuitBreakerAPI.recordSuccess()
      }

      this.info.activeConnection = 'api'
      return data
    } catch (error) {
      if (this.enableConnectionIntelligence) {
        this.connectionTracker.recordFailure('api')
      }

      if (this.enableCircuitBreaker) {
        this.circuitBreakerAPI.recordFailure()
      }

      this.logger.debug('Failed to read API status', error)
      throw error
    }
  }

  /**
   * Get basic device info (universal settings retrieval)
   * Returns: battery, firmware, device-specific settings, etc.
   * Command: 0x57 0x02 (BLE), 'getBasicInfo' (API)
   *
   * Example usage:
   *   const info = await device.getBasicInfo();
   *   console.log(info);
   *
   * Returns a CommandResult object with device info fields.
   */
  async getBasicInfo(): Promise<CommandResult> {
    // Prefer BLE if available
    if (this.hasBLE()) {
      return this.sendBLECommand(DEVICE_COMMANDS.RELAY.GET_BASIC_INFO)
    }
    // Fallback to API if available
    if (this.hasAPI()) {
      return this.sendAPICommand('getBasicInfo')
    }
    throw new Error('No available connection for getBasicInfo')
  }

  /**
   * Universal mode setting command
   * BLE: 0x57 0x03 [modeByte]
   * API: 'setMode' (if available)
   * @param mode - Mode value (number or string, per-device enum recommended)
   *
   * Example usage:
   * await device.setMode('auto')
   * await device.setMode(1)
   *
   * Returns a CommandResult object indicating success and mode info.
   */
  async setMode(mode: number | string): Promise<CommandResult> {
    // TODO: Extend with per-device mode enums/types as needed
    if (this.hasBLE()) {
      // BLE expects [0x57, 0x03, modeByte]
      const modeByte = typeof mode === 'number'
        ? mode
        : Number.parseInt(mode as string, 10)
      return this.sendBLECommand([0x57, 0x03, modeByte])
    }
    if (this.hasAPI()) {
      // API expects 'setMode' command, parameter may be device-specific
      return this.sendAPICommand('setMode', { mode })
    }
    throw new Error('No available connection for setMode')
  }

  /**
   * Update device information
   */
  updateInfo(newInfo: Partial<DeviceInfo>): void {
    this.info = {
      ...this.info,
      ...newInfo,
    }
    this.emit('info-updated', this.info)
  }

  /**
   * Set preferred connection type
   */
  setPreferredConnection(type: ConnectionType): void {
    this.preferredConnection = type
    this.logger.info(`Preferred connection set to ${type}`)
  }

  /**
   * Enable or disable fallback
   */
  setFallbackEnabled(enabled: boolean): void {
    this.enableFallback = enabled
    this.logger.info(`Fallback ${enabled ? 'enabled' : 'disabled'}`)
  }

  /**
   * Enable or disable connection intelligence
   */
  setConnectionIntelligenceEnabled(enabled: boolean): void {
    this.enableConnectionIntelligence = enabled
    this.logger.info(`Connection intelligence ${enabled ? 'enabled' : 'disabled'}`)
  }

  /**
   * Enable or disable circuit breaker
   */
  setCircuitBreakerEnabled(enabled: boolean): void {
    this.enableCircuitBreaker = enabled
    this.logger.info(`Circuit breaker ${enabled ? 'enabled' : 'disabled'}`)
  }

  /**
   * Enable or disable retry logic
   */
  setRetryEnabled(enabled: boolean): void {
    this.enableRetry = enabled
    this.logger.info(`Retry logic ${enabled ? 'enabled' : 'disabled'}`)
  }

  /**
   * Get connection tracker for this device
   */
  getConnectionTracker(): ConnectionTracker {
    return this.connectionTracker
  }

  /**
   * Get circuit breaker for BLE
   */
  getCircuitBreakerBLE() {
    return this.circuitBreakerBLE
  }

  /**
   * Get circuit breaker for API
   */
  getCircuitBreakerAPI() {
    return this.circuitBreakerAPI
  }

  /**
   * Register a custom fallback handler
   */
  registerFallbackHandler(
    handler: FallbackHandler,
    options?: FallbackHandlerOptions,
  ): string {
    return this.fallbackHandlerManager.register(handler, options)
  }

  /**
   * Unregister a fallback handler
   */
  unregisterFallbackHandler(id: string): boolean {
    return this.fallbackHandlerManager.unregister(id)
  }

  /**
   * Get fallback handler manager
   */
  getFallbackHandlerManager(): FallbackHandlerManager {
    return this.fallbackHandlerManager
  }
}

/**
 * Device Manager for managing multiple devices
 */
export class DeviceManager extends EventEmitter {
  private devices: Map<string, SwitchBotDevice> = new Map()
  private logger: Logger

  constructor(logLevel?: number) {
    super()
    this.logger = new Logger('DeviceManager', logLevel)
  }

  /**
   * Add a device to the manager
   */
  add(device: SwitchBotDevice): void {
    const id = device.getId()

    if (this.devices.has(id)) {
      this.logger.warn(`Device ${id} already exists, replacing`)
    }

    this.devices.set(id, device)
    this.emit('device-added', device)
    this.logger.info(`Added device: ${device.getName()} (${id})`)
  }

  /**
   * Remove a device from the manager
   */
  remove(deviceId: string): boolean {
    const device = this.devices.get(deviceId)

    if (device) {
      this.devices.delete(deviceId)
      this.emit('device-removed', device)
      this.logger.info(`Removed device: ${deviceId}`)
      return true
    }

    return false
  }

  /**
   * Get a device by ID
   */
  get(deviceId: string): SwitchBotDevice | undefined {
    return this.devices.get(deviceId)
  }

  /**
   * Get all devices
   */
  list(): SwitchBotDevice[] {
    return [
      ...this.devices.values(),
    ]
  }

  /**
   * Get devices filtered by type
   */
  getByType(deviceType: string): SwitchBotDevice[] {
    return this.list().filter(device => device.getDeviceType() === deviceType)
  }

  /**
   * Get device by MAC address
   */
  getByMAC(mac: string): SwitchBotDevice | undefined {
    return this.list().find(device => device.getMAC() === mac)
  }

  /**
   * Check if device exists
   */
  has(deviceId: string): boolean {
    return this.devices.has(deviceId)
  }

  /**
   * Get device count
   */
  count(): number {
    return this.devices.size
  }

  /**
   * Clear all devices
   */
  clear(): void {
    this.devices.clear()
    this.emit('devices-cleared')
    this.logger.info('All devices cleared')
  }

  /**
   * Get all device IDs
   */
  getIds(): string[] {
    return [
      ...this.devices.keys(),
    ]
  }

  /**
   * Get devices as an object keyed by ID
   */
  toObject(): Record<string, SwitchBotDevice> {
    return Object.fromEntries(this.devices.entries())
  }
}

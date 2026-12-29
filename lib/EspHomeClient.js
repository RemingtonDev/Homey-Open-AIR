'use strict';

const EventEmitter = require('events');
const ModernAdapter = require('./adapters/ModernAdapter');
const LegacyAdapter = require('./adapters/LegacyAdapter');
const { ESPHOME, LINK, RECONNECT } = require('./constants');
const { clampFanSpeed, delay, isValveOrCover } = require('./utils');
const diagnostics = require('./runtimeDiagnostics');
const classifyConnectionError = require('./classifyConnectionError');

const AUTH_ERRORS = new Set(['invalid_password', 'invalid_encryption_key', 'auth_failed', 'encryption_failed']);

/**
 * ESPHome Native API client wrapper for Homey
 *
 * Orchestrates connection (with automatic version fallback), reconnection,
 * command queuing, and entity queries.  All library-specific logic lives
 * in ModernAdapter / LegacyAdapter.
 *
 * Version compatibility:
 * - ModernAdapter  (esphome-client, hjdhjd v1.2.x): ESPHome 2025.10+ / 2026.x
 * - LegacyAdapter  (@2colors/esphome-native-api 1.2.9): ESPHome 2023.x
 */
class EspHomeClientWrapper extends EventEmitter {

  // Static cache to remember which API version works for each device
  static apiVersionCache = new Map();

  constructor(options = {}) {
    super();
    this.host = options.host;
    this.port = options.port || ESPHOME.DEFAULT_PORT;
    this.encryptionKey = options.encryptionKey || null;
    this.password = options.password || null;
    this.isControlType = options.isControlType;
    this.adapter = null;
    this.entities = new Map();
    this.connected = false;
    this.logger = options.logger || console;
    this.reconnectAttempts = 0;
    this.autoReconnect = options.autoReconnect !== false;
    this._retryReason = null;
    this._connecting = null;
    this._pendingAdapter = null;
    this.reconnectTimer = null;
    this.intentionalDisconnect = false;
    this.apiVersion = null; // 'modern' or 'legacy'
    this.deviceKey = `${this.host}:${this.port}`;
    this._commandQueue = Promise.resolve();
    this._connectGeneration = 0;
    this.diagnosticsLabel = options.diagnosticsLabel || 'runtime';
    this.diagnosticsDevice = options.diagnosticsDevice;
    this.currentAttemptId = null;
    this.connectionPhase = 'idle';
    this._linkWatch = null;
    this._linkWatchStartedAt = null;
    this._pingSentAt = null;

    this._updateDiagnosticContext();
  }

  /**
   * Build the options object passed to adapters.
   */
  _adapterOptions() {
    return {
      host: this.host,
      port: this.port,
      encryptionKey: this.encryptionKey,
      password: this.password,
      logger: this.logger,
      diagnosticsAttemptId: this.currentAttemptId,
      diagnosticsLabel: this.diagnosticsLabel,
      onDiagnostic: (event, details) => this._recordDiagnostic(event, details),
    };
  }

  _recordDiagnostic(event, details = {}) {
    // The adapter and wrapper share this sink. Avoid rotating out the start
    // of an outage with a dozen lines per minute for every offline device.
    // Success resets the count before recording the new session.
    if (this.reconnectAttempts > RECONNECT.DETAILED_ATTEMPTS
      && event !== 'wrapper_reconnect_pending' && !this.intentionalDisconnect) return;
    diagnostics.record(event, {
      deviceKey: this.deviceKey,
      device: this.diagnosticsDevice,
      label: this.diagnosticsLabel,
      attemptId: this.currentAttemptId,
      apiVersion: this.apiVersion,
      phase: this.connectionPhase,
      connected: this.connected,
      ...details,
    });
  }

  _updateDiagnosticContext(extra = {}) {
    diagnostics.setConnectionContext(this.deviceKey, {
      label: this.diagnosticsLabel,
      host: this.host,
      port: this.port,
      hasEncryptionKey: Boolean(this.encryptionKey),
      hasPassword: Boolean(this.password),
      apiVersion: this.apiVersion,
      connected: this.connected,
      intentionalDisconnect: this.intentionalDisconnect,
      reconnectAttempts: this.reconnectAttempts,
      attemptId: this.currentAttemptId,
      phase: this.connectionPhase,
      ...extra,
    });
  }

  _emitErrorSafely(error, details = {}) {
    this._recordDiagnostic('wrapper_error', {
      error,
      ...details,
    });

    if (this.listenerCount('error') > 0) {
      this.emit('error', error);
      return;
    }

    this.logger.error('Unhandled wrapper error (no listeners attached):', error);
  }

  /**
   * Connect to the ESPHome device with automatic version fallback.
   */
  connect() {
    if (this._connecting) return this._connecting;
    if (this.connected) return Promise.resolve();
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.intentionalDisconnect = false;
    const generation = ++this._connectGeneration;
    const finish = (error) => {
      if (generation !== this._connectGeneration || this.intentionalDisconnect) return;
      this._connecting = null;
      if (error && this.reconnectAttempts) {
        this._recordDiagnostic('wrapper_reconnect_attempt_failed', { error });
      }
      if (!this.connected) this._scheduleReconnect(error);
    };
    this._connecting = this._connectOnce(generation).then(
      () => finish(),
      error => { finish(error); throw error; },
    );
    return this._connecting;
  }

  async _connectOnce(generation) {
    this.logger.log(`connect() called for ${this.host}:${this.port}`);
    this.currentAttemptId = diagnostics.nextAttemptId('esphome');
    this.connectionPhase = 'connect_start';
    this._recordDiagnostic('wrapper_connect_start', {
      cachedVersion: EspHomeClientWrapper.apiVersionCache.get(this.deviceKey) || null,
    });
    this._updateDiagnosticContext();

    const cachedVersion = EspHomeClientWrapper.apiVersionCache.get(this.deviceKey);

    const versions = cachedVersion
      ? [cachedVersion]
      : ['modern', 'legacy'];

    const errorTypeRank = (errorType) => {
      switch (errorType) {
        case 'invalid_encryption_key':
        case 'invalid_password':
          return 100;
        case 'auth_failed':
          return 90;
        case 'encryption_failed':
          return 80;
        case 'connection_refused':
        case 'host_not_found':
        case 'host_unreachable':
          return 70;
        case 'timeout':
          return 10;
        default:
          return 0;
      }
    };

    let lastError = null;
    let bestError = null;
    let bestErrorType = null;
    let bestErrorRank = -1;

    for (const version of versions) {
      // Clear stale data from any previous attempt
      this.entities.clear();
      this.connectionPhase = `connect_${version}`;
      this._recordDiagnostic('wrapper_connect_attempt', {
        version,
        cachedVersion: cachedVersion || null,
      });
      this._updateDiagnosticContext();

      const adapter = version === 'modern'
        ? new ModernAdapter(this._adapterOptions())
        : new LegacyAdapter(this._adapterOptions());

      this._pendingAdapter = adapter;
      let result;
      try {
        result = await adapter.connect(!cachedVersion);
      } catch (error) {
        result = { success: false, error: error.message, errorType: classifyConnectionError(error) };
      } finally {
        if (this._pendingAdapter === adapter) this._pendingAdapter = null;
      }
      if (generation !== this._connectGeneration || this.intentionalDisconnect) {
        throw new Error('Connection attempt cancelled');
      }

      if (result.success) {
        this.adapter = adapter;
        this.apiVersion = version;
        this.connected = true;
        const retries = this.reconnectAttempts;
        this.reconnectAttempts = 0;
        this.connectionPhase = 'connected';

        // Share the adapter's entity store by reference
        this.entities = adapter.entities;

        // A legacy handshake can succeed with sensors alone on a modern
        // valve. Trust a protocol only once it exposes this driver's control.
        if (this.getEntities().some(entity => this.isControlType?.(entity.type))) {
          EspHomeClientWrapper.apiVersionCache.set(this.deviceKey, version);
        } else {
          EspHomeClientWrapper.apiVersionCache.delete(this.deviceKey);
        }
        this.logger.log(`Successfully connected using ${version} API`);
        this._recordDiagnostic('wrapper_connect_success', {
          version,
          retries,
          entityCount: this.entities.size,
        });
        this._updateDiagnosticContext();

        this._wireAdapterEvents(adapter, retries);
        this._startLinkWatch(adapter);
        this.emit('connected');
        return;
      }

      // Clean up failed adapter
      adapter.disconnect();

      const failureError = result.error;
      const failureErrorType = result.errorType || null;
      const failureErrorRank = errorTypeRank(failureErrorType);

      lastError = failureError;

      if (
        failureErrorRank > bestErrorRank
        || (failureErrorRank === bestErrorRank && failureErrorRank > 0)
      ) {
        bestError = failureError;
        bestErrorType = failureErrorType;
        bestErrorRank = failureErrorRank;
      }

      this.logger.log(`${version} API failed: ${failureError}`);
      this._recordDiagnostic('wrapper_connect_failure', {
        version,
        error: failureError,
        errorType: failureErrorType,
      });
    }

    const err = new Error(bestError || lastError || 'Failed to connect with any API version');
    err.errorType = bestErrorType || null;
    this.connectionPhase = 'connect_failed';
    this._updateDiagnosticContext({
      lastError: err.message,
      lastErrorType: err.errorType || null,
    });
    throw err;
  }

  /**
   * Forward events from the active adapter to this wrapper.
   */
  _wireAdapterEvents(adapter, retries = 0) {
    const connectedAt = Date.now();
    adapter.on('entityDiscovered', (entityInfo) => {
      if (this.adapter !== adapter || this.intentionalDisconnect) return;
      // Cached connections return before discovery is complete.
      if (this.isControlType?.(entityInfo.type)) {
        EspHomeClientWrapper.apiVersionCache.set(this.deviceKey, this.apiVersion);
      }
      this.emit('entityDiscovered', entityInfo);
    });

    adapter.on('stateChanged', (data) => {
      if (this.adapter !== adapter || this.intentionalDisconnect) return;
      this.emit('stateChanged', data);
    });

    adapter.on('deviceInfo', (info) => {
      if (this.adapter !== adapter || this.intentionalDisconnect) return;
      this.emit('deviceInfo', info);
    });

    adapter.on('connected', () => {
      if (this.adapter !== adapter || this.intentionalDisconnect) return;
      this.logger.log('Adapter reported reconnect (library-level)');
      this.connected = true;
      this.reconnectAttempts = 0;
      this.connectionPhase = 'connected';
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this._recordDiagnostic('wrapper_adapter_connected');
      this._updateDiagnosticContext();
      this.emit('connected');
    });

    adapter.on('disconnected', () => {
      if (this.adapter !== adapter || this.intentionalDisconnect) return;
      this.logger.log('Adapter reported disconnect');
      // Short-lived successes on a flapping link should not restart the
      // five-second retry loop. Check the duration without another timer.
      if (Date.now() - connectedAt < RECONNECT.STABLE_CONNECTION_MS) {
        this.reconnectAttempts = retries;
      } else {
        this._retryReason = null;
      }
      this.connected = false;
      this.connectionPhase = this.intentionalDisconnect ? 'disconnecting' : 'disconnected';
      this._recordDiagnostic('wrapper_adapter_disconnected', {
        intentionalDisconnect: this.intentionalDisconnect,
      });
      this._updateDiagnosticContext();
      this._stopLinkWatch();
      // The wrapper owns reconnects. Retire the old adapter before it can
      // emit a library-level reconnect with stale entity mappings.
      this.adapter = null;
      this._commandQueue = Promise.resolve();
      this.entities = new Map();
      adapter.removeAllListeners();
      try { adapter.disconnect(); }
      catch (error) { this.logger.error('Failed to retire disconnected adapter:', error); }
      this.emit('disconnected');

      if (!this.intentionalDisconnect) {
        this._scheduleReconnect();
      }
    });

    adapter.on('error', (error) => {
      if (this.adapter !== adapter || this.intentionalDisconnect) return;
      this.logger.error('Adapter error:', error.message || error);
      this._emitErrorSafely(error, {
        source: 'adapter',
      });
    });
  }

  /**
   * A device can drop a connection without the socket noticing, and the
   * library only answers the device's own pings. Without this check the link
   * stays silently dead until the next command is sent.
   */
  _startLinkWatch(adapter) {
    this._stopLinkWatch();
    if (typeof adapter.sendPing !== 'function') return;
    this._linkWatchStartedAt = Date.now();
    this._linkWatch = setInterval(() => this._checkLink(adapter), LINK.CHECK_INTERVAL_MS);
    this._linkWatch.unref?.();
  }

  _stopLinkWatch() {
    clearInterval(this._linkWatch);
    this._linkWatch = null;
    this._pingSentAt = null;
  }

  _checkLink(adapter) {
    if (this.adapter !== adapter || !this.connected) return;

    const now = Date.now();
    const quietMs = now - Math.max(adapter.lastReceivedAt || 0, this._linkWatchStartedAt);
    if (quietMs < LINK.QUIET_MS) {
      this._pingSentAt = null;
      return;
    }

    if (this._pingSentAt === null) {
      this._pingSentAt = now;
      this._recordDiagnostic('link_quiet_ping', { quietMs });
      try {
        adapter.sendPing();
      } catch (error) {
        this.logger.error('Failed to ping quiet device:', error);
      }
      return;
    }

    // A ping on a dead socket usually fails by itself. On a socket the library
    // has already closed it is dropped silently, so only this timeout ends it.
    if (now - this._pingSentAt < LINK.PING_TIMEOUT_MS) return;
    this._recordDiagnostic('link_ping_unanswered', { quietMs });
    adapter.emit('disconnected');
  }

  /**
   * Disconnect from the ESPHome device.
   */
  disconnect() {
    this._connectGeneration++;
    this.intentionalDisconnect = true;
    this._connecting = null;
    this.connectionPhase = 'disconnecting';
    this._recordDiagnostic('wrapper_disconnect_start');
    this._updateDiagnosticContext();
    this._stopLinkWatch();

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const adapter = this.adapter || this._pendingAdapter;
    this._pendingAdapter = null;
    if (adapter) {
      try {
        adapter.disconnect();
      } catch (error) {
        this.logger.error('Adapter disconnect failed:', error);
        this._recordDiagnostic('wrapper_disconnect_error', { error });
      }
      adapter.removeAllListeners();
      this.adapter = null;
    }

    this.connected = false;
    this._commandQueue = Promise.resolve();
    this.entities = new Map();
    this.connectionPhase = 'idle';
    this._recordDiagnostic('wrapper_disconnect_complete');
    this._updateDiagnosticContext();
  }

  /**
   * Retry both startup and established connections. The timer only starts
   * after the preceding handshake (including protocol fallback) has settled.
   */
  _scheduleReconnect(error) {
    if (!this.autoReconnect || this.intentionalDisconnect || this.connected
      || this._connecting || this.reconnectTimer) return;

    const failed = this.reconnectAttempts;
    const auth = AUTH_ERRORS.has(error?.errorType);
    const delay = auth ? RECONNECT.AUTH_BACKOFF_MS
      : Math.min(RECONNECT.INITIAL_DELAY_MS * 2 ** failed, RECONNECT.MAX_BACKOFF_MS);
    const jitter = delay >= RECONNECT.MAX_BACKOFF_MS
      ? Math.round((2 * Math.random() - 1) * RECONNECT.JITTER_MS) : 0;
    const reconnectDelay = delay + jitter;
    const reason = auth ? 'auth' : 'offline';
    const changed = reason !== this._retryReason;
    this._retryReason = reason;
    this.reconnectAttempts = failed + 1;
    this.connectionPhase = 'reconnect_scheduled';
    if (failed >= RECONNECT.DETAILED_ATTEMPTS
      && (changed || (failed - RECONNECT.DETAILED_ATTEMPTS) % RECONNECT.SUMMARY_INTERVAL === 0)) {
      this._recordDiagnostic('wrapper_reconnect_pending', { failed, reason, reconnectDelay });
    }
    this._recordDiagnostic('wrapper_reconnect_scheduled', {
      reconnectDelay,
      reconnectAttempt: this.reconnectAttempts,
    });
    this._updateDiagnosticContext();

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.intentionalDisconnect || this.connected) return;
      this.connectionPhase = 'reconnecting';
      this._recordDiagnostic('wrapper_reconnect_attempt', {
        reconnectAttempt: this.reconnectAttempts,
      });
      this._updateDiagnosticContext();
      // connect() already recorded the failure and scheduled the next retry.
      return this.connect().catch(() => {});
    }, reconnectDelay);
    if (changed && error) this.emit('retrying', reason);
  }

  /**
   * Queue a command to serialize execution and prevent racing.
   */
  _queueCommand(fn) {
    // Queued commands belong to the connection that accepted them. Entity
    // keys can be reused after a reconnect, including the re-home button.
    const adapter = this.adapter;
    const result = this._commandQueue.then(() => {
      if (!adapter || this.adapter !== adapter || !this.connected) {
        throw new Error('Not connected to device');
      }
      return fn();
    });
    // Report failure to this caller, but keep the serial queue usable.
    this._commandQueue = result.catch(err => this.logger.error('Queued command failed:', err));
    return result;
  }

  /**
   * Set fan state (on/off and optionally speed).
   */
  async setFanState(key, options = {}) {
    return this._queueCommand(async () => {
      const entityInfo = this.entities.get(key);
      if (!entityInfo || entityInfo.type !== 'fan') {
        throw new Error(`Fan entity with key ${key} not found`);
      }

      const command = {};
      if (typeof options.state === 'boolean') {
        command.state = options.state;
      }
      if (typeof options.speed === 'number') {
        command.speedLevel = clampFanSpeed(options.speed);
      }

      await this.adapter.sendFanCommand(key, command);
    });
  }

  /**
   * Set valve position (0 = closed, 1 = open).
   */
  async setValvePosition(key, position) {
    return this._queueCommand(async () => {
      const entityInfo = this.entities.get(key);
      if (!entityInfo || !isValveOrCover(entityInfo.type)) {
        throw new Error(`Valve entity with key ${key} not found`);
      }

      await this.adapter.sendValveCommand(key, { position });
    });
  }

  /**
   * Press a button entity.
   */
  async pressButton(key) {
    return this._queueCommand(async () => {
      const entityInfo = this.entities.get(key);
      if (!entityInfo || entityInfo.type !== 'button') {
        throw new Error(`Button entity with key ${key} not found`);
      }

      await this.adapter.sendButtonCommand(key);
    });
  }

  // --- Entity query helpers ---

  getEntities() {
    return Array.from(this.entities.values());
  }

  getEntityByKey(key) {
    return this.entities.get(key);
  }

  /**
   * Time of the last ping exchange. The library stays silent when a connected
   * socket closes cleanly, so this is the liveness signal for a quiet link.
   */
  get lastHeartbeatAt() {
    return this.adapter?.lastHeartbeatAt ?? null;
  }

  // --- Static methods ---

  /**
   * Test connection to a device (used during pairing).
   * Tries both API versions automatically.
   */
  static async testConnection(host, port, encryptionKey, password, logger = console, diagnosticsLabel = 'connection-test') {
    logger.log('=== EspHomeClient.testConnection START ===');
    logger.log(`Host: ${host}, Port: ${port}`);

    const wrapper = new EspHomeClientWrapper({
      host,
      port,
      autoReconnect: false,
      encryptionKey: encryptionKey || null,
      password: password || null,
      diagnosticsLabel,
      logger: {
        log: (...args) => logger.log('[EspHomeClient]', ...args),
        error: (...args) => logger.error('[EspHomeClient]', ...args),
      },
    });

    wrapper.on('error', (err) => {
      logger.error('[EspHomeClient] Error during test:', err.message);
    });

    try {
      // Pair and Repair must be able to negotiate again after a device or
      // firmware change. Only the runtime driver can confirm the control.
      EspHomeClientWrapper.apiVersionCache.delete(wrapper.deviceKey);
      await wrapper.connect();

      await delay(ESPHOME.TEST_CONNECTION_WAIT_MS);

      const entities = wrapper.getEntities();
      logger.log(`Found ${entities.length} entities using ${wrapper.apiVersion} API`);

      wrapper.disconnect();
      logger.log('=== EspHomeClient.testConnection SUCCESS ===');

      return {
        success: true,
        entities,
        apiVersion: wrapper.apiVersion,
      };
    } catch (error) {
      logger.error('[EspHomeClient] Connection failed:', error.message);
      wrapper.disconnect();
      logger.log('=== EspHomeClient.testConnection FAILED ===');

      return {
        success: false,
        error: error.message,
        errorType: error.errorType || null,
      };
    }
  }

  /**
   * Clear the API version cache (useful for testing).
   */
  static clearVersionCache() {
    EspHomeClientWrapper.apiVersionCache.clear();
  }

}

module.exports = EspHomeClientWrapper;

'use strict';

const EventEmitter = require('events');
const { ESPHOME } = require('../constants');
const classifyConnectionError = require('../classifyConnectionError');

// Cache for the dynamically imported ESM module
let _espHomeClientModule = null;

async function getEspHomeClientModule() {
  if (!_espHomeClientModule) {
    _espHomeClientModule = await import('esphome-client');
  }
  return _espHomeClientModule;
}

// ESPHome uses proto3: zero/false scalars are omitted from a state message, and
// esphome-client leaves them undefined. A key-only valve packet is a valid
// Closed/Idle report, so the documented defaults must be restored here, the
// only place that knows a message was actually received.
const STATE_DEFAULTS = {
  valve: { position: 0, currentOperation: 0 },
  cover: { position: 0, currentOperation: 0 },
  binary_sensor: { state: false, missingState: false },
  sensor: { state: 0, missingState: false },
  fan: { state: false },
};

function applyStateDefaults(type, data) {
  // missing_state means the sensor has no reading: state must stay unknown.
  if ((type === 'binary_sensor' || type === 'sensor') && data.missingState) return { ...data };
  return { ...STATE_DEFAULTS[type], ...data };
}

// A fan without speed support never sends speed_level, so its absence only
// means 0 once discovery confirms that the fan supports speed.
function applyFanSpeedDefault(state, entity) {
  if (entity.supportsSpeed && state.speedLevel === undefined) state.speedLevel = 0;
}

/**
 * Adapter for the modern esphome-client library (hjdhjd)
 * Works with ESPHome 2025.10+ / 2026.x
 */
class ModernAdapter extends EventEmitter {

  constructor(options) {
    super();
    this.host = options.host;
    this.port = options.port;
    this.encryptionKey = options.encryptionKey;
    this.password = options.password;
    this.logger = options.logger;
    this.diagnosticsAttemptId = options.diagnosticsAttemptId || null;
    this.diagnosticsLabel = options.diagnosticsLabel || 'runtime';
    this.onDiagnostic = options.onDiagnostic || null;
    this.lastHeartbeatAt = null;
    this.lastReceivedAt = null;
    this.client = null;
    this._cancelled = false;
    this._cancelConnect = null;
    this.entities = new Map();
    this._entityIdToKey = new Map();
    this._keyToEntityId = new Map();
    this._pendingStates = new Map();
  }

  _recordDiagnostic(event, details = {}) {
    if (this.onDiagnostic) {
      this.onDiagnostic(event, {
        adapter: 'modern',
        attemptId: this.diagnosticsAttemptId,
        label: this.diagnosticsLabel,
        ...details,
      });
    }
  }

  _emitErrorSafely(error, details = {}) {
    this._recordDiagnostic('modern_adapter_error', {
      error,
      ...details,
    });

    if (this.listenerCount('error') > 0) {
      this.emit('error', error);
      return;
    }

    this.logger.error('Modern adapter error with no listeners attached:', error);
  }

  /**
   * Connect to the ESPHome device using the modern library.
   * @param {boolean} waitForEntities - Whether to wait for entity discovery
   * @returns {{ success: boolean, entities?: EntityInfo[], error?: string }}
   */
  async connect(waitForEntities = true) {
    this._cancelled = false;
    const version = 'modern';
    this.logger.log(`Trying connection with ${version} API (esphome-client)...`);
    this._recordDiagnostic('modern_connect_start', {
      waitForEntities,
    });

    let EspHomeClient;
    try {
      const mod = await getEspHomeClientModule();
      EspHomeClient = mod.EspHomeClient;
    } catch (importErr) {
      this.logger.error(`Failed to import esphome-client: ${importErr.message}`);
      return { success: false, error: `Import failed: ${importErr.message}` };
    }

    if (this._cancelled) return { success: false, error: 'Connection cancelled' };

    const clientOptions = {
      clientId: 'Homey Open AIR',
      host: this.host,
      port: this.port,
    };

    if (this.encryptionKey) {
      clientOptions.psk = this.encryptionKey;
    }

    clientOptions.logger = {
      debug: () => {},
      info: (...args) => this.logger.log(`[${version}]`, ...args),
      warn: (...args) => {
        this.logger.log(`[${version}] WARN:`, ...args);
        this._recordDiagnostic('modern_library_warning', { message: args.map(String).join(' ') });
      },
      // Some library failures only reach this logger, such as a frame that
      // fails to decrypt on a connected socket and is discarded.
      error: (...args) => {
        this.logger.error(`[${version}]`, ...args);
        this._recordDiagnostic('modern_library_error', { message: args.map(String).join(' ') });
      },
    };

    const client = new EspHomeClient(clientOptions);

    return new Promise((resolveAttempt) => {
      let resolved = false;
      let discoveryTimer;
      const resolve = result => {
        clearTimeout(discoveryTimer);
        this._cancelConnect = null;
        resolveAttempt(result);
      };

      const timeout = setTimeout(() => {
        if (resolved) return;
        resolved = true;
        client.removeAllListeners();
        try { client.disconnect(); } catch (_) { /* ignore */ }
        this._recordDiagnostic('modern_connect_timeout', {
          waitForEntities,
        });
        resolve({ success: false, error: 'Connection timeout', errorType: 'timeout' });
      }, ESPHOME.CONNECTION_TIMEOUT_MS);

      this._cancelConnect = () => {
        resolved = true;
        clearTimeout(timeout);
        client.removeAllListeners();
        resolve({ success: false, error: 'Connection cancelled' });
        client.disconnect();
      };

      // Disconnect & error handlers
      client.on('disconnect', (reason) => {
        this.logger.log(`[${version}] Disconnected: ${reason || 'unknown'}`);
        this._recordDiagnostic('modern_disconnected', { reason: reason || 'unknown' });
        if (!resolved) {
          resolved = true;
          clearTimeout(timeout);
          try { client.disconnect(); } catch (_) { /* ignore */ }
          const errorType = classifyConnectionError(reason || '');
          resolve({ success: false, error: reason || 'Disconnected', errorType });
          return;
        }
        this.emit('disconnected');
      });

      client.on('error', (error) => {
        this.logger.error(`[${version}] Error:`, error.message || error);
        this._recordDiagnostic('modern_connect_error', { error });
        if (!resolved) {
          resolved = true;
          clearTimeout(timeout);
          try { client.disconnect(); } catch (_) { /* ignore */ }
          const errorType = classifyConnectionError(error);
          resolve({ success: false, error: error.message || String(error), errorType });
          return;
        }
        this._emitErrorSafely(error, {
          source: 'client',
        });
      });

      client.on('heartbeat', () => {
        this.lastHeartbeatAt = Date.now();
        this.lastReceivedAt = this.lastHeartbeatAt;
      });

      client.on('deviceInfo', (info) => {
        this.logger.log(`[${version}] Device: ${info.name} v${info.esphomeVersion}`);
        if (resolved) {
          this.emit('deviceInfo', info);
        }
      });

      // State handlers (attached early so initial states are captured)
      const stateTypes = ['fan', 'sensor', 'binary_sensor', 'switch', 'climate', 'light', 'cover', 'valve', 'number', 'select', 'text', 'button'];
      for (const type of stateTypes) {
        client.on(type, (data) => {
          this._handleStateChange(type, data);
        });
      }

      // Either event can arrive first. Share one cancellable discovery wait.
      const finishConnect = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeout);
        this.client = client;
        this._recordDiagnostic('modern_connect_success', {
          entityCount: this.entities.size,
        });
        resolve({ success: true, entities: Array.from(this.entities.values()) });
      };
      const ready = () => {
        if (resolved || discoveryTimer) return;
        if (waitForEntities) discoveryTimer = setTimeout(finishConnect, ESPHOME.ENTITY_DISCOVERY_WAIT_MS);
        else finishConnect();
      };

      client.on('entities', (entities) => {
        this.logger.log(`[${version}] Discovered ${entities.length} entities`);
        for (const entity of entities) this._handleEntityDiscovered(entity);
        ready();
      });

      // Fallback: if connect fires but entities never does
      client.on('connect', (encrypted) => {
        this.logger.log(`[${version}] Connected! (encrypted: ${encrypted})`);
        if (this.client === client) this.emit('connected');
        else ready();
      });

      client.connect();
    });
  }

  disconnect() {
    this._cancelled = true;
    this._cancelConnect?.();
    if (this.client) {
      try {
        this.client.removeAllListeners();
        this.client.disconnect();
      } catch (error) {
        this.logger.log(`Disconnect error (suppressed): ${error.message}`);
      }
      this.client = null;
    }
    this.entities.clear();
    this._entityIdToKey.clear();
    this._keyToEntityId.clear();
    this._pendingStates.clear();
  }

  /**
   * Handle entity discovery — adapts modern entity format to internal format.
   */
  _handleEntityDiscovered(entity) {
    const entityType = (entity.type || 'unknown').toLowerCase().replace(/ /g, '_');
    const numericKey = entity.key;
    const entityId = `${entityType}-${entity.objectId}`;

    const entityInfo = {
      key: numericKey,
      name: entity.name,
      type: entityType,
      objectId: entity.objectId,
      config: entity,
      entity: null,
      state: entity.state || null,
    };

    const pendingState = this._pendingStates.get(numericKey);
    if (pendingState) {
      if (entityType === 'fan') applyFanSpeedDefault(pendingState, entity);
      entityInfo.state = pendingState;
      this._pendingStates.delete(numericKey);
    }

    if (entity.supportedSpeedCount !== undefined) {
      entityInfo.config.supportedSpeedCount = entity.supportedSpeedCount;
    }

    this.entities.set(numericKey, entityInfo);
    this._entityIdToKey.set(entityId, numericKey);
    this._keyToEntityId.set(numericKey, entityId);
    this.logger.log(`Entity: ${entity.name} (${entityType}, key: ${numericKey}, id: ${entityId})`);

    this.emit('entityDiscovered', entityInfo);
  }

  /**
   * Handle state changes — normalizes modern state data.
   */
  _handleStateChange(type, data) {
    this.lastReceivedAt = Date.now();
    const entityId = data.entity;
    const numericKey = data.key;
    const normalizedState = applyStateDefaults(type, data);

    const entityInfo = this.entities.get(numericKey);
    if (!entityInfo) {
      // Some ESPHome versions can publish the initial state before the
      // entity-list event. Retain it and attach it when discovery completes.
      this._pendingStates.set(numericKey, normalizedState);
      this.logger.log(`State change for unknown entity: ${entityId} (key: ${numericKey})`);
      this._recordDiagnostic('modern_state_unknown_entity', { type, entity: entityId });
      return;
    }

    if (type === 'fan') applyFanSpeedDefault(normalizedState, entityInfo.config);

    entityInfo.state = normalizedState;
    this.emit('stateChanged', { type, entity: entityInfo, state: normalizedState });
  }

  /**
   * Ask the device to answer, which arrives as a heartbeat.
   */
  sendPing() {
    this.client.sendPing();
  }

  /**
   * Send a fan command via the modern library.
   */
  sendFanCommand(entityKey, command) {
    const entityId = this._keyToEntityId.get(entityKey);
    if (!entityId) {
      throw new Error(`No entity ID mapping for key ${entityKey}`);
    }
    this.logger.log(`Sending modern fan command to ${entityId}:`, command);
    this.client.sendFanCommand(entityId, command);
  }

  /**
   * Send a valve command via the modern library.
   * @param {number} entityKey - Numeric entity key
   * @param {Object} command - { position?: number, stop?: boolean }
   */
  sendValveCommand(entityKey, command) {
    const entityId = this._keyToEntityId.get(entityKey);
    if (!entityId) {
      throw new Error(`No entity ID mapping for key ${entityKey}`);
    }

    const entityInfo = this.entities.get(entityKey);
    const entityType = entityInfo?.type?.toLowerCase();

    if (entityType === 'cover') {
      this.logger.log(`Sending modern cover command to ${entityId}:`, command);
      this.client.sendCoverCommand(entityId, command);
    } else {
      this.logger.log(`Sending modern valve command to ${entityId}:`, command);
      this.client.sendValveCommand(entityId, command);
    }
  }

  /**
   * Send a button press command via the modern library.
   * @param {number} entityKey - Numeric entity key
   */
  sendButtonCommand(entityKey) {
    const entityId = this._keyToEntityId.get(entityKey);
    if (!entityId) {
      throw new Error(`No entity ID mapping for key ${entityKey}`);
    }
    this.logger.log(`Sending modern button command to ${entityId}`);
    this.client.sendButtonCommand(entityId);
  }

}

module.exports = ModernAdapter;

'use strict';

const Homey = require('homey');
const EspHomeClient = require('../../lib/EspHomeClient');
const applySlotTitles = require('../../lib/slotTitles');
const { ESPHOME, COMMAND, AUTO_CURVE } = require('../../lib/constants');
const {
  createEntityKeys,
  fixCorruptedDimValue,
  clampDimValue,
  roundToDecimals,
  SENSOR_TYPES,
  extractSensorSlot,
  detectMeasurementType,
  computeCapabilityId,
  getHighestHumidityReading,
  storeConnectionSettings,
} = require('../../lib/utils');

class OpenAirMiniDevice extends Homey.Device {

  async onInit() {
    this.log('Open AIR Mini device has been initialized');

    // Entity key mappings (numeric keys from @2colors/esphome-native-api)
    this.entityKeys = createEntityKeys();
    this._destroyed = false;
    this._slotTitleFlags = {}; // tracks which measurement types have had slot 1 relabeled
    // A capability value can outlive the ESPHome state that produced it.
    // Readings are invalidated when ESPHome reports them missing or disconnects.
    this._invalidHumidityCapabilities = new Set();

    // Auto-curve state
    this._autoCurveTimer = null;
    this._manualOverrideActive = false;
    this._manualOverrideTimestamp = null;
    this._manualOverrideIndefinite = false;

    // Migrate: add measure_fan_speed for devices paired before v1.0.5
    if (!this.hasCapability('measure_fan_speed')) {
      await this.addCapability('measure_fan_speed');
      this.log('Migrated: added measure_fan_speed capability');
    }

    // Migrate: disable auto-curve for devices paired before this version
    if (this.getSetting('auto_curve_enabled') === null) {
      await this.setSettings({ auto_curve_enabled: false });
      this.log('Migrated: set auto_curve_enabled to false for pre-existing device');
    }

    // Fix corrupted dim value immediately (from previous buggy 0-100 scaling)
    await this._fixCorruptedDimValue();

    // Initialize ESPHome client
    await this._initializeClient();
    if (this._destroyed) return;

    // Register capability listeners
    this._registerCapabilityListeners();

    // Start auto fan curve
    this._initAutoCurve();
  }

  /**
   * Initialize the ESPHome client and connect
   */
  async _initializeClient() {
    if (this._destroyed) return;
    const store = this.getStore();
    const settings = this.getSettings();

    const host = store.address || settings.host;
    const port = store.port || settings.port || ESPHOME.DEFAULT_PORT;

    if (!host) {
      this.setUnavailable(this.homey.__('errors.no_host') || 'No host configured');
      return;
    }

    const client = new EspHomeClient({
      host,
      port,
      isControlType: type => type === 'fan',
      encryptionKey: store.encryptionKey || null,
      password: store.password || null,
      diagnosticsLabel: 'open-air-mini-runtime',
      diagnosticsDevice: this.getName(),
      logger: this,
    });

    this.client = client;
    const current = () => !this._destroyed && this.client === client;
    const unavailable = key => {
      if (current()) this.setUnavailable(this.homey.__(key)).catch(this.error.bind(this));
    };

    // Cached connections can deliver entities after 'connected'. Serialize
    // discovery with state replay, and discard work from a retired session.
    let epoch = 0;
    const enqueue = work => {
      const session = epoch;
      const active = () => current() && session === epoch && client.connected;
      this._entityQueue = (this._entityQueue || Promise.resolve()).then(async () => {
        if (!active()) return;
        await work(active);
        if (active() && this.entityKeys.fan !== null && !this.getAvailable()) {
          await this.setAvailable();
        }
      }).catch(error => this.error('Mini discovery/state processing failed:', error));
    };
    const discover = entities => enqueue(async active => {
      for (const entity of entities) {
        if (!active()) return;
        await this._mapEntity(entity);
      }
      for (const entity of entities) {
        if (!active()) return;
        if (entity.state != null) await this._handleStateChange(entity.type, entity, entity.state);
      }
    });

    client.on('connected', () => {
      if (!current()) return;
      epoch++;
      this.entityKeys = createEntityKeys();
      this._invalidateHumidityReadings();
      const entities = client.getEntities();
      if (!entities.some(entity => entity.type === 'fan')) {
        unavailable('errors.no_fan_entity');
        this._scheduleFanDiscovery(client);
      }
      discover(entities);
      enqueue(() => this._fixCorruptedDimValue());
    });
    client.on('disconnected', () => {
      if (!current()) return;
      epoch++;
      this._clearDiscoveryTimer();
      this._invalidateHumidityReadings();
      this._cancelPendingDim?.();
      unavailable('errors.reconnecting');
    });
    client.on('error', error => {
      if (current()) this.error('ESPHome client error:', error);
    });
    client.on('retrying', reason => unavailable(reason === 'auth'
      ? 'errors.retry_auth' : 'errors.reconnecting'));
    client.on('entityDiscovered', entity => discover([entity]));
    client.on('stateChanged', ({ type, entity, state }) => {
      enqueue(() => this._handleStateChange(type, entity, state));
    });

    try {
      await client.connect();
    } catch (error) {
      if (current()) this.error('Failed to connect:', error);
    }
  }

  _clearDiscoveryTimer() {
    clearTimeout(this._discoveryTimer);
    this._discoveryTimer = null;
  }

  // An established connection can deliver sensors without ever listing the
  // fan. Allow late discovery, then retry on the same schedule as the Valve.
  _scheduleFanDiscovery(client) {
    const attempts = this._discoveryAttempts || 0;
    if (this._discoveryTimer || attempts >= ESPHOME.DISCOVERY_RETRIES) return;
    this._discoveryTimer = setTimeout(async () => {
      this._discoveryTimer = null;
      if (this._destroyed || this.client !== client || !client.connected || this.entityKeys.fan !== null) return;
      this._discoveryAttempts = attempts + 1;
      this.log(`Retrying fan discovery (${this._discoveryAttempts}/${ESPHOME.DISCOVERY_RETRIES})`);
      try { await this.reconnect({ recovery: true }); }
      catch (error) { this.error('Fan discovery retry failed:', error); }
    }, ESPHOME.CONNECTION_TIMEOUT_MS * (attempts + 1));
  }

  /**
   * Fix corrupted dim values that were stored as 0-100 instead of 0-1.
   * Homey `dim` capability should always be 0..1.
   */
  async _fixCorruptedDimValue() {
    try {
      const currentDim = this.getCapabilityValue('dim');
      if (typeof currentDim === 'number' && (currentDim < 0 || currentDim > 1)) {
        const fixedDim = fixCorruptedDimValue(currentDim);
        this.log(`Fixing corrupted dim value: ${currentDim} -> ${fixedDim}`);
        await this.setCapabilityValue('dim', fixedDim);
      }
    } catch (error) {
      this.error('Error fixing dim value:', error);
    }
  }

  /**
   * Throw if the fan entity has not been discovered yet.
   */
  _requireFanEntity() {
    if (this.entityKeys.fan === null) {
      throw new Error(this.homey.__('errors.no_fan_entity') || 'Fan entity not found');
    }
  }

  /**
   * Map discovered ESPHome entity to Homey capability.
   * Fan is a special case; all sensor types use unified sensorMap logic.
   */
  async _mapEntity(entity) {
    const name = entity.name || '';
    const type = entity.type?.toLowerCase() || '';
    const key = entity.key;

    this.log(`Mapping entity: ${name} (type: ${entity.type}, key: ${key})`);

    // Map fan entity (special case — not a sensor)
    if (type === 'fan') {
      this._clearDiscoveryTimer();
      this._discoveryAttempts = 0;
      this.entityKeys.fan = key;
      this.entityKeys.fanSpeedLevels = entity.config?.supportedSpeedLevels
        || entity.config?.supportedSpeedCount
        || entity.config?.supported_speed_levels
        || entity.config?.supported_speed_count
        || 100;
      this.log(`Mapped fan entity: ${name} (key: ${key}, speedLevels: ${this.entityKeys.fanSpeedLevels}, config: ${JSON.stringify(entity.config)})`);
      return;
    }

    // All sensor types via unified detection
    if (type !== 'sensor') return;

    const measurementType = detectMeasurementType(name);
    if (!measurementType) return;

    const slot = extractSensorSlot(name);
    const capabilityId = computeCapabilityId(measurementType, slot);
    const sensorType = SENSOR_TYPES[measurementType];
    const { sensorMap } = this.entityKeys;
    const capabilityAlreadyMapped = Object.values(sensorMap)
      .some(mapping => mapping.capabilityId === capabilityId);

    try {
      // Dynamically add capability if not already present
      if (!this.hasCapability(capabilityId)) {
        await this.addCapability(capabilityId);
        this.log(`Dynamically added ${capabilityId} capability`);
      }

      if (!sensorType.settingKey) {
        await this.setCapabilityOptions(capabilityId, {
          decimals: sensorType.defaultDecimals,
        });
      }

      // Set slot title for slot 2+ sensors
      if (slot != null && slot >= 2) {
        await applySlotTitles(this, capabilityId, measurementType, slot);
      }

      // Store in sensorMap
      if (sensorMap !== this.entityKeys.sensorMap) return;
      sensorMap[key] = {
        capabilityId,
        settingKey: sensorType.settingKey,
        defaultDecimals: sensorType.defaultDecimals,
      };
      if (measurementType === 'humidity' && !capabilityAlreadyMapped) {
        // Ignore persisted Homey values until ESPHome confirms a fresh state.
        this._invalidHumidityCapabilities.add(capabilityId);
      }
      this.log(`Mapped sensor: ${name} → ${capabilityId} (key: ${key}, slot: ${slot})`);
    } catch (err) {
      this.error(`Failed to map ${measurementType} entity (${name}):`, err);
    }
  }

  /**
   * Mark all mapped humidity readings as stale after a disconnect.
   */
  _invalidateHumidityReadings() {
    if (!this._invalidHumidityCapabilities) {
      this._invalidHumidityCapabilities = new Set();
    }

    const baseCapability = SENSOR_TYPES.humidity.base;
    this._invalidHumidityCapabilities.add(baseCapability);

    for (const mapping of Object.values(this.entityKeys?.sensorMap || {})) {
      const capabilityId = mapping?.capabilityId;
      if (typeof capabilityId === 'string'
        && (capabilityId === baseCapability || capabilityId.startsWith(`${baseCapability}.`))) {
        this._invalidHumidityCapabilities.add(capabilityId);
      }
    }
  }

  /**
   * Handle state changes from ESPHome
   */
  async _handleStateChange(type, entity, state) {
    const key = entity?.key;

    this.log(`State change for key ${key} (${type}):`, state);

    try {
      // Fan state (special case)
      if (key === this.entityKeys.fan && type === 'fan') {
        if (typeof state.state === 'boolean') {
          await this.setCapabilityValue('onoff', state.state);
        }
        if (typeof state.speedLevel === 'number') {
          const normalizedSpeed = state.speedLevel / this.entityKeys.fanSpeedLevels;
          await this.setCapabilityValue('dim', clampDimValue(normalizedSpeed));
          // Update fan speed percentage tile
          if (this.hasCapability('measure_fan_speed')) {
            await this.setCapabilityValue('measure_fan_speed', roundToDecimals(normalizedSpeed * 100, 0));
          }
        }
        return;
      }

      // All sensors via sensorMap (single lookup replaces individual if-blocks)
      if (type === 'sensor') {
        const { sensorMap } = this.entityKeys;
        const mapping = sensorMap[key];
        if (!mapping) return;
        const isValidReading = Number.isFinite(state?.state) && !state.missingState;
        const isHumidity = mapping.capabilityId === SENSOR_TYPES.humidity.base
          || mapping.capabilityId.startsWith(`${SENSOR_TYPES.humidity.base}.`);

        if (isValidReading) {
          const configuredDecimals = mapping.settingKey ? this.getSetting(mapping.settingKey) : null;
          const parsedDecimals = Number.parseInt(configuredDecimals, 10);
          const decimals = mapping.settingKey && Number.isInteger(parsedDecimals)
            ? parsedDecimals
            : mapping.defaultDecimals;
          await this.setCapabilityValue(mapping.capabilityId, roundToDecimals(state.state, decimals));
          if (isHumidity && this.client?.connected !== false && sensorMap === this.entityKeys.sensorMap) {
            this._invalidHumidityCapabilities.delete(mapping.capabilityId);
          }
        } else if (isHumidity) {
          // Do not let a previous high humidity value keep driving the fan.
          this._invalidHumidityCapabilities.add(mapping.capabilityId);
        }
      }
    } catch (error) {
      this.error('Error updating capability:', error);
    }
  }

  /**
   * Register capability listeners for user interactions
   */
  _registerCapabilityListeners() {
    // On/Off capability
    this.registerCapabilityListener('onoff', async (value) => {
      this.log(`Setting fan state to: ${value}`);

      this._requireFanEntity();

      await this.client.setFanState(this.entityKeys.fan, { state: value });
      this.triggerManualOverride();
    });

    // Dim (Fan Speed) capability with debouncing
    this.registerCapabilityListener('dim', async (value) => {
      this._cancelPendingDim?.(true);
      if (!this.client?.connected) throw new Error(this.homey.__('errors.not_connected'));

      return new Promise((resolve, reject) => {
        const timer = setTimeout(async () => {
          this._cancelPendingDim = null;
          try {
            // Convert Homey dim (0-1) to ESPHome speedLevel (0-supportedSpeedLevels)
            const speed = Math.round(value * this.entityKeys.fanSpeedLevels);
            this.log(`Setting fan speed to: ${speed} (of ${this.entityKeys.fanSpeedLevels})`);

            this._requireFanEntity();

            await this.client.setFanState(this.entityKeys.fan, {
              state: speed > 0,
              speed,
            });
            this.triggerManualOverride();
            resolve();
          } catch (error) {
            reject(error);
          }
        }, COMMAND.DEBOUNCE_MS);
        this._cancelPendingDim = superseded => {
          clearTimeout(timer);
          this._cancelPendingDim = null;
          if (superseded) resolve();
          else reject(new Error(this.homey.__('errors.not_connected')));
        };
      });
    });
  }

  /**
   * Set fan speed using a 0-100% scale.
   * Converts percentage to ESPHome speed level and handles on/off.
   * @param {number} percent - Fan speed 0-100%
   */
  async setFanSpeedPercent(percent) {
    if (!this.client || !this.client.connected) {
      throw new Error(this.homey.__('errors.not_connected'));
    }

    this._requireFanEntity();

    const speed = Math.round((percent / 100) * this.entityKeys.fanSpeedLevels);

    this.log(`setFanSpeedPercent: ${percent}% → speed level ${speed} (of ${this.entityKeys.fanSpeedLevels})`);

    await this.client.setFanState(this.entityKeys.fan, {
      state: speed > 0,
      speed,
    });
  }

  // ── Auto Fan Curve ──────────────────────────────────────────────────

  /**
   * Return the highest fresh humidity reading available for fan control.
   *
   * The regular Homey capability values are retained for display, but a
   * missing/disconnected ESPHome state invalidates the value for control.
   *
   * @returns {number|null} Highest fresh humidity value, or null when absent
   */
  getHumidityForControl() {
    return getHighestHumidityReading(
      this.getCapabilityValue.bind(this),
      this.entityKeys?.sensorMap,
      this.hasCapability.bind(this),
      (capabilityId) => !this._invalidHumidityCapabilities?.has(capabilityId),
    );
  }

  /**
   * Initialize (or reinitialize) the auto fan curve timer.
   */
  _initAutoCurve() {
    this._stopAutoCurve();

    if (this._destroyed || !this.getSetting('auto_curve_enabled')) {
      this.log('Auto fan curve is disabled');
      return;
    }

    this.log('Starting auto fan curve');

    // Run one immediate tick, then every INTERVAL_MS
    this._runAutoCurveTick();
    this._autoCurveTimer = this.homey.setInterval(() => {
      this._runAutoCurveTick();
    }, AUTO_CURVE.INTERVAL_MS);
  }

  /**
   * Stop the auto fan curve timer.
   */
  _stopAutoCurve() {
    if (this._autoCurveTimer) {
      this.homey.clearInterval(this._autoCurveTimer);
      this._autoCurveTimer = null;
    }
  }

  /**
   * Single auto-curve tick: read humidity, compute target speed, apply.
   */
  async _runAutoCurveTick() {
    try {
      // Skip if manual override is active
      if (this._isManualOverrideActive()) {
        this.log('Auto fan curve tick skipped: manual override');
        return;
      }

      // Skip if not connected
      if (!this.client || !this.client.connected) {
        this.log('Auto fan curve tick skipped: not connected');
        return;
      }

      // Skip if no fan entity
      if (this.entityKeys.fan === null) {
        this.log('Auto fan curve tick skipped: no fan entity');
        return;
      }

      // Read humidity
      const humidity = this.getHumidityForControl();
      if (humidity === null) {
        this.log('Auto fan curve tick skipped: no humidity reading');
        return;
      }

      // Compute target speed from settings thresholds
      const highHumidity = this.getSetting('auto_curve_high_humidity') ?? AUTO_CURVE.DEFAULTS.HIGH_HUMIDITY;
      const mediumHumidity = this.getSetting('auto_curve_medium_humidity') ?? AUTO_CURVE.DEFAULTS.MEDIUM_HUMIDITY;
      const highSpeed = this.getSetting('auto_curve_high_speed') ?? AUTO_CURVE.DEFAULTS.HIGH_SPEED;
      const mediumSpeed = this.getSetting('auto_curve_medium_speed') ?? AUTO_CURVE.DEFAULTS.MEDIUM_SPEED;
      const lowSpeed = this.getSetting('auto_curve_low_speed') ?? AUTO_CURVE.DEFAULTS.LOW_SPEED;

      let targetSpeed;
      if (humidity >= highHumidity) {
        targetSpeed = highSpeed;
      } else if (humidity >= mediumHumidity) {
        targetSpeed = mediumSpeed;
      } else {
        targetSpeed = lowSpeed;
      }

      this.log(`Auto fan curve tick: humidity ${humidity}% → fan speed ${targetSpeed}%`);
      await this.setFanSpeedPercent(targetSpeed);
    } catch (error) {
      this.error('Auto fan curve tick error:', error);
    }
  }

  /**
   * Check if manual override is currently active. Auto-expires timed overrides.
   */
  _isManualOverrideActive() {
    if (!this._manualOverrideActive) return false;

    // Indefinite override never expires
    if (this._manualOverrideIndefinite) return true;

    // Timed override: check if expired
    if (this._manualOverrideTimestamp) {
      const elapsed = Date.now() - this._manualOverrideTimestamp;
      if (elapsed >= AUTO_CURVE.MANUAL_OVERRIDE_TIMEOUT_MS) {
        this.log('Manual override expired (30 min timeout)');
        this._clearManualOverride();
        return false;
      }
    }

    return true;
  }

  /**
   * Trigger a timed manual override (30 min). Called from UI interactions and flows.
   */
  triggerManualOverride() {
    this._manualOverrideActive = true;
    this._manualOverrideTimestamp = Date.now();
    this._manualOverrideIndefinite = false;
    this.log('Manual override triggered (30 min timeout)');
  }

  /**
   * Pause auto-curve indefinitely (no timeout). Called from flow action.
   */
  pauseAutoCurve() {
    this._manualOverrideActive = true;
    this._manualOverrideTimestamp = null;
    this._manualOverrideIndefinite = true;
    this.log('Auto fan curve paused indefinitely');
  }

  /**
   * Resume auto-curve by clearing all override flags. Called from flow action.
   */
  resumeAutoCurve() {
    this._clearManualOverride();
    this.log('Auto fan curve resumed');
  }

  /**
   * Reset manual override state.
   */
  _clearManualOverride() {
    this._manualOverrideActive = false;
    this._manualOverrideTimestamp = null;
    this._manualOverrideIndefinite = false;
  }

  // ── Reconnect / Settings / Lifecycle ───────────────────────────────

  /**
   * Reconnect to the device (used after repair)
   */
  async reconnect({ recovery = false } = {}) {
    this._clearDiscoveryTimer();
    this.log('Reconnecting to device...');

    // Keep the existing auto-curve schedule on discovery retries. Restarting
    // it would trigger an immediate extra fan-speed calculation.
    if (!recovery) {
      this._discoveryAttempts = 0;
      this._stopAutoCurve();
    }
    this._invalidateHumidityReadings();
    this._cancelPendingDim?.();

    if (this.client) {
      this.client.disconnect();
      this.client = null;
    }

    // Reset entity mappings and slot title flags
    this.entityKeys = createEntityKeys();
    this._slotTitleFlags = {};

    if (this._destroyed) return;
    await this._initializeClient();
    if (!recovery && !this._destroyed) this._initAutoCurve();
  }

  /**
   * Called when settings are changed
   */
  async onSettings({ oldSettings, newSettings, changedKeys }) {
    this.log('Settings changed:', changedKeys);

    if (await storeConnectionSettings(this, newSettings, changedKeys)) {
      await this.reconnect();
    }

    // Reinitialize auto-curve if any auto_curve_* setting changed
    if (changedKeys.some(key => key.startsWith('auto_curve_'))) {
      this.homey.setTimeout(() => this._initAutoCurve(), 0);
    }
  }

  /**
   * Called when device is deleted
   */
  async onDeleted() {
    this.log('Device deleted, cleaning up...');
    this._destroyed = true;
    this._clearDiscoveryTimer();

    this._stopAutoCurve();

    this._cancelPendingDim?.();

    if (this.client) {
      this.client.disconnect();
      this.client = null;
    }
  }

  /**
   * Called when device is uninit (app restart, etc.)
   */
  async onUninit() {
    this.log('Device uninit, cleaning up...');
    this._destroyed = true;
    this._clearDiscoveryTimer();

    this._stopAutoCurve();

    this._cancelPendingDim?.();

    if (this.client) {
      this.client.disconnect();
      this.client = null;
    }
  }

}

module.exports = OpenAirMiniDevice;

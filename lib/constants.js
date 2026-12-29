'use strict';

/**
 * ESPHome connection settings
 */
const ESPHOME = {
  DEFAULT_PORT: 6053,
  CONNECTION_TIMEOUT_MS: 15000,
  ENTITY_DISCOVERY_WAIT_MS: 3000,
  DISCOVERY_RETRIES: 3,
  TEST_CONNECTION_WAIT_MS: 2000,
};

/**
 * Reconnection behavior
 */
const RECONNECT = {
  INITIAL_DELAY_MS: 5000,
  MAX_BACKOFF_MS: 60000,
  STABLE_CONNECTION_MS: 60000,
  JITTER_MS: 5000,
  AUTH_BACKOFF_MS: 300000,
  DETAILED_ATTEMPTS: 10,
  SUMMARY_INTERVAL: 30,
};

/**
 * Quiet link detection. A healthy device reports every few seconds and pings
 * at least once a minute, so two silent minutes justify asking it directly.
 */
const LINK = {
  CHECK_INTERVAL_MS: 30000,
  QUIET_MS: 120000,
  PING_TIMEOUT_MS: 60000,
};

/**
 * Fan speed settings
 */
const FAN = {
  DEFAULT_SPEED_LEVELS: 100,
  MIN_SPEED: 0,
  MAX_SPEED: 100,
};

/**
 * Homey capability ranges
 */
const HOMEY = {
  DIM_MIN: 0,
  DIM_MAX: 1,
};

/**
 * Command handling
 */
const COMMAND = {
  DEBOUNCE_MS: 100,
};

/**
 * Auto fan curve settings (humidity-based automatic fan speed)
 */
const AUTO_CURVE = {
  INTERVAL_MS: 30000,                    // 30s — matches ESPHome sensor update interval
  MANUAL_OVERRIDE_TIMEOUT_MS: 1800000,   // 30 minutes
  DEFAULTS: {
    HIGH_HUMIDITY: 75,
    MEDIUM_HUMIDITY: 55,
    HIGH_SPEED: 100,
    MEDIUM_SPEED: 60,
    LOW_SPEED: 25,
  },
};

module.exports = {
  ESPHOME,
  LINK,
  RECONNECT,
  FAN,
  HOMEY,
  COMMAND,
  AUTO_CURVE,
};

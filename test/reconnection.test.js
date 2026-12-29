'use strict';

const assert = require('node:assert/strict');
const { test, afterEach } = require('node:test');
const { loadDriver, stubDevice, installClientStubs, clients } = require('./helpers');
const Wrapper = require('../lib/EspHomeClient');
const Modern = require('../lib/adapters/ModernAdapter');
const Legacy = require('../lib/adapters/LegacyAdapter');
const diagnostics = require('../lib/runtimeDiagnostics');
const { createEntityKeys } = require('../lib/utils');
const Valve = loadDriver('open-air-valve');
const Mini = loadDriver('open-air-mini');
const host = 'unused.invalid';
const logger = { log() {}, error() {} };
const offline = { success: false, error: 'offline', errorType: 'timeout' };
const fan = { key: 1, type: 'fan', name: 'Fan', state: { state: true, speedLevel: 42 } };
const valve = { key: 2, type: 'valve', name: 'Valve', state: { position: 0, currentOperation: 0 } };
const humidity = { key: 3, type: 'sensor', name: 'Humidity', state: { state: 57 } };
const tick = () => new Promise(resolve => setImmediate(resolve));

function timers(t) {
  const pending = new Map();
  let id = 0;
  t.mock.method(global, 'setTimeout', (fn, ms) => {
    pending.set(++id, { fn, ms });
    return id;
  });
  t.mock.method(global, 'clearTimeout', key => pending.delete(key));
  return {
    pending,
    async fire() {
      assert.equal(pending.size, 1, 'expected exactly one pending timer');
      const [key, { fn, ms }] = pending.entries().next().value;
      pending.delete(key);
      await fn();
      await tick();
      return ms;
    },
  };
}

function mockTransport(t) {
  const options = { response: offline, calls: 0, entities: [], sent: [] };
  for (const Adapter of [Modern, Legacy]) {
    t.mock.method(Adapter.prototype, 'connect', function connect() {
      options.calls++;
      this._recordDiagnostic('simulated_handshake');
      this.entities = new Map(options.entities.map(e => [e.key, e]));
      return options.response;
    });
    t.mock.method(Adapter.prototype, 'sendValveCommand', (...args) => options.sent.push(args));
    t.mock.method(Adapter.prototype, 'sendFanCommand', (...args) => options.sent.push(args));
  }
  return options;
}

function deviceFor(Driver) {
  const values = { onoff: true, measure_valve_closed: false, dim: 0, measure_humidity: 99 };
  return stubDevice(new Driver(), values, {
    values, available: false, entityKeys: createEntityKeys(), _invalidHumidityCapabilities: new Set(),
    getStore: () => ({ address: host }), getSettings: () => ({}), getSetting: () => null,
    getAvailable() { return this.available; },
    async setAvailable() { this.available = true; },
    async setUnavailable(reason) { this.available = false; this.reason = reason; },
    error() {},
  });
}

afterEach(() => {
  Wrapper.clearVersionCache();
  diagnostics.setSink(null);
});

test('outage beyond 10 failures, bounded journal, successful new command and backoff reset', async t => {
  const clock = timers(t);
  const api = mockTransport(t);
  const observed = [];
  diagnostics.setSink(line => observed.push(line));
  api.response = { success: true };
  api.entities = [valve];
  const d = deviceFor(Valve);
  await d._initializeClient();
  await tick();
  assert.equal(d.available, true);
  api.response = offline;
  d.client.adapter.emit('disconnected');
  assert.equal(d.available, false);
  for (const delay of [5000, 10000, 20000, 40000]) assert.equal(await clock.fire(), delay);
  for (let i = 4; i < 10; i++) await clock.fire();
  assert.equal(d.available, false);
  assert.equal(api.calls, 11);
  const start = observed.length;
  const delays = new Set();
  for (let i = 0; i < 180; i++) {
    const ms = await clock.fire();
    assert.ok(ms >= 54000 && ms <= 66000);
    delays.add(ms);
  }
  assert.ok(delays.size > 1, 'long retries must be staggered');
  assert.ok(observed.length - start < 15, 'suppress wrapper and adapter noise');
  assert.ok(observed.slice(start).some(e => e.event === 'wrapper_reconnect_pending'));
  api.response = { success: true };
  await clock.fire();
  assert.equal(clock.pending.size, 0);
  assert.equal(d.available, true);
  assert.equal(d.values.onoff, false);
  assert.ok(observed.slice(start).some(e => e.event === 'wrapper_connect_success'));
  assert.deepEqual(api.sent, []);
  await d.openValve();
  assert.deepEqual(api.sent, [[2, { position: 1 }]]);
  d.client.adapter.emit('disconnected');
  assert.equal(await clock.fire(), 5000);
  await d.onUninit();
});

for (const Driver of [Mini, Valve]) {
  test(Driver.name + ' recovers from offline startup, including uncached protocol fallback', async t => {
    const clock = timers(t);
    const api = mockTransport(t);
    const d = deviceFor(Driver);
    await d._initializeClient();
    assert.equal(api.calls, 2);
    assert.equal(d.available, false);
    for (let i = 0; i < 13; i++) await clock.fire();
    api.response = { success: true };
    api.entities = [Driver === Mini ? fan : valve, humidity];
    await clock.fire();
    assert.equal(d.available, true);
    assert.equal(d.values.measure_humidity, 57);
    assert.equal(clock.pending.size, 0);
    assert.deepEqual(api.sent, []);
    if (Driver === Mini) {
      assert.equal(d.values.dim, 0.42);
      await d.setFanSpeedPercent(20);
      assert.deepEqual(api.sent, [[1, { state: true, speedLevel: 20 }]]);
      assert.equal(d.getHumidityForControl(), 57);
    }
    d.client.adapter.emit('disconnected');
    if (Driver === Mini) assert.equal(d.getHumidityForControl(), null);
    await d.onDeleted();
    assert.equal(clock.pending.size, 0);
  });

  for (const stop of ['onUninit', 'onDeleted', 'reconnect']) {
    test(Driver.name + ' cancels a pending handshake on ' + stop, async t => {
      const clock = timers(t);
      const api = mockTransport(t);
      const d = deviceFor(Driver);
      await d._initializeClient();
      let finish;
      api.response = new Promise(resolve => { finish = resolve; });
      const attempt = clock.fire();
      const old = d.client;
      await tick();
      old._scheduleReconnect();
      assert.equal(clock.pending.size, 0, 'no overlapping attempt');
      api.entities = [Driver === Valve ? valve : fan];
      api.response = { success: true };
      await d[stop]();
      await tick();
      finish({ success: true });
      await attempt;
      assert.equal(old.connected, false);
      assert.equal(clock.pending.size, 0);
      assert.equal(d.available, stop === 'reconnect');
      await d.onUninit();
    });
  }
}

test('a replaced Mini startup failure cannot overwrite the replacement', async t => {
  const clock = timers(t);
  const api = mockTransport(t);
  const d = deviceFor(Mini);
  let finish;
  api.response = new Promise(resolve => { finish = resolve; });
  const first = d._initializeClient();
  await tick();
  api.response = { success: true };
  api.entities = [fan];
  await d.reconnect();
  await tick();
  assert.equal(d.available, true);
  finish(offline);
  await first;
  assert.equal(d.available, true);
  assert.equal(clock.pending.size, 0);
  await d.onUninit();
});

test('only connected valves retry discovery, a network drop cancels discovery', async t => {
  const clock = timers(t);
  const api = mockTransport(t);
  const d = deviceFor(Valve);
  api.response = { success: true };
  api.entities = [humidity];
  await d._initializeClient();
  await tick();
  assert.equal(d.available, false);
  api.response = offline;
  assert.equal(await clock.fire(), 15000);
  assert.equal(await clock.fire(), 5000);
  api.response = { success: true };
  await clock.fire();
  assert.equal(d.available, false);
  d.client.adapter.emit('disconnected');
  api.entities = [valve];
  assert.equal(await clock.fire(), 5000);
  assert.equal(d.available, true);
  assert.equal(clock.pending.size, 0);
  await d.onDeleted();
});

test('auth failures are actionable, slower and recoverable, pairing probes stay one-shot', async t => {
  const clock = timers(t);
  const api = mockTransport(t);
  api.response = { success: false, error: 'invalid password', errorType: 'invalid_password' };
  const probe = await Wrapper.testConnection(host, 6053, null, null, logger);
  assert.equal(probe.success, false);
  assert.equal(clock.pending.size, 0);
  const d = deviceFor(Valve);
  await d._initializeClient();
  assert.match(d.reason, /auth|password/);
  api.response = { success: true };
  api.entities = [valve];
  assert.ok(await clock.fire() >= 240000);
  assert.equal(d.available, true);
  await d.onDeleted();
});

test('a late Mini fan restores availability without using stale humidity or sending a delayed dim command', async t => {
  const clock = timers(t);
  const api = mockTransport(t);
  api.response = { success: true };
  const d = deviceFor(Mini);
  d.available = true;
  const controls = {};
  d.registerCapabilityListener = (name, fn) => { controls[name] = fn; };
  d._registerCapabilityListeners();
  await d._initializeClient();
  await tick();
  assert.equal(d.available, false);
  d.client.emit('entityDiscovered', fan);
  await tick();
  assert.equal(d.available, true);
  const queued = controls.dim(0.7);
  d.client.adapter.emit('disconnected');
  await assert.rejects(queued, /not_connected/);
  api.entities = [fan, { ...humidity, state: null }];
  await clock.fire();
  assert.equal(d.available, true);
  assert.equal(d.getHumidityForControl(), null);
  assert.deepEqual(api.sent, []);
  await d.onUninit();
});

test('manual disconnect aborts a pending modern handshake immediately', async t => {
  await installClientStubs();
  const clock = timers(t);
  const client = new Wrapper({ host, logger });
  const first = client.connect();
  const second = client.connect();
  await tick();
  await tick();
  assert.equal(clock.pending.size, 2, 'connection timeout and discovery wait');
  const library = clients.at(-1);
  let retired = false;
  library.disconnect = () => { retired = true; };
  client.disconnect();
  assert.equal(retired, true);
  assert.equal(clients.length, 1);
  await Promise.all([assert.rejects(first, /cancelled/), assert.rejects(second, /cancelled/)]);
  assert.equal(clock.pending.size, 0);
});

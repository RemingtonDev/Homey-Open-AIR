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
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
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
  now += 60000; // The recovered connection has stayed up for a minute.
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

test('a sensor-only legacy handshake cannot pin a valve to the wrong protocol', async t => {
  const clock = timers(t);
  const calls = [];
  t.mock.method(Modern.prototype, 'connect', function connect() {
    calls.push('modern');
    if (calls.length < 4) return offline;
    this.entities.set(valve.key, valve);
    return { success: true };
  });
  t.mock.method(Legacy.prototype, 'connect', function connect() {
    calls.push('legacy');
    if (calls.length === 2) return offline;
    this.entities.set(humidity.key, humidity);
    return { success: true };
  });
  const d = deviceFor(Valve);
  await d._initializeClient();
  assert.equal(await clock.fire(), 5000); // Boots between the two attempts.
  assert.equal(d.client.apiVersion, 'legacy');
  assert.equal(d.available, false);
  assert.equal(await clock.fire(), 15000);
  assert.deepEqual(calls, ['modern', 'legacy', 'modern', 'legacy', 'modern']);
  assert.equal(d.available, true);
  assert.equal(clock.pending.size, 0);
  await d.onUninit();
});

test('a repair probe negotiates afresh without caching an unverified protocol', async t => {
  const clock = timers(t);
  const key = host + ':6053';
  Wrapper.apiVersionCache.set(key, 'legacy');
  const api = mockTransport(t);
  api.response = { success: true };
  api.entities = [humidity];
  const result = Wrapper.testConnection(host, 6053, null, null, logger);
  await tick();
  await clock.fire();
  assert.equal((await result).apiVersion, 'modern');
  assert.equal(Wrapper.apiVersionCache.has(key), false);
  assert.equal(clock.pending.size, 0);
});

test('a legacy cover remains a usable cached control, including late discovery', async t => {
  const clock = timers(t);
  const cover = { ...valve, type: 'cover' };
  const modern = t.mock.method(Modern.prototype, 'connect', () => offline);
  t.mock.method(Legacy.prototype, 'connect', function connect(wait) {
    if (wait) this.entities.set(cover.key, cover);
    return { success: true };
  });
  const d = deviceFor(Valve);
  await d._initializeClient();
  await tick();
  assert.equal(d.available, true);
  d.client.adapter.emit('disconnected');
  await clock.fire();
  assert.equal(d.available, false);
  d.client.adapter.entities.set(cover.key, cover);
  d.client.adapter.emit('entityDiscovered', cover);
  await tick();
  assert.equal(d.available, true);
  assert.equal(modern.mock.callCount(), 1);
  assert.equal(Wrapper.apiVersionCache.get(d.client.deviceKey), 'legacy');
  assert.equal(clock.pending.size, 0);
  await d.onDeleted();
});

test('failed or cancelled legacy handshakes never start a ping interval', async t => {
  const { Client } = require('esphome-api-legacy');
  const clock = timers(t);
  const intervals = t.mock.method(global, 'setInterval', () => ({}));
  let connection;
  t.mock.method(Client.prototype, 'connect', function connect() {
    connection = this.connection;
    connection.frameHelper.sendMessage = () => {};
    connection.frameHelper.emit('connect');
  });
  for (const reason of ['invalid password', 'timeout', 'cancelled']) {
    const adapter = new Legacy({ host, logger });
    const attempt = adapter.connect();
    connection.emit('message.HelloResponse', { apiVersionMajor: 1, apiVersionMinor: 9 });
    await tick();
    if (reason === 'timeout') {
      const [id, timer] = [...clock.pending].find(([, entry]) => entry.ms === 5000);
      clock.pending.delete(id);
      timer.fn();
    } else {
      connection.emit('message.ConnectResponse', { invalidPassword: reason === 'invalid password' });
      if (reason === 'cancelled') adapter.disconnect();
    }
    const result = await attempt;
    await tick();
    assert.equal(result.success, false, reason);
    assert.match(result.error, /invalid password|timeout|cancelled/i);
    assert.equal(clock.pending.size, 0, reason);
    assert.equal(intervals.mock.callCount(), 0, reason);
  }
});

test('disconnect after legacy authorization safely retires the pending device info request', async t => {
  const { Client } = require('esphome-api-legacy');
  const clock = timers(t);
  const live = new Set();
  t.mock.method(global, 'setInterval', fn => { live.add(fn); return fn; });
  t.mock.method(global, 'clearInterval', fn => live.delete(fn));
  t.mock.method(Client.prototype, 'connect', function connect() {
    const connection = this.connection;
    connection.frameHelper.sendMessage = () => {};
    connection.frameHelper.emit('connect');
    connection.emit('message.HelloResponse', { apiVersionMajor: 1, apiVersionMinor: 9 });
    setImmediate(() => connection.emit('message.ConnectResponse', { invalidPassword: false }));
  });
  const adapter = new Legacy({ host, logger });
  const result = await adapter.connect(false);
  assert.equal(result.success, true);
  assert.equal(live.size, 1, 'a successful handshake starts a ping interval');
  adapter.disconnect();
  assert.equal(live.size, 0);
  // The legacy Client may report this timeout after its connection is gone.
  assert.equal(await clock.fire(), 5000);
  assert.equal(clock.pending.size, 0);
});

test('a flapping connection backs off until it stays connected for a minute', async t => {
  const clock = timers(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const api = mockTransport(t);
  api.response = { success: true };
  api.entities = [fan];
  const d = deviceFor(Mini);
  const observed = [];
  diagnostics.setSink(line => observed.push(line));
  await d._initializeClient();
  await tick();
  observed.length = 0; // setSink also delivers earlier journal entries.
  for (let i = 0; i < 50; i++) {
    now += 3000;
    d.client.adapter.emit('disconnected');
    const ms = await clock.fire();
    if (i < 4) assert.equal(ms, 5000 * 2 ** i);
    else assert.ok(ms >= 55000 && ms <= 65000);
  }
  assert.ok(observed.length < 160, 'limit the journal during rapid disconnects');
  now += 60000;
  d.client.adapter.emit('disconnected');
  assert.equal(await clock.fire(), 5000);
  await d.onUninit();
  assert.equal(clock.pending.size, 0);
});

test('Mini retries incomplete discovery only three times and accepts a late fan', async t => {
  const clock = timers(t);
  const api = mockTransport(t);
  api.response = { success: true };
  api.entities = [humidity];
  const d = deviceFor(Mini);
  await d._initializeClient();
  await tick();
  for (const delay of [15000, 30000, 45000]) {
    assert.equal(d.available, false);
    assert.equal(await clock.fire(), delay);
  }
  assert.equal(clock.pending.size, 0);
  assert.equal(d.available, false);
  d.client.adapter.emit('entityDiscovered', fan);
  await tick();
  assert.equal(d.available, true);
  d.client.adapter.emit('disconnected');
  await clock.fire();
  api.entities = [fan];
  assert.equal(await clock.fire(), 15000);
  assert.equal(d.available, true);
  assert.deepEqual(api.sent, []);
  await d.onUninit();
  assert.equal(clock.pending.size, 0);
});

test('Mini discovery stops on a dropped link, repair, shutdown or deletion', async t => {
  const clock = timers(t);
  const api = mockTransport(t);
  api.response = { success: true };
  for (const stop of ['onUninit', 'onDeleted']) {
    const d = deviceFor(Mini);
    await d._initializeClient();
    await tick();
    assert.equal(clock.pending.size, 1);
    d.client.adapter.emit('disconnected');
    assert.equal(await clock.fire(), 5000);
    await d.reconnect();
    assert.equal(clock.pending.size, 1);
    await d[stop]();
    assert.equal(clock.pending.size, 0);
  }
});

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
  // The link dropped immediately after two retries, so backoff continues.
  assert.equal(await clock.fire(), 20000);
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
  assert.equal(clock.pending.size, 0);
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

'use strict';

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
require('./helpers'); // Refuse real sockets before loading the wrapper.
const Wrapper = require('../lib/EspHomeClient');

function attach(client, send) {
  const adapter = new EventEmitter();
  adapter.disconnect = () => {};
  adapter.sendValveCommand = send;
  adapter.sendFanCommand = send;
  adapter.sendButtonCommand = send;
  client.connected = true;
  client.adapter = adapter;
  client.entities = new Map([[1, { type: 'valve' }], [2, { type: 'fan' }], [3, { type: 'button' }]]);
}

async function main() {
  const client = new Wrapper({ host: 'unused.invalid', logger: { log() {}, error() {} } });
  const calls = [];
  let release;
  attach(client, (key, command) => {
    calls.push([key, command]);
    if (key === 1) return Promise.reject(new Error('send failed'));
    if (key === 2) return new Promise(resolve => { release = resolve; });
  });
  const failed = client.setValvePosition(1, 0);
  const next = client.setFanState(2, { state: true });
  const queued = client.pressButton(3);
  const results = Promise.allSettled([next, queued]);
  await assert.rejects(failed, /send failed/);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [[1, { position: 0 }], [2, { state: true }]],
    'a failure must not block later commands and they must still run serially');

  // A stalled write cannot block a fresh connection. A queued re-home must
  // never be forwarded to the replacement, even if it reuses all entity IDs.
  client.disconnect();
  attach(client, (...args) => calls.push(args));
  const fresh = client.setValvePosition(1, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.at(-1), [1, { position: 1 }]);
  release();
  await fresh;
  const [fan, button] = await results;
  assert.equal(fan.status, 'fulfilled');
  assert.equal(button.status, 'rejected');
  assert.match(button.reason.message, /connected|connection/i);
  assert.equal(calls.length, 3);

  // The link can also drop in the microtask between enqueue and execution.
  const interrupted = client.setValvePosition(1, 0);
  client.disconnect();
  await assert.rejects(interrupted, /connected|connection/i);
  attach(client, (...args) => calls.push(args));
  await client.setValvePosition(1, 1);
  assert.equal(calls.length, 4);
  client.disconnect();
  console.log('command queue tests passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; });

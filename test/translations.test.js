'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = require('../app.json');
const notes = require('../.homeychangelog.json')[app.version];
const languages = ['en', 'fr', 'nl'];
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function checkLabels(obj, location) {
  if (!obj || typeof obj !== 'object') return;
  if (languages.some(lang => Object.hasOwn(obj, lang))) {
    for (const lang of languages) {
      const value = obj[lang];
      assert.ok(Array.isArray(value) ? value.length : value?.trim(), location + '.' + lang);
    }
    return;
  }
  for (const [key, value] of Object.entries(obj)) checkLabels(value, location + '.' + key);
}

checkLabels(app, 'app');
checkLabels(notes, app.version);
for (const card of app.flow.actions) {
  const args = card.args.filter(arg => arg.type !== 'device').map(arg => arg.name).sort();
  for (const lang of languages) {
    const title = card.titleFormatted?.[lang] || card.title[lang];
    const tokens = Array.from(title.matchAll(/\[\[(\w+)\]\]/g), match => match[1]).sort();
    assert.deepEqual(tokens, args, card.id + '.' + lang);
  }
}

function keys(obj, prefix = '') {
  return Object.entries(obj).flatMap(([key, value]) => {
    const name = prefix + key;
    if (typeof value !== 'string') return keys(value, name + '.');
    assert.ok(value.trim(), name);
    return [name];
  }).sort();
}

const base = require('../locales/en.json');
const expected = keys(base);
for (const lang of languages) {
  const text = read('README' + (lang === 'en' ? '' : '.' + lang) + '.txt');
  assert.ok(text.trim().length, lang);
  const translations = require('../locales/' + lang + '.json');
  assert.deepEqual(keys(translations), expected, lang);
}

const sources = ['app.js'];
for (const driver of app.drivers) {
  const dir = 'drivers/' + driver.id + '/';
  const page = dir + 'pair/credentials.html';
  sources.push(dir + 'driver.js', dir + 'device.js', page);
  assert.ok(read(page).includes('<title>' + driver.name.en + '</title>'), page);
  for (const [, key, fallback] of read(page).matchAll(/data-i18n="([^"]+)">([^<]*)</g)) {
    assert.equal(fallback, key.split('.').reduce((obj, part) => obj[part], base), key);
  }
}
for (const source of sources) {
  for (const [, key] of read(source).matchAll(/['"]((?:errors|pair)\.[\w.]+)['"]/g)) {
    assert.ok(expected.includes(key), source + ' ' + key);
  }
}
for (const [, type] of read('lib/classifyConnectionError.js').matchAll(/return '(\w+)'/g)) {
  assert.ok(expected.includes('pair.credentials.error_' + type), type);
}
console.log('Translation checks passed for all three languages (' + expected.length + ' locale keys each)');

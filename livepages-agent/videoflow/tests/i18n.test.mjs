import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_LOCALE, SUPPORTED_LOCALES, normalizeLocale, translateText } from '../js/i18n/catalog.js';
import { createLocaleMock } from '../js/i18n/localeMock.js';

test('English is the default; Russian remains a supported locale', () => {
  assert.equal(DEFAULT_LOCALE, 'en');
  assert.deepEqual(SUPPORTED_LOCALES, ['en', 'ru']);
  assert.equal(normalizeLocale(undefined), 'en');
  assert.equal(normalizeLocale('en-US'), 'en');
  assert.equal(normalizeLocale('ru-RU'), 'ru');
  assert.equal(translateText('Язык'), 'Language');
  assert.equal(translateText('Language', 'ru'), 'Language');
  assert.equal(translateText('Язык', 'ru'), 'Язык');
});

test('locale preference Mock is isolated behind getLocale/setLocale', () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  const localeMock = createLocaleMock(storage);

  assert.equal(localeMock.getLocale(), 'en');
  assert.equal(localeMock.setLocale('ru-RU'), 'ru');
  assert.equal(localeMock.getLocale(), 'ru');
  assert.equal(localeMock.setLocale('fr'), 'en');
  assert.equal(localeMock.getLocale(), 'en');
});

test('locale Mock tolerates unavailable storage', () => {
  const localeMock = createLocaleMock({
    getItem() { throw new Error('storage blocked'); },
    setItem() { throw new Error('storage blocked'); },
  });
  assert.equal(localeMock.getLocale(), 'en');
  assert.equal(localeMock.setLocale('ru'), 'ru');
});

test('every static Russian UI literal has an English catalog entry', () => {
  const root = new URL('../js/ui/', import.meta.url);
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (file.endsWith('.js')) files.push(file);
    }
  };
  visit(root.pathname);

  const missing = new Set();
  const literalPattern = /(['"`])((?:\\.|(?!\1)[^\\])*?)\1/g;
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(literalPattern)) {
      const literal = match[2];
      if (/[А-Яа-яЁё]/.test(literal) && !literal.includes('${') && translateText(literal) === literal) {
        missing.add(literal);
      }
    }
  }
  assert.deepEqual([...missing], [], `Missing English translations: ${[...missing].join(', ')}`);
});

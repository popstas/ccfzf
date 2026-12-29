// За компом ли Стас (cli/lib/bot/away.mjs) и порог AWAY_AFTER_SEC в конфиге бота.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { TEST_TMP } from './tmp.mjs';
import { isAway, lastInputAt } from '../../cli/lib/bot/away.mjs';
import { loadConfig } from '../../cli/lib/bot/config.mjs';
import { TOKEN, USER } from './tg-fake.mjs';

const NOW = 10000;

function dirWith(files) {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-away-'));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, `${name}.json`), typeof body === 'string' ? body : JSON.stringify(body));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const away = (files, after = 120) => {
  const d = dirWith(files);
  try { return isAway(d.dir, after, NOW); } finally { d.done(); }
};

test('isAway: порог 120 - 119 с назад за компом, ровно 120 - отошёл', () => {
  assert.equal(away({ nb: { lastInputAt: 9881 } }), false);
  assert.equal(away({ nb: { lastInputAt: 9880 } }), true);
});

test('isAway: считается самый поздний ввод по всем машинам', () => {
  assert.equal(away({ nb: { lastInputAt: 9000 }, mac: { lastInputAt: 9990 } }), false);
  assert.equal(away({ nb: { lastInputAt: 9990 }, mac: { lastInputAt: 9000 } }), false);
});

test('isAway: нет данных (ни у кого поля, нет каталога, битый JSON) - отошёл, чтобы слать', () => {
  assert.equal(away({ nb: { generated: 9999 }, mac: { generated: 9999 } }), true);
  assert.equal(away({}), true);
  assert.equal(away({ nb: '{oops', mac: '[]' }), true);
  assert.equal(isAway(join(TEST_TMP, 'claude-wt-away-no-such-dir'), 120, NOW), true);
});

test('isAway: старый файл без поля не мешает свежему, битый - тоже', () => {
  assert.equal(away({ mac: { generated: 1 }, nb: { lastInputAt: 9990 }, bad: '{' }), false);
});

test('isAway: часы спешат (отметка чуть в будущем) - за компом; дальше 300 с - не учитывается', () => {
  assert.equal(away({ nb: { lastInputAt: 10030 } }), false);
  assert.equal(away({ nb: { lastInputAt: 10300 } }), false);
  assert.equal(away({ nb: { lastInputAt: 10301 } }), true);
  // Отметка из будущего не прячет настоящую.
  assert.equal(away({ nb: { lastInputAt: 10301 }, mac: { lastInputAt: 9990 } }), false);
});

test('lastInputAt: только целые > 0; строки, дроби, 0, минус - не отметка', () => {
  for (const bad of ['9990', 9990.5, 0, -5, null, true, {}]) {
    const d = dirWith({ nb: { lastInputAt: bad } });
    try { assert.equal(lastInputAt(d.dir, NOW), null, JSON.stringify(bad)); } finally { d.done(); }
  }
  const d = dirWith({ nb: { lastInputAt: 9990 }, mac: { lastInputAt: 9500 } });
  try { assert.equal(lastInputAt(d.dir, NOW), 9990); } finally { d.done(); }
});

// --- AWAY_AFTER_SEC ---

function cfg(extra) {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-cfg-'));
  const path = join(dir, 'bot.env');
  writeFileSync(path, `TELEGRAM_BOT_TOKEN=${TOKEN}\nTELEGRAM_ALLOWED_USER_ID=${USER}\n${extra}`);
  chmodSync(path, 0o600);
  try { return loadConfig({ CLAUDE_WT_BOT_CONFIG: path }); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('loadConfig: AWAY_AFTER_SEC - по умолчанию 120, число из файла, мусор - ошибка с именем ключа', () => {
  assert.equal(cfg('').config.awayAfterSec, 120);
  assert.equal(cfg('AWAY_AFTER_SEC=300\n').config.awayAfterSec, 300);
  for (const bad of ['0', '-5', 'abc', '1.5', '', '12s']) {
    const r = cfg(`AWAY_AFTER_SEC=${bad}\n`);
    if (bad === '') { assert.equal(r.config.awayAfterSec, 120, 'пустое значение - как нет ключа'); continue; }
    assert.match(r.error, /AWAY_AFTER_SEC/, bad);
    assert.ok(!r.error.includes(TOKEN));
  }
});

test('loadConfig: AWAY_WITHIN_SEC - по умолчанию 300, число из файла', () => {
  assert.equal(cfg('').config.awayWithinSec, 300);
  assert.equal(cfg('AWAY_WITHIN_SEC=600\n').config.awayWithinSec, 600);
});

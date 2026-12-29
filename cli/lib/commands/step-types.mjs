// claude-wt steps types [--save | --reset]: типы шагов и их цвета. Зовёт пикер (настройки) и агенты.
// --save берёт {types} из stdin.
import { parseLegacyArgs } from '../args.mjs';
import { exit } from '../legacy.mjs';
import { loadTypes, saveTypes, resetTypes } from '../step-types.mjs';
import { readCapped } from './msg-hook.mjs';

const no = (error, why) => exit(1, { ok: false, error, why });

export default async function stepTypes(argv, env) {
  const { flags } = parseLegacyArgs(argv, { bool: ['save', 'reset'] });
  if (Object.keys(flags).length > 1) no('usage', 'usage: claude-wt steps types [--save | --reset]');
  // Замка нет: --save заменяет файл целиком и прежнего не читает.
  try {
    if (flags.save) saveTypes(env, JSON.parse(readCapped(0, 1024 * 1024).toString('utf8')));
    if (flags.reset) resetTypes(env);
    return { code: 0, out: { ok: true, ...loadTypes(env) } };
  } catch (e) {
    return no('invalid', e.message);
  }
}

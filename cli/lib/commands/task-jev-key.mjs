// claude-wt task jev-key --save: ключ TypeSafe из stdin. В ответе - только последние 4 знака.
import { parseLegacyArgs } from '../args.mjs';
import { exit } from '../legacy.mjs';
import { saveKey, keyTail } from '../task-status/jev-key.mjs';
import { readCapped } from './msg-hook.mjs';

const no = (error, why) => exit(1, { ok: false, error, why });

export default async function taskJevKey(argv, env) {
  const { flags } = parseLegacyArgs(argv, { bool: ['save'] });
  if (!flags.save) no('usage', 'usage: claude-wt task jev-key --save, stdin: the key');
  const key = readCapped(0, 4096).toString('utf8').trim();
  // Причина отказа не повторяет ввод: это может быть ключ.
  if (!/^[^\s"']{8,512}$/.test(key)) no('usage', 'stdin must hold one key: 8 to 512 characters, no spaces or quotes');
  saveKey(env, key);
  return { code: 0, out: { ok: true, keyTail: keyTail(key) } };
}

// Где тесты CLI держат временные каталоги (не тест). Шина пишет с fsync, и на диске это
// главный тормоз прогона, поэтому по умолчанию берём tmpfs:
// - CCFZF_TEST_TMP, если задан явно;
// - иначе /dev/shm, если туда можно писать (Linux);
// - иначе os.tmpdir().
// Значение одно на процесс и одинаково в дочерних процессах тестов: они считают его так же.
import { accessSync, constants, statSync } from 'node:fs';
import { tmpdir } from 'node:os';

const SHM = '/dev/shm';

function writableDir(dir) {
  try {
    if (!statSync(dir).isDirectory()) return false;
    accessSync(dir, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pick() {
  const own = process.env.CCFZF_TEST_TMP;
  if (own) return own;
  return writableDir(SHM) ? SHM : tmpdir();
}

export const TEST_TMP = pick();

// Настоящий ~/.config/claude-wt-telegram.env тесты не читают: с ним у них появилась бы живая папка обмена.
// Здесь, потому что этот модуль подключают и сторож шины, и helpers.mjs.
process.env.CLAUDE_WT_TELEGRAM_CONFIG = '/dev/null';
delete process.env.CLAUDE_WT_TELEGRAM_DIR;

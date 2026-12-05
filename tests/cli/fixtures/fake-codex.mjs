// Подставной codex для тестов claude-wt review. Поведение - из окружения:
// FAKE_CODEX_LOG    - куда записать JSON: argv, cwd, что пришло в stdin и откуда, pid, часть env;
// FAKE_CODEX_STDOUT - файл, который печатается в stdout как есть;
// FAKE_CODEX_STDERR - текст в stderr;
// FAKE_CODEX_SLEEP  - секунды ждать перед выходом (таймаут);
// FAKE_CODEX_EXIT   - код выхода (0 по умолчанию).
import { readFileSync, readlinkSync, writeFileSync } from 'node:fs';

const env = process.env;
let stdinPath = null;
try { stdinPath = readlinkSync('/proc/self/fd/0'); } catch { /* не Linux или stdin закрыт */ }
let stdin = null;
try { stdin = readFileSync(0, 'utf8'); } catch (e) { stdin = `<${e.code}>`; }

if (env.FAKE_CODEX_LOG) {
  writeFileSync(env.FAKE_CODEX_LOG, JSON.stringify({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    stdinPath,
    stdin,
    pid: process.pid,
    env: {
      CLAUDE_WT_AGENT: env.CLAUDE_WT_AGENT ?? null,
      CLAUDE_WT_AGENT_NAME: env.CLAUDE_WT_AGENT_NAME ?? null,
      CLAUDE_WT_SPAWN_ID: env.CLAUDE_WT_SPAWN_ID ?? null,
      CLAUDE_WT_AGENT_FLAGS: env.CLAUDE_WT_AGENT_FLAGS ?? null,
    },
  }));
}
if (env.FAKE_CODEX_STDERR) process.stderr.write(env.FAKE_CODEX_STDERR);
if (env.FAKE_CODEX_STDOUT) process.stdout.write(readFileSync(env.FAKE_CODEX_STDOUT, 'utf8'));
const code = Number(env.FAKE_CODEX_EXIT ?? 0);
const sleep = Number(env.FAKE_CODEX_SLEEP ?? 0);
if (sleep > 0) setTimeout(() => process.exit(code), sleep * 1000);
else process.exitCode = code;

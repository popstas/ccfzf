// Общее для session-spawn.test.mjs, session-spawn-launch.test.mjs, session-spawn-codex.test.mjs (не тест).
import { beforeEach, afterEach } from 'node:test';
import http from 'node:http';
import { chmodSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { legacyWorld, run } from './legacy-world.mjs';

// claude-wt session spawn: открыть дочернюю сессию в окне claude-wt (POST /claude-wt/session-new).
// Вывод и коды — как у spawn.mjs скилла session-spawn: 0 — открыта (или dry-run), 1 — отказ, 3 — исход неизвестен.
export const SPAWN = ['session', 'spawn'];
export let e;
export let promptFile;

beforeEach(() => {
  e = legacyWorld();
  e.mark();
  e.tracker('box-a', { projects: ['/p/demo'], httpHost: 'box-a.test' });
  e.write('task.md', 'задание');
  promptFile = join(e.home, 'task.md');
  // Доверие каталога для codex пишется в CODEX_HOME: только временный, живой ~/.codex не трогаем.
  e.env.CODEX_HOME = join(e.home, '.codex');
});
afterEach(() => e.cleanup());

export const dry = (...extra) => run(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--dry-run', '--full', ...extra], e.env);
export const asSide = () => {
  e.write(`.claude/sessions/${e.me.pid}.json`, { pid: e.me.pid, sessionId: e.me.sessionId, name: 'boss', cwd: '/p/side' });
};

// --- --session-id, --mcp-config, --dev-channels (бот-делегат регистрирует ребёнка заранее) ---

export const SID = '11111111-2222-4333-8444-555555555555';

// Ошибку соединения без недоступной сети не получить: fetch подменяется в процессе spawn. «Закрытый порт
// из listen(0)» не годится - его тут же берёт мок соседнего файла и отвечает 200; любой постоянный порт
// зависит от машины (в WSL соединение с никем не слушаемым портом висит до таймаута).
export const fetchThrows = (cause) => ({
  ...e.env,
  NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(
    `globalThis.fetch=async()=>{throw new TypeError('fetch failed',{cause:Object.assign(new Error('x'),${JSON.stringify(cause)})})}`,
  )}`,
});
// Менеджера не достать: адрес не важен, fetch подменён.
export const NOWHERE = 'http://127.0.0.1:9';
export const refused = () => fetchThrows({ code: 'ECONNREFUSED' });

// Мок менеджера на порту 0: запоминает тела, отвечает данным статусом.
export async function mockManager(status = 200) {
  const bodies = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      const body = JSON.parse(b || '{}');
      bodies.push(body);
      const ok = status === 200;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(ok ? { ok: true, sessionId: body.sessionId, name: body.name } : { ok: false, reason: 'nope' }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { bodies, url: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}

export const mcpFile = () => {
  e.write('mcp.json', { mcpServers: { 'demo-bot': { command: 'node', args: ['x.ts'] } } });
  return join(e.home, 'mcp.json');
};
export const prompts = () => readdirSync(join(e.home, '.ccfzf/prompts')).sort();
export const mode = (rel) => statSync(join(e.home, rel)).mode & 0o777;

// --- --fork: ребёнок стартует копией разговора head (Стас 2026-11-21) ---

// claude-wt-new в подставном PATH раньше настоящего. Для spawn важны строки
// чтения спутников и маркеры возможностей.
export function wrapperWith(lines) {
  e.write('bin/claude-wt-new', ['#!/bin/sh', ...lines, 'exit 0', ''].join('\n'));
  chmodSync(join(e.home, 'bin/claude-wt-new'), 0o755);
}

export const wtNew = (fork = true, model = true, effort = true, agent = true, noAdvisor = true, envFile = true, codexOptions = true, crossAgent = true) => {
  const lines = [fork && 'f=$side_dir/$sid.fork', model && 'f=$side_dir/$sid.model',
    effort && 'f=$side_dir/$sid.effort', agent && 'f=$side_dir/$sid.agent',
    noAdvisor && 'f=$side_dir/$sid.no-advisor', envFile && 'f=$side_dir/$sid.env',
    agent && 'f=$side_dir/$sid.sandbox', agent && '# CCFZF_CODEX_SANDBOX_V1',
    codexOptions && '# CCFZF_CODEX_MODEL_EFFORT_V1',
    crossAgent && '# CCFZF_CROSS_AGENT_SPAWN_V1'].filter(Boolean);
  wrapperWith(lines);
};

// --- --effort: effort ребёнка; это условие запуска, а не пожелание, как модель ---

export const spawnArgs = (url, ...extra) => ['--task', 't', '--prompt-file', promptFile, '--url', url, '--session-id', SID, ...extra];

// --- журнал ~/.ccfzf/stats/spawn-models.jsonl (спека 2026-12-04-model-stats-design.md) ---

export const statLines = () => {
  const f = join(e.home, '.ccfzf/stats/spawn-models.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

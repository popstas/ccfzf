// Синтетические rollout-файлы codex для тестов отчётов и истории ревью (не тест). Формат - как у codex 0.172:
// строка JSON {timestamp, ordinal, type, payload}. Реальных id, промптов и путей здесь нет: репо публичное.
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultPrompt, planPrompt } from '../../cli/lib/commands/review.mjs';

const pad = (n) => String(n).padStart(2, '0');

export const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
export const BASE_SHA = '0f1e2d3c4b5a69788796a5b4c3d2e1f001122334';

export const reviewPromptText = (o = {}) => defaultPrompt({ base: o.base ?? BASE_SHA, head: o.head ?? SHA });
export const planPromptText = (o = {}) => planPrompt({ plan: o.plan ?? '/work/demo/docs/plan.md' });

// snap: { p: [процент, resets_at], s: [процент, resets_at] } - rate_limits после очередного token_count.
// tokens: total_token_usage последнего token_count (или массив накопительных).
export function rolloutLines(o) {
  const t0 = Date.parse(o.start);
  const at = (sec) => new Date(t0 + sec * 1000).toISOString();
  const lines = [];
  let ord = 0;
  const push = (sec, type, payload) => lines.push(JSON.stringify({ timestamp: at(sec), ordinal: ord++, type, payload }));
  push(0, 'session_meta', {
    id: o.id, timestamp: at(0), cwd: o.cwd ?? '/work/demo', originator: o.originator ?? 'codex_exec', cli_version: '0.172.0',
    source: 'exec', git: o.git === null ? undefined : { commit_hash: o.commit ?? SHA, branch: o.branch ?? 'feat/demo', repository_url: o.repoUrl ?? 'git@github.com:demo/app.git' },
  });
  push(1, 'event_msg', { type: 'task_started', turn_id: 't1' });
  push(2, 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are Codex.' }] });
  push(2, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /work/demo\n\nbe nice' }] });
  for (const text of o.prompts ?? []) push(3, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  push(3, 'turn_context', { model: o.model ?? 'gpt-6.2-sol', effort: o.effort ?? 'high', cwd: o.cwd ?? '/work/demo' });
  const snaps = o.snaps ?? [];
  const toks = Array.isArray(o.tokens) ? o.tokens : (o.tokens ? [o.tokens] : []);
  const n = Math.max(snaps.length, toks.length);
  for (let i = 0; i < n; i++) {
    const s = snaps[i];
    const u = toks[i];
    push(4 + i, 'event_msg', {
      type: 'token_count',
      info: u ? { total_token_usage: { input_tokens: u.input, cached_input_tokens: u.cached ?? 0, output_tokens: u.output ?? 0, reasoning_output_tokens: u.reasoning ?? 0, total_tokens: u.input + (u.output ?? 0) } } : null,
      rate_limits: s ? { limit_id: 'codex', primary: s.p ? { used_percent: s.p[0], window_minutes: 300, resets_at: s.p[1] } : null, secondary: s.s ? { used_percent: s.s[0], window_minutes: 10080, resets_at: s.s[1] } : null } : null,
    });
  }
  if (o.complete !== false) {
    push(4 + n, 'event_msg', {
      type: 'task_complete', turn_id: 't1', last_agent_message: o.text ?? null,
      ...(o.error ? { error: { message: o.error, codex_error_info: o.errorInfo ?? null } } : {}),
    });
  }
  return lines;
}

// Файл rollout в $dir/YYYY/MM/DD (день - по часам хоста, как делает codex). cut - обрезать последнюю строку.
export function writeRollout(dir, o) {
  const d = new Date(o.start);
  const folder = join(dir, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
  mkdirSync(folder, { recursive: true });
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  const file = join(folder, `rollout-${stamp}-${o.id}.jsonl`);
  const lines = rolloutLines(o);
  let text = `${lines.join('\n')}\n`;
  if (o.cut) text = `${lines.slice(0, -1).join('\n')}\n${lines[lines.length - 1].slice(0, 40)}`;
  writeFileSync(file, text);
  if (o.mtime) utimesSync(file, new Date(o.mtime), new Date(o.mtime));
  return file;
}

export const idN = (n) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

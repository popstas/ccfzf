// Задачи в tasks.md вольтов: открытые пункты верхнего уровня и их прямые подпункты.
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { cleanLabel } from '../durations.mjs';

// Задачи текста: [{title, subs: [{i, prefix, body}]}], i - номер строки, body - без маркера списка и \r.
export function tasksIn(text) {
  const tasks = [];
  let task = null;
  text.split('\n').forEach((line, i) => {
    if (/^\S/.test(line)) {
      task = /^- \[ \] /.test(line) ? { title: cleanLabel(line).slice(0, 160), subs: [] } : null;
      if (task) tasks.push(task);
      return;
    }
    const m = task && line.match(/^([ \t]+)([-*] )(.*?)\r?$/);
    if (m) task.subs.push({ i, indent: m[1].length, prefix: m[1] + m[2], body: m[3] });
  });
  // Только прямые подпункты: наименьший отступ среди пунктов задачи.
  for (const t of tasks) {
    const min = Math.min(...t.subs.map((s) => s.indent));
    t.subs = t.subs.filter((s) => s.indent === min);
  }
  return tasks;
}

export const statusSub = (task) => task.subs.find((s) => /^Статус:/.test(s.body));

// "Статус: <название> - <подробность>"; дата ожидания в название не входит ("Отложена до 2026-12-30").
export function parseStatus(body) {
  const rest = body.replace(/^Статус:\s*/, '').trim();
  const [, head, detail = ''] = rest.match(/^(.*?)(?:\s+-\s+(.*))?$/);
  return { name: head.replace(/\s+до\s+(\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{2}(\.\d{4})?)$/, ''), detail };
}

// Файл задач вольта. Нет файла - пусто.
const tasksFile = ({ vault, tasks }) => resolve(vault, tasks);

export function readTasks(vaults) {
  const out = [];
  const seen = new Set();
  for (const v of vaults) {
    const path = tasksFile(v);
    if (seen.has(path)) continue;
    seen.add(path);
    let text;
    try { text = readFileSync(path, 'utf8'); } catch { continue; }
    for (const t of tasksIn(text)) out.push({ ...t, file: path, vault: basename(v.vault) });
  }
  return out;
}

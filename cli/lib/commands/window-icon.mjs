// claude-wt window icon|badge <session> <name>|--clear: явная иконка окна
// (WM_SETICON) и значок на кнопке панели задач своей сессии — по имени файла из
// папки иконок машины окна (`claudeWt.windowIcons.dir` у её менеджера, только
// .ico). Явное перебивает автоматику менеджера: иконку проекта, правила badges
// и значок head (решение Стаса 23.11, вариант A); `--clear` возвращает её.
//
// Менеджер сохраняет заданное всегда и отвечает, встало ли (`applied`,
// `reason`): окна сейчас нет, иконки выключены — встанет само, код 0. Отказ
// (код 1) — только неизвестное имя или нет папки. Цели — машины всех окон
// сессии, как у session unread/seen; окна нет — код 2, если машина не названа
// (`--machine`/`--url`: тогда заданное ляжет там и встанет с окном). Повтор
// безопасен.
import { EXIT } from '../out.mjs';
import { context, ownTarget } from '../act.mjs';
import { notApplied, setOnHost, setOnHosts } from '../window-set.mjs';

const ROUTE = { icon: '/claude-wt/window-icon', badge: '/claude-wt/window-badge' };

async function set(kind, args, opts, env) {
  const ctx = context(env);
  if (ctx.fail) return ctx.fail;
  const t = ownTarget(args[0], ctx.pic);
  if (t.fail) return t.fail;
  const name = args[1];
  if (Boolean(name) === Boolean(opts.clear) || args.length > 2) {
    return { code: EXIT.REFUSED, error: 'need <name> or --clear' };
  }
  const s = t.session;
  const base = { id: s.id, title: s.title };
  const body = { id: s.id, [kind]: name ?? null };
  const r = await setOnHosts({
    ctx, s, base, opts, one: (host, trackers) => setOnHost({ route: ROUTE[kind], key: kind, body, host, trackers, opts, env }),
  });
  if (r.fail) return r.fail;
  const { out, results } = r;
  const who = s.title ?? s.id;
  const what = name ? `${kind} ${name}` : kind;
  const why = notApplied(results);
  if (!why) {
    const where = results.map((x) => x.host).join(', ');
    return { ...out, text: name ? `set ${what} for ${who} on ${where}` : `cleared ${what} for ${who} on ${where}` };
  }
  return { ...out, text: `saved ${what} for ${who}, not applied on ${why}` };
}

export const icon = (args, opts, env) => set('icon', args, opts, env);
export const badge = (args, opts, env) => set('badge', args, opts, env);

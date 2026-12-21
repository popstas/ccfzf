// claude-wt window taskbar <session> hide|show|auto|background: кнопка окна своей сессии на
// панели задач. `hide` прячет её, `show` держит видимой вопреки автоматике
// пикера (гашение приглушённых), `auto` возвращает решение менеджеру. Менеджер
// сам снимает `hide` на новом ходу сессии и при закрытии окна; сигнал (вопрос,
// непросмотренный итог, мигание кеша) держит кнопку при любом режиме.
// `background` — скрытая сессия: окно свёрнуто и без кнопки до вопроса, ошибки
// API или своего итога (мигание кеша кнопку не возвращает); новый ход режим не
// снимает, только `auto`, `show` и закрытие окна. Старый менеджер отказывает.
//
// Менеджер сохраняет режим всегда и отвечает, встало ли (`applied`, `reason`) —
// как у window icon. Тело обязано нести ключ `taskbar`: без него менеджер
// отказывает, поэтому `auto` шлёт явный null. Цели — машины всех окон сессии;
// окна нет — код 2. Повтор безопасен.
import { EXIT } from '../out.mjs';
import { context, ownTarget } from '../act.mjs';
import { notApplied, setOnHost, setOnHosts } from '../window-set.mjs';

const ROUTE = '/claude-wt/window-taskbar';
const MODES = { hide: 'hidden', show: 'shown', auto: 'auto', background: 'background' };

export async function taskbar(args, opts, env) {
  const ctx = context(env);
  if (ctx.fail) return ctx.fail;
  const t = ownTarget(args[0], ctx.pic);
  if (t.fail) return t.fail;
  const mode = args[1];
  if (!Object.hasOwn(MODES, mode) || args.length > 2) {
    return { code: EXIT.REFUSED, error: 'need hide, show, auto or background' };
  }
  const s = t.session;
  const base = { id: s.id, title: s.title };
  const body = { id: s.id, taskbar: mode === 'auto' ? null : mode };
  const r = await setOnHosts({
    ctx, s, base, opts, one: (host, trackers) => setOnHost({ route: ROUTE, key: 'taskbar', body, host, trackers, opts, env }),
  });
  if (r.fail) return r.fail;
  const { out, results } = r;
  const who = s.title ?? s.id;
  const why = notApplied(results);
  if (!why) {
    return { ...out, text: `taskbar ${MODES[mode]} for ${who} on ${results.map((x) => x.host).join(', ')}` };
  }
  return { ...out, text: `saved taskbar ${mode} for ${who}, not applied on ${why}` };
}

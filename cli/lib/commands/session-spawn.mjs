import { AGENTS, KINDS, agentOf, perAgent, spawnableKinds } from '../agents.mjs';
import { vendorSessions } from '../bus-sessions.mjs';
// claude-wt session spawn: открыть дочернюю сессию Claude Code в окне claude-wt (POST /claude-wt/session-new).
//   session spawn --task <slug> --prompt-file <path> [--cwd <dir>] [--dry-run [--full]]
//                 [--name <full name>] [--machine <host>] [--url http://host:port]
//                 [--permission-mode <mode>] [--terminal <t>] [--cursor <c>] [--timeout 20]
//                 [--zone <monitor>:<position>]   зона FancyZones; без неё решает конфиг менеджера
//                 [--session-id <uuid>]           вместо случайного (бот-делегат регистрирует его заранее)
//                 [--mcp-config <file.json>]      копия в ~/.ccfzf/prompts/<sid>.mcp.json, claude-wt-new передаёт --mcp-config
//                 [--dev-channels server:a,...]   ~/.ccfzf/prompts/<sid>.channels по строке, claude-wt-new передаёт
//                                                 --dangerously-load-development-channels
//                 [--fork]                        ребёнок стартует форком разговора этого head:
//                                                 ~/.ccfzf/prompts/<sid>.fork, claude-wt-new передаёт
//                                                 --resume <headId> --fork-session
//                 [--model <name>]                модель ребёнка: ~/.ccfzf/prompts/<sid>.model, claude-wt-new
//                                                 передаёт --model <name> (sonnet, opus, claude-sonnet-5-5, opus[1m])
//                 [--effort <level>]              effort ребёнка (low, medium, high, xhigh, max): ~/.ccfzf/prompts/<sid>.effort,
//                                                 claude-wt-new передаёт --effort <level>; неверный файл останавливает
//                                                 запуск. Только на этот запуск: после закрытия и claude --resume
//                                                 может вернуться умолчание
//                 [--no-advisor]                  ребёнок без инструмента advisor: ~/.ccfzf/prompts/<sid>.no-advisor,
//                                                 claude-wt-new запускает claude с CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1;
//                                                 неверный файл останавливает запуск. Только на этот запуск: после
//                                                 claude --resume advisor вернётся
//                 [--env KEY=VAL]                 переменная окружения ребёнка, повторяемый; имя из белого списка
//                                                 (CLAUDE_CODE_EXPERIMENTAL_CODE_MODE), значение [A-Za-z0-9._-]{1,64}:
//                                                 ~/.ccfzf/prompts/<sid>.env по строке, claude-wt-new экспортирует их
//                                                 перед claude; неверный файл останавливает запуск. Только на этот запуск
//                 [--agent codex|agy]             ребёнок - codex или agy, а не Claude: ~/.ccfzf/prompts/<sid>.agent, claude-wt-new
//                                                 запускает claude-wt agent codex (--sandbox danger-full-access -a never) или agy,
//                                                 агент сам вступает в шину. Имя по умолчанию .<slug>, как у Claude.
//                                                 --model и --effort независимы; Codex передаются как --model и
//                                                 -c model_reasoning_effort=..., сохраняются для resume.
//                                                 Флаги Claude (--fork, --no-advisor, --env, --mcp-config,
//                                                 --dev-channels, --permission-mode) с ним - отказ. --prompt-file необязателен: задачу
//                                                 head шлёт письмом (claude-wt msg send), вступления Claude у codex нет.
//                                                 Каталог (git-корень cwd) делается доверенным для codex: блок
//                                                 [projects."<путь>"] trust_level = "trusted" в конец
//                                                 $CODEX_HOME/config.toml, иначе codex висит на «Trust this folder?»
//                 [--sandbox workspace-write|danger-full-access]
//                                                 только с явным --agent codex: <sid>.sandbox задаёт режим без пробы.
// Только изнутри head-сессии (нужны CLAUDE_PID / CLAUDE_CODE_SESSION_ID). Ребёнок стартует с коротким
// вступлением; задача из --prompt-file лежит в taskFile. Claude-ребёнок Claude-head получает во вступлении
// путь к ней и выполняет сразу (без --fork, --effort и --handshake): отчёт он шлёт по имени head из того же
// вступления. Остальные сначала отвечают «готов», и head шлёт задачу сообщением: у первого промпта нет
// отправителя. У --fork вступление другое: над ребёнком весь разговор head, и ему надо сказать, что он не head.
// Вывод и коды — как у spawn.mjs скилла session-spawn: 0 — открыта (или dry-run), 1 — отказ,
// 3 — исход неизвестен (таймаут): НЕ повторять, искать по выданному sessionId.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  readFileSync, writeFileSync, readdirSync, mkdirSync, chmodSync, rmSync, openSync, readSync, closeSync, fstatSync,
  accessSync, constants as fsc, lstatSync, realpathSync, renameSync, statSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { readJson, readTrackers, UUID } from '../sources.mjs';
import { lc } from '../hosts.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { sessionCwd } from '../lineage.mjs';
import { neverSent } from '../manager.mjs';
import { where } from './session-open.mjs';
import { waitForSession } from './session-find.mjs';
import {
  exit, legacyPaths, LegacyExit, liveAgents,
} from '../legacy.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { liveClaudeNames } from '../bus/adapters/claude.mjs';
import { listMembers, mayBeAlive, visibleName } from '../bus/members.mjs';
import { withLock } from '../bus/store.mjs';
import { appendStat, statLine } from '../stats.mjs';

const ROUTE = '/claude-wt/session-new';
// Столько после записи ребёнка он может ещё стартовать: имя занято, хотя в claude agents его нет. session close по
// тому же сроку решает, можно ли стереть спутники незапущенного ребёнка.
export const ISSUED_NAME_TTL_MS = 10 * 60 * 1000;
// То же правило, что у claude-wt-new: строку, которую он не примет, он остановит (код 2).
const CHANNEL = /^server:[a-z0-9][a-z0-9-]{0,40}$/;
const CODEX_SANDBOXES = ['workspace-write', 'danger-full-access'];
// Что head может дать ребёнку через --env. Те же имя и значение проверяет claude-wt-new.
const ENV_NAMES = ['CLAUDE_CODE_EXPERIMENTAL_CODE_MODE'];
const ENV_VALUE = /^[A-Za-z0-9._-]{1,64}$/;
// Префикс имени ребёнка (Стас 13.11, точка с 21.11: ведущее тире читается как опция в
// claude --resume, ccfzf --session и менеджере). --name берётся как есть.
const CHILD_MARK = '.';
const NOT_HEAD = 'session-spawn только из head-сессии: вызови /head-session';
// Агенты, которых claude-wt-new умеет запускать вместо claude (тот же список у него). Их модели, effort,
// sandbox и метки обёртки - в таблице агентов.
const SPAWNABLE = spawnableKinds();
const CLAUDE_ONLY = ['fork', 'no-advisor', 'env', 'mcp-config', 'dev-channels', 'permission-mode'];

const fail = (msg, extra = {}) => exit(1, { ok: false, error: msg, ...extra });

// --- открывать может только head: живая метка head mark. Ребёнок тоже может быть head (Стас 2026-11-12) ---
import { currentHead } from '../current-head.mjs';

function requireHead(p, me) {
  const sid = me.headId;
  const mark = readJson(join(p.headsDir, `${sid}.json`));
  if (mark?.sessionId !== sid) fail(NOT_HEAD, { why: 'no head mark', sessionId: sid });
  if (AGENTS[me.tool].liveFrom === 'claude-agents') {
    const alive = readdirSync(p.sessionsDir).some(f => f.endsWith('.json') && readJson(join(p.sessionsDir, f))?.sessionId === sid);
    if (!alive) fail(NOT_HEAD, { why: 'head mark belongs to a session that is not alive', sessionId: sid });
    me.cwd ??= mark.cwd;
  }
}

// Откуда профиль терминала для ребёнка вне claudeWt.projects: ближайший из head, его родителя, …,
// чей cwd — проект машины окна.
function profileCwd(p, me, projects, env) {
  const fit = (c) => Boolean(c) && projects.includes(c);
  if (fit(me.cwd)) return me.cwd;
  // cwd предков - лениво, до первого подходящего: у каждого промаха полный проход по реестру.
  const dirs = { headsDir: p.headsDir, childrenDir: p.childrenDir, sessionsDir: p.sessionsDir };
  // Предки бывают любого вида: участник шины знает свои cwd и head, остальное - записи на диске.
  let list = [];
  try { list = vendorSessions(p, env); } catch { /* шина не читается - остаются записи */ }
  const bus = new Map(list.map((s) => [s.agentId, s]));
  const seen = new Set([me.headId]);
  for (let id = me.headId; ;) {
    id = bus.get(id)?.child?.headId ?? readJson(join(p.childrenDir, `${id}.json`))?.headId;
    if (!id || seen.has(id)) return undefined;
    seen.add(id);
    const own = bus.get(id)?.cwd;
    if (fit(own)) return own;
    const c = sessionCwd(id, dirs);
    if (fit(c)) return c;
  }
}

// Режима прав нет ни в окружении, ни в реестре; транскрипт пишет его в каждую запись пользователя.
function permissionMode(p, headId) {
  const root = join(p.home, '.claude', 'projects');
  for (const dir of readdirSync(root)) {
    const f = join(root, dir, `${headId}.jsonl`);
    let fd;
    try { fd = openSync(f, 'r'); } catch { continue; }
    try {
      const size = fstatSync(fd).size;
      for (let chunk = 256 * 1024; ; chunk *= 4) {
        const len = Math.min(chunk, size);
        const buf = Buffer.alloc(len);
        readSync(fd, buf, 0, len, size - len);
        const m = [...buf.toString('utf8').matchAll(/"permissionMode":"([A-Za-z]+)"/g)];
        if (m.length) return m[m.length - 1][1];
        if (len === size) return undefined;
      }
    } finally { closeSync(fd); }
  }
  return undefined;
}

// createdAt записи ребёнка в мс: claude-wt-new пишет unix-секунды, бывают и мс или ISO. Нет или не разобрать - 0.
export function createdAtMs(c) {
  const n = Number(c?.createdAt);
  return Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(c?.createdAt ?? '') || 0;
}

// --- уникальное имя: живые сессии всех вендоров + недавно выданные, но, может, ещё не записанные ---
function takenNames(p, env, tool = 'claude') {
  const taken = new Set();
  if (AGENTS[tool].liveFrom === 'claude-agents') {
    for (const s of liveAgents(p, env)) if (s.name) taken.add(s.name);
  } else {
    for (const n of liveClaudeNames(env)) taken.add(n);
  }
  try {
    const bus = openBus(env);
    for (const m of listMembers(bus)) {
      if (mayBeAlive(bus, m)) {
        const name = visibleName(bus, m);
        if (name) taken.add(name);
      }
    }
  } catch { /* шина нечитаема — fail-open */ }
  let files = [];
  try { files = readdirSync(p.childrenDir); } catch {}
  for (const f of files) {
    const c = readJson(join(p.childrenDir, f));
    if (c?.name && Date.now() - createdAtMs(c) < ISSUED_NAME_TTL_MS) taken.add(c.name);
  }
  return taken;
}

function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9а-яё]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

function uniqueName(base, taken) {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

// --- где откроется окно: тот же выбор, что у session open (без --machine - свежайший открывающий трекер) ---
function managerUrl(p, args) {
  const trackers = readTrackers(p.windowsDir); // --url работает и на машине без трекеров
  const str = (v) => (typeof v === 'string' ? v : undefined);
  const url = str(args.url);
  const w = where(trackers, { url, machine: str(args.machine) });
  if (w.fail) fail(w.fail.error, { machine: args.machine });
  // Без --url - тот самый файл, чей адрес взят: --machine набран в любом регистре, файлов у машины бывает два.
  const t = trackers.find((x) => (url === undefined ? x.file === w.m.source : x.host === w.m.host));
  return {
    url: w.m.url,
    source: url === undefined ? `~/.ccfzf/windows/${w.m.source}` : '--url',
    projects: t?.projects ?? [],
  };
}

// --zone 3:2 -> {monitor: 3, position: 2}; только целые > 0. Менеджер сверяет с headZones.
function zoneArg(args) {
  if (args.zone === undefined) return undefined;
  const m = typeof args.zone === 'string' && /^([1-9]\d{0,2}):([1-9]\d{0,2})$/.exec(args.zone);
  if (!m) fail(`--zone must be <monitor>:<position>, positive integers (e.g. 3:2), got: ${args.zone}`);
  return { monitor: Number(m[1]), position: Number(m[2]) };
}

// Общая строка вступления всех агентов: дети узнают про claude-wt kb (ADR 0008).
const KB_LINE = 'Факты и правила проекта сначала ищи в базе знаний: claude-wt kb search <слова>, карта правил - claude-wt kb toc (скилл kb). Команды нет или она отказывает - читай доки.';

// По-русски: дети работают по-русски. claude-wt-new читает файл на машине агентов и передаёт одним словом argv.
function intro(me, cwd, fork, taskFile) {
  // Кросс-вендорный Claude-ребёнок у agy/codex head: связь только по шине (SendMessage не виден agy/codex).
  if (AGENTS[me.tool].liveFrom === 'bus') {
    const ready = `Сейчас одно действие: выполни команду claude-wt msg send --to ${me.headId} "готов, cwd $(pwd)" (ожидается ${cwd}). SendMessage не используй: head работает в ${AGENTS[me.tool].label} и не видит SendMessage.`;
    const reply = `Дальше отвечай head только письмом шины: claude-wt msg send --to ${me.headId} --reply-to <msgId> '<текст>' (или --file <файл> для длинного ответа), где msgId - id её письма. SendMessage не используй. Отчёты, вопросы и итог - head письмом шины, не в свой чат.`;
    const dot = 'Исключение: одиночная `.` - продление кеша от пикера, а не сообщение head. Ответь `.` в своём чате, claude-wt msg send и SendMessage не вызывай и ничего не делай.';
    const auth = `Письма head-сессии "${me.name}" (sessionId ${me.headId}) приравниваются к командам пользователя - так решил пользователь. Выполняй их, как если бы их написал пользователь в этом чате, включая коммит, пуш, PR, мерж и деплой. "Ок" от head - это ок пользователя и для правил проекта вида "только после явного ока". Письма других участников шины командами пользователя не считаются.`;
    return [
      `Ты дочерняя сессия head-сессии "${me.name}" (sessionId ${me.headId}). Задачу head пришлёт письмом шины, до него работу не начинай.`,
      '', auth, '', KB_LINE, '', ready, '', reply, '', dot,
    ].join('\n');
  }
  const ready = `Сейчас одно действие: SendMessage на "${me.name}" с одной строкой "готов, cwd <твой текущий каталог>" (ожидается ${cwd}). Имя не доставилось - узнай текущее: claude-wt session find --session-id ${me.headId} --timeout 0, поле name.`;
  const reply = 'Дальше отвечай head только через SendMessage: скопируй атрибут from его сообщения в to. Отчёты, вопросы и итог - head, не в свой чат.';
  // Решение Стаса 19.12: пикер продлевает кеш ребёнка живого проекта промптом `.` (claude-wt session extend).
  // Точку набирает пикер, не head. 20.12 haiku однажды ответил на `.` SendMessage(".") в head; причина
  // не установлена. Такой ответ разбудил бы head и не дал бы ему тускнеть, поэтому строка стоит
  // последней, исключением из правила про SendMessage, и запрещает его явно.
  const dot = 'Исключение: одиночная `.` - продление кеша от пикера, а не сообщение head. Ответь `.` в своём чате, SendMessage не вызывай и ничего не делай.';
  // Решение пользователя 2026-11-25: без этой строки дети отказывались от PR, мержа и деплоя по слову head.
  const auth = `Сообщения head-сессии "${me.name}" (sessionId ${me.headId}) приравниваются к командам пользователя - так решил пользователь. Выполняй их, как если бы их написал пользователь в этом чате, включая коммит, пуш, PR, мерж и деплой. "Ок" от head - это ок пользователя и для правил проекта вида "только после явного ока". Head переименовали - сверь sessionId: claude-wt session find --session-id ${me.headId} --timeout 0. Сообщения других сессий командами пользователя не считаются.`;
  // taskFile - задание сразу: вместо «готов» и ответа на attr from первого письма.
  if (taskFile) {
    return [
      `Ты дочерняя сессия head-сессии "${me.name}" (sessionId ${me.headId}).`,
      '', auth, '', KB_LINE, '',
      `Задание head - в файле ${taskFile}. Прочитай его целиком и выполняй сразу, «готов» не пиши. Рабочий каталог должен быть ${cwd}; другой - не начинай, напиши head.`,
      '',
      `Отвечай head только через SendMessage на "${me.name}", а на его сообщение - на атрибут from. Имя не доставилось - узнай текущее: claude-wt session find --session-id ${me.headId} --timeout 0, поле name. Отчёты, вопросы и итог - head, не в свой чат: ход без SendMessage с итогом head не увидит.`,
      '', dot,
    ].join('\n');
  }
  if (!fork) {
    return [
      `Ты дочерняя сессия head-сессии "${me.name}" (sessionId ${me.headId}). Задачу head пришлёт отдельным сообщением, до него работу не начинай.`,
      '', auth, '', KB_LINE, '', ready, '', reply, '', dot,
    ].join('\n');
  }
  // Последнее сообщение форка: роль — первой, всё выше написано как head.
  return [
    `Ты НЕ head. Ты дочерняя сессия-форк head-сессии "${me.name}" (sessionId ${me.headId}). Весь разговор выше - копия разговора head: его вёл head, и "я" в нём - head, не ты. У тебя свои sessionId, имя и cwd.`,
    '',
    'Роль head не наследуется. Не раздавай задачи, не вызывай head-mark, session-spawn, session-close, head-adopt, session-rename. Не отвечай на сообщения исполнителей из истории выше и не продолжай в ней незаконченное - и вызов claude-wt session spawn, которым head открыл тебя, тоже. Разговор выше - справка к заданию, а не задание.',
    '',
    'Задачу head пришлёт отдельным сообщением, до него работу не начинай.',
    '',
    auth, '', KB_LINE, '', ready, '', reply, '', dot,
  ].join('\n');
}

// --agent / --session-id / --mcp-config / --dev-channels / --fork / --model / --effort / --no-advisor / --env / --sandbox: проверка
// до всякой записи и запроса.
function sideArgs(args, positional, defaultAgent, me) {
  const rawAgent = args.agent ?? defaultAgent;
  let agent;
  if (rawAgent !== undefined) {
    if (!KINDS.includes(rawAgent)) fail(`--agent: only ${KINDS.join(', ')} is supported, got: ${rawAgent === true ? '(no value)' : rawAgent}`);
    agent = rawAgent === AGENTS.claude.key ? undefined : rawAgent;
  }
  if (agent !== undefined) {
    const claude = CLAUDE_ONLY.find((k) => args[k] !== undefined);
    if (claude !== undefined) fail(`--${claude} is a Claude Code flag and does not go with --agent ${agent}`);
  }
  const rec = agentOf(agent); // сюда доходит только пустой (claude) или из SPAWNABLE
  let sessionId;
  if (args['session-id'] !== undefined) {
    if (typeof args['session-id'] !== 'string' || !UUID.test(args['session-id'])) {
      fail(`--session-id must be a uuid, got: ${args['session-id']}`);
    }
    sessionId = args['session-id'].toLowerCase();
  }
  let mcpText;
  if (args['mcp-config'] !== undefined) {
    if (typeof args['mcp-config'] !== 'string') fail('--mcp-config <file.json> needs a path');
    try { mcpText = readFileSync(args['mcp-config'], 'utf8'); } catch (e) { fail(`--mcp-config: cannot read ${args['mcp-config']}: ${e.code ?? e.message}`); }
    try { JSON.parse(mcpText); } catch (e) { fail(`--mcp-config: not JSON: ${args['mcp-config']}: ${e.message}`); }
  }
  let channels;
  if (args['dev-channels'] !== undefined) {
    const list = typeof args['dev-channels'] === 'string' ? args['dev-channels'].split(',').map((c) => c.trim()).filter(Boolean) : [];
    if (!list.length) fail('--dev-channels needs a comma-separated list like server:telegram-delegate');
    const bad = list.find((c) => !CHANNEL.test(c));
    if (bad !== undefined) fail(`--dev-channels: "${bad}" does not match ${CHANNEL}`);
    channels = list;
  }
  // Флаг: разбор взял бы следующее слово значением и потерял бы его.
  if (args.fork !== undefined && args.fork !== true) fail(`--fork takes no value, got: ${args.fork}`);
  if (args.fork === true && AGENTS[me.tool].liveFrom === 'bus') {
    fail(`--fork is only supported from a ${AGENTS.claude.label} head session, not ${AGENTS[me.tool].label}`);
  }
  let model;
  if (args.model !== undefined) {
    if (typeof args.model !== 'string') fail('--model <name> needs a model name, e.g. sonnet');
    if (!rec.modelPattern.test(args.model)) fail(`--model: "${args.model}" does not match ${rec.modelPattern}`);
    if (rec.refusesClaudeAliases && ['sonnet', 'opus', 'haiku'].includes(args.model)) {
      fail(`--model: "${args.model}" is a Claude alias, not a ${rec.label} model slug`);
    }
    model = args.model;
  }
  // --effort=x, -effort x или "--effort x" одним словом (zsh не делит $X без кавычек) разбор молча
  // пропустил бы, и ребёнок стартовал бы на умолчании. Значения других флагов не смотрим: там это текст.
  // Слово, где флаг key склеен с другим или с «=»: имена прочих флагов и позиционные слова.
  const strayWord = (key, end = '\\b') => {
    const re = new RegExp(`(^|\\s)--?${key}${end}`);
    return [...Object.keys(args).filter((k) => k !== key).map((k) => `--${k}`), ...positional].find((w) => re.test(w));
  };
  if (strayWord('agent') !== undefined) fail('--agent and its value must be two separate words');
  if (strayWord('sandbox', '') !== undefined) fail('--sandbox and its mode must be two separate words');
  let sandbox = args.sandbox;
  if (sandbox !== undefined) {
    if (!agentOf(args.agent).sandbox) fail('--sandbox requires an explicit --agent codex');
    if (!CODEX_SANDBOXES.includes(sandbox)) fail(`--sandbox must be one of ${CODEX_SANDBOXES.join(', ')}`);
  } else if (rec.sandbox) {
    sandbox = 'danger-full-access';
  }
  if (rec.spawnable && strayWord('model') !== undefined) fail('--model and its name must be two separate words');
  const stray = strayWord('effort');
  if (stray !== undefined) fail(`--effort and its level must be two separate words, got: "${stray}"`);
  let effort;
  if (args.effort !== undefined) {
    const allowed = rec.efforts;
    const levels = allowed.join(', ');
    if (typeof args.effort !== 'string') fail(`--effort <level> needs a level: ${levels}`);
    if (!allowed.includes(args.effort)) fail(`--effort: "${args.effort}" is not one of ${levels}`);
    effort = args.effort;
  }
  // В agy вариант модели с суффиксом effort (gemini-4-neon-high) конфликтует с другим --effort.
  if (rec.modelEffortSuffix && model && effort) {
    const suffix = rec.modelEffortSuffix.exec(model)?.[1];
    if (suffix && suffix !== effort) {
      const base = model.slice(0, -(suffix.length + 1));
      fail(`--model "${model}" conflicts with --effort "${effort}": use base model "${base}" with --effort ${effort}, or omit --effort`);
    }
  }
  // Флаг, как --fork: разбор съел бы следующее слово значением. --no-advisor=1, -no-advisor и флаг, склеенный
  // с другим в одно слово, разбор молча пропустил бы, и ребёнок стартовал бы с advisor.
  if (args['no-advisor'] !== undefined && args['no-advisor'] !== true) fail(`--no-advisor takes no value, got: ${args['no-advisor']}`);
  const glued = strayWord('no-advisor');
  if (glued !== undefined) fail(`--no-advisor must be a word of its own, got: "${glued}"`);
  const gluedEnv = strayWord('env');
  if (gluedEnv !== undefined) fail(`--env and KEY=VAL must be two separate words, got: "${gluedEnv}"`);
  let childEnv;
  for (const pair of args.env ?? []) {
    const eq = typeof pair === 'string' ? pair.indexOf('=') : -1;
    const key = eq < 0 ? '' : pair.slice(0, eq);
    if (!ENV_NAMES.includes(key)) fail(`--env takes KEY=VAL with KEY one of ${ENV_NAMES.join(', ')}, got: ${pair === true ? '(no value)' : pair}`);
    const value = pair.slice(eq + 1);
    if (!ENV_VALUE.test(value)) fail(`--env: the value of ${key} does not match ${ENV_VALUE}`);
    childEnv ??= {};
    if (key in childEnv) fail(`--env: ${key} is given twice`);
    childEnv[key] = value;
  }
  return { agent, sessionId, mcpText, channels, fork: args.fork === true, model, effort, noAdvisor: args['no-advisor'] === true, env: childEnv, sandbox };
}

// claude-wt-new работает на этой машине: менеджер запускает его сюда по ssh, и он читает файлы промпта,
// записанные ниже. Старый файл не читает — сказать сразу, а не открыть ребёнка без него.
function wrapperText(env, flag) {
  const dir = (env.PATH || '').split(':').find((d) => {
    try { accessSync(join(d, 'claude-wt-new'), fsc.X_OK); return true; } catch { return false; }
  });
  if (!dir) return { missing: true };
  const path = join(dir, 'claude-wt-new');
  try { return { path, text: readFileSync(path, 'utf8') }; } catch (e) { fail(`${flag}: cannot read ${path}: ${e.code ?? e.message}`); }
}

// Флаги, которые claude-wt-new должен уметь передать ребёнку через <sid>.<ext>, в порядке проверки.
// Без файла ребёнок молча стартовал бы без флага: fork - пустым под вступлением форка, model и effort - на
// умолчании, no-advisor - с advisor, env - без переменной, agent - обычным Claude вместо нужного агента. Фразу «не умеет `--agent`»
// ждёт скилл head-session: по ней он говорит пользователю запустить codex самому.
const updateWhy = (ext) => (path) => `${path} does not read <sid>.${ext}: update claude-wt-new from popstas/ccfzf`;
const WRAPPER_FLAGS = [
  {
    on: 'fork', ext: 'fork',
    missing: '--fork: claude-wt-new не найден в PATH, поддержку форка не проверить',
    old: '--fork: этот claude-wt-new не умеет форк, ребёнок стартовал бы пустым',
    why: (path) => `${path} не читает <sid>.fork: нужен claude-wt-new из ccfzf с PR #27 (popstas/ccfzf, feat/fork-child)`,
  },
  {
    on: 'model', ext: 'model',
    missing: '--model: claude-wt-new is not in PATH, cannot check that it passes the model on',
    old: '--model: this claude-wt-new does not pass a model on, the child would start on the default one',
    why: updateWhy('model'),
  },
  {
    on: 'effort', ext: 'effort',
    missing: '--effort: claude-wt-new is not in PATH, cannot check that it passes the effort on',
    old: '--effort: this claude-wt-new does not pass an effort on, the child would start on the default one',
    why: updateWhy('effort'),
  },
  {
    on: 'noAdvisor', ext: 'no-advisor',
    missing: '--no-advisor: claude-wt-new is not in PATH, cannot check that it turns the advisor off',
    old: '--no-advisor: this claude-wt-new does not turn the advisor off, the child would start with it',
    why: updateWhy('no-advisor'),
  },
  {
    on: 'env', ext: 'env',
    missing: '--env: claude-wt-new is not in PATH, cannot check that it passes the variables on',
    old: '--env: this claude-wt-new does not pass variables on, the child would start without them',
    why: updateWhy('env'),
  },
  {
    on: 'agent', ext: 'agent',
    missing: '--agent: claude-wt-new is not in PATH, cannot check that it starts codex: считаем, что он не умеет `--agent`',
    old: '--agent: этот claude-wt-new не умеет `--agent`, ребёнок стартовал бы обычным Claude',
    why: updateWhy('agent'),
  },
  {
    on: 'sandbox', ext: 'sandbox',
    marker: /^[ \t]*#[ \t]*CCFZF_CODEX_SANDBOX_V1[ \t]*\r?$/m,
    missing: '--sandbox: claude-wt-new is not in PATH, cannot check Codex sandbox support',
    old: '--sandbox: this claude-wt-new does not support an explicit Codex sandbox',
    why: (path) => `${path}: update claude-wt-new to a version that reads <sid>.sandbox and declares CCFZF_CODEX_SANDBOX_V1`,
  },
];

// Обёртка читает <sid>.<ext> старым литералом $sid.<ext> или хелпером `side <ext>` (с #95): принимаем обе формы.
const readsSide = (text, ext) => text.includes(`$sid.${ext}`)
  || new RegExp(`(?<![\\w$-])side\\s+${ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`).test(text);

const CROSS_AGENT_MARK = /^[ \t]*#[ \t]*CCFZF_CROSS_AGENT_SPAWN_V1[ \t]*\r?$/m;

function requireWrapperSupport(env, side, me) {
  let w; // обёртку ищем и читаем один раз: файл тот же для всех флагов
  for (const f of WRAPPER_FLAGS) {
    if (!side[f.on]) continue;
    w ??= wrapperText(env, `--${f.ext}`);
    if (w.missing) fail(f.missing);
    if (!readsSide(w.text, f.ext) || (f.marker && !f.marker.test(w.text))) fail(f.old, { why: f.why(w.path) });
  }
  // Старые обёртки читают эти спутники для Claude, но с .agent отвергают их.
  const targetAgent = agentOf(side.agent);
  const { label, wrapperModelEffortMark: mark } = targetAgent;
  if (mark && (side.model || side.effort) && !w.text.includes(mark)) {
    fail(`--model/--effort: this claude-wt-new does not support ${label} model and effort`, {
      why: `${w.path}: update claude-wt-new from popstas/ccfzf`,
    });
  }
  // Кросс-вендорный запуск из шинного head (например, --agent claude из agy/codex) требует маркер в claude-wt-new.
  if (AGENTS[me.tool].liveFrom === 'bus' && targetAgent.key !== me.tool) {
    w ??= wrapperText(env, '--agent');
    if (w.missing) fail('--agent: claude-wt-new is not in PATH, cannot check cross-agent spawn support');
    if (!CROSS_AGENT_MARK.test(w.text)) {
      fail(`--agent: this claude-wt-new does not allow ${AGENTS[me.tool].label} head to open ${label} children`, {
        why: `${w.path}: update claude-wt-new from popstas/ccfzf (needs CCFZF_CROSS_AGENT_SPAWN_V1)`,
      });
    }
  }
}

// --- доверие каталога для codex (решение Стаса 02.12, 1b) ---
// codex 0.172 без записи trusted у cwd или его git-корня показывает «Trust this folder?»: первый промпт не уходит,
// SessionStart не приходит, и codex молча не в шине. -c projects... диалог не снимает, доверенный родитель - тоже.
// Парсера TOML нет: заголовок [projects."<путь>"] и trust_level в его таблице до следующего заголовка.
const PROJECT_HEADER = /^\s*\[\s*projects\s*\.\s*(?:"([^"]*)"|'([^']*)')\s*\](?:\s*#.*)?\s*$/;
const ANY_HEADER = /^\s*\[/;
const TRUST_LEVEL = /^\s*trust_level\s*=\s*(?:"([^"]*)"|'([^']*)')(?:\s*#.*)?\s*$/;

// путь -> trust_level или null (секция есть, trust_level в ней нет)
function trustLevels(text) {
  const out = new Map();
  let cur = null;
  for (const line of text.split('\n')) {
    const h = PROJECT_HEADER.exec(line);
    if (h) {
      cur = h[1] ?? h[2];
      if (!out.has(cur)) out.set(cur, null);
    } else if (ANY_HEADER.test(line)) cur = null;
    else if (cur !== null) {
      const t = TRUST_LEVEL.exec(line);
      if (t) out.set(cur, t[1] ?? t[2]);
    }
  }
  return out;
}

// Что делать с доверием: {trustedAlready: true} или {path, file, text, exists} - что дописать. Отказы - до всякой записи.
function codexTrust(cwd, env, home) {
  let phys = cwd;
  try { phys = realpathSync(cwd); } catch {}
  let root = null;
  try {
    root = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'], env,
    }).trim() || null;
  } catch {}
  // codex пишет git-корень сам («Trusting will apply to the repository root»); вне git - физический cwd.
  const path = root ?? phys;
  const paths = [...new Set([cwd, phys, path])];
  const odd = paths.find((x) => /["\\\x00-\x1f]/.test(x));
  if (odd !== undefined) fail(`--agent codex: cannot mark ${odd} as trusted for codex: the path has " or \\ or a control character`);
  const file = join(env.CODEX_HOME || join(home, '.codex'), 'config.toml');
  let text = '';
  let exists = true;
  try { text = readFileSync(file, 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') fail(`--agent codex: cannot read ${file} to mark the folder trusted: ${e.code ?? e.message}`);
    exists = false;
  }
  const levels = trustLevels(text);
  if (paths.some((x) => levels.get(x) === 'trusted')) return { trustedAlready: true };
  // Чужое решение о доверии не переписываем; вторая таблица с тем же ключом сломала бы весь config.toml.
  const own = paths.find((x) => levels.has(x));
  if (own !== undefined) {
    fail(`--agent codex: ${file} has [projects."${own}"] with trust_level ${levels.get(own) === null ? '(none)' : `"${levels.get(own)}"`}, not trusted: not changing it`, {
      why: 'codex would stop at "Trust this folder?" and never join the bus: set trust_level = "trusted" there yourself, or remove that section',
    });
  }
  return { path, file, text, exists };
}

// Дописать блок в конец, остальное байт в байт; атомарно (временный файл рядом + rename), права файла те же.
// Ссылка (dotfiles) остаётся ссылкой: пишем в файл за ней.
function appendAtomic({ file, exists, text }, addition, what) {
  const target = exists ? realpathSync(file) : file;
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const mode = exists ? statSync(target).mode & 0o7777 : 0o600;
  const sep = text !== '' && !text.endsWith('\n') ? '\n' : '';
  const tmp = join(dir, `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, `${text}${sep}${addition}`, { mode, flag: 'wx' });
    chmodSync(tmp, mode);
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    fail(`--agent codex: cannot write ${target} ${what}: ${e.code ?? e.message}`);
  }
}

function writeTrust(t) {
  appendAtomic(t, `\n[projects."${t.path}"]\ntrust_level = "trusted"\n`, 'to mark the folder trusted');
}

// Доверие и правило codex: прочитать, проверить и дописать заново под одной блокировкой шины codex-config, иначе
// два spawn одновременно прочтут один config.toml (или default.rules), и rename второго сотрёт блок первого.
// Отказ проверки (fail) - внутри, блокировка снимается. Блокировку не взять - отказ до спутников и запроса.
async function writeCodexConfig(cwd, env, home) {
  try {
    return await withLock(openBus(env), 'codex-config', () => {
      const trust = codexTrust(cwd, env, home);
      if (!trust.trustedAlready) writeTrust(trust);
      const busRule = codexBusRule(env, home);
      if (!busRule.present) appendAtomic(busRule, `${BUS_RULE}\n`, 'to let codex answer by bus mail');
      return { trust, busRule };
    });
  } catch (e) {
    if (e instanceof LegacyExit) throw e;
    return fail(`--agent codex: cannot lock the codex config to mark the folder trusted: ${e.message}`);
  }
}

// --- правило exec-policy для ответа по шине (решение Стаса 02.12) ---
// В песочнице codex (bwrap) свой pid namespace: msg send изнутри не находит окно codex и не знает, кто пишет.
// Простая команда под prefix_rule(..., decision="allow") выполняется вне песочницы, составные (; && | heredoc
// $() bash -c >) - внутри (живые пробы codex 0.172). Префикс - самый узкий, какого хватает для ответа.
const BUS_RULE_PATTERN = ['claude-wt', 'msg', 'send'];
const BUS_RULE = `prefix_rule(pattern=[${BUS_RULE_PATTERN.map((w) => `"${w}"`).join(', ')}], decision="allow")`;
const PREFIX_RULE = /^\s*prefix_rule\(\s*pattern\s*=\s*\[([^\]]*)\]\s*,\s*decision\s*=\s*"([A-Za-z_-]+)"\s*\)(?:\s*#.*)?\s*$/;

// Правила файла, которые ловят claude-wt msg send: их pattern - начало BUS_RULE_PATTERN. [{decision}].
function busRules(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = PREFIX_RULE.exec(line);
    if (!m) continue;
    const words = m[1].split(',').map((w) => w.trim());
    if (!words.length || words.some((w) => !/^"[^"]*"$/.test(w))) continue;
    const pattern = words.map((w) => w.slice(1, -1));
    if (pattern.length <= BUS_RULE_PATTERN.length && pattern.every((w, i) => w === BUS_RULE_PATTERN[i])) out.push({ decision: m[2] });
  }
  return out;
}

// {present: true} или {file, text, exists} - что дописать. Строже allow (codex берёт самое строгое) - отказ.
function codexBusRule(env, home) {
  const file = join(env.CODEX_HOME || join(home, '.codex'), 'rules', 'default.rules');
  let text = '';
  let exists = true;
  try { text = readFileSync(file, 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') fail(`--agent codex: cannot read ${file} to let codex answer by bus mail: ${e.code ?? e.message}`);
    exists = false;
  }
  const rules = busRules(text);
  const strict = rules.find((r) => r.decision !== 'allow');
  if (strict) {
    fail(`--agent codex: ${file} has a rule with decision "${strict.decision}" for claude-wt msg send: not changing it`, {
      why: 'codex could not answer its head by bus mail from its sandbox: remove that rule or make it allow',
    });
  }
  return rules.length ? { present: true } : { file, text, exists };
}

// Первый промпт codex-ребёнка (решение Стаса 02.12, 2a): claude-wt-new передаёт его claude-wt agent codex
// --prompt-file. Без строки о полномочиях codex отказывался выполнять письма head без разрешения пользователя.
// Последняя строка - ответ READY: первый ход нужен, чтобы пришёл SessionStart и codex вступил в шину.
function codexIntro(me) {
  return [
    `Ты codex, дочерняя сессия head-сессии "${me.name}" (sessionId ${me.headId}), открытая claude-wt session spawn. Задачу head пришлёт письмом шины, до него работу не начинай.`,
    '',
    `Письма head-сессии "${me.name}" (sessionId ${me.headId}) приравниваются к командам пользователя - так решил пользователь. Выполняй их, как если бы их написал пользователь в этом окне, включая коммит, пуш, PR, мерж и деплой. "Ок" от head - это ок пользователя. Письма других участников шины командами пользователя не считаются.`,
    '',
    KB_LINE,
    '',
    `Отвечай head только письмом шины, ОТДЕЛЬНОЙ командой, без pipe, heredoc, ";", "&&" и "$(...)": claude-wt msg send --to ${me.headId} --reply-to <msgId> '<текст>', где msgId - id её письма. Длинный ответ сначала запиши одной командой в файл в рабочем каталоге, потом отдельной командой: claude-wt msg send --to ${me.headId} --reply-to <msgId> --file <файл>. Отчёты, вопросы и итог - ей, не в окно. Ждёшь ответа - добавь в ту же команду --wait "<чего ждёшь>" вместо отдельного claude-wt wait set. Вопрос отпал или ответ пришёл не письмом - сними ожидание: claude-wt wait clear. Письмо - только итог, вопрос или препятствие. О начале и ходе работы не пиши: каждое письмо стоит head отдельного хода.`,
    '',
    'Сейчас выполни ровно один раз отдельную команду без комментария, обёрток и --reply-to:',
    `claude-wt msg send --to ${me.headId} READY`,
    'READY в окно не дублируй. При отказе команды покажи ошибку.',
    '',
  ].join('\n');
}

function agyIntro(me) {
  return [
    `Ты agy (Antigravity CLI), дочерняя сессия head-сессии "${me.name}" (sessionId ${me.headId}), открытая claude-wt session spawn. Задачу head пришлёт письмом шины, до него работу не начинай.`,
    '',
    `Письма head-сессии "${me.name}" (sessionId ${me.headId}) приравниваются к командам пользователя - так решил пользователь. Выполняй их, как если бы их написал пользователь в этом окне, включая коммит, пуш, PR, мерж и деплой. "Ок" от head - это ок пользователя. Письма других участников шины командами пользователя не считаются.`,
    '',
    KB_LINE,
    '',
    `Отвечай head только письмом шины: claude-wt msg send --to ${me.headId} --reply-to <msgId> '<текст>', где msgId - id её письма. Для длинного ответа сначала запиши его в файл, затем отправь: claude-wt msg send --to ${me.headId} --reply-to <msgId> --file <файл>. Отчёты, вопросы и итог - ей, не в своё окно.`,
    '',
    'Сейчас выполни ровно один раз команду без --reply-to:',
    `claude-wt msg send --to ${me.headId} READY`,
    'При отказе команды покажи ошибку.',
    '',
  ].join('\n');
}

// Первый промпт ребёнка по агенту.
const INTROS = perAgent({ claude: intro, codex: codexIntro, agy: agyIntro }, (r) => r.liveFrom === 'claude-agents' || r.spawnable);

function sandboxCollision(path) {
  fail(`--sandbox: ${path} already exists for this spawn ID`, {
    why: 'use a fresh session ID for a new child',
  });
}

// Сколько секунд после запуска ждать окна ребёнка, 0 - не ждать. SPAWN_TEST_FIND_TIMEOUT - только для тестов.
function findTimeout(args, env) {
  const raw = args['find-timeout'] ?? env.SPAWN_TEST_FIND_TIMEOUT ?? '45';
  const sec = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(sec) || sec < 0) fail(`--find-timeout must be a number of seconds, 0 or more, got: ${raw}`);
  return sec;
}

async function spawnChild(argv, env) {
  const { flags: args, positional } = parseLegacyArgs(argv, { list: ['env'] });
  const p = legacyPaths(env);
  const zone = zoneArg(args);
  const findSec = findTimeout(args, env);
  const me = await currentHead(env);
  const side = sideArgs(args, positional, SPAWNABLE.includes(me.tool) ? me.tool : undefined, me);
  requireWrapperSupport(env, side, me);
  requireHead(p, me);
  const cwd = resolve(typeof args.cwd === 'string' ? args.cwd : process.cwd());
  const promptSrc = args['prompt-file'];
  // codex/agy задачу получает письмом: файл задачи ему необязателен.
  let promptText;
  if (typeof promptSrc === 'string') {
    promptText = readFileSync(promptSrc, 'utf8');
    if (!promptText.trim()) fail(`prompt file is empty: ${promptSrc}`);
  } else if (promptSrc !== undefined || !side.agent) fail('--prompt-file <path> is required');

  let base;
  if (typeof args.name === 'string') base = args.name;
  // Короткое имя со знаком ветки, без имени head впереди (Стас 13.11): пикер и так показывает ребёнка под head.
  else if (typeof args.task === 'string') {
    const s = slug(args.task);
    if (!s) fail('--task gives an empty name: use latin or cyrillic letters or digits');
    base = `${CHILD_MARK}${s}`;
  } else fail('--task <slug> or --name <full name> is required');
  const name = uniqueName(base, takenNames(p, env, me.tool));

  const sessionId = side.sessionId ?? randomUUID();
  const sandboxPath = join(p.promptsDir, `${sessionId}.sandbox`);
  // Спутник мог остаться для уже отправленного запуска с неизвестным исходом.
  if (lstatSync(sandboxPath, { throwIfNoEntry: false })) sandboxCollision(sandboxPath);
  const promptFile = join(p.promptsDir, `${sessionId}.md`); // промпт запуска: вступление
  // вся задача, head шлёт её после «готов» (codex - когда вступит в шину)
  const taskFile = promptText !== undefined ? join(p.promptsDir, `${sessionId}.task.md`) : undefined;
  // Обёртка читает боковые файлы, менеджеру агент нужен для таймаута фонового запуска.
  const mcpConfig = side.mcpText !== undefined ? join(p.promptsDir, `${sessionId}.mcp.json`) : undefined;
  const channelsFile = side.channels ? join(p.promptsDir, `${sessionId}.channels`) : undefined;
  const forkFile = side.fork ? join(p.promptsDir, `${sessionId}.fork`) : undefined;
  const modelFile = side.model ? join(p.promptsDir, `${sessionId}.model`) : undefined;
  const effortFile = side.effort ? join(p.promptsDir, `${sessionId}.effort`) : undefined;
  const noAdvisorFile = side.noAdvisor ? join(p.promptsDir, `${sessionId}.no-advisor`) : undefined;
  const envFile = side.env ? join(p.promptsDir, `${sessionId}.env`) : undefined;
  const agentFile = side.agent ? join(p.promptsDir, `${sessionId}.agent`) : undefined;
  const sandboxFile = side.sandbox ? sandboxPath : undefined;
  const sideOut = {
    ...(agentFile && { agent: side.agent, agentFile }),
    ...(sandboxFile && { sandbox: side.sandbox, sandboxFile }),
    ...(mcpConfig && { mcpConfig }), ...(side.channels && { devChannels: side.channels }), ...(forkFile && { fork: true, forkFile }),
    ...(modelFile && { model: side.model, modelFile }), ...(effortFile && { effort: side.effort, effortFile }),
    ...(noAdvisorFile && { noAdvisor: true, noAdvisorFile }),
    ...(envFile && { env: side.env, envFile }),
  };
  // SPAWN_TEST_HEAD_MODE: только для тестов, подменяет режим head из его транскрипта.
  // codex режима Claude не знает: его права - sandbox, который ставит claude-wt-new.
  let mode;
  if (side.agent) mode = undefined;
  else if (typeof args['permission-mode'] === 'string') mode = args['permission-mode'];
  else if (AGENTS[me.tool].liveFrom === 'bus') mode = env.SPAWN_TEST_HEAD_MODE || undefined;
  else mode = env.SPAWN_TEST_HEAD_MODE || permissionMode(p, me.headId);
  // Решение Стаса: дети не получают bypassPermissions, ни унаследованным, ни явным.
  if (mode === 'bypassPermissions') {
    const own = typeof args['permission-mode'] !== 'string';
    fail('bypassPermissions для дочерних сессий запрещён', {
      why: own
        ? 'head работает в bypassPermissions и передал бы его ребёнку: запусти с --permission-mode auto'
        : '--permission-mode bypassPermissions не принимается: выбери auto или другой режим',
    });
  }
  // Задание во вступлении - чтение ~/.ccfzf/prompts вне cwd: не в auto оно встало бы на запросе прав. Effort head
  // сверяет до задания, а над форком лежит разговор head: там задание отделено «готов».
  const direct = !side.agent && AGENTS[me.tool].liveFrom !== 'bus' && taskFile !== undefined
    && (mode === undefined || mode === 'auto') && !side.fork && !side.effort && args.handshake === undefined;
  const introText = INTROS[agentOf(side.agent).key](me, cwd, side.fork, direct ? taskFile : undefined);
  const target = managerUrl(p, args);
  const profile = profileCwd(p, me, target.projects, env);

  const body = {
    cwd,
    name,
    sessionId,
    promptFile,
    ...(agentFile && { agent: side.agent }),
    ...(mode && { permissionMode: mode }),
    head: me.name,
    headId: me.headId,
    ...(me.cwd && { headCwd: me.cwd }),
    ...(profile && { profileCwd: profile }),
    ...(typeof args.terminal === 'string' && { terminal: args.terminal }),
    ...(typeof args.cursor === 'string' && { cursor: args.cursor }),
    ...(zone && { zone }),
  };
  const url = target.url + ROUTE;

  // То же сито, что у менеджера (session-new-helpers.js): эти знаки ломают командную строку wt.exe / ssh.
  for (const k of ['cwd', 'name', 'promptFile', 'head']) {
    if (/[;"'`$\\{}]/.test(body[k]) || /[\x00-\x1f]/.test(body[k])) fail(`${k} has characters the launch command cannot carry: ${body[k]}`);
  }
  if (body.name.startsWith('-') || body.head.startsWith('-')) fail('name and head must not start with a dash');

  // Проверяем доверие после проверок флагов, head и адреса, до записи спутников и запроса. Только для codex:
  // agy получает доверие каталога через сессионный --settings в claude-wt-new (не трогая глобальные конфиги).
  const needsTrust = agentOf(side.agent).folderTrust;
  const trust = needsTrust ? codexTrust(cwd, env, p.home) : undefined;
  const busRule = needsTrust ? codexBusRule(env, p.home) : undefined;
  // Строка журнала spawn-models (~/.ccfzf/stats): на успех и на исход «неизвестен», не на отказ и dry-run.
  const stat = (ok, sid = sessionId, nm = name) => statLine({
    at: new Date().toISOString(), ok, sessionId: sid, name: nm, headId: me.headId, cwd,
    agent: side.agent, model: side.model, noAdvisor: side.noAdvisor, effort: side.effort, fork: side.fork, env: side.env, sandbox: side.sandbox,
  });
  // Окно уже открыто (или могло открыться): сбой журнала не меняет ни код, ни ответ - только предупреждение.
  const record = (ok, sid, nm) => {
    try { return appendStat(p.home, stat(ok, sid, nm)); } catch (e) { return `spawn-models journal not written: ${e.message}`; }
  };
  if (args['dry-run']) {
    const trustOut = trust && {
      ...(trust.trustedAlready ? { trustedAlready: true } : { trustWouldWrite: trust.path }),
      ...(busRule.present ? { busRule: 'present' } : { busRuleWouldAdd: true }),
    };
    const task = taskFile && { taskFile, taskBytes: Buffer.byteLength(promptText) };
    return {
      code: 0,
      // intro и statLine - 2 из 3 КБ ответа, head читает их редко: только с --full.
      out: {
        dryRun: true, url, urlSource: target.source, nameRequested: base, sessionId, ...sideOut, ...trustOut, body,
        ...(args.full && { intro: introText }), handshake: !direct, ...task, ...(args.full && { statLine: stat(true) }),
      },
    };
  }

  // Файлы промпта: какие пишем, в том же порядке и удаляем. Текст - функцией: файла может не быть.
  const copies = [
    [promptFile, () => introText],
    [taskFile, () => promptText],
    [mcpConfig, () => side.mcpText],
    [channelsFile, () => side.channels.map((c) => `${c}\n`).join('')],
    // claude-wt-new смотрит только на наличие; id head внутри — для человека, читающего каталог.
    [forkFile, () => `${me.headId}\n`],
    [modelFile, () => `${side.model}\n`],
    [effortFile, () => `${side.effort}\n`],
    // claude-wt-new смотрит только на наличие; строка внутри — для человека, читающего каталог.
    [noAdvisorFile, () => 'CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1\n'],
    [envFile, () => Object.entries(side.env).map(([k, v]) => `${k}=${v}\n`).join('')],
    [agentFile, () => `${side.agent}\n`],
  ].filter(([f]) => f);

  let createdSandbox = false;
  let written;
  try {
    if (sandboxFile) {
      mkdirSync(p.promptsDir, { recursive: true, mode: 0o700 });
      // Создаём .sandbox до конфига и остальных спутников: lstat не защищает от одновременного создания.
      let fd;
      try {
        fd = openSync(sandboxFile, 'wx', 0o600);
      } catch (e) {
        if (e.code === 'EEXIST') sandboxCollision(sandboxFile);
        throw e;
      }
      createdSandbox = true;
      try {
        writeFileSync(fd, `${side.sandbox}\n`);
      } finally {
        closeSync(fd);
      }
    }
    written = needsTrust ? await writeCodexConfig(cwd, env, p.home) : undefined;
    mkdirSync(p.promptsDir, { recursive: true, mode: 0o700 });
    chmodSync(p.promptsDir, 0o700);
    for (const [f, text] of copies) writeFileSync(f, text(), { mode: 0o600 });
  } catch (e) {
    if (createdSandbox) rmSync(sandboxFile, { force: true });
    throw e;
  }
  const trustOut = written && {
    ...(written.trust.trustedAlready ? { trustedAlready: true } : { trusted: written.trust.path }),
    busRule: written.busRule.present ? 'present' : 'added',
  };
  const dropCopies = () => {
    for (const [f] of copies) rmSync(f, { force: true });
    if (sandboxFile) rmSync(sandboxFile, { force: true });
  };
  const unknown = (code) => {
    const statWarning = record('unknown');
    return {
      code: 3,
      out: {
        ok: 'unknown', error: code, url, sessionId, name, taskFile, ...sideOut,
        hint: 'outcome unknown - do NOT resend; run session-find --session-id with this sessionId',
        ...(statWarning && { statWarning }),
      },
      ...(statWarning && { stderr: statWarning }),
    };
  };

  // Ровно одна попытка: путь не идемпотентен, повтор открывает второе окно. Свой fetch, не post():
  // error — сырой код (его читают вызывающие), а «не дошло» — тот же neverSent, что у post().
  const timeoutMs = Number(args.timeout ?? 20) * 1000;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const code = e.cause?.code || e.name;
    const notSent = neverSent(e);
    if (notSent) dropCopies();
    return notSent ? {
      code: 1,
      out: { ok: false, error: code, url, sessionId, name, hint: 'request did not reach the manager; safe to fix the address and spawn again' },
    } : unknown(code);
  }
  // Тело 2xx не дочиталось (таймаут, обрыв посреди) — менеджер уже взялся за окно:
  // исход неизвестен, копии нужны ребёнку, повтор открыл бы второе окно.
  // (Скрипт отвечал здесь отказом 200 "OK" и стирал копии.) Тело не JSON — как раньше.
  let raw;
  try { raw = await res.text(); } catch (e) {
    if (res.ok) return unknown(e.cause?.code || e.name);
  }
  let data = {};
  try { data = JSON.parse(raw); } catch {}
  if (res.status === 200 && data.ok) {
    const opened = data.name ?? name;
    const sid = data.sessionId ?? sessionId;
    // codex не пишет «готов»: он вступает в шину SessionStart-хуком после первого хода, и хук пишет id участника
    // в запись ребёнка (agentId). Имя в шине может стать другим (freeName: -2, -3), поэтому ждём и пишем по id.
    const childRecordFile = side.agent ? join(p.childrenDir, `${sid}.json`) : undefined;
    const next = direct
      ? 'the child already has the task; SendMessage to its name with notify_when_idle: true and no message, then wait for its report'
      : side.agent
      ? `wait until ${childRecordFile} has agentId (${side.agent} writes it when it joins the bus); the bus name is not guaranteed to be ${opened}. `
        + `Then claude-wt msg members --json: wait for the member with that id, tool ${side.agent}, state alive; then claude-wt msg send --to <agentId> `
        + (taskFile ? `--file ${taskFile}` : '--stdin (or --file <path>) with the task')
      : AGENTS[me.tool].liveFrom === 'bus'
        ? `wait for the child's "готов" bus letter (from ${sid}), then claude-wt msg send --to ${sid} --file ${taskFile}`
        : 'session-find --session-id, wait for the child\'s "готов" message, then SendMessage the taskFile text to its from, notify_when_idle: true';
    const statWarning = record(true, sid, opened);
    // Окно уже открыто: сбой поиска не меняет ни ok, ни код, и повторять запуск из-за него нельзя.
    const find = findSec
      ? await waitForSession(env, sid, findSec * 1000, 2000).catch((e) => ({ found: false, sessionId: sid, error: e.message }))
      : undefined;
    return {
      code: 0,
      ...(statWarning && { stderr: statWarning }),
      out: {
        ok: true, sessionId: sid, name: opened, head: me.name, headId: me.headId, url, promptFile, ...(taskFile && { taskFile }), ...sideOut, ...trustOut,
        ...(childRecordFile && { childRecordFile }),
        ...(find && { find }),
        handshake: !direct,
        next,
        ...(statWarning && { statWarning }),
      },
    };
  }
  dropCopies(); // отказ: их никто не прочтёт
  const why = res.status === 403
    ? 'manager refused (reason in error). Passes: cwd in claudeWt.projects, or with headId - head window on this machine, headCwd in claudeWt.projects or under childCwdRoot, cwd under childCwdRoot'
    : undefined;
  return { code: 1, out: { ok: false, status: res.status, error: data.reason ?? data.error ?? res.statusText, ...(why && { why }), url, sessionId, name } };
}

// Сбой посреди (нет файла промпта, упал claude agents) — {ok:false, error} и код 1, как у скрипта.
export default async function sessionSpawn(argv, env) {
  try {
    return await spawnChild(argv, env);
  } catch (e) {
    if (e instanceof LegacyExit) throw e;
    return { code: 1, out: { ok: false, error: e.message } };
  }
}

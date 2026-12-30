// Таблица агентов: всё, чем claude, codex и agy различаются для команд cli/. Только данные и чистые функции,
// без импортов: модуль читают быстрый путь msg hook и session close до загрузки шины. Поведение шины - в
// bus/adapters/*, тем же ключом. Отсутствующая возможность - явные false/null. Новый агент - новая запись со всеми
// полями (спека docs/superpowers/specs/2026-12-19-agent-table-design.md).
const record = (fields) => Object.freeze(fields);
const list = (...words) => Object.freeze(words);
// Имя модели уходит в argv агента; тот же знак у claude-wt-new. У claude бывает суффикс окна вроде [1m].
const VENDOR_MODEL = /^[a-z0-9][a-z0-9._-]{0,60}$/;

export const AGENTS = Object.freeze({
  claude: record({
    key: 'claude',
    label: 'Claude',
    envId: 'CLAUDE_CODE_SESSION_ID',
    // Значение на проводе (agent в children, tool в метке head, agent в захвате deploy); null - ключа нет.
    wire: null,
    liveFrom: 'claude-agents',
    agentIdInRecord: false,
    spawnable: false,
    modelPattern: /^[a-z0-9][a-z0-9.[\]-]{0,60}$/,
    refusesClaudeAliases: false,
    efforts: list('low', 'medium', 'high', 'xhigh', 'max'),
    modelEffortSuffix: null,
    wrapperModelEffortMark: null,
    sandbox: false,
    folderTrust: false,
    busyFrom: 'claude-agents',
    endSignal: 'SIGINT',
    presenceLock: false,
    followsMovedTo: false,
    waitClearedByHook: true,
    questionMidTurn: false,
    costInLoki: true,
    hookQuietStdout: '',
    hookMailStdout: false,
  }),
  codex: record({
    key: 'codex',
    label: 'Codex',
    envId: 'CODEX_THREAD_ID',
    wire: 'codex',
    liveFrom: 'bus',
    agentIdInRecord: true,
    spawnable: true,
    modelPattern: VENDOR_MODEL,
    refusesClaudeAliases: true,
    efforts: list('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'),
    modelEffortSuffix: null,
    wrapperModelEffortMark: 'CCFZF_CODEX_MODEL_EFFORT_V1',
    sandbox: true,
    folderTrust: true,
    busyFrom: 'state+rollout',
    endSignal: 'SIGTERM',
    presenceLock: false,
    followsMovedTo: true,
    waitClearedByHook: false,
    questionMidTurn: false,
    costInLoki: false,
    hookQuietStdout: '',
    hookMailStdout: true,
  }),
  agy: record({
    key: 'agy',
    label: 'agy',
    envId: 'ANTIGRAVITY_CONVERSATION_ID',
    wire: 'agy',
    liveFrom: 'bus',
    agentIdInRecord: true,
    spawnable: true,
    modelPattern: VENDOR_MODEL,
    refusesClaudeAliases: true,
    efforts: list('none', 'low', 'medium', 'high', 'xhigh', 'max'),
    modelEffortSuffix: /-(none|low|medium|high|xhigh|max)$/,
    wrapperModelEffortMark: 'CCFZF_AGY_MODEL_EFFORT_V1',
    sandbox: false,
    folderTrust: false,
    busyFrom: 'state',
    endSignal: 'SIGTERM',
    presenceLock: true,
    followsMovedTo: false,
    waitClearedByHook: true,
    questionMidTurn: true,
    costInLoki: false,
    hookQuietStdout: '{}',
    hookMailStdout: false,
  }),
  // Незнакомое непустое слово: возможностей нет, ветка Claude или Codex не берётся.
  unknown: record({
    key: 'unknown',
    label: null,
    envId: null,
    wire: null,
    liveFrom: null,
    agentIdInRecord: false,
    spawnable: false,
    modelPattern: null,
    refusesClaudeAliases: false,
    efforts: null,
    modelEffortSuffix: null,
    wrapperModelEffortMark: null,
    sandbox: false,
    folderTrust: false,
    busyFrom: null,
    endSignal: null,
    presenceLock: false,
    followsMovedTo: false,
    waitClearedByHook: false,
    questionMidTurn: false,
    costInLoki: false,
    hookQuietStdout: null,
    hookMailStdout: false,
  }),
});

// Ключи известных агентов, в порядке таблицы.
export const KINDS = Object.freeze(Object.keys(AGENTS).filter((k) => k !== 'unknown'));

export const busKinds = () => KINDS.filter((k) => AGENTS[k].liveFrom === 'bus');
export const spawnableKinds = () => KINDS.filter((k) => AGENTS[k].spawnable);

// Запись по слову из файла или окружения. Пустое - Claude (старые записи, провод); незнакомое - unknown со словом.
export function agentOf(word) {
  if (word === undefined || word === null || word === '') return AGENTS.claude;
  return KINDS.includes(word) ? AGENTS[word] : { ...AGENTS.unknown, word };
}

// Агент вызывающего по окружению: CLAUDE_WT_AGENT, иначе свой id (agy раньше codex: оболочка agy несёт чужие).
// null - окружение не от агента.
export function agentOfEnv(env) {
  if (env.CLAUDE_WT_AGENT) return agentOf(env.CLAUDE_WT_AGENT);
  for (const k of ['agy', 'codex', 'claude']) if (env[AGENTS[k].envId]) return AGENTS[k];
  return null;
}

// Вызывающий - codex / agy: по своему id или CLAUDE_WT_AGENT. Живут здесь, чтобы tree и команды окон не грузили шину.
export const inCodex = (env) => Boolean(env?.[AGENTS.codex.envId] || env?.CLAUDE_WT_AGENT === AGENTS.codex.key);
export const inAgy = (env) => Boolean(env?.[AGENTS.agy.envId] || env?.CLAUDE_WT_AGENT === AGENTS.agy.key);

// Карта «агент → функция или текст» вне таблицы: отсутствие агента, которому она нужна, - ошибка при загрузке.
export function perAgent(map, need = () => true) {
  for (const k of KINDS) {
    if (need(AGENTS[k]) && !Object.hasOwn(map, k)) throw new Error(`per-agent map lacks ${k}`);
  }
  return map;
}

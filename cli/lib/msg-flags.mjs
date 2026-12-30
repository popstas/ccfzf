// Флаги группы msg - в одном месте: их берёт разбор argv в claude-wt.mjs и проверка в commands/msg.mjs.
// Без импортов: claude-wt.mjs грузит этот модуль для каждой команды, а граф шины ему не нужен.

// Вид каждого флага для разбора argv: value - со значением, list - повторяется и даёт массив, bool - без значения.
// Порядок ключей - тот, в котором проверка ищет лишний флаг: он решает, какой флаг назовёт отказ.
const KINDS = {
  to: 'list',
  name: 'value',
  file: 'value',
  'reply-to': 'value',
  'reply-within': 'value',
  timeout: 'value',
  stdin: 'bool',
  wait: 'bool',
  ack: 'bool',
};

export const MSG_FLAGS = Object.keys(KINDS);

// Флаги каждой команды msg; остальные флаги группы msg - отказ, как незнакомый флаг.
export const ALLOWED = {
  join: ['name'],
  leave: [],
  members: [],
  send: ['to', 'stdin', 'file', 'reply-to', 'reply-within', 'wait'],
  read: ['ack', 'wait', 'timeout'],
  ack: [],
  deliver: [],
  hook: [],
};

// Для GROUP_FLAGS в claude-wt.mjs: {value, list, bool} с `--`.
const ofKind = (kind) => MSG_FLAGS.filter((k) => KINDS[k] === kind).map((k) => `--${k}`);
export const MSG_GROUP_FLAGS = { value: ofKind('value'), list: ofKind('list'), bool: ofKind('bool') };
// У send `--wait` берёт текст ожидания, у read это флаг без значения.
export const MSG_SEND_FLAGS = {
  ...MSG_GROUP_FLAGS,
  value: [...MSG_GROUP_FLAGS.value, '--wait'],
  bool: MSG_GROUP_FLAGS.bool.filter((f) => f !== '--wait'),
};

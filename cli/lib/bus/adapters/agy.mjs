// Адаптер Antigravity CLI (agy): push-пробуждение через локальный PTY-сокет (agy-pty.py)
// и чистая инъекция писем через PreInvocation (injectSteps) + страховочный Stop (continue).
// Единственное место извлечения писем — take() в хуке под flock box-<id> (ноль дублей).
// deliver() в core.mjs возвращает ok: true только после исчезновения msgId из ящика (ноль потерь).
import {
  existsSync, openSync, closeSync, writeFileSync, renameSync, unlinkSync, readFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  checkId, ensureDir, isObject, journal, readJson, withLock, writeJson,
} from '../store.mjs';
import { paths } from '../../sources.mjs';
import { getMember, register, sameServed } from '../members.mjs';
import { letterIds, take } from '../mailbox.mjs';
import { aboutLetter } from '../core.mjs';
import { PROC_UNKNOWN } from '../proc.mjs';
import { UNKNOWN_SESSION } from '../identity.mjs';
import { cleanName, errorCode, renderLetter } from '../render.mjs';
import { realSleep, reasonOf, text } from './common.mjs';

export const WAKE_TRIGGER = 'Проверь входящие письма шины.';
export const AGENT_ENV = 'CLAUDE_WT_AGENT';
export const NAME_ENV = 'CLAUDE_WT_AGENT_NAME';
export const SPAWN_ENV = 'CLAUDE_WT_SPAWN_ID';

const TOOL = 'agy';
const DELETED = ' (deleted)';
const QUIET = { code: 0, stdout: '{}' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_ACK_TIMEOUT_MS = 15000;
const ACK_POLL_MS = 50;
const SOCKET_TIMEOUT_MS = 2000;

// Переменные родительского agy, которые нельзя наследовать в новую/дочернюю сессию.
// ANTIGRAVITY_APP_DATA_DIR и ANTIGRAVITY_OTEL_* намеренно сохраняются.
export const AGY_STRIP_ENV = [
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_ROOT_CONVERSATION_ID',
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_TRAJECTORY_ID',
  'ANTIGRAVITY_SOURCE_METADATA',
];

const NOT_WINDOW = new Set([
  'acp', 'agent', 'agents', 'changelog', 'conversations', 'help', 'install',
  'login', 'logout', 'mcp', 'mic-serve', 'models', 'plugin', 'plugins',
  'remote-control', 'update', 'usage',
]);

const PRINT_FLAGS = new Set(['-p', '--print', '--prompt']);

const VALUE_FLAGS = new Set([
  '-r', '--resume', '-i', '--initial-prompt', '-m', '--model', '--effort',
  '--mode', '--settings', '--cwd', '-C', '--add-dir', '--permission-mode',
  '--mcp-config', '--output-format', '--input-format', '--system-prompt',
]);

export function cleanAgyEnv(env = process.env) {
  const out = { ...env };
  for (const key of AGY_STRIP_ENV) delete out[key];
  return out;
}

export function agyBinary(proc, env = process.env) {
  const exe = typeof proc?.exe === 'string' ? proc.exe : '';
  if (exe !== '' && !exe.endsWith(DELETED)) return exe;
  if (exe !== '') {
    const p = exe.slice(0, -DELETED.length);
    if (p !== '' && existsSync(p)) return p;
  }
  return text(env?.AGY_BIN) ?? 'agy';
}

export function agyDirOf(env = process.env) {
  const raw = text(env?.CCFZF_AGY_DIR);
  if (raw) {
    if (raw.startsWith('~/')) return join(env?.HOME || homedir(), raw.slice(2));
    return raw;
  }
  return join(env?.HOME || homedir(), '.gemini', 'antigravity-cli');
}

export function wakeSocketPath(bus, pid, started) {
  return join(bus.dir, 'pty', `agy-${pid}-${started}.sock`);
}

// --- аннотации annotations/<id>.pbtxt ---

const PBTXT_TITLE_RE = /(?:^|\n)\s*title\s*:\s*"((?:\\.|[^"\\])*)"/;

function unescapePbtxt(raw) {
  return raw.replace(/\\(x[0-9a-fA-F]{2}|.)/g, (_, esc) => {
    if (esc === '"') return '"';
    if (esc === '\\') return '\\';
    if (esc === 'n' || esc === 'r' || esc === 't') return ' ';
    if (esc.startsWith('x') && esc.length === 3) {
      const code = Number.parseInt(esc.slice(1), 16);
      return Number.isFinite(code) && code >= 32 && code !== 127 ? String.fromCharCode(code) : '';
    }
    return '';
  });
}

function escapePbtxt(val) {
  return String(val)
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}

export function parseAnnotationTitle(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  const m = PBTXT_TITLE_RE.exec(raw);
  if (!m) return null;
  const decoded = unescapePbtxt(m[1]).replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  return decoded || null;
}

export function readAnnotationTitle(agyDir, id) {
  if (typeof id !== 'string' || !UUID.test(id)) return null;
  try {
    return parseAnnotationTitle(readFileSync(join(agyDir, 'annotations', `${id.toLowerCase()}.pbtxt`), 'utf8'));
  } catch {
    return null;
  }
}

function writeFileAtomic(file, content) {
  ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    writeFileSync(fd, content, 'utf8');
    const done = fd;
    fd = null;
    closeSync(done);
    renameSync(tmp, file);
  } catch (e) {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

export function writeAnnotationTitle(agyDir, id, title, { onlyIfMissing = false } = {}) {
  if (typeof id !== 'string' || !UUID.test(id)) return false;
  const clean = escapePbtxt(title ?? '');
  if (!clean) return false;
  const file = join(agyDir, 'annotations', `${id.toLowerCase()}.pbtxt`);
  let existing = '';
  try { existing = readFileSync(file, 'utf8'); } catch { existing = ''; }
  if (onlyIfMissing && parseAnnotationTitle(existing)) return false;

  const line = `title: "${clean}"`;
  let next;
  if (/(?:^|\n)\s*title\s*:\s*"(?:\\.|[^"\\])*"/.test(existing)) {
    next = existing.replace(/(^|\n)(\s*)title\s*:\s*"(?:\\.|[^"\\])*"/, `$1$2${line}`);
  } else if (existing === '') {
    next = `${line}\n`;
  } else {
    next = `${existing.endsWith('\n') ? existing : `${existing}\n`}${line}\n`;
  }
  writeFileAtomic(file, next);
  return true;
}

// --- классификация процесса agy ---

function windowKind(argv) {
  const args = Array.isArray(argv) ? argv.slice(1) : [];
  let skipNext = false;
  let positionalSeen = false;
  for (const a of args) {
    if (a === '--') break;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (PRINT_FLAGS.has(a) || a.startsWith('--print=') || a.startsWith('--prompt=')) return 'other';
    if (a.startsWith('-') && a !== '-') {
      if (VALUE_FLAGS.has(a) && !a.includes('=')) skipNext = true;
      continue;
    }
    if (!positionalSeen) {
      positionalSeen = true;
      if (NOT_WINDOW.has(a)) return 'other';
    }
  }
  return 'interactive';
}

// --- связь spawnId <-> conversationId ---

async function linkSpawn(bus, spawnId, id, opts = {}) {
  if (spawnId === null || !UUID.test(spawnId)) return;
  try {
    const file = join(paths(bus.env ?? {}).childrenDir, `${spawnId.toLowerCase()}.json`);
    await withLock(bus, 'children', () => {
      const rec = readJson(file);
      if (!isObject(rec)) return;
      if (String(rec.sessionId).toLowerCase() !== spawnId.toLowerCase() || rec.agent !== TOOL) return;
      if (rec.agentId === id) return;
      if (rec.agentId !== undefined) {
        journal(bus, {
          ev: 'spawn-link-skipped', id, spawnId, agentId: rec.agentId,
        });
        return;
      }
      writeJson(file, { ...rec, agentId: id });
    }, { waitMs: opts.waitMs });
  } catch (e) {
    journal(bus, {
      ev: 'spawn-link-failed', id, spawnId, error: errorCode(e),
    });
  }
}

// --- запросы к локальному Unix-сокету agy-pty.py ---

export function sendSocketRequest(sockPath, payload) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (!settled) { settled = true; resolve(val); }
    };
    const sock = net.createConnection(sockPath);
    sock.setTimeout(SOCKET_TIMEOUT_MS);
    let buf = '';
    sock.on('connect', () => {
      sock.write(`${JSON.stringify(payload)}\n`);
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      try {
        const parsed = JSON.parse(buf.slice(0, idx));
        sock.end();
        finish(parsed);
      } catch {
        sock.end();
        finish({ ok: false, reason: 'bad pty response' });
      }
    });
    sock.on('timeout', () => {
      sock.destroy();
      finish({ ok: false, reason: 'pty socket timeout' });
    });
    sock.on('error', (e) => {
      finish({ ok: false, reason: e?.code === 'ENOENT' ? 'no pty proxy' : `pty socket ${e?.code ?? 'error'}` });
    });
    sock.on('end', () => {
      finish({ ok: false, reason: 'pty socket closed' });
    });
  });
}

function ackTimeoutOf(env) {
  const raw = Number(env?.CCFZF_AGY_DELIVER_ACK_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_ACK_TIMEOUT_MS;
}

function readAgentState(env, id) {
  const file = join(paths(env ?? {}).stateDir, `${id}.state.json`);
  const st = readJson(file);
  return isObject(st) && typeof st.state === 'string' ? st.state : null;
}

async function deliver(member, _letterText, {
  env = process.env, proc, bus, letter,
} = {}) {
  const st = readAgentState(env, member.id);
  if (st === 'active' || st === 'question') {
    return { ok: false, reason: `busy (${st})` };
  }
  if (!bus || !proc) return { ok: false, reason: 'no pty context' };

  const sockPath = wakeSocketPath(bus, proc.pid, proc.started);
  const resp = await sendSocketRequest(sockPath, { action: 'wake', text: WAKE_TRIGGER });
  if (!resp?.ok) {
    return { ok: false, reason: typeof resp?.reason === 'string' ? resp.reason : 'wake rejected' };
  }

  // Ждём, пока PreInvocation атомарно сделает take() этого письма (ноль потерь при таймауте).
  const msgId = letter?.id;
  if (!msgId) return { ok: true };
  const deadline = Date.now() + ackTimeoutOf(env);
  while (Date.now() < deadline) {
    let ids;
    try { ids = letterIds(bus, member.id); } catch { ids = [msgId]; }
    if (!ids.includes(msgId)) return { ok: true };
    await realSleep(ACK_POLL_MS);
  }
  return { ok: false, reason: 'wake timed out waiting for hook' };
}

// --- хуки SessionStart / PreInvocation / Stop ---

async function ensureRegistered(bus, {
  id, event, proc, at, reason,
}, opts) {
  const env = bus.env ?? {};
  if (proc === null || proc === undefined) return false;
  if (proc === PROC_UNKNOWN) {
    journal(bus, {
      ev: 'register-skipped', id, reason, error: 'process unreadable',
    });
    return false;
  }
  const existing = (() => { try { return getMember(bus, id); } catch { return null; } })();
  const alreadyServed = existing && existing.movedTo == null && sameServed(existing, TOOL, proc);
  const name = text(env[NAME_ENV]);
  const spawnId = text(env[SPAWN_ENV]);
  if (!alreadyServed) {
    await register(bus, {
      id,
      tool: TOOL,
      name,
      cwd: text(event?.cwd),
      proc,
      reason,
      at: Number.isFinite(at) ? at : bus.now(),
    }, { waitMs: opts.waitMs });
  }
  await linkSpawn(bus, spawnId, id, opts);
  if (name) {
    try {
      writeAnnotationTitle(agyDirOf(env), id, name, { onlyIfMissing: true });
    } catch { /* запись аннотации вторична */ }
  }
  return true;
}

async function takeAndFormat(bus, id) {
  let ids;
  try { ids = letterIds(bus, id); } catch { return null; }
  if (ids.length === 0) return null;
  const { letters } = await take(bus, id);
  if (!letters.length) return null;
  for (const l of letters) {
    journal(bus, {
      ev: 'hand', ...aboutLetter(l), to: id, result: 'ok',
    });
  }
  return letters.map(renderLetter).join('\n\n');
}

function isSubagent(env, id) {
  const root = text(env?.ANTIGRAVITY_ROOT_CONVERSATION_ID);
  return root !== null && root.toLowerCase() !== id.toLowerCase();
}

async function handleHook(bus, { event, proc, at }, opts) {
  const env = bus.env ?? {};
  if (env[AGENT_ENV] !== TOOL) return QUIET;
  if (!isObject(event)) return QUIET;
  const kind = event.hookEventName;
  if (kind !== 'SessionStart' && kind !== 'PreInvocation' && kind !== 'Stop') return QUIET;

  const rawId = text(event.conversationId) ?? text(env.ANTIGRAVITY_CONVERSATION_ID);
  if (rawId === null || !UUID.test(rawId)) return QUIET;
  let id;
  try { id = checkId(rawId.toLowerCase()); } catch { return QUIET; }
  if (isSubagent(env, id)) return QUIET;

  if (kind === 'SessionStart') {
    await ensureRegistered(bus, {
      id, event, proc, at, reason: reasonOf(event.source),
    }, opts);
    return QUIET;
  }

  if (kind === 'PreInvocation') {
    const ok = await ensureRegistered(bus, {
      id, event, proc, at, reason: 'resume',
    }, opts);
    if (!ok) return QUIET;
    const body = await takeAndFormat(bus, id);
    if (!body) return QUIET;
    return {
      code: 0,
      stdout: JSON.stringify({
        injectSteps: [{ systemMessage: { systemMessage: body } }],
      }),
    };
  }

  // Stop: страховочная доставка писем, успевших прийти до записи state: "review".
  if (event.continuationActive === true) return QUIET;
  let rec = null;
  try { rec = getMember(bus, id); } catch { return QUIET; }
  if (!rec) return QUIET;
  const body = await takeAndFormat(bus, id);
  if (!body) return QUIET;
  return {
    code: 0,
    stdout: JSON.stringify({ decision: 'continue', reason: body }),
  };
}

export const agy = {
  tool: TOOL,
  wake: 'push',
  deadlines: false,
  nativePeer: null,
  joinsByCommand: false,
  notMember: 'not a member: ask the user to start this session with claude-wt agent agy',
  servesOther: (other, id) => `this window is still registered as ${other}. If this doesn't change, ask the user to close this window and run claude-wt agent agy --resume ${id}`,

  matchProcess(proc) {
    if (proc?.comm !== TOOL) return null;
    return windowKind(proc.argv);
  },

  session({ env = process.env } = {}) {
    const raw = text(env?.ANTIGRAVITY_CONVERSATION_ID);
    if (raw === null || !UUID.test(raw)) return { error: UNKNOWN_SESSION };
    return { id: raw.toLowerCase(), name: null, cwd: null };
  },

  liveName(member, env = process.env) {
    const title = readAnnotationTitle(agyDirOf(env), member?.id);
    return title ? cleanName(title) : null;
  },

  hold: () => null,

  deliver,

  async hook(bus, { event, proc, at } = {}, opts = {}) {
    try {
      return await handleHook(bus, { event, proc, at }, opts);
    } catch (e) {
      journal(bus, { ev: 'hook-failed', error: errorCode(e) });
      return QUIET;
    }
  },
};

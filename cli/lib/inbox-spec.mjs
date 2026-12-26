// Контракт spec v1 для `claude-wt inbox open` (ADR 0004, docs/claude-wt.md, раздел `inbox open`).
// Менеджер (windows11-manager) шлёт base64(JSON utf8); здесь он разбирается и проверяется целиком, до любого
// касания диска. Путь приходит по ssh, поэтому команда не полагается на фильтр менеджера и проверяет сама.
import { UUID } from './sources.mjs';

export const SPEC_VERSION = 1;
export const DEFAULT_PROCESSED = 'processed';
export const DEFAULT_DUPLICATES = 'duplicates';

// Те же правила, что у windows11-manager (src/claude-wt/telegram-inbox-helpers.js): эти символы не доживают
// до удалённого шелла. Менять - вместе с менеджером.
const UNSAFE_NAME = /[;"'`$\\]/;
// C0, DEL и C1: в имени файла, сессии или пути их быть не может.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Почему файл не открывается - или null. Копия `inboxSkipReason` менеджера: смотрится имя файла, не путь. */
export function inboxSkipReason(name) {
  const n = typeof name === 'string' ? name : '';
  if (!n) return 'empty name';
  if (n.startsWith('.')) return 'hidden or syncthing temp file';
  if (n.startsWith('~syncthing~')) return 'syncthing temp file';
  if (n.includes('.sync-conflict-')) return 'syncthing conflict copy';
  if (!/\.md$/i.test(n)) return 'not a .md file';
  if (UNSAFE_NAME.test(n) || CONTROL.test(n)) return 'name has characters the launch command cannot carry';
  return null;
}

// Имя (сессии, inbox'а, скилла): не пустое, без краевых пробелов, без UNSAFE_NAME и управляющих,
// не флаг для claude (`-n -x`).
function nameProblem(v) {
  if (typeof v !== 'string' || !v) return 'must be a non-empty string';
  if (v !== v.trim()) return 'has leading or trailing whitespace';
  if (UNSAFE_NAME.test(v) || CONTROL.test(v)) return 'has characters the launch command cannot carry';
  if (v.startsWith('-')) return 'must not start with -';
  return null;
}

function skillProblem(v) {
  return nameProblem(v) ?? (/[\s/]/.test(v) ? 'must be a skill name without spaces and /' : null);
}

// Одно имя каталога внутри каталога файла.
function dirNameProblem(v) {
  const p = nameProblem(v);
  if (p) return p;
  if (v.includes('/') || v === '.' || v === '..') return 'must be one directory name without /, . or ..';
  return null;
}

function fileProblem(v) {
  if (typeof v !== 'string' || !v) return 'must be a non-empty string';
  if (UNSAFE_NAME.test(v) || CONTROL.test(v)) return 'has characters the launch command cannot carry';
  if (v.startsWith('/') || /^[A-Za-z]:/.test(v)) return 'must be a relative path';
  const parts = v.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..')) return 'must not contain empty, . or .. segments';
  if (parts.length < 2) return 'must be <fileDir>/<name>.md';
  const skip = inboxSkipReason(parts[parts.length - 1]);
  return skip ? `file name is not an inbox file: ${skip}` : null;
}

function logProblem(v) {
  if (typeof v !== 'string' || !v) return 'must be a non-empty string';
  if (CONTROL.test(v)) return 'has control characters';
  if (!v.startsWith('/') && !v.startsWith('~/')) return 'must be an absolute path or start with ~/';
  return null;
}

/**
 * base64 → spec. {spec} или {error}. Умолчания подставляются здесь (`once` false, каталоги, `canonicalName` и
 * `sessionId` null);
 * `log` без умолчания: его даёт менеджер (или env), а нет - команда берёт `~/log/inbox.log` сама.
 * Неизвестные поля игнорируются, `v` не равный 1 - отказ.
 */
export function parseSpec(b64) {
  if (typeof b64 !== 'string' || !B64.test(b64) || b64.length % 4 === 1) return { error: 'spec is not base64' };
  // Канонический вид: с паддингом (длина кратна 4) или совсем без него; `=` не на месте - не base64.
  if (b64.includes('=') && b64.length % 4 !== 0) return { error: 'spec is not base64' };
  let json;
  try {
    json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(b64, 'base64'));
  } catch {
    return { error: 'spec is not utf-8' };
  }
  let o;
  try {
    o = JSON.parse(json);
  } catch {
    return { error: 'spec is not JSON' };
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return { error: 'spec must be a JSON object' };
  if (o.v !== SPEC_VERSION) return { error: `unsupported spec version: ${JSON.stringify(o.v)} (this claude-wt reads v${SPEC_VERSION})` };

  const bad = (field, why) => ({ error: `spec.${field} ${why}` });
  let p = fileProblem(o.file);
  if (p) return bad('file', p);
  p = nameProblem(o.inbox);
  if (p) return bad('inbox', p);
  p = nameProblem(o.name);
  if (p) return bad('name', p);
  p = skillProblem(o.skill);
  if (p) return bad('skill', p);
  if (o.once !== undefined && typeof o.once !== 'boolean') return bad('once', 'must be a boolean');
  if (o.retry !== undefined && typeof o.retry !== 'boolean') return bad('retry', 'must be a boolean');
  for (const f of ['processedDir', 'duplicatesDir']) {
    if (o[f] === undefined) continue;
    p = dirNameProblem(o[f]);
    if (p) return bad(f, p);
  }
  if ((o.processedDir ?? DEFAULT_PROCESSED) === (o.duplicatesDir ?? DEFAULT_DUPLICATES)) return bad('duplicatesDir', 'must differ from processedDir');
  if (o.log !== undefined) {
    p = logProblem(o.log);
    if (p) return bad('log', p);
  }
  let canonicalName = null;
  if (o.canonicalName !== undefined && o.canonicalName !== null && o.canonicalName !== '') {
    p = nameProblem(o.canonicalName);
    if (p) return bad('canonicalName', p);
    canonicalName = o.canonicalName;
  }
  let sessionId = null;
  if (o.sessionId !== undefined && o.sessionId !== null && o.sessionId !== '') {
    if (typeof o.sessionId !== 'string' || !UUID.test(o.sessionId)) return bad('sessionId', 'must be a UUID');
    sessionId = o.sessionId;
  }
  return {
    spec: {
      v: SPEC_VERSION,
      inbox: o.inbox,
      file: o.file,
      name: o.name,
      skill: o.skill,
      once: o.once === true,
      retry: o.retry === true,
      processedDir: o.processedDir ?? DEFAULT_PROCESSED,
      duplicatesDir: o.duplicatesDir ?? DEFAULT_DUPLICATES,
      canonicalName,
      sessionId,
      log: o.log ?? null,
    },
  };
}

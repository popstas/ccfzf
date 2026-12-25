// Telegram Bot API на голом fetch. Единственное место, где собирается URL с
// токеном: он не выходит отсюда ни в ошибках, ни в логах. Ошибка — TelegramError
// с текстом `telegram <method>: <описание>`, без cause, URL и стека fetch;
// на всякий случай токен ещё и вычищается из любого текста.
//
// CLAUDE_WT_BOT_API — базовый адрес (фейковый сервер в тестах).
import { writeFileSync } from 'node:fs';
import { neverSent } from '../manager.mjs';

export const apiBase = (env) => (env.CLAUDE_WT_BOT_API || 'https://api.telegram.org').replace(/\/+$/, '');

export class TelegramError extends Error {
  // delivered: false — запрос точно не выполнен: Telegram ответил отказом или
  // соединения не было; null — ответа нет (обрыв, таймаут): выполнен ли, неизвестно.
  constructor(message, { delivered = false, code = null, retryAfter = null } = {}) {
    super(message);
    this.name = 'TelegramError';
    this.delivered = delivered;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function createApi({ token, base, timeoutMs = 30000, fetchImpl = globalThis.fetch }) {
  const redact = (s) => String(s ?? '').split(token).join('***');
  const fail = (method, what, extra) => new TelegramError(redact(`telegram ${method}: ${what}`), extra);

  async function request(method, url, init, ms) {
    let res;
    try {
      res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(ms) });
    } catch (e) {
      const why = e?.name === 'TimeoutError' ? `timeout after ${ms} ms` : `network error (${e?.cause?.code || e?.name || 'unknown'})`;
      throw fail(method, why, { delivered: neverSent(e) ? false : null });
    }
    return res;
  }

  async function call(method, params = {}, { timeoutMs: ms = timeoutMs } = {}) {
    const res = await request(method, `${base}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    }, ms);
    let body = null;
    try { body = await res.json(); } catch {
      throw fail(method, `HTTP ${res.status}, not JSON`, { delivered: res.status >= 400 && res.status < 500 ? false : null, code: res.status });
    }
    if (body?.ok === true) return body.result;
    throw fail(method, `${body?.error_code ?? res.status} ${body?.description ?? 'error'}`, {
      delivered: false, code: body?.error_code ?? res.status, retryAfter: body?.parameters?.retry_after ?? null,
    });
  }

  // Файл с серверов Telegram (голосовое) → dest.
  async function download(filePath, dest, { timeoutMs: ms = 60000 } = {}) {
    if (typeof filePath !== 'string' || !/^[\w./-]+$/.test(filePath) || filePath.includes('..')) throw fail('file', 'bad file_path');
    const res = await request('file', `${base}/file/bot${token}/${filePath}`, { method: 'GET' }, ms);
    if (!res.ok) throw fail('file', `HTTP ${res.status}`, { code: res.status });
    writeFileSync(dest, Buffer.from(await res.arrayBuffer()), { mode: 0o600 });
    return dest;
  }

  return { call, download, redact };
}

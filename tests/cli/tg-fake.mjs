// Фейковый Telegram Bot API для тестов бота claude-wt: POST /bot<token>/<method>
// и GET /file/bot<token>/<path>. Запоминает вызовы, getUpdates отдаёт
// очередь апдейтов с учётом offset, sendMessage и sendRichMessage выдают
// message_id по порядку.
// fail(method, reply) — следующий вызов метода отвечает reply ({status, body}
// или 'destroy' — соединение рвётся).
import { createServer } from 'node:http';

export const TOKEN = '123456789:TEST_fake_token_value_abcdefghijk';
export const USER = 4242;
export const STRANGER = 777;

export async function fakeTelegram({ token = TOKEN } = {}) {
  const calls = [];
  const updates = [];
  const failures = {};
  const files = {};
  let nextMessage = 100;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      const fm = req.url.match(/^\/file\/bot([^/]+)\/(.+)$/);
      if (fm) {
        calls.push({ method: 'file', path: fm[2], tokenOk: fm[1] === token });
        if (fm[1] !== token || !files[fm[2]]) { res.writeHead(404); res.end(); return; }
        res.writeHead(200); res.end(files[fm[2]]); return;
      }
      const m = req.url.match(/^\/bot([^/]+)\/(\w+)$/);
      if (!m) return send(404, { ok: false, error_code: 404, description: 'Not Found' });
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch {}
      const method = m[2];
      calls.push({ method, body, tokenOk: m[1] === token });
      if (m[1] !== token) return send(401, { ok: false, error_code: 401, description: 'Unauthorized' });
      const f = failures[method]?.shift();
      if (f === 'destroy') { req.socket.destroy(); return; }
      if (f) return send(f.status ?? 400, f.body ?? { ok: false, error_code: f.status ?? 400, description: 'Bad Request: fake failure' });
      if (method === 'getUpdates') {
        const off = Number(body.offset) || 0;
        const out = updates.filter((u) => u.update_id >= off);
        return send(200, { ok: true, result: out });
      }
      if (method === 'sendMessage' || method === 'sendRichMessage') {
        const id = nextMessage++;
        return send(200, { ok: true, result: { message_id: id, chat: { id: body.chat_id }, text: body.text } });
      }
      if (method === 'getFile') return send(200, { ok: true, result: { file_id: body.file_id, file_path: `voice/${body.file_id}.oga` } });
      return send(200, { ok: true, result: true });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    updates,
    files,
    of: (method) => calls.filter((c) => c.method === method),
    fail: (method, reply) => { (failures[method] ??= []).push(reply); },
    close: () => { server.closeAllConnections?.(); return new Promise((r) => server.close(r)); },
  };
}

// Апдейты: сообщение и нажатие кнопки.
let seq = 1000;
export function msgUpdate({ from = USER, chat = from, text, reply = null, voice = null, date = Math.floor(Date.now() / 1000), id = null } = {}) {
  const message = { message_id: id ?? seq + 5000, date, from: { id: from, is_bot: false, first_name: 'X' }, chat: { id: chat, type: 'private' } };
  if (text !== undefined) message.text = text;
  if (reply) message.reply_to_message = { message_id: reply };
  if (voice) message.voice = voice;
  return { update_id: seq++, message };
}
export function cbUpdate({ from = USER, chat = from, data, messageId }) {
  return { update_id: seq++, callback_query: { id: `cb${seq}`, from: { id: from, is_bot: false, first_name: 'X' }, message: { message_id: messageId, chat: { id: chat, type: 'private' } }, data } };
}

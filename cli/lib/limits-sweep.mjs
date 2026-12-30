// Обход лимитов в боте (docs/adr/0013-agent-limits-in-bot.md): раз в минуту пишет
// limits/<agent>.json с готовым текстом для хука и письмом будит тех, кто по этой
// подсказке остановился (limits/waiting/<sessionId>.json пишет claude-wt-hints.sh).
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { perAgent } from './agents.mjs';
import { jsonFiles, paths, readJson } from './sources.mjs';
import { addSample, limitLevel, limitTexts, readUsage, THRESHOLDS } from './limits.mjs';
import { openBus } from './bus/adapters/index.mjs';
import { deliver } from './bus/core.mjs';
import { put } from './bus/mailbox.mjs';
import { currentMember } from './bus/members.mjs';
import { checkId, writeJson } from './bus/store.mjs';
import { heldPeer } from './bot/peer.mjs';

const WAKE_GIVE_UP_SEC = 24 * 3600;
const home = (env) => env.HOME || homedir();
export const limitsDir = (env) => env.CCFZF_LIMITS_DIR || join(home(env), '.ccfzf', 'limits');
export const hintsDir = (env) => env.CCFZF_HINTS_DIR || join(home(env), '.ccfzf', 'hints');
export function usageFiles(env) {
  const dir = env.CCFZF_USAGE_DIR || join(home(env), 'log');
  return perAgent({
    claude: join(dir, 'claude-usage.json'),
    codex: join(dir, 'codex-usage.json'),
    agy: join(dir, 'agy-usage', 'agy-gemini-usage.json'),
  });
}

// Значит ли humanAt в state.json, что писал человек. У codex его двигает и письмо шины: там запись
// waiting по промпту человека снимает сам хук.
const HUMAN_AT_MEANS_HUMAN = perAgent({
  claude: true,
  codex: false,
  agy: true,
});

// Письмо-уведомление шины. id постоянный на окно: пока письмо в ящике, повтор второго не создаст.
// deliver - отдельно: запись waiting снимают раньше доставки, иначе падение между ними дало бы второе письмо.
export const wakeByLetter = (env) => async ({ sessionId, agent, until }) => {
  try {
    const bus = openBus(env);
    const member = currentMember(bus, sessionId);
    if (!member) return { ok: false, reason: 'not found' };
    const id = `limit-${createHash('sha256').update(`${sessionId}/${until}`).digest('hex').slice(0, 32)}`;
    const body = `[claude-wt] Лимит ${agent} вернулся. Выполни \`claude-wt wait clear\` и продолжай с места остановки.`;
    const r = await put(bus, { id, from: null, to: member.id, ts: 0, notice: true, body });
    if (!r.ok) return r;
    // Письмо уже в ящике: не отдалось сейчас - отдаст шина.
    return { ok: true, deliver: () => deliver(bus, member) };
  } catch (e) {
    return { ok: false, reason: e?.message ?? String(e) };
  }
};

export function createLimits(env, { now = () => Math.floor(Date.now() / 1000), wake = wakeByLetter(env), log = () => {} } = {}) {
  const dir = limitsDir(env);
  const stateDir = paths(env).stateDir;
  const usage = usageFiles(env);
  const samples = {};

  const level = (agent, at) => {
    const file = join(dir, `${agent}.json`);
    const now_ = readUsage(readJson(usage[agent]), at);
    if (now_) samples[agent] = addSample(samples[agent] ?? [], now_);
    const verdict = limitLevel({ agent, usage: now_, samples: samples[agent] ?? [], now: at, prev: readJson(file) });
    if (!verdict) { rmSync(file, { force: true }); return null; }
    writeJson(file, {
      level: verdict.level, until: verdict.until, resetsAt: verdict.resetsAt, left: verdict.left,
      ...limitTexts(agent, verdict), at,
    });
    return verdict;
  };

  const waiting = async (name, levels, at) => {
    const file = join(dir, 'waiting', name);
    const drop = () => rmSync(file, { force: true });
    const sessionId = name.slice(0, -'.json'.length);
    const rec = readJson(file);
    try { checkId(sessionId); } catch { return drop(); }
    if (!rec || !Object.hasOwn(THRESHOLDS, rec.agent) || !Number.isFinite(rec.until) || !Number.isFinite(rec.at)) return drop();
    const state = readJson(join(stateDir, `${sessionId}.state.json`));
    if (HUMAN_AT_MEANS_HUMAN[rec.agent] && state?.humanAt > rec.at) return drop();
    if (heldPeer(env, sessionId).live === false) return drop();
    if (at < rec.until) return undefined;
    if (state?.state === 'active') return drop();
    const verdict = levels[rec.agent];
    if (verdict?.level === 'stop') {
      if (verdict.until !== rec.until) writeJson(file, { ...rec, until: verdict.until });
      return undefined;
    }
    const r = await wake({ sessionId, agent: rec.agent, until: rec.until, at: rec.at });
    if (r.ok) {
      drop();
      log({ event: 'limit-wake', sessionId, agent: rec.agent });
      await r.deliver?.();
    } else if (at - rec.at >= WAKE_GIVE_UP_SEC) {
      drop();
      log({ event: 'limit-wake-dropped', sessionId, agent: rec.agent, reason: r.reason });
    }
    return undefined;
  };

  return {
    async sweep() {
      const at = now();
      const levels = {};
      for (const agent of Object.keys(THRESHOLDS)) {
        try { levels[agent] = level(agent, at); } catch (e) { log({ event: 'limits-failed', agent, error: e?.message ?? String(e) }); }
      }
      for (const name of jsonFiles(join(dir, 'waiting'))) {
        try { await waiting(name, levels, at); } catch (e) { log({ event: 'limits-failed', error: e?.message ?? String(e) }); }
      }
    },
  };
}

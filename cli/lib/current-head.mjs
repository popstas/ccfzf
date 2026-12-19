import { join } from 'node:path';
import { AGENTS, agentOfEnv, perAgent } from './agents.mjs';
import { exit, legacyPaths } from './legacy.mjs';
import { readJson } from './sources.mjs';
import { openBus } from './bus/adapters/index.mjs';
import { getMember, visibleName } from './bus/members.mjs';
import { processState } from './bus/proc.mjs';
import { inCodex } from './codex-sessions.mjs';
import { inAgy } from './agy-sessions.mjs';

const onBus = (r) => r.liveFrom === 'bus';
// Как шина пишет id участника: agy - строчными, codex - как есть.
const ID_CASE = perAgent({ codex: (s) => s, agy: (s) => s.toLowerCase() }, onBus);
const HEAD_TEXTS = perAgent({
  codex: {
    conflict: 'conflicting Codex and Claude session identities',
    missing: 'CODEX_THREAD_ID missing',
    notLive: 'current Codex thread is not a live bus member',
    noName: 'Codex bus member has no name or cwd',
  },
  agy: {
    conflict: 'conflicting Antigravity and Claude session identities',
    missing: 'ANTIGRAVITY_CONVERSATION_ID missing',
    notLive: 'current Antigravity session is not a live bus member',
    noName: 'Antigravity bus member has no name or cwd',
  },
}, onBus);

const fail = error => exit(1, { ok: false, error });

export async function currentHead(env) {
  const { CLAUDE_CODE_SESSION_ID: headId, CLAUDE_PID: pid } = env;
  const named = agentOfEnv(env);
  if (named?.key === 'unknown') fail(`unknown agent: ${named.word}`);
  const isCodex = inCodex(env);
  const isAgy = inAgy(env);
  if (isCodex && isAgy) fail('conflicting Codex and Antigravity session identities');
  if (isCodex || isAgy) {
    const kind = isAgy ? 'agy' : 'codex';
    const text = HEAD_TEXTS[kind];
    if (headId || pid) fail(text.conflict);
    const raw = env[AGENTS[kind].envId];
    if (!raw) fail(text.missing);
    const id = ID_CASE[kind](raw);
    const bus = openBus(env);
    const member = getMember(bus, id);
    if (member?.tool !== kind || processState(member, bus.procOf) !== 'alive') fail(text.notLive);
    const name = visibleName(bus, member);
    if (!name || !member.cwd) fail(text.noName);
    return { tool: kind, headId: id, name, cwd: member.cwd };
  }
  if (!headId || !pid) fail('not inside a Claude Code session: CLAUDE_CODE_SESSION_ID / CLAUDE_PID missing');
  const reg = readJson(join(legacyPaths(env).sessionsDir, `${pid}.json`));
  if (!reg?.name) fail(`no registry name in ~/.claude/sessions/${pid}.json`);
  return { tool: 'claude', headId, name: reg.name, cwd: reg.cwd };
}

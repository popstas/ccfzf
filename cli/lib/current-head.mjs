import { join } from 'node:path';
import { exit, legacyPaths } from './legacy.mjs';
import { readJson } from './sources.mjs';
import { openBus } from './bus/adapters/index.mjs';
import { getMember, visibleName } from './bus/members.mjs';
import { processState } from './bus/proc.mjs';

const fail = error => exit(1, { ok: false, error });

export async function currentHead(env) {
  const {
    CODEX_THREAD_ID: codexId,
    ANTIGRAVITY_CONVERSATION_ID: agyId,
    CLAUDE_CODE_SESSION_ID: headId,
    CLAUDE_PID: pid,
  } = env;
  const isCodex = Boolean(codexId || env.CLAUDE_WT_AGENT === 'codex');
  const isAgy = Boolean(agyId || env.CLAUDE_WT_AGENT === 'agy');
  if (isCodex && isAgy) fail('conflicting Codex and Antigravity session identities');
  if (isAgy) {
    if (headId || pid) fail('conflicting Antigravity and Claude session identities');
    if (!agyId) fail('ANTIGRAVITY_CONVERSATION_ID missing');
    const id = agyId.toLowerCase();
    const bus = openBus(env);
    const member = getMember(bus, id);
    if (member?.tool !== 'agy' || processState(member, bus.procOf) !== 'alive')
      fail('current Antigravity session is not a live bus member');
    const name = visibleName(bus, member);
    if (!name || !member.cwd) fail('Antigravity bus member has no name or cwd');
    return { tool: 'agy', headId: id, name, cwd: member.cwd };
  }
  if (isCodex) {
    if (headId || pid) fail('conflicting Codex and Claude session identities');
    if (!codexId) fail('CODEX_THREAD_ID missing');
    const bus = openBus(env);
    const member = getMember(bus, codexId);
    if (member?.tool !== 'codex' || processState(member, bus.procOf) !== 'alive')
      fail('current Codex thread is not a live bus member');
    const name = visibleName(bus, member);
    if (!name || !member.cwd) fail('Codex bus member has no name or cwd');
    return { tool: 'codex', headId: codexId, name, cwd: member.cwd };
  }
  if (!headId || !pid) fail('not inside a Claude Code session: CLAUDE_CODE_SESSION_ID / CLAUDE_PID missing');
  const reg = readJson(join(legacyPaths(env).sessionsDir, `${pid}.json`));
  if (!reg?.name) fail(`no registry name in ~/.claude/sessions/${pid}.json`);
  return { tool: 'claude', headId, name: reg.name, cwd: reg.cwd };
}

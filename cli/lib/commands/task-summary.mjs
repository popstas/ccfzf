// claude-wt task summary --session-id <uuid>: итоги задачи сессии и её дерева одной строкой JSON - их рисует
// карточкой окно Answer пикера (зовёт по ssh). Только чтение; gh и Loki не зовутся. Поле без данных - null
// (prs и models.children - []). Своих расчётов нет: время - stats durations, деньги - ccfzf --tree-cost (то же,
// что treeCostUsd в --state), шаги - cli/lib/steps-log.mjs, остальное - журналы stats и decisions.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AGENTS, agentOf } from '../agents.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { readCodexSessions } from '../bus/adapters/codex-sessions.mjs';
import { decisionsFile, dedupeAdr, divergenceFile, isTypo, readJsonl, summarizeDecisions } from '../decisions.mjs';
import { readDeployQueue } from '../deploy-queue.mjs';
import { computeTask, measure, mergesOf, queueOf, rolloutReader, slice, sleepFileOf, sleepWindows, transcriptSources } from '../durations.mjs';
import { listTranscripts, loadCache, parsedFile, parseTranscript } from '../durations-parse.mjs';
import { exit } from '../legacy.mjs';
import { prsFile, readPrs } from '../outcomes-log.mjs';
import { groupBy } from '../report-table.mjs';
import { isCompleted, readReviews, reviewsFile } from '../review-log.mjs';
import { OWN_CCFZF, paths, readChildren, readJson, UUID } from '../sources.mjs';
import { buildTree } from '../spend.mjs';
import { readStats, statsFile } from '../stats.mjs';
import { finishedSteps, planFactPieces, sumSteps } from '../steps-log.mjs';
import { readTreeCost } from '../tree-cost.mjs';

const USAGE = 'usage: claude-wt task summary --session-id <uuid>';
// Засчитанное ожидание Стаса, как у stats durations без --cap-wait.
const CAP_MS = 60 * 60000;

const no = (error, why) => exit(1, { ok: false, error, why });
const sec = (ms) => Math.round(ms / 1000);
const family = (model) => /(opus|sonnet|haiku|fable)/i.exec(model ?? '')?.[1].toLowerCase() ?? null;

function journal(file, key) {
  if (!file) return [];
  try { return readJsonl(file, key).rows; } catch { return []; }
}

// Деньги дерева и фактическая модель каждой сессии (модель есть и там, где денег нет).
function costOf(ids, agents, env, sid) {
  const t = readTreeCost(env.CCFZF_BIN || OWN_CCFZF, sid);
  const models = new Map(t.nodes.map((n) => [n.id, n.model]));
  if (!t.nodes.some((n) => n.usd > 0)) return { cost: null, models };
  const headUsd = t.nodes[0].usd;
  const cost = {
    totalUsd: t.totalUsd,
    headUsd,
    childrenUsd: ids.size > 1 ? Math.round((t.totalUsd - (headUsd ?? 0)) * 100) / 100 : null,
    // Хуки agy пишут costUsd 0 - это не «бесплатно». Узел из журнала запусков без записи ребёнка в сумме нет.
    lowerBound: t.lowerBound || [...ids].some((id) => !models.has(id) || agents.get(id) === AGENTS.agy.key),
  };
  return { cost, models };
}

function prsOf(ids, env) {
  const file = prsFile(env);
  const rows = file ? readPrs(file).rows.filter((p) => ids.has(p.sessionId) && typeof p.repo === 'string' && Number.isInteger(p.number)) : [];
  return rows.map(({ repo, number, url }) => ({ repo, number, url }))
    .sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number);
}

function decisionsOf(ids, env, mark) {
  const made = dedupeAdr(journal(decisionsFile(env), 'at')).filter((r) => ids.has(r.sessionId));
  const agents = Object.values(summarizeDecisions(made).roles).reduce((n, r) => n + r.self + r.adr, 0);
  // Ответы Стаса - все, и на вопросы-оки: в карточке это «сколько раз его спросили», а не счёт решений.
  const stas = journal(divergenceFile(env), 'ts').filter((r) => ids.has(r.session) && !isTypo(r)).length;
  return agents || stas ? { by: mark?.autopilot === true ? 'autopilot' : 'head', agents, stas } : null;
}

export default async function taskSummary(argv, env) {
  const { flags } = parseLegacyArgs(argv, { bool: [] });
  const sid = flags['session-id'];
  if (typeof sid !== 'string' || !UUID.test(sid)) no('usage', USAGE);
  const home = env.HOME || homedir();
  const p = paths(env);

  // Дерево - сессия и её потомки, как у stats cost и stats durations.
  const children = readChildren(p.childrenDir);
  const spawns = readStats(statsFile(home)).rows;
  const tree = buildTree({ root: sid, children, spawns }).nodes;
  const ids = new Set(tree.map((n) => n.id));
  const childRec = new Map(children.map((c) => [c.sessionId, c]));
  // Ребёнок codex в дереве - по spawn id, а в журналах и rollout он под id своего треда (agentId).
  const journalIds = new Set([...ids, ...tree.map((n) => childRec.get(n.id)?.agentId).filter(Boolean)]);
  const own = childRec.get(sid) ?? children.find((c) => c.agentId === sid);
  const codexRec = readCodexSessions({ env }).get(sid);
  const spawnRec = new Map(spawns.filter((r) => r.sessionId).map((r) => [r.sessionId, r]));
  const rawMark = readJson(join(p.headsDir, `${sid}.json`));
  // Метка head - только своя, как head_mark в decisions.py.
  const mark = rawMark?.sessionId === sid ? rawMark : null;
  const state = (kind) => readJson(join(p.stateDir, `${sid}.${kind}.json`));

  // Кеш разбора stats durations только читается: вызов ничего не пишет.
  const cacheDir = join(home, '.ccfzf', 'stats', 'cache');
  const cache = loadCache(cacheDir);
  const stats = { hits: 0, misses: 0, unreadable: 0 };
  const parse = (f) => parsedFile(f, cache, parseTranscript, stats);
  const rollout = rolloutReader(env, cache, stats);
  const files = new Map(groupBy(listTranscripts(join(home, '.claude', 'projects'), () => {}, ids), (f) => f.sid));

  const { waits: queued } = readDeployQueue(env);
  const agents = new Map();
  const sessions = [];
  let renames = [];
  for (const n of tree) {
    let agent = agentOf(n.agent || childRec.get(n.id)?.agent).key;
    // У codex-корня записи ребёнка нет: узнаётся по rollout, у agy - по источнику состояния.
    const d = agent === AGENTS.codex.key || !files.has(n.id) ? rollout(childRec.get(n.id)?.agentId ?? n.id) : null;
    if (d) agent = AGENTS.codex.key;
    else if (n.depth === 0 && state('state')?.source === AGENTS.agy.key) agent = AGENTS.agy.key;
    agents.set(n.id, agent);
    const { sources, names } = transcriptSources(files.get(n.id) ?? [], parse);
    if (d) sources.push({ turns: d.turns, born: 0, cwd: d.cwd, codex: true });
    if (n.depth === 0) renames = names;
    sessions.push({ id: n.id, role: 'other', speaker: false, sources, queue: queueOf(queued, n.id, childRec.get(n.id)?.agentId) });
  }

  const known = sessions[0].sources.length || own || codexRec || spawnRec.has(sid) || mark || state('status') || state('state');
  if (!known) no('unknown-session', 'no transcript, rollout, state or child record for this session');

  // Со Стасом говорит сам корень; ребёнок - только когда Стас писал в его окно, иначе отчёты head
  // выглядели бы ожиданием Стаса.
  const hasHead = Boolean(own?.headId || spawnRec.get(sid)?.headId);
  sessions[0].speaker = !hasHead || sessions[0].sources.some((s) => !s.sub && s.turns.some((t) => t.src === 'human'));

  const prs = prsOf(journalIds, env);
  // Время мержа - только из кеша gh, который наполняют stats durations и outcomes.
  const merges = await mergesOf(prsFile(env) ? readPrs(prsFile(env)).rows : [], journalIds,
    { gh: async () => ({ ok: false }), cacheDir: env.CCFZF_GH_CACHE_DIR || cacheDir, warnings: [] });
  const task = computeTask({ sessions, sleep: sleepWindows(journal(sleepFileOf(env), 'at')), capMs: CAP_MS, merges });
  let time = null;
  if (task) {
    const s = slice(task, task.start, task.end);
    const span = sec(s.span);
    const work = sec(s.work);
    // Промпты Стаса в rollout codex не видны: ожидание и простой неизвестны.
    const wait = agents.get(sid) === AGENTS.codex.key ? null : sec(s.w.decision + s.w.ok + s.w.read);
    time = { span_s: span, work_s: work, wait_s: wait, idle_s: wait == null ? null : Math.max(0, span - work - wait), queue_s: sec(measure(task.lost)) };
  }

  const { cost, models: ranModels } = costOf(ids, agents, env, sid);
  const lists = finishedSteps(env, [sid]).get(sid);
  const steps = sumSteps(lists);
  const reviews = readReviews(reviewsFile(env) || '').rows.filter((r) => journalIds.has(r.sessionId) && isCompleted(r)).length;

  const vendor = (id) => ([AGENTS.codex.key, AGENTS.agy.key].includes(agents.get(id)) ? agents.get(id) : null);
  const ran = (id) => family(ranModels.get(id));
  const asked = (id) => family(spawnRec.get(id)?.model);
  const head = vendor(sid) ?? ran(sid) ?? asked(sid);
  // Дети - по запрошенной при запуске модели, у запуска без --model - по фактической.
  const kids = tree.slice(1).map((n) => vendor(n.id) ?? asked(n.id) ?? ran(n.id)).filter(Boolean);
  const models = head || kids.length
    ? { head, children: groupBy(kids, (m) => m).map(([model, list]) => ({ model, count: list.length })).sort((a, b) => b.count - a.count || a.model.localeCompare(b.model)) }
    : null;

  return {
    code: 0,
    out: {
      ok: true,
      session: renames.at(-1) ?? codexRec?.name ?? own?.name ?? spawnRec.get(sid)?.name ?? mark?.name ?? sid.slice(0, 8),
      steps: steps && { count: steps.count, seconds: steps.seconds, forecastMin: steps.forecastMin, pieces: planFactPieces(lists) },
      time,
      cost,
      prs,
      decisions: decisionsOf(journalIds, env, mark),
      reviews: reviews ? { rounds: reviews } : null,
      models,
    },
  };
}

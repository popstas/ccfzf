#!/usr/bin/env python3
"""Stop: Стас ответит не скоро - вернуть ход с вопросом один раз (docs/hooks.md, "Reply hint").

argv: id сессии, каталог state-файлов, "1" при stop_hook_active, "1", когда этот ход уже вернул consult.py,
опционально имя агента (5-й аргумент, по умолчанию "claude");
stdin - последний ответ агента, stdout - решение хука Stop или пусто. Субагентов, `claude -p` и форки
отсекает вызывающий хук.

Один возврат на ход - по `<id>.away.json` `{open, at, returned}`, не чаще раза в час. `returned` - отпечатки
возвращённых ответов, по ним answers.py не берёт такой вопрос в историю.
"""
import datetime
import errno
import fcntl
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))

import choices  # noqa: E402
import consult  # noqa: E402
import decisions  # noqa: E402
import hook_common  # noqa: E402

USER = os.path.expanduser("~")
HOME = os.path.join(USER, ".ccfzf")
KNOWN_SOURCES = (None, "", "agy", "codex-choices")
GONE_SEC = 30 * 60          # столько нет ни ввода, ни сообщения человека - отошёл
SLOW_SEC = 15 * 60          # медиана ожидания больше - завал
SLOW_MESSAGES = 3
SLOW_WAITING = 2            # и столько других сессий ждут ответа
RECENT_SEC = 12 * 3600      # старше - ни вопрос, ни ожидание не считаются
EVERY_SEC = 3600
FUTURE_SKEW_SEC = 300       # часы машины могут спешить, как в cli/lib/bot/away.mjs
TAIL = ("Есть работа, которая от ответа не зависит, - сделай её сейчас, потом повтори вопрос целиком. "
        "Нет - повтори ответ как есть.")


def env_dir(name, *default):
    return os.environ.get(name) or os.path.join(*default)


def number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def record(path):
    """JSON-объект из файла; нет файла, мусор или не объект - пустой."""
    data = decisions.read_json(path)
    return data if isinstance(data, dict) else {}


def returned(state_dir, sid):
    """Отпечатки ответов сессии, которые хук вернул."""
    past = record(os.path.join(state_dir, sid + ".away.json")).get("returned")
    return past if isinstance(past, list) else []


def enabled():
    value = "on"
    try:
        with open(env_dir("CCFZF_HINTS_CONF", HOME, "hints.conf"), encoding="utf-8", errors="replace") as f:
            for line in f:
                if line.startswith("away="):
                    value = line[5:].strip()
    except OSError:
        pass
    return value == "on"


def head_of(sid):
    return hook_common.head_of(sid, env_dir("CCFZF_CHILDREN_DIR", HOME, "children"))


def divergence_rows(sid):
    """Строки журнала расхождений этой сессии и все строки с `askedAt`: остальные не разбираются."""
    path = os.environ.get("CCFZF_DIVERGENCE_LOG", os.path.join(HOME, "decisions", "divergence.jsonl"))
    if not path:
        return []
    out = []
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            if sid not in line and '"askedAt"' not in line:
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if isinstance(row, dict):
                out.append(row)
    return out


def median_wait(rows, now):
    """Медиана ожидания трёх последних отвеченных сообщений с вопросами, секунды; None - их меньше."""
    messages = {}
    for row in rows:
        asked = row.get("askedAt")
        if not number(asked) or asked < now - RECENT_SEC or row.get("snoozed"):
            continue
        try:
            answered = datetime.datetime.fromisoformat(row["ts"]).timestamp()
        except (KeyError, TypeError, ValueError):
            continue
        messages[str(row.get("session")), str(row.get("askedId"))] = (answered, answered - asked)
    last = sorted(messages.values())[-SLOW_MESSAGES:]
    return sorted(wait for _, wait in last)[SLOW_MESSAGES // 2] if len(last) == SLOW_MESSAGES else None


def recent_states(state_dir, now):
    """Записи состояния, менявшиеся за RECENT_SEC: всего их в каталоге больше тысячи."""
    out = {}
    suffix = ".state.json"
    with os.scandir(state_dir) as entries:
        for entry in entries:
            if entry.name.endswith(suffix) and entry.stat().st_mtime >= now - RECENT_SEC:
                out[entry.name[:-len(suffix)]] = record(entry.path)
    return out


def _proc_started(pid):
    try:
        with open("/proc/%d/stat" % int(pid), encoding="utf-8", errors="replace") as f:
            # Поле 22 (starttime); имя процесса в скобках бывает с пробелами.
            return f.read().rsplit(")", 1)[1].split()[19]
    except (OSError, TypeError, ValueError, IndexError):
        return None


def _boot_id():
    try:
        with open("/proc/sys/kernel/random/boot_id", encoding="utf-8", errors="replace") as f:
            return f.read().strip()
    except OSError:
        return ""


def live_sessions():
    """sessionId живых сессий Claude Code, участников шины (codex/agy) и agy с presence-замком."""
    live = set()
    # 1. Claude Code: pid из реестра ~/.claude/sessions/*.json и его procStart.
    folder = env_dir("CLAUDE_WT_SESSIONS_DIR", USER, ".claude", "sessions")
    try:
        names = os.listdir(folder)
    except OSError:
        names = []
    for name in names:
        if not name.endswith(".json"):
            continue
        rec = record(os.path.join(folder, name))
        started = _proc_started(rec.get("pid"))
        if started is not None and started == str(rec.get("procStart")):
            live.add(rec.get("sessionId"))

    # 2. Участники шины (codex / agy): ~/.ccfzf/bus/members/*.json + /proc + boot_id.
    members_dir = os.path.join(env_dir("CCFZF_BUS_DIR", HOME, "bus"), "members")
    try:
        mnames = os.listdir(members_dir)
    except OSError:
        mnames = []
    if mnames:
        cur_boot = _boot_id()
        for name in mnames:
            if not name.endswith(".json"):
                continue
            rec = record(os.path.join(members_dir, name))
            if not rec or rec.get("movedTo"):
                continue
            rec_boot = rec.get("boot")
            if rec_boot and cur_boot and rec_boot != cur_boot:
                continue
            started = _proc_started(rec.get("pid"))
            if started is not None and started == str(rec.get("pidStarted")):
                mid = rec.get("id") or name[:-5]
                if isinstance(mid, str) and mid:
                    live.add(mid)

    # 3. Интерактивный agy (в том числе вне шины): неблокирующий flock на presence/<id>.lock.
    raw_agy = os.environ.get("CCFZF_AGY_DIR") or ""
    if raw_agy.startswith("~/"):
        agy_dir = os.path.join(USER, raw_agy[2:])
    elif raw_agy:
        agy_dir = raw_agy
    else:
        agy_dir = os.path.join(USER, ".gemini", "antigravity-cli")
    presence_dir = os.path.join(agy_dir, "presence")
    try:
        pnames = os.listdir(presence_dir)
    except OSError:
        pnames = []
    for name in pnames:
        if not name.endswith(".lock"):
            continue
        p = os.path.join(presence_dir, name)
        fd = None
        try:
            fd = os.open(p, os.O_RDONLY)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError as e:
            if e.errno in (errno.EWOULDBLOCK, errno.EAGAIN):
                stem = name[:-5]
                live.add(stem)
                live.add(stem.lower())
        finally:
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
    return live


def waiting_count(states, sid, state_dir, now):
    """Сколько других живых сессий без head ждут ответа Стаса и не отложены."""
    live = live_sessions()
    snoozed = record(os.path.join(env_dir("CCFZF_HINTS_DIR", HOME, "hints"), "snoozed.json"))
    count = 0
    for other, state in states.items():
        if other == sid or other not in live or state.get("source") not in KNOWN_SOURCES \
                or not isinstance(state.get("choices"), dict):
            continue
        base = os.path.join(state_dir, other)
        until = [record(base + ".snooze.json").get("until")]
        entry = snoozed.get(other)
        if isinstance(entry, dict):
            until.append(entry.get("until"))
        if any(number(u) and u > now for u in until) or head_of(other):
            continue
        try:
            asked = os.path.getmtime(base + ".asked.json")
        except OSError:
            continue
        count += now - asked <= RECENT_SEC
    return count


def last_presence(states, now):
    """Последняя отметка человека: ввод на компьютерах или его сообщение сессии без head."""
    marks = []
    folder = env_dir("CCFZF_WINDOWS_DIR", HOME, "windows")
    try:
        names = os.listdir(folder)
    except OSError:
        names = []
    for name in names:
        if name.endswith(".json"):
            at = record(os.path.join(folder, name)).get("lastInputAt")
            if number(at) and 0 < at <= now + FUTURE_SKEW_SEC:
                marks.append(at)
    for sid, state in states.items():
        at = state.get("humanAt")
        # У детей humanAt двигает и head; первый промпт сессии (humanFirst) мог прийти из инбокса.
        if number(at) and at > 0 and state.get("source") in KNOWN_SOURCES and state.get("humanFirst") is not True \
                and not head_of(sid):
            marks.append(at)
    return max(marks, default=None)


def plural(n, one, few, many):
    if n % 10 == 1 and n % 100 != 11:
        return one
    return few if 2 <= n % 10 <= 4 and not 12 <= n % 100 <= 14 else many


def log(sid, at, level, data, agent="claude"):
    try:
        decisions.append_locked(os.path.join(HOME, "stats", "hints.jsonl"), {
            "at": at, "sessionId": sid, "agent": agent, "hint": "away", "level": level, "data": data})
    except OSError:
        pass  # журнал не отменяет возврат


def reason_to_wait(sid, state_dir, now):
    """(уровень, причина словами, данные для журнала) или None - Стас ответит как обычно."""
    rows = divergence_rows(sid)
    # Первые вопросы по задаче не обойти: без них работа не начнётся.
    if not any(row.get("session") == sid for row in rows):
        return None
    states = recent_states(state_dir, now)
    seen = last_presence(states, now)
    if seen is not None and now - seen >= GONE_SEC:
        idle = int(now - seen) // 60
        return "gone", "его нет %d %s." % (idle, plural(idle, "минуту", "минуты", "минут")), \
            {"idleMin": idle, "waiting": waiting_count(states, sid, state_dir, now)}
    median = median_wait(rows, now)
    if median is None or median <= SLOW_SEC:
        return None
    waiting = waiting_count(states, sid, state_dir, now)
    if waiting < SLOW_WAITING:
        return None
    wait = int(median) // 60
    return "backlog", "последние три вопроса ждали %d %s, перед твоим ещё %d." % (
        wait, plural(wait, "минуту", "минуты", "минут"), waiting), {"waitMin": wait, "waiting": waiting}


def main():
    sid, state_dir, again, by_other = sys.argv[1:5]
    agent = sys.argv[5] if len(sys.argv) > 5 and sys.argv[5] else "claude"
    path = os.path.join(state_dir, sid + ".away.json")
    old = record(path)
    past = returned(state_dir, sid)
    # Наш возврат этого хода: второй раз не держать, что бы в ответе ни было.
    repeat = again == "1" and old.get("open") is True
    if repeat:
        choices.write_atomic(path, {"open": False, "at": old.get("at"), "returned": past})
    text = sys.stdin.buffer.read().decode("utf-8", "replace")
    now = int(time.time())
    if repeat:
        log(sid, now, "repeat", {"consult": bool(consult.ASKED.search(text))}, agent=agent)
        return
    if by_other == "1" or not enabled():
        return
    questions = [q for q in choices.questions(text) or [] if consult.is_choice(q)]
    if not questions or (number(old.get("at")) and now - old["at"] < EVERY_SEC) or head_of(sid):
        return
    # Сессии уже сказано остановиться по лимиту: новая работа ей не нужна.
    stop = record(os.path.join(env_dir("CCFZF_HINTS_DIR", HOME, "hints"), sid + ".json")).get("stop")
    if number(stop) and stop > now:
        return
    found = reason_to_wait(sid, state_dir, now)
    if not found:
        return
    level, why, data = found
    # Консультанта поднимает head; оки решает только Стас.
    ask = [str(q["n"]) for q in questions if not q.get("ok")]
    is_head = record(os.path.join(env_dir("CCFZF_HEADS_DIR", HOME, "heads"), sid + ".json")).get("sessionId") == sid
    phrase = ""
    if is_head and ask and not consult.ASKED.search(text):
        phrase = ("%s %s без « (ок)» сначала задай консультанту (head-session, слова.md, «Слово consult»; кроме "
                  "режима no-consult): ответит - работай дальше без Стаса. "
                  % ("Вопрос" if len(ask) == 1 else "Вопросы", ", ".join(ask)))
    digest = consult.digest(text)
    choices.write_atomic(path, {"open": True, "at": now, "returned": past[-9:] + [digest]})
    if digest not in returned(state_dir, sid):
        return  # без отметки следующий stop вернул бы ход снова
    log(sid, now, level, dict(data, consult=bool(phrase)), agent=agent)
    print(json.dumps({"decision": "block",
                      "reason": "Стас ответит не скоро: %s Этот ответ он не увидел. %s%s" % (why, phrase, TAIL)}))


if __name__ == "__main__":
    try:
        main()
    except Exception:  # noqa: BLE001 - сбой не держит ход
        pass

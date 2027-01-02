"""Итог и вопросы Codex для Answer и StreamDock."""
from importlib import import_module
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import uuid

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from choices import analyze, free_question, limited, record_answer, take_mark, write_atomic
from hook_common import (
    run_prompt_journals,
    run_stop_gates,
    run_task_status_auto,
    snoozed_now,
)

SOURCE = 'codex-choices'
CLI = Path(__file__).resolve().parents[1] / 'cli' / 'claude-wt.mjs'
WAKE = re.compile(r'\[claude-wt wake [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\]'
                  r'(?:\n\[claude-wt bell-mail [0-9a-f-]{36}\])?')


def mail_result(event: dict) -> dict:
    # Тело инструмента и ответ модели шине не нужны.
    payload = {k: event[k] for k in ('session_id', 'turn_id', 'hook_event_name', 'prompt') if k in event}
    try:
        result = subprocess.run(['node', str(CLI), 'msg', 'hook', 'codex'],
                                input=json.dumps(payload).encode(), stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=12, check=True)
        output = result.stdout
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError) as error:
        # Node мог уже подтвердить письмо и задержаться на настройке звонка.
        output = error.stdout
    except OSError:
        return {}
    try:
        data = json.loads(output) if output else {}
        return data if isinstance(data, dict) else {}
    except ValueError:
        return {}


def _is_bus_mail(prompt) -> bool:
    try:
        return import_module('codex-bell-mail').match_bell_mail(prompt) is not None
    except Exception:
        return False


def _num(val, default=0):
    return val if isinstance(val, (int, float)) and not isinstance(val, bool) else default


def _read_dict(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _unlink_quiet(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def _cleanup_owned(paths, previous_id, asked_path):
    # После обрыва state уже может отсутствовать. Чужие данные не трогаем;
    # старый asked без source узнаём по id удалённого собственного state.
    for path in paths:
        if not path.exists():
            continue
        data = json.loads(path.read_text(encoding='utf-8'))
        if isinstance(data, dict) and (data.get('source') == SOURCE or (
                path == asked_path and 'source' not in data and previous_id
                and data.get('id') == previous_id)):
            path.unlink()


def main():
    if os.environ.get('CLAUDE_WT_AGENT') != 'codex':
        return
    event = json.load(sys.stdin)
    mail = '--mail' in sys.argv[1:]
    kind = event.get('hook_event_name') if isinstance(event, dict) else None
    if kind not in ('UserPromptSubmit', 'Stop') and not (mail and kind == 'PostToolUse'):
        return
    sid = event.get('session_id')
    if not isinstance(sid, str) or str(uuid.UUID(sid)) != sid:
        return
    prompt = event.get('prompt')
    wake = mail and kind == 'UserPromptSubmit' and isinstance(prompt, str) and WAKE.fullmatch(prompt)
    if mail:
        result = mail_result(event)
        # Не отдаём модели служебный сигнал, даже если CLI недоступен.
        specific = result.get('hookSpecificOutput')
        context = specific.get('additionalContext') if isinstance(specific, dict) else None
        if wake and not (isinstance(context, str) and context.strip()):
            result = {'decision': 'block', 'reason': 'Stale wake token'}
        if result:
            print(json.dumps(result, ensure_ascii=False), flush=True)
        # До очистки и работы со звуком: промежуточный Stop и опоздавший
        # сигнал должны сохранить предыдущий итог вместе с кнопками.
        if kind == 'PostToolUse' or result.get('decision') == 'block':
            return
    # Для принятого wake звук синхронизировал JS по id первого письма.
    if kind == 'UserPromptSubmit' and not wake:
        try:
            import_module('codex-bell-mail').sync_bell_mail(event, dict(os.environ))
        except Exception:
            # Ошибка вспомогательного звука не меняет обработку вопросов.
            pass
    root = Path(os.environ.get('CLAUDE_WT_STATE_DIR') or Path.home() / '.claude/claude-wt')
    state = root / (sid + '.state.json')
    asked = root / (sid + '.asked.json')
    answer = root / (sid + '.answer.json')
    mark = root / (sid + '.mark.json')
    answers = root / (sid + '.answers.json')
    wait_path = root / (sid + '.wait.json')
    snooze_path = root / (sid + '.snooze.json')
    attention_path = root / (sid + '.attention.json')
    mailin_path = root / (sid + '.mailin')
    mailturn_path = root / (sid + '.mailturn')

    # Запись хука важнее дампа. Чужой state не трогаем.
    previous = None
    previous_id = None
    prev_human_at = 0
    prev_human_first = False
    prev_turn_start = 0
    prev_loud_at = 0
    prev_asked_at = 0
    prev_turn_from = 'human'
    prev_choices = None
    prev_free_q = False
    prev_turn_id = ''
    text = event.get('last_assistant_message')
    turn = event.get('turn_id')
    empty_stop = kind == 'Stop' and not (isinstance(text, str) and text.strip())
    if state.exists():
        previous = json.loads(state.read_text(encoding='utf-8'))
        if not isinstance(previous, dict) or previous.get('source') != SOURCE:
            return
        # Stop заблокированного wake не должен завершить чужой ход или убрать кнопки.
        if mail and turn and empty_stop and previous.get('codexTurnId') != turn:
            return
        previous_choices = previous.get('choices')
        if isinstance(previous_choices, dict):
            prev_choices = previous_choices
            previous_id = previous_choices.get('id')
        prev_human_at = int(_num(previous.get('humanAt'), 0))
        prev_human_first = bool(previous.get('humanFirst', False))
        ts = _num(previous.get('turnStart'), 0)
        if ts > 0:
            prev_turn_start = ts
        elif previous.get('state') == 'active':
            prev_turn_start = _num(previous.get('turnAt'), 0)
        prev_loud_at = int(_num(previous.get('loudAt'), 0))
        prev_asked_at = int(_num(previous.get('askedAt'), 0))
        tf = previous.get('turnFrom')
        if isinstance(tf, str) and tf:
            prev_turn_from = tf
        prev_free_q = bool(previous.get('freeQuestion', False))
        tid = previous.get('turnId')
        if isinstance(tid, str):
            prev_turn_id = tid
    elif mail and turn and empty_stop:
        return

    if kind == 'UserPromptSubmit':
        at = time.time()
        is_bus = bool(
            wake or _is_bus_mail(prompt)
            or str(prompt or '').startswith(('[claude-wt mail ', '[claude-wt bus '))
        )
        turn_from = 'bus' if is_bus else 'human'
        if is_bus:
            human_at = prev_human_at
            human_first = prev_human_first
            if state.exists():
                state.unlink()
        else:
            run_prompt_journals(
                sid, str(event.get('cwd') or ''), str(prompt or ''),
                state_dir=root, asked_path=asked, is_human=True,
            )
            human_first = prev_human_at == 0
            human_at = int(at)
            if state.exists():
                state.unlink()
            _cleanup_owned((asked, answer), previous_id, asked)
            for p in (wait_path, mark, snooze_path, attention_path, mailturn_path):
                _unlink_quiet(p)
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        active = dict(
            source=SOURCE, state='active', updated=at, turnAt=at, turnStart=at,
            humanAt=human_at, humanFirst=human_first, turnFrom=turn_from,
            loudAt=prev_loud_at, askedAt=prev_asked_at, quiet=False,
        )
        if is_bus and isinstance(prev_choices, dict) and asked.exists():
            active['choices'] = prev_choices
            if prev_turn_id:
                active['turnId'] = prev_turn_id
            if prev_free_q:
                active['freeQuestion'] = prev_free_q
        if mail and turn:
            active['codexTurnId'] = turn
        write_atomic(state, active)
        return

    # Stop: забираем mailin -> mailturn до гейтов, чтобы отметка пережила возврат Stop.
    if mailin_path.exists():
        try:
            os.replace(mailin_path, mailturn_path)
        except OSError:
            pass

    if not empty_stop:
        turn_key = str(turn or (previous.get('codexTurnId') if isinstance(previous, dict) else '') or '')
        gate = run_stop_gates(
            sid, root, text,
            again=bool(event.get('stop_hook_active')),
            agent='codex',
            turn_key=turn_key,
        )
        if gate is not None:
            print(json.dumps(gate, ensure_ascii=False), flush=True)
            return

    if empty_stop:
        if state.exists():
            state.unlink()
        _cleanup_owned((asked, answer), previous_id, asked)
        take_mark(mark)
        _unlink_quiet(mailturn_path)
        at = time.time()
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        write_atomic(state, dict(
            source=SOURCE, state='idle', updated=at,
            humanAt=prev_human_at, humanFirst=prev_human_first,
            turnFrom=prev_turn_from, loudAt=prev_loud_at, askedAt=prev_asked_at, quiet=False,
        ))
        return

    turn_id = uuid.uuid4().hex
    at = time.time()
    now = int(at)
    short, full = analyze(text, turn_id)
    free_q = short is None and free_question(text)

    mark_val = _read_dict(mark).get('at')
    is_marked = isinstance(mark_val, (int, float)) and not isinstance(mark_val, bool) and mark_val >= int(prev_turn_start)
    has_mail_turn = mailturn_path.exists()
    wait_rec = _read_dict(wait_path)
    loud_override = is_marked or has_mail_turn
    quiet = wait_rec.get('kind') == 'external' and not loud_override
    carry = (prev_turn_from == 'bus') and (not quiet or wait_rec.get('ask') == '-')
    if snoozed_now(snooze_path, prev_turn_start, now):
        quiet = not (bool(short and full) or free_q)

    is_carry = (not short) and carry and isinstance(prev_choices, dict) and asked.exists()

    if is_carry:
        if state.exists():
            state.unlink()
        _cleanup_owned((answer,), previous_id, asked)
        final_turn_id = prev_turn_id or str(prev_choices.get('id') or turn_id)
        has_new_q = False
        asked_at = prev_asked_at
        latest_id = final_turn_id
    else:
        if state.exists():
            state.unlink()
        _cleanup_owned((asked, answer), previous_id, asked)
        if short:
            if full is None:
                return
            path, data = asked, dict(full, source=SOURCE, turnId=turn_id)
            latest_id = turn_id
        else:
            path, data = answer, dict(text=limited(text), at=at, source=SOURCE, turnId=turn_id)
            latest_id = at
        if path.exists():
            # Не перезаписываем файл, который не смогли опознать как свой.
            return
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        write_atomic(path, data)
        # write_atomic подавляет ошибки I/O: без подтверждённых данных новый
        # state публиковать нельзя, иначе читатель получит чужой итог или вопрос.
        if not path.exists() or json.loads(path.read_text(encoding='utf-8')) != data:
            return
        final_turn_id = turn_id
        has_new_q = bool(short and full) or free_q
        asked_at = now if has_new_q else prev_asked_at

    if quiet:
        why = 'quiet'
    elif has_new_q:
        why = 'question'
    elif is_marked:
        why = 'mark'
    elif wait_path.exists():
        why = 'wait'
    elif '```' in text:
        why = 'code'
    else:
        why = ''
    if run_task_status_auto(
        sid, root, text, latest_id,
        asked_exists=bool(short or is_carry), why=why,
    ) and not has_mail_turn:
        quiet = True

    loud_at = now if not quiet else prev_loud_at
    take_mark(mark)
    if short and full is not None:
        q_item = {'id': turn_id, 'at': now, 'kind': 'questions', 'questions': full['questions']}
        if 'message' in full:
            q_item['message'] = full['message']
        if is_marked:
            q_item['marked'] = True
        record_answer(answers, q_item, turn_at=prev_turn_start)
    elif is_marked:
        record_answer(answers, {
            'id': uuid.uuid4().hex, 'at': now, 'kind': 'marked', 'text': limited(text),
        }, turn_at=prev_turn_start)

    record = dict(
        source=SOURCE, state='review', updated=at, turnAt=at,
        turnId=final_turn_id, summary=text.strip().splitlines()[0][:200],
        freeQuestion=prev_free_q if is_carry else free_q,
        humanAt=prev_human_at, humanFirst=prev_human_first,
        turnFrom=prev_turn_from, quiet=quiet,
        loudAt=loud_at, askedAt=asked_at,
    )
    if prev_turn_start > 0:
        record['turnStart'] = prev_turn_start
    if is_carry:
        record['choices'] = prev_choices
    elif short:
        record['choices'] = short

    write_atomic(state, record)
    _unlink_quiet(mailturn_path)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError):
        # Ошибка файла или входа хука не должна мешать ходу.
        pass

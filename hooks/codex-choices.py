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

sys.path.insert(0, str(Path(__file__).resolve().parent))
from choices import analyze, free_question, limited, record_answer, take_mark, write_atomic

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
    # Запись хука важнее дампа. Убираем только свою, чтобы старые кнопки
    # не остались на новом ходу и не перекрыли обычный статус Codex.
    previous_id = None
    prev_human_at = 0
    prev_turn_start = 0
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
            previous_id = previous_choices.get('id')
        h = previous.get('humanAt')
        if isinstance(h, (int, float)) and not isinstance(h, bool):
            prev_human_at = int(h)
        ts = previous.get('turnStart')
        if isinstance(ts, (int, float)) and not isinstance(ts, bool):
            prev_turn_start = ts
        elif previous.get('state') == 'active':
            ta = previous.get('turnAt')
            if isinstance(ta, (int, float)) and not isinstance(ta, bool):
                prev_turn_start = ta
        state.unlink()
    elif mail and turn and empty_stop:
        return
    # После обрыва state уже может отсутствовать. Чужие данные не трогаем;
    # старый asked без source узнаём по id удалённого собственного state.
    for path in (asked, answer):
        if not path.exists():
            continue
        data = json.loads(path.read_text(encoding='utf-8'))
        if isinstance(data, dict) and (data.get('source') == SOURCE or (
                path == asked and 'source' not in data and previous_id
                and data.get('id') == previous_id)):
            path.unlink()
    if event['hook_event_name'] == 'UserPromptSubmit':
        at = time.time()
        if wake or _is_bus_mail(prompt):
            human_at = prev_human_at
        else:
            human_at = int(at)
            # Промпт человека снимает и просьбу отложить сессию (`claude-wt session snooze`). Письмо и
            # уведомление шины без маркера bell-mail - не человек: просьбу они не трогают.
            letter = str(event.get('prompt') or '').startswith(('[claude-wt mail ', '[claude-wt bus '))
            for path in (mark,) if letter else (mark, root / (sid + '.snooze.json')):
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    pass
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        active = dict(
            source=SOURCE, state='active', updated=at, turnAt=at, turnStart=at, humanAt=human_at,
        )
        if mail and turn:
            active['codexTurnId'] = turn
        write_atomic(state, active)
        return
    if empty_stop:
        take_mark(mark)
        at = time.time()
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        write_atomic(state, dict(source=SOURCE, state='idle', updated=at, humanAt=prev_human_at))
        return
    turn_id = uuid.uuid4().hex
    at = time.time()
    short, full = analyze(text, turn_id)
    record = dict(source=SOURCE, state='review', updated=at, turnAt=at,
                  turnId=turn_id, summary=text.strip().splitlines()[0][:200],
                  freeQuestion=short is None and free_question(text),
                  humanAt=prev_human_at)
    if prev_turn_start > 0:
        record['turnStart'] = prev_turn_start
    if short:
        if full is None:
            return
        record['choices'] = short
        path, data = asked, dict(full, source=SOURCE, turnId=turn_id)
    else:
        path, data = answer, dict(text=limited(text), at=at, source=SOURCE, turnId=turn_id)
    if path.exists():
        # Не перезаписываем файл, который не смогли опознать как свой.
        return
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    write_atomic(path, data)
    # write_atomic подавляет ошибки I/O: без подтверждённых данных новый
    # state публиковать нельзя, иначе читатель получит чужой итог или вопрос.
    if not path.exists() or json.loads(path.read_text(encoding='utf-8')) != data:
        return
    mark_at = take_mark(mark)
    is_marked = isinstance(mark_at, (int, float)) and mark_at >= int(prev_turn_start)
    if short and full is not None:
        q_item = {'id': turn_id, 'at': int(at), 'kind': 'questions', 'questions': full['questions']}
        if 'message' in full:
            q_item['message'] = full['message']
        if is_marked:
            q_item['marked'] = True
        record_answer(answers, q_item, turn_at=prev_turn_start)
    elif is_marked:
        record_answer(answers, {
            'id': uuid.uuid4().hex, 'at': int(at), 'kind': 'marked', 'text': limited(text),
        }, turn_at=prev_turn_start)
    write_atomic(state, record)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError):
        # Ошибка файла или входа хука не должна мешать ходу.
        pass

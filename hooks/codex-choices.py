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
from choices import analyze, free_question, limited, write_atomic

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
        # У заблокированного хода нет ответа. Настоящий ввод уже убрал
        # прежние файлы на UserPromptSubmit.
        text = event.get('last_assistant_message')
        if kind == 'Stop' and event.get('turn_id') and not (isinstance(text, str) and text.strip()):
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
    # Запись хука важнее дампа. Убираем только свою, чтобы старые кнопки
    # не остались на новом ходу и не перекрыли обычный статус Codex.
    previous_id = None
    if state.exists():
        previous = json.loads(state.read_text(encoding='utf-8'))
        if not isinstance(previous, dict) or previous.get('source') != SOURCE:
            return
        previous_choices = previous.get('choices')
        if isinstance(previous_choices, dict):
            previous_id = previous_choices.get('id')
        state.unlink()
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
    text = event.get('last_assistant_message')
    if event['hook_event_name'] != 'Stop' or not isinstance(text, str) or not text.strip():
        return
    turn_id = uuid.uuid4().hex
    at = time.time()
    short, full = analyze(text, turn_id)
    record = dict(source=SOURCE, state='review', updated=at, turnAt=at,
                  turnId=turn_id, summary=text.strip().splitlines()[0][:200],
                  freeQuestion=short is None and free_question(text))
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
    write_atomic(state, record)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError):
        # Ошибка файла или входа хука не должна мешать ходу.
        pass

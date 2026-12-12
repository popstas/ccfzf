"""Вопросы Codex для StreamDock. Без вопросов состояние берётся из дампа."""
import json
import os
from pathlib import Path
import sys
import time
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
from choices import analyze, write_atomic


def main():
    if os.environ.get('CLAUDE_WT_AGENT') != 'codex':
        return
    event = json.load(sys.stdin)
    if not isinstance(event, dict) or event.get('hook_event_name') not in ('UserPromptSubmit', 'Stop'):
        return
    sid = event.get('session_id')
    if not isinstance(sid, str) or str(uuid.UUID(sid)) != sid:
        return
    root = Path(os.environ.get('CLAUDE_WT_STATE_DIR') or Path.home() / '.claude/claude-wt')
    state = root / (sid + '.state.json')
    asked = root / (sid + '.asked.json')
    # Запись хука важнее дампа. Убираем только свою, чтобы старые кнопки
    # не остались на новом ходу и не перекрыли обычный статус Codex.
    if state.exists():
        previous = json.loads(state.read_text(encoding='utf-8'))
        if not isinstance(previous, dict) or previous.get('source') != 'codex-choices':
            return
        state.unlink()
        asked.unlink(missing_ok=True)
    text = event.get('last_assistant_message')
    if event['hook_event_name'] != 'Stop' or not isinstance(text, str):
        return
    short, full = analyze(text, uuid.uuid4().hex)
    if not short:
        return
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if full:
        write_atomic(asked, full)
    write_atomic(state, dict(source='codex-choices', state='review', updated=int(time.time()),
                             summary=text.strip().splitlines()[0][:200], choices=short))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError):
        # Ошибка файла или входа хука не должна мешать ходу.
        pass

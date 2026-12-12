"""Кнопки StreamDock для Codex, запущенного через claude-wt."""
import json
import os
from pathlib import Path
import subprocess
import sys

HOOK = Path(__file__).resolve().parents[1] / 'hooks' / 'codex-choices.py'
SID = '11111111-2222-7333-8444-555555555555'
ANSWER = """Проверка изменений завершена.

**1.** Какой вариант нужно применить?
- a) Первый (рекомендую)
- b) Второй

**2.** Открыть новую сессию? (ок)
- a) Да
- b) Нет"""


def run(root, event='Stop', text=ANSWER, sid=SID, agent='codex'):
    env = dict(os.environ, CLAUDE_WT_AGENT=agent, CLAUDE_WT_STATE_DIR=str(root))
    payload = dict(session_id=sid, hook_event_name=event, last_assistant_message=text)
    result = subprocess.run([sys.executable, '-I', '-B', str(HOOK)], env=env,
                            input=json.dumps(payload), text=True, capture_output=True)
    assert result.returncode == 0 and not result.stdout and not result.stderr, result


def test_questions(tmp_path):
    run(tmp_path)
    state = json.loads((tmp_path / (SID + '.state.json')).read_text())
    assert state['state'] == 'review' and state['updated'] > 0
    short = state['choices']
    assert short['questions'] == [{'n': i, 'options': ['a', 'b']} for i in (1, 2)]
    assert short['marks']
    full = json.loads((tmp_path / (SID + '.asked.json')).read_text())
    assert full['id'] == short['id']
    assert full['questions'][1]['ok']
    assert full['questions'][0]['recommended'] == 'a'


def test_clear_on_submit_or_no_choices(tmp_path):
    for event, text in [('UserPromptSubmit', ANSWER), ('Stop', 'Готово'), ('Stop', None),
                        ('Stop', '1. Как?\na) да\nb) нет'), ('Stop', '```\n' + ANSWER + '\n```')]:
        run(tmp_path)
        run(tmp_path, event, text)
        assert not list(tmp_path.iterdir())


def test_ignore_other_sessions_and_events(tmp_path):
    run(tmp_path, agent='')
    run(tmp_path, event='PreToolUse')
    run(tmp_path, sid='../other')
    assert not list(tmp_path.iterdir())
    state = tmp_path / (SID + '.state.json')
    state.write_text('{"state":"active"}')
    run(tmp_path)
    run(tmp_path, event='UserPromptSubmit')
    assert state.read_text() == '{"state":"active"}'

"""Кнопки StreamDock для Codex, запущенного через claude-wt."""
import json
import os
from pathlib import Path
import subprocess
import sys
import importlib.util
import io

import pytest

HOOK = Path(__file__).resolve().parents[1] / 'hooks' / 'codex-choices.py'
SID = '11111111-2222-7333-8444-555555555555'
ANSWER = """Проверка изменений завершена.

**1.** Какой вариант нужно применить?
- a) Первый (рекомендую)
- b) Второй

**2.** Открыть новую сессию? (ок)
- a) Да
- b) Нет"""


def run(root, event='Stop', text=ANSWER, sid=SID, agent='codex', turn_id=None, path=None):
    env = dict(os.environ, CLAUDE_WT_AGENT=agent, CLAUDE_WT_STATE_DIR=str(root))
    if path is not None:
        env['PATH'] = str(path)
    payload = dict(session_id=sid, hook_event_name=event, last_assistant_message=text, turn_id=turn_id)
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


def test_clear_on_submit_or_empty_stop(tmp_path):
    for event, text in [('UserPromptSubmit', ANSWER), ('Stop', ''), ('Stop', None),
                        ('Stop', ' \n\t')]:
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


def read(root, kind):
    return json.loads((root / (SID + '.' + kind + '.json')).read_text())


@pytest.mark.parametrize('text,free', [
    ('Готово.\n\n**Проверено**\n```sh\necho ok\n```', False),
    ('Проверка завершена.\n\nПродолжить?', True),
    ('```\n' + ANSWER + '\n```', False),
])
def test_review_preserves_markdown_and_free_question(tmp_path, text, free):
    run(tmp_path, text=text)
    state = read(tmp_path, 'state')
    answer = read(tmp_path, 'answer')
    assert state['state'] == 'review'
    assert state['summary'] == text.splitlines()[0]
    assert state['freeQuestion'] is free
    assert 'choices' not in state
    assert answer['text'] == text
    assert answer['at'] == state['turnAt'] == state['updated']
    assert answer['turnId'] == state['turnId']
    assert answer['source'] == state['source'] == 'codex-choices'
    assert not (tmp_path / (SID + '.asked.json')).exists()


def test_choices_and_review_replace_each_other(tmp_path):
    run(tmp_path, text='**Итог**')
    run(tmp_path)
    state = read(tmp_path, 'state')
    asked = read(tmp_path, 'asked')
    assert asked['turnId'] == asked['id'] == state['turnId'] == state['choices']['id']
    assert asked['message'] == 'Проверка изменений завершена.'
    assert not (tmp_path / (SID + '.answer.json')).exists()
    run(tmp_path, text='Новый итог')
    assert not (tmp_path / (SID + '.asked.json')).exists()
    assert 'choices' not in read(tmp_path, 'state')
    assert read(tmp_path, 'answer')['text'] == 'Новый итог'


def test_cancelled_turn_cannot_restore_previous_answer(tmp_path):
    run(tmp_path, text='Старый итог')
    run(tmp_path, event='UserPromptSubmit')
    assert not list(tmp_path.iterdir())
    run(tmp_path, text=None)
    assert not list(tmp_path.iterdir())


def test_submit_still_removes_choices_when_node_is_missing(tmp_path):
    run(tmp_path)
    assert read(tmp_path, 'state')['choices']
    run(tmp_path, event='UserPromptSubmit', turn_id='turn', path=tmp_path)
    assert not list(tmp_path.iterdir())


def load_hook(monkeypatch):
    monkeypatch.syspath_prepend(str(HOOK.parent))
    spec = importlib.util.spec_from_file_location('codex_choices', HOOK)
    hook = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hook)
    return hook


def invoke(hook, monkeypatch, root, text, event='Stop'):
    monkeypatch.setenv('CLAUDE_WT_AGENT', 'codex')
    monkeypatch.setenv('CLAUDE_WT_STATE_DIR', str(root))
    monkeypatch.setattr(sys, 'stdin', io.StringIO(json.dumps(dict(
        session_id=SID, hook_event_name=event, last_assistant_message=text))))
    hook.main()


def test_two_stops_in_one_second_have_distinct_versions(tmp_path, monkeypatch):
    hook = load_hook(monkeypatch)
    times = iter([1796800000.125, 1796800000.875])
    monkeypatch.setattr(hook.time, 'time', lambda: next(times))
    invoke(hook, monkeypatch, tmp_path, 'Первый итог')
    first = read(tmp_path, 'state')
    invoke(hook, monkeypatch, tmp_path, 'Второй итог')
    second = read(tmp_path, 'state')
    assert first['turnAt'] == 1796800000.125
    assert second['turnAt'] == 1796800000.875
    assert first['turnId'] != second['turnId']
    assert read(tmp_path, 'answer')['turnId'] == second['turnId']


@pytest.mark.parametrize('text', ['я' * 8193, 'a' * 16380 + '🙂' * 2],
                         ids=['cyrillic', 'emoji'])
def test_answer_is_limited_on_utf8_boundary(tmp_path, text):
    run(tmp_path, text=text)
    answer = read(tmp_path, 'answer')['text']
    assert len(answer.encode('utf-8')) <= 16384
    assert answer.endswith('…')
    assert text.startswith(answer[:-1])
    assert '\ufffd' not in answer


def test_foreign_data_is_preserved_without_publishing_a_review(tmp_path):
    foreign = '{"source":"other","text":"foreign","at":9999999999}'
    file = tmp_path / (SID + '.answer.json')
    file.write_text(foreign)
    run(tmp_path, text='Новый итог')
    assert file.read_text() == foreign
    assert not (tmp_path / (SID + '.state.json')).exists()


@pytest.mark.parametrize('text', [ANSWER, 'Новый итог'])
def test_failed_data_publication_never_leaves_old_state(tmp_path, monkeypatch, text):
    run(tmp_path)
    hook = load_hook(monkeypatch)
    # Реальный атомарный writer тоже молча возвращается при ошибке записи.
    monkeypatch.setattr(hook, 'write_atomic', lambda path, data: None)
    invoke(hook, monkeypatch, tmp_path, text)
    assert not (tmp_path / (SID + '.state.json')).exists()
    assert not (tmp_path / (SID + '.asked.json')).exists()


def test_orphaned_owned_files_are_removed_after_interruption(tmp_path):
    for kind in ('answer', 'asked'):
        (tmp_path / (SID + '.' + kind + '.json')).write_text(json.dumps(
            dict(source='codex-choices', turnId='orphan', text='Старый итог')))
    run(tmp_path, event='UserPromptSubmit')
    assert not list(tmp_path.iterdir())


def test_foreign_asked_is_preserved_even_if_its_id_matches_old_choices(tmp_path):
    run(tmp_path)
    old_id = read(tmp_path, 'state')['choices']['id']
    file = tmp_path / (SID + '.asked.json')
    foreign = json.dumps(dict(source='other', id=old_id, questions=[]))
    file.write_text(foreign)
    run(tmp_path)
    assert file.read_text() == foreign
    assert not (tmp_path / (SID + '.state.json')).exists()


def test_old_state_is_invalidated_before_cleanup_can_fail(tmp_path, monkeypatch):
    run(tmp_path)
    hook = load_hook(monkeypatch)
    unlink = Path.unlink

    def fail_asked(path, *args, **kwargs):
        if path.name.endswith('.asked.json'):
            raise OSError('interrupted cleanup')
        return unlink(path, *args, **kwargs)

    monkeypatch.setattr(Path, 'unlink', fail_asked)
    with pytest.raises(OSError, match='interrupted cleanup'):
        invoke(hook, monkeypatch, tmp_path, '', 'UserPromptSubmit')
    assert not (tmp_path / (SID + '.state.json')).exists()


def test_interruption_after_answer_does_not_pair_it_with_old_question(tmp_path, monkeypatch):
    run(tmp_path)
    hook = load_hook(monkeypatch)
    write = hook.write_atomic

    def fail_state(path, data):
        if path.name.endswith('.state.json'):
            raise OSError('interrupted publication')
        assert not (tmp_path / (SID + '.state.json')).exists()
        write(path, data)

    monkeypatch.setattr(hook, 'write_atomic', fail_state)
    with pytest.raises(OSError, match='interrupted publication'):
        invoke(hook, monkeypatch, tmp_path, 'Новый итог')
    assert read(tmp_path, 'answer')['text'] == 'Новый итог'
    assert not (tmp_path / (SID + '.state.json')).exists()
    assert not (tmp_path / (SID + '.asked.json')).exists()

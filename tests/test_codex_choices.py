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


def run(root, event='Stop', text=ANSWER, sid=SID, agent='codex', turn_id=None, path=None,
        *, mail=False, prompt=None):
    env = dict(os.environ, CLAUDE_WT_AGENT=agent, CLAUDE_WT_STATE_DIR=str(root))
    if path is not None:
        env['PATH'] = str(path)
    payload = dict(session_id=sid, hook_event_name=event, last_assistant_message=text, turn_id=turn_id)
    if prompt is not None:
        payload['prompt'] = prompt
    args = [sys.executable, '-I', '-B', str(HOOK)]
    if mail:
        args.append('--mail')
    result = subprocess.run(args, env=env,
                            input=json.dumps(payload), text=True, capture_output=True)
    assert result.returncode == 0 and not result.stderr, result
    if not mail:
        assert not result.stdout, result
    return json.loads(result.stdout) if result.stdout else {}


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


WAKE = '[claude-wt wake 11111111-2222-4333-8444-555555555555]'
MARKER = '[claude-wt bell-mail 22222222-2222-4333-8444-555555555555]'


@pytest.fixture
def mail_hook(tmp_path, monkeypatch):
    root = tmp_path / 'state'
    root.mkdir()
    calls = tmp_path / 'calls'
    node = tmp_path / 'node'
    node.write_text(f'''#!{sys.executable}
import json, os, sys
event = json.load(sys.stdin)
with open(os.environ['LOG'], 'a') as log:
    print(json.dumps([sys.argv[1:], event]), file=log)
if sys.argv[1].endswith('claude-wt.mjs'):
    print(os.environ['RESULT'])
    sys.exit(int(os.environ.get('MAIL_EXIT', '0')))
''')
    node.chmod(0o700)
    monkeypatch.setenv('LOG', str(calls))
    monkeypatch.setenv('CCFZF_BUS_DIR', str(tmp_path / 'bus'))
    monkeypatch.setenv('PATH', str(tmp_path))

    def send(event, reply=None, text=ANSWER, turn='turn', prompt=None):
        monkeypatch.setenv('RESULT', json.dumps(reply) if not isinstance(reply, str) else reply)
        return run(root, event, text, turn_id=turn, mail=True, prompt=prompt)

    def events():
        return [json.loads(line) for line in calls.read_text().splitlines()] if calls.exists() else []

    return root, send, events


def snapshot(root):
    return {p.name: (p.stat().st_ino, p.stat().st_mtime_ns, p.read_bytes()) for p in root.iterdir()}


@pytest.mark.parametrize('text', [ANSWER, 'Промежуточный итог'])
def test_mail_stop_only_publishes_final(mail_hook, text):
    root, send, events = mail_hook
    answer = root / (SID + '.answer.json')
    first = send('Stop', {'decision': 'block', 'reason': 'полное письмо'}, text)
    assert first['decision'] == 'block'
    assert not answer.exists()
    assert not snapshot(root)
    assert send('Stop', {}, 'FINAL') == {}
    assert 'FINAL' in answer.read_text()
    assert read(root, 'state')['turnId'] == read(root, 'answer')['turnId']
    assert [args[1:] for args, _ in events()] == [['msg', 'hook', 'codex']] * 2


@pytest.mark.parametrize('text', [ANSWER, 'FINAL'])
def test_mail_late_token_preserves_files_and_skips_bell(mail_hook, text):
    root, send, events = mail_hook
    run(root, text=text)
    before = snapshot(root)
    block = {'decision': 'block', 'reason': 'Stale wake token'}
    assert send('UserPromptSubmit', block, turn='late', prompt=WAKE + '\n' + MARKER) == block
    assert snapshot(root) == before
    for text in (None, '', '  '):
        assert send('Stop', {}, text, turn='late') == {}
        assert snapshot(root) == before
    assert all(args[1:] == ['msg', 'hook', 'codex'] for args, _ in events())


def test_mail_tool_and_continuation_never_touch_buttons(mail_hook):
    root, send, events = mail_hook
    run(root)
    before = snapshot(root)
    full = '[claude-wt mail id] from worker\n\nПривет\r\nмир'
    output = dict(systemMessage='worker → Привет', hookSpecificOutput=dict(
        hookEventName='PostToolUse', additionalContext=full))
    result = send('PostToolUse', output)
    assert result['hookSpecificOutput']['additionalContext'] == full
    assert result == output
    assert send('PostToolUse', {}) == {}
    assert send('Stop', dict(decision='block', reason=full))['reason'] == full
    assert snapshot(root) == before
    assert len(events()) == 3


@pytest.mark.parametrize('prompt', [WAKE, WAKE + '\n' + MARKER, 'MANUAL', WAKE + ' extra'])
def test_mail_context_and_bell_dispatch(mail_hook, prompt):
    root, send, events = mail_hook
    run(root)
    output = dict(hookSpecificOutput=dict(hookEventName='UserPromptSubmit', additionalContext='письмо'))
    assert send('UserPromptSubmit', output, prompt=prompt) == output
    assert not snapshot(root)
    assert events()[0][1]['prompt'] == prompt
    bells = [e['operation'] for args, e in events() if args[0].endswith('codex-bell-mail.mjs')]
    assert bells == ([] if prompt in (WAKE, WAKE + '\n' + MARKER) else ['human'])


def test_mail_keeps_complete_output_on_late_cli_failure(mail_hook, monkeypatch):
    root, send, _ = mail_hook
    monkeypatch.setenv('MAIL_EXIT', '1')
    block = dict(decision='block', reason='уже выданное письмо')
    assert send('Stop', block) == block
    assert not snapshot(root)


def test_mail_failure_blocks_only_wake_and_preserves_foreign_state(mail_hook):
    root, send, events = mail_hook
    run(root, text='FINAL')
    before = snapshot(root)
    for reply in ('broken', {'hookSpecificOutput': None}):
        assert send('UserPromptSubmit', reply, prompt=WAKE)['decision'] == 'block'
    assert snapshot(root) == before
    assert send('Stop', 'broken', 'обычный ответ') == {}
    assert read(root, 'answer')['text'] == 'обычный ответ'
    state = root / (SID + '.state.json')
    state.write_text('{"source":"foreign"}')
    before = snapshot(root)
    send('Stop', {}, 'ещё')
    assert snapshot(root) == before
    assert len(events()) == 4


def test_mail_real_cli_claims_once_and_finishes_idle(tmp_path, monkeypatch):
    hook = load_hook(monkeypatch)
    bus = tmp_path / 'bus'
    proc = tmp_path / 'proc'
    root = tmp_path / 'state'
    for key, value in dict(HOME=tmp_path, CCFZF_BUS_DIR=bus, CCFZF_PROC_DIR=proc,
                           CLAUDE_WT_STATE_DIR=root, CLAUDE_WT_AGENT='codex').items():
        monkeypatch.setenv(key, str(value))
    monkeypatch.delenv('CLAUDE_WT_CODEX_RETRY', raising=False)
    monkeypatch.delenv('CLAUDE_WT_CLARIFY', raising=False)
    # Родитель node в этой проверке — сам pytest, процесс окна подставляем
    # через штатный CCFZF_PROC_DIR, не запуская TUI.
    pid = os.getpid()
    window = proc / str(pid)
    boot = proc / 'sys/kernel/random/boot_id'
    box = bus / 'mail' / SID
    for path in (window, boot.parent, box, bus / 'members'):
        path.mkdir(parents=True)
    boot.write_text('boot-1\n')
    (window / 'stat').write_text(f'{pid} (codex) S 1 ' + '0 ' * 17 + '123\n')
    (window / 'cmdline').write_bytes(b'codex\0--no-daemon\0')
    (bus / 'members' / (SID + '.json')).write_text(json.dumps(dict(
        id=SID, tool='codex', registeredAt=100, pid=pid, pidStarted=123, boot='boot-1')))
    event = dict(session_id=SID, turn_id='manual')
    assert hook.mail_result(dict(event, hook_event_name='UserPromptSubmit', prompt='MANUAL')) == {}
    letter = dict(id='letter-001', to=SID, ts=1, body='Привет\nмир')
    letter['from'] = dict(id='worker-001', name='worker', tool='codex')
    file = box / '1-letter-001.json'
    file.write_text(json.dumps(letter))
    # Опоздавший сигнал и его Stop не забирают письмо у ручного хода.
    late = dict(session_id=SID, turn_id='late')
    assert hook.mail_result(dict(late, hook_event_name='UserPromptSubmit', prompt=WAKE))['decision'] == 'block'
    assert hook.mail_result(dict(late, hook_event_name='Stop')) == {}
    assert file.exists()
    result = hook.mail_result(dict(event, hook_event_name='PostToolUse'))
    assert result['systemMessage'] == 'worker → Привет'
    assert letter['body'] in result['hookSpecificOutput']['additionalContext']
    assert not file.exists()
    assert hook.mail_result(dict(event, hook_event_name='Stop')) == {}
    state = json.loads((bus / 'mail-hooks' / (SID + '.json')).read_text())
    assert state == dict(generation=100, turn='manual', idle=True)
    assert hook.mail_result(dict(session_id=SID, turn_id='late', hook_event_name='UserPromptSubmit',
                                 prompt=WAKE))['decision'] == 'block'
    assert json.loads((bus / 'mail-hooks' / (SID + '.json')).read_text()) == state

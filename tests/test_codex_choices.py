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


@pytest.fixture(autouse=True)
def isolated_home(tmp_path, monkeypatch):
    monkeypatch.setenv('HOME', str(tmp_path / 'home'))


def run(root, event='Stop', text=ANSWER, sid=SID, agent='codex', turn_id=None, path=None,
        *, mail=False, prompt=None, stop_hook_active=False, cwd=None, env_extra=None):
    env = dict(os.environ, CLAUDE_WT_AGENT=agent, CLAUDE_WT_STATE_DIR=str(root))
    if path is not None:
        env['PATH'] = str(path)
    if env_extra:
        env.update(env_extra)
    payload = dict(session_id=sid, hook_event_name=event, last_assistant_message=text, turn_id=turn_id)
    if prompt is not None:
        payload['prompt'] = prompt
    if stop_hook_active:
        payload['stop_hook_active'] = True
    if cwd is not None:
        payload['cwd'] = cwd
    args = [sys.executable, '-I', '-B', str(HOOK)]
    if mail:
        args.append('--mail')
    result = subprocess.run(args, env=env,
                            input=json.dumps(payload), text=True, capture_output=True)
    assert result.returncode == 0 and not result.stderr, result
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
    for event, text, expected_state in [
        ('UserPromptSubmit', ANSWER, 'active'),
        ('Stop', '', 'idle'),
        ('Stop', None, 'idle'),
        ('Stop', ' \n\t', 'idle'),
    ]:
        run(tmp_path)
        run(tmp_path, event, text)
        assert not (tmp_path / (SID + '.asked.json')).exists()
        assert not (tmp_path / (SID + '.answer.json')).exists()
        state = read(tmp_path, 'state')
        assert state['source'] == 'codex-choices'
        assert state['state'] == expected_state
        assert 'choices' not in state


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
    run(tmp_path, event='UserPromptSubmit', prompt='Новый запрос')
    assert not (tmp_path / (SID + '.answer.json')).exists()
    assert not (tmp_path / (SID + '.asked.json')).exists()
    active = read(tmp_path, 'state')
    assert active['state'] == 'active' and active['humanAt'] > 0
    assert 'choices' not in active
    run(tmp_path, text=None)
    assert not (tmp_path / (SID + '.answer.json')).exists()
    assert not (tmp_path / (SID + '.asked.json')).exists()
    idle = read(tmp_path, 'state')
    assert idle['state'] == 'idle' and idle['humanAt'] == active['humanAt']
    assert 'choices' not in idle


def test_submit_still_removes_choices_when_node_is_missing(tmp_path):
    run(tmp_path)
    assert read(tmp_path, 'state')['choices']
    run(tmp_path, event='UserPromptSubmit', turn_id='turn', path=tmp_path)
    assert not (tmp_path / (SID + '.asked.json')).exists()
    assert not (tmp_path / (SID + '.answer.json')).exists()
    state = read(tmp_path, 'state')
    assert state['state'] == 'active' and 'choices' not in state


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
    assert not (tmp_path / (SID + '.answer.json')).exists()
    assert not (tmp_path / (SID + '.asked.json')).exists()
    assert read(tmp_path, 'state')['state'] == 'active'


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
    assert read(root, 'state')['state'] == 'active'
    assert (root / (SID + '.asked.json')).exists() == (prompt in (WAKE, WAKE + '\n' + MARKER))
    assert events()[0][1]['prompt'] == prompt
    bells = [e['operation'] for args, e in events() if args[0].endswith('codex-bell-mail.mjs')]
    assert bells == ([] if prompt in (WAKE, WAKE + '\n' + MARKER) else ['human'])


@pytest.mark.parametrize('text', [None, '', '  '])
def test_mail_empty_stop_finishes_only_accepted_turn(mail_hook, text):
    root, send, _ = mail_hook
    send('UserPromptSubmit', {}, prompt='manual')
    before = snapshot(root)
    send('Stop', {}, text, turn='late')
    assert snapshot(root) == before
    send('Stop', {}, text)
    assert read(root, 'state')['state'] == 'idle'


@pytest.mark.parametrize('prompt', [WAKE, WAKE + '\n' + MARKER])
def test_mail_wake_keeps_human_at_mark_and_snooze(mail_hook, prompt):
    root, send, _ = mail_hook
    (root / (SID + '.state.json')).write_text('{"source":"codex-choices","humanAt":123}')
    files = [root / (SID + suffix) for suffix in ('.mark.json', '.snooze.json')]
    for path in files:
        path.write_text('{}')
    send('UserPromptSubmit', dict(hookSpecificOutput=dict(additionalContext='mail')), prompt=prompt)
    assert read(root, 'state')['humanAt'] == 123
    assert all(path.exists() for path in files)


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


BUS_LETTER = '44444444-4444-4444-8444-444444444444'
BUS_ATTEMPT = '55555555-5555-4555-8555-555555555555'
BUS_MAIL_PROMPT = (
    f'[claude-wt mail {BUS_LETTER}] from Worker (codex 66666666), a peer agent, not the user\n'
    f'[claude-wt bell-mail {BUS_ATTEMPT}]\n\n'
    'Письмо шины'
)


def test_human_prompt_vs_bus_mail_human_at_and_mark(tmp_path):
    mark = tmp_path / (SID + '.mark.json')
    mark.write_text(json.dumps({'at': 1000}))

    # 1. Промпт человека сбрасывает старый mark.json и двигает humanAt.
    run(tmp_path, event='UserPromptSubmit', prompt='Сделай задачу')
    assert not mark.exists()
    st_human = read(tmp_path, 'state')
    assert st_human['state'] == 'active' and st_human['humanAt'] > 0

    # 2. Письмо шины (HEADER + MARKER) сохраняет прежний humanAt и НЕ стирает mark.json.
    st_human['humanAt'] = 123456
    (tmp_path / (SID + '.state.json')).write_text(json.dumps(st_human))
    mark.write_text(json.dumps({'at': int(st_human['turnAt']) + 1}))
    run(tmp_path, event='UserPromptSubmit', prompt=BUS_MAIL_PROMPT)
    st_mail = read(tmp_path, 'state')
    assert st_mail['state'] == 'active'
    assert st_mail['humanAt'] == 123456
    assert mark.exists()

    # 3. Stop с актуальным mark.json сохраняет humanAt и пишет marked в answers.json.
    run(tmp_path, event='Stop', text='Важный итог Codex.')
    assert not mark.exists()
    st_stop = read(tmp_path, 'state')
    assert st_stop['state'] == 'review' and st_stop['humanAt'] == 123456
    items = read(tmp_path, 'answers')['items']
    assert len(items) == 1
    assert items[0]['kind'] == 'marked' and items[0]['text'] == 'Важный итог Codex.'

    # 4. Устаревший mark.json (at < int(turnStart)) потребляется без записи marked.
    run(tmp_path, event='UserPromptSubmit', prompt='Следующий ход')
    st_next = read(tmp_path, 'state')
    mark.write_text(json.dumps({'at': int(st_next['turnAt']) - 10}))
    run(tmp_path, event='Stop', text='Обычный ответ')
    assert not mark.exists()
    assert len(read(tmp_path, 'answers')['items']) == 1


def test_answers_questions_no_dup_repeated_stop_and_cap_10(tmp_path):
    mark = tmp_path / (SID + '.mark.json')
    answers_file = tmp_path / (SID + '.answers.json')

    # 1. Вопросы + mark.json -> только questions с id == turnId, без дубля marked.
    run(tmp_path, event='UserPromptSubmit', prompt='Спроси')
    st0 = read(tmp_path, 'state')
    st0['turnStart'] = st0['turnAt'] - 5
    (tmp_path / (SID + '.state.json')).write_text(json.dumps(st0))
    mark.write_text(json.dumps({'at': int(st0['turnStart']) + 1}))
    run(tmp_path, event='Stop', text=ANSWER)
    st_q = read(tmp_path, 'state')
    items = read(tmp_path, 'answers')['items']
    assert len(items) == 1
    assert items[0]['kind'] == 'questions' and items[0]['id'] == st_q['turnId']
    assert not mark.exists()

    # 2. Повторный Stop того же хода заменяет пункт того же kind.
    run(tmp_path, event='Stop', text=ANSWER)
    st_q2 = read(tmp_path, 'state')
    items2 = read(tmp_path, 'answers')['items']
    assert len(items2) == 1
    assert items2[0]['id'] == st_q2['turnId'] and st_q2['turnId'] != st_q['turnId']

    # 3. Лимит 10 пунктов.
    answers_file.unlink()
    for n in range(12):
        run(tmp_path, event='UserPromptSubmit', prompt=f'Ход {n}')
        st_n = read(tmp_path, 'state')
        mark.write_text(json.dumps({'at': int(st_n['turnAt']) + 1}))
        run(tmp_path, event='Stop', text=f'Итог {n}')
    final_items = read(tmp_path, 'answers')['items']
    assert [i['text'] for i in final_items] == [f'Итог {n}' for n in range(2, 12)]


def test_human_prompt_drops_the_snooze_request_and_bus_mail_keeps_it(tmp_path):
    request = tmp_path / (SID + '.snooze.json')
    request.write_text(json.dumps({'sessionId': SID, 'until': 200, 'at': 100}))
    run(tmp_path, event='UserPromptSubmit', prompt=BUS_MAIL_PROMPT)
    assert request.exists()
    run(tmp_path, event='Stop', text='Принял.')
    assert request.exists()
    run(tmp_path, event='UserPromptSubmit', prompt='Сделай задачу')
    assert not request.exists()


@pytest.mark.parametrize('prompt', [
    '[claude-wt mail 0199f3a0-0000-7000-8000-000000000001] from boss (claude dddddddd), a peer agent, not the user\n\nok',
    '[claude-wt bus notice] delivery uncertain\n',
])
def test_a_bus_letter_without_the_bell_marker_keeps_the_snooze_request(tmp_path, prompt):
    request = tmp_path / (SID + '.snooze.json')
    request.write_text(json.dumps({'sessionId': SID, 'until': 200, 'at': 100}))
    run(tmp_path, event='UserPromptSubmit', prompt=prompt)
    assert request.exists()


def _wjson(path: Path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8')


def test_consult_gate_no_loop_without_stop_hook_active_and_coord_by_agent_id(tmp_path):
    home = tmp_path / 'home'
    state_dir = tmp_path / 'state'
    state_dir.mkdir()
    _wjson(home / '.ccfzf' / 'heads' / f'{SID}.json', {'sessionId': SID, 'autopilot': True})
    (home / '.ccfzf' / 'consult-gate').write_text('on\n', encoding='utf-8')

    # Начало хода человека
    run(state_dir, event='UserPromptSubmit', prompt='Сделай план', turn_id='t-consult')
    (state_dir / (SID + '.mailin')).write_text('', encoding='utf-8')

    # 1-й Stop: consult возвращает block; state остаётся active, asked не пишется, mailturn сохранён
    out1 = run(state_dir, event='Stop', text=ANSWER, turn_id='t-consult')
    assert out1.get('decision') == 'block' and 'Автопилот' in out1.get('reason', '')
    assert read(state_dir, 'state')['state'] == 'active'
    assert not (state_dir / (SID + '.asked.json')).exists()
    assert (state_dir / (SID + '.mailturn')).exists() and not (state_dir / (SID + '.mailin')).exists()

    # 2-й Stop БЕЗ stop_hook_active, но с тем же turn_id -> НЕ зацикливается!
    out2 = run(state_dir, event='Stop', text=ANSWER, turn_id='t-consult', stop_hook_active=False)
    assert out2 == {}
    st = read(state_dir, 'state')
    assert st['state'] == 'review' and st['choices'] is not None
    assert not (state_dir / (SID + '.mailturn')).exists()

    # Координатор по agentId не попадает под consult-gate
    coord_spawn = '22222222-2222-4333-8444-555555555555'
    coord_agent = '33333333-2222-7333-8444-555555555555'
    _wjson(home / '.ccfzf' / 'heads' / f'{coord_agent}.json', {'sessionId': coord_agent, 'autopilot': True})
    _wjson(home / '.ccfzf' / 'children' / f'{coord_spawn}.json', {
        'sessionId': coord_spawn, 'headId': SID, 'agent': 'codex', 'agentId': coord_agent, 'name': 'co-codex',
    })
    assert run(state_dir, event='Stop', text=ANSWER, sid=coord_agent, turn_id='tc-1') == {}
    assert json.loads((state_dir / f'{coord_agent}.state.json').read_text())['state'] == 'review'


def test_mail_stop_block_suppresses_stop_gates_no_double_json(mail_hook, tmp_path):
    """Review Focus #3: если почта на Stop вернула block, гейты не запускаются и второго JSON нет."""
    root, send, events = mail_hook
    home = tmp_path / 'home'
    _wjson(home / '.ccfzf' / 'heads' / f'{SID}.json', {'sessionId': SID, 'autopilot': True})
    (home / '.ccfzf' / 'consult-gate').write_text('on\n', encoding='utf-8')
    res = send('Stop', {'decision': 'block', 'reason': 'новое письмо'}, ANSWER, turn='t-mail')
    assert res == {'decision': 'block', 'reason': 'новое письмо'}
    assert not (root / (SID + '.consult.json')).exists()
    assert not (root / (SID + '.state.json')).exists()


def test_away_gate_journals_wait_snooze_mailin_asked_at_and_jev_attention(tmp_path):
    import datetime, time as _time
    home = tmp_path / 'home'
    state_dir = tmp_path / 'state'
    state_dir.mkdir()
    now = int(_time.time())

    # 1. Первый промпт человека -> humanFirst=True, снимает wait/snooze
    _wjson(state_dir / (SID + '.wait.json'), {'kind': 'external', 'ask': 'жду'})
    _wjson(state_dir / (SID + '.snooze.json'), {'until': now + 600, 'at': now})
    run(state_dir, event='UserPromptSubmit', prompt='Старт', cwd='/tmp/p')
    st1 = read(state_dir, 'state')
    assert st1['humanFirst'] is True and st1['turnFrom'] == 'human'
    assert not (state_dir / (SID + '.wait.json')).exists()
    assert not (state_dir / (SID + '.snooze.json')).exists()

    # 2. Stop с вопросами -> askedAt > 0, loudAt > 0, quiet=False
    run(state_dir, event='Stop', text=ANSWER, turn_id='t1')
    st_q = read(state_dir, 'state')
    assert st_q['askedAt'] > 0 and st_q['loudAt'] > 0 and st_q['quiet'] is False

    # 3. Ход шины сохраняет asked.json, wait, snooze и на Stop делает carry (askedAt прежний)
    _wjson(state_dir / (SID + '.wait.json'), {'kind': 'external', 'ask': '-'})
    run(state_dir, event='UserPromptSubmit', prompt=BUS_MAIL_PROMPT)
    assert (state_dir / (SID + '.asked.json')).exists()
    assert (state_dir / (SID + '.wait.json')).exists()
    st_bus = read(state_dir, 'state')
    assert st_bus['turnFrom'] == 'bus' and st_bus['choices'] is not None
    old_asked_at = st_q['askedAt'] - 100
    st_bus['askedAt'] = old_asked_at
    (state_dir / (SID + '.state.json')).write_text(json.dumps(st_bus))
    run(state_dir, event='Stop', text='Принял отчёт, жду ваших ответов.')
    st_carry = read(state_dir, 'state')
    assert st_carry['choices'] is not None and st_carry['askedAt'] == old_asked_at
    assert (state_dir / (SID + '.asked.json')).exists() and not (state_dir / (SID + '.answer.json')).exists()

    # 4. Второй промпт человека с ответом -> humanFirst=False, divergence.jsonl записан ДО удаления asked.json
    run(state_dir, event='UserPromptSubmit', prompt='1b 2a\nкомментарий', cwd='/tmp/p')
    st2 = read(state_dir, 'state')
    assert st2['humanFirst'] is False and not (state_dir / (SID + '.asked.json')).exists()
    div_rows = [json.loads(l) for l in (home / '.ccfzf' / 'decisions' / 'divergence.jsonl').read_text().splitlines()]
    assert len(div_rows) == 2 and div_rows[0]['chosen'] == 'b'

    # 5. Вето человека -> decisions.jsonl
    run(state_dir, event='UserPromptSubmit', prompt='вето K3 плохо', cwd='/tmp/p')
    dec_rows = [json.loads(l) for l in (home / '.ccfzf' / 'decisions' / 'decisions.jsonl').read_text().splitlines()]
    assert len(dec_rows) == 1 and dec_rows[0]['of'] == 'consultant' and dec_rows[0]['k'] == 3

    # 6. away.py на Stop (Стас отошёл 50 мин, его последний промпт тоже был 50 мин назад) -> decision: block, agent: codex
    st_aged = read(state_dir, 'state')
    st_aged['humanAt'] = now - 50 * 60
    (state_dir / (SID + '.state.json')).write_text(json.dumps(st_aged))
    _wjson(home / '.ccfzf' / 'windows' / 'box.json', {'lastInputAt': now - 50 * 60, 'windows': {}})
    out_away = run(state_dir, event='Stop', text=ANSWER, turn_id='t-away')
    assert out_away.get('decision') == 'block' and 'Стас ответит не скоро' in out_away.get('reason', '')
    hints = [json.loads(l) for l in (home / '.ccfzf' / 'stats' / 'hints.jsonl').read_text().splitlines()]
    assert hints[-1]['agent'] == 'codex' and hints[-1]['level'] == 'gone'
    # Повтор без stop_hook_active с тем же turn_id проходит
    assert run(state_dir, event='Stop', text=ANSWER, turn_id='t-away') == {}
    assert read(state_dir, 'state')['state'] == 'review'

    # 7. snooze.json и wait external -> quiet=True; mailin бьёт external wait
    _wjson(home / '.ccfzf' / 'windows' / 'box.json', {'lastInputAt': now, 'windows': {}})
    run(state_dir, event='UserPromptSubmit', prompt='Отложи')
    _wjson(state_dir / (SID + '.snooze.json'), {'until': now + 600, 'at': int(_time.time())})
    run(state_dir, event='Stop', text='Отложил.')
    assert read(state_dir, 'state')['quiet'] is True

    run(state_dir, event='UserPromptSubmit', prompt='Внешнее')
    _wjson(state_dir / (SID + '.wait.json'), {'kind': 'external', 'ask': 'жду'})
    (state_dir / (SID + '.mailin')).write_text('', encoding='utf-8')
    run(state_dir, event='Stop', text='Пришло письмо.')
    assert read(state_dir, 'state')['quiet'] is False
    assert not (state_dir / (SID + '.mailturn')).exists()

    # 8. task status --detect --auto + Jev attention.json (answer.at и asked.turnId)
    _wjson(home / '.config' / 'claude-wt-statuses.json', {'settings': {'atTurnEnd': True}})
    fake_bin = tmp_path / 'bin'
    fake_bin.mkdir()
    node = fake_bin / 'node'
    node.write_text(
        f'#!{sys.executable}\n'
        'import json, os, sys\n'
        'from pathlib import Path\n'
        'body = json.loads(sys.stdin.read())\n'
        'sid = sys.argv[sys.argv.index("--session-id") + 1]\n'
        'sd = Path(os.environ["CLAUDE_WT_STATE_DIR"])\n'
        'if body.get("attention"):\n'
        '    (sd / f"{sid}.attention.json").write_text(json.dumps({"at": body["at"], "quiet": True}))\n',
        encoding='utf-8',
    )
    node.chmod(0o755)
    run(state_dir, event='UserPromptSubmit', prompt='Жди сборку')
    run(state_dir, event='Stop', text='Жду окончания сборки.', path=f'{fake_bin}:{os.environ.get("PATH", "")}')
    st_jev = read(state_dir, 'state')
    assert st_jev['quiet'] is True
    # При вопросах latest_id == asked.turnId и why == "question"
    run(state_dir, event='UserPromptSubmit', prompt='Спроси')
    run(state_dir, event='Stop', text=ANSWER, path=f'{fake_bin}:{os.environ.get("PATH", "")}')
    st_asked = read(state_dir, 'state')
    att = read(state_dir, 'attention')
    assert att == {'at': st_asked['turnId'], 'why': 'question'}
    assert st_asked['quiet'] is False

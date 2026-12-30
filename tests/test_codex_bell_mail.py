"""Проверка реального Codex hook и HTTP протокола на локальном менеджере."""
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import os
import shlex
import shutil
import subprocess
import sys
from threading import Thread
from time import sleep, time

import pytest

HOOK = Path(__file__).resolve().parents[1] / 'hooks' / 'codex-choices.py'
SID = '11111111-1111-4111-8111-111111111111'
LETTER = '44444444-4444-4444-8444-444444444444'
ATTEMPT = '55555555-5555-4555-8555-555555555555'
TURN = 'turn-from-codex'
SLOW_ACT_TURN = 'turn-with-lost-activation-ack'
PEER = ', a peer agent, not the user'
HEADER = f'[claude-wt mail {LETTER}] from Worker (codex 66666666){PEER}'
MARKER = f'[claude-wt bell-mail {ATTEMPT}]'
MESSAGE = f'{HEADER}\n{MARKER}\n\nПривет 😊\r\nс NUL\0\n'


@pytest.fixture
def receiver(tmp_path):
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            requests.append((self.path, data))
            if data['operation'] == 'activateV2' and data['turnId'] == SLOW_ACT_TURN:
                sleep(1.25)
                return
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps(dict(data, ok=True, applied=True)).encode())

        def log_message(self, *_args):
            pass

    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        windows = tmp_path / 'windows'
        windows.mkdir()
        (windows / 'test.json').write_text(json.dumps(dict(
            host='test', generated=int(time()),
            http=dict(host='127.0.0.1', port=server.server_port),
            windows={SID: dict(pid=42, title='test')},
        )))
        bus = tmp_path / 'bus'
        members = bus / 'members'
        members.mkdir(parents=True)
        (members / (SID + '.json')).write_text(json.dumps(dict(id=SID, tool='codex', pid=42, registeredAt=123)))
        journal = tmp_path / 'codex-sessions.jsonl'
        journal.write_text(json.dumps(dict(id=SID)) + '\n')
        root = tmp_path / 'state'
        root.mkdir()
        env = dict(PATH=os.environ['PATH'], HOME=str(tmp_path), CLAUDE_WT_STATE_DIR=str(root),
                   CLAUDE_WT_AGENT='codex', CCFZF_WINDOWS_DIR=str(windows),
                   CCFZF_BUS_DIR=str(bus), CCFZF_CODEX_SESSIONS_FILE=str(journal))
        yield root, env, requests, server.server_port
        server.shutdown()
        thread.join()


def run(env, prompt, *, turn_id=TURN, **fields):
    event = dict(session_id=SID, turn_id=turn_id, hook_event_name='UserPromptSubmit',
                 prompt=prompt, **fields)
    r = subprocess.run([sys.executable, '-I', '-B', str(HOOK)], env=env,
                       input=json.dumps(event), text=True, capture_output=True)
    assert (r.returncode, r.stdout, r.stderr) == (0, '', '')


def test_activate_exact_prompt_hash(receiver):
    root, env, requests, port = receiver
    # Этот адрес до queue записал отправитель. Тот же формат проверяет
    # Node-интеграция, которая вызывает доставку с настоящей записью registry.
    (root / (SID + '.bell-mail.json')).write_text(json.dumps({
        f'http://127.0.0.1:{port}': int(time() * 1000) + 2100000,
    }))
    before = int(time() * 1000)
    run(env, MESSAGE.replace('\0', '\ufffd'))
    deadline = requests[0][1]['deadlineAt']
    assert isinstance(deadline, int) and before < deadline <= int(time() * 1000) + 750
    assert requests == [('/claude-wt/bell-mail', dict(
        protocol=2, generation=123, deadlineAt=deadline,
        operation='activateV2', sessionId=SID, turnId=TURN, letterId=LETTER,
        attemptId=ATTEMPT, promptHash=sha256(MESSAGE.replace('\0', '\ufffd').encode()).hexdigest(),
    ))]


def test_slow_node_start_leaves_time_for_clear_after_lost_act_ack(tmp_path, receiver):
    root, env, requests, port = receiver
    (root / (SID + '.bell-mail.json')).write_text(json.dumps({
        f'http://127.0.0.1:{port}': int(time() * 1000) + 2100000,
    }))
    node = shutil.which('node', path=env['PATH'])
    wrapper = tmp_path / 'node'
    wrapper.write_text(f'#!/bin/sh\nsleep 0.35\nexec {shlex.quote(node)} "$@"\n')
    wrapper.chmod(0o700)
    run(dict(env, PATH=f'{tmp_path}:{env["PATH"]}'), MESSAGE.replace('\0', '\ufffd'),
        turn_id=SLOW_ACT_TURN)
    # При медленном старте helper может сразу перейти к human, если
    # на ACT уже нет времени. В обоих случаях clear должен дойти.
    assert [body['operation'] for _, body in requests] in (['human'], ['activateV2', 'human'])
    assert requests[-1][1]['turnId'] == SLOW_ACT_TURN


def test_escaped_marker_and_header_in_body_are_not_markers():
    import importlib.util
    spec = importlib.util.spec_from_file_location('codex_bell_mail', HOOK.with_name('codex-bell-mail.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert module.match_bell_mail(f'{MESSAGE}\n> {MARKER}\n> {HEADER}\n') == (LETTER, ATTEMPT)


def test_head_letter_header_is_recognized(receiver):
    root, env, requests, port = receiver
    (root / (SID + '.bell-mail.json')).write_text(json.dumps({
        f'http://127.0.0.1:{port}': int(time() * 1000) + 2100000,
    }))
    run(env, MESSAGE.replace('\0', '\ufffd').replace(PEER, ', your head'))
    assert requests[0][1]['operation'] == 'activateV2'


@pytest.mark.parametrize('prompt', [
    f'{HEADER}\n\nобычное письмо'.replace(PEER, ', your head'),
    MESSAGE.replace(PEER, ', the user'),
    f'{HEADER}\n\nобычное письмо',
    f'неполный header\n{MARKER}\n',
    f'{HEADER}\n\n{MARKER}',
    MESSAGE + MARKER + '\n',
    f'{HEADER}\r\n{MARKER}\r\n',
    None,
])
def test_unrecognized_prompt_clears_even_with_foreign_choices_state(receiver, prompt):
    root, env, requests, _ = receiver
    state = root / (SID + '.state.json')
    state.write_text('{"source":"another-writer"}')
    run(env, prompt)
    assert requests == [('/claude-wt/bell-mail', dict(operation='human', sessionId=SID, turnId=TURN))]
    assert state.read_text() == '{"source":"another-writer"}'


@pytest.mark.parametrize('kind', ['state', 'asked', 'answer'])
def test_broken_choices_json_cannot_prevent_clear(receiver, kind):
    root, env, requests, _ = receiver
    (root / (SID + f'.{kind}.json')).write_text('{')
    run(env, 'human')
    assert requests == [('/claude-wt/bell-mail', dict(operation='human', sessionId=SID, turnId=TURN))]


@pytest.mark.parametrize('registry', ['missing', 'corrupt'])
def test_bad_registry_does_not_authorize_activate(receiver, registry):
    root, env, requests, _ = receiver
    if registry == 'corrupt':
        (root / (SID + '.bell-mail.json')).write_text('{')
    run(env, MESSAGE.replace('\0', '\ufffd'))
    # Помеченный ввод без ACT снимает только своё поколение регистрации.
    assert requests == [('/claude-wt/bell-mail', dict(operation='human', sessionId=SID, turnId=TURN, generation=123))]

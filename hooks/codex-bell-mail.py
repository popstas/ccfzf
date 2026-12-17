"""Подтверждение попытки доставки и сброс звука из UserPromptSubmit."""
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
from time import monotonic_ns

UUID = r'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
HEADER = re.compile(
    rf'\[claude-wt mail ({UUID})\] from [^\r\n]* \([a-zA-Z0-9_-]+ [a-zA-Z0-9_-]{{6,8}}\), a peer agent, not the user')
MARKER = re.compile(rf'\[claude-wt bell-mail ({UUID})\]')
HELPER = Path(__file__).resolve().parents[1] / 'cli/lib/bus/adapters/codex-bell-mail.mjs'


def sync_bell_mail(event: dict, env: dict) -> None:
    deadline = monotonic_ns() + 1_000_000_000
    turn_id = event.get('turn_id')
    if not isinstance(turn_id, str) or not turn_id.strip() or len(turn_id) > 128:
        return
    request = dict(operation='human', sessionId=event['session_id'], turnId=turn_id)
    prompt = event.get('prompt')
    if isinstance(prompt, str):
        lines = prompt.split('\n', 2)
        if len(lines) == 3:
            letter = HEADER.fullmatch(lines[0])
            attempt = MARKER.fullmatch(lines[1])
            if letter and attempt and not any(
                    MARKER.fullmatch(line.removesuffix('\r')) for line in lines[2].split('\n')):
                try:
                    # В argv уже заменили NUL на U+FFFD. Хешируем точные
                    # байты prompt от Codex, не нормализуя переносы и пробелы.
                    digest = sha256(prompt.encode('utf-8')).hexdigest()
                except UnicodeError:
                    pass
                else:
                    request.update(operation='activate', letterId=letter[1],
                                   attemptId=attempt[1], promptHash=digest)
    left = (deadline - monotonic_ns()) / 1_000_000_000
    if left > 0:
        subprocess.run(['node', str(HELPER), str(deadline)], input=json.dumps(request),
                       text=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       env=env, timeout=left)

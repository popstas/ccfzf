"""`defaultModel` в ответе `--state`: `model` из `~/.claude/settings.json`.

Пикер работает на другой машине и файла не видит; по этому полю он решает,
нужна ли backup-модель вместо альтернативной. HOME во всех тестах временный.
"""
import os
import tempfile

import pytest

import test_state_mode as SM


def _state(tmp, content=None, *extra):
    if content is not None:
        d = os.path.join(tmp, ".claude")
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "settings.json"), "wb") as fh:
            fh.write(content)
    return SM.run_state(tmp, os.path.join(tmp, "dump.json"), *extra)


def test_state_sends_the_model_from_user_settings():
    with tempfile.TemporaryDirectory() as tmp:
        out = _state(tmp, b'{"model": "opus[1m]", "env": {}}')
        assert out["defaultModel"] == "opus[1m]", sorted(out)


@pytest.mark.parametrize("content", [
    None,                        # файла нет
    b"{}",                       # ключа нет
    b'{"model": "opus"',         # кривой JSON
    b"\xff\xfe{}",               # не UTF-8
    b'["opus"]',                 # корень не объект
    b'{"model": null}',
    b'{"model": 5}',
    b'{"model": {"id": "x"}}',
    b'{"model": ""}',
    b'{"model": "  "}',
    b'{"model": "\\ud800"}',     # одиночный суррогат уронил бы отпечаток
])
def test_state_omits_the_field_when_there_is_no_usable_model(content):
    with tempfile.TemporaryDirectory() as tmp:
        out = _state(tmp, content)
        assert "defaultModel" not in out and "sessions" in out, sorted(out)


def test_a_new_model_breaks_if_changed():
    # Иначе --if-changed ответил бы `unchanged`, и пикер не увидел бы смену.
    with tempfile.TemporaryDirectory() as tmp:
        fp = _state(tmp, b'{"model": "opus"}')["fingerprint"]
        assert _state(tmp, None, "--if-changed", fp).get("unchanged") is True
        out = _state(tmp, b'{"model": "sonnet"}', "--if-changed", fp)
        assert out.get("defaultModel") == "sonnet", out

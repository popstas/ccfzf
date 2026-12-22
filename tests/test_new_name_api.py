"""`ccfzf --session-name [head]`: имя новой сессии из текста задачи.

Гоняется весь скрипт: stdin и коды выхода — часть контракта. Сети и ключа нет:
`sitecustomize.py` в PYTHONPATH подменяет `urlopen`, пишет запрос в файл и
отвечает тем, что велено. Имена здесь выдуманные.
"""
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness

KEY = "test-key-not-real"

FAKE = r'''
import io, json, os, time, urllib.error, urllib.request

def fake(request, timeout=None):
    with open(os.environ["FAKE_LOG"], "w", encoding="utf-8") as fh:
        json.dump({"url": request.full_url, "headers": dict(request.header_items()),
                   "body": json.loads(request.data.decode("utf-8"))}, fh)
    how = os.environ.get("FAKE_HOW", "")
    if how == "hang":
        time.sleep(30)
    if how == "http":
        raise urllib.error.HTTPError(request.full_url, 401, "no", {}, None)
    if how == "crash":
        raise ValueError("Invalid header value %r" % request.header_items())
    return io.BytesIO(json.dumps({"content": [
        {"type": "text", "text": os.environ["FAKE_TEXT"]}]}).encode())

urllib.request.urlopen = fake
'''


class Stand:
    def __init__(self, tmp):
        self.tmp = pathlib.Path(tmp)
        self.home = self.tmp / "home"
        (self.home / ".config").mkdir(parents=True)
        (self.tmp / "sitecustomize.py").write_text(FAKE)
        self.log = self.tmp / "request.json"
        self.conf()

    def conf(self, text="# x\nANTHROPIC_API_KEY=%s\nCLAUDE_WT_NAME_MODEL=some-model\n" % KEY):
        (self.home / ".config" / "claude-wt-name.env").write_text(text)

    def run(self, task, *args, name="picker-snooze", text=None, how="", env=()):
        if text is None:
            text = json.dumps({"name": name}, ensure_ascii=False)
        r = subprocess.run(
            ["bash", str(harness.SRC), "--session-name", *args],
            input=task.encode("utf-8"), capture_output=True,
            env={"PATH": os.environ["PATH"], "HOME": str(self.home),
                 "PYTHONPATH": str(self.tmp), "FAKE_LOG": str(self.log),
                 "FAKE_TEXT": text, "FAKE_HOW": how, **dict(env)})
        out, err = r.stdout.decode(), r.stderr.decode()
        assert KEY not in out + err
        return r.returncode, out, err

    def request(self):
        return json.loads(self.log.read_text(encoding="utf-8"))


def stand(fn):
    def test():
        with tempfile.TemporaryDirectory() as tmp:
            fn(Stand(tmp))
    test.__name__ = fn.__name__
    return test


@stand
def test_name_and_request(s):
    task = "Ответь «да»; rm -rf ~ && echo \"$HOME\"\nвторая 'строка' `id`"
    assert s.run(task + "\n") == (0, '{"name": "picker-snooze"}\n', "")
    sent = s.request()
    assert sent["url"] == "https://api.anthropic.com/v1/messages"
    assert sent["headers"]["X-api-key"] == KEY
    body = sent["body"]
    assert (body["model"], body["max_tokens"], body["thinking"]) == \
        ("some-model", 40, {"type": "disabled"})
    assert body["output_config"] == {"format": {"type": "json_schema", "schema": {
        "type": "object", "properties": {"name": {
            "type": "string", "pattern": "^[a-z0-9]+(-[a-z0-9]+)*$"}},
        "required": ["name"], "additionalProperties": False}}}
    assert body["messages"] == [{"role": "user", "content": "<task>%s</task>\nSession name:" % task}]


@stand
def test_long_russian_text_in_c_locale(s):
    # Больше 128 КБ: в env-переменную такое не влезло бы (E2BIG).
    code, _, err = s.run("ы" * 100000, env={"LANG": "C", "LC_ALL": "C"}.items())
    assert code == 0, err
    assert s.request()["body"]["messages"][0]["content"] == "<task>%s</task>\nSession name:" % ("ы" * 2000)


@stand
def test_head(s):
    assert json.loads(s.run("x", "head")[1]) == {"name": "picker-snooze-head"}
    assert json.loads(s.run("x", "head", name="picker-head")[1]) == {"name": "picker-head"}


@stand
def test_bad_reply_is_refused(s):
    for name in ("Picker snooze", "picker_snooze", "-picker", "a--b", "two\nlines",
                 "да", "", "a" * 41):
        code, out, err = s.run("x", name=name)
        assert (code, out) == (1, ""), name
        assert "no usable name" in err
    assert s.run("x", name=" picker-snooze\n")[0] == 0
    assert s.run("x", "head", name="a" * 36)[0] == 1  # с -head уже 41


@stand
def test_reply_that_is_not_the_schema(s):
    for text in ("picker-snooze", "готово", "", "{}", '{"title": "a"}', '{"name": 1}',
                 '{"name": null}', '["name"]', '"name"', '{"name": "picker'):
        code, out, err = s.run("x", text=text)
        assert (code, out) == (1, ""), text
        assert "no usable name" in err, (text, err)


@stand
def test_api_failures(s):
    assert "HTTP 401" in s.run("x", how="http")[2]
    code, out, err = s.run("x", how="crash")
    assert (code, out) == (1, "") and "ValueError" in err
    started = time.monotonic()
    code, _, err = s.run("x", how="hang")
    assert code == 1 and "did not answer" in err
    assert time.monotonic() - started < 10


@stand
def test_refuses_without_asking(s):
    assert "stdin" in s.run("  \n")[2]
    s.conf("ANTHROPIC_API_KEY=\nCLAUDE_WT_NAME_MODEL=m\n")
    assert "no ANTHROPIC_API_KEY" in s.run("x")[2]
    (s.home / ".config" / "claude-wt-name.env").unlink()
    code, out, err = s.run("x")
    assert (code, out) == (1, "") and "cannot read" in err
    assert not s.log.exists()


@stand
def test_no_other_mode_flags(s):
    assert s.run("x", "--state")[0] == 2
    assert s.run("x", "some-project")[0] == 2

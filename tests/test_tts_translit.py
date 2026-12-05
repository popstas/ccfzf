"""tts/translit.py и выбор режима в tts/silero_say.py: латиница → кириллица для ru-модели
Silero, один отрезок по умолчанию, SILERO_MIXED=1 - старый разрез ru/en (без torch)."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "tts"))
import pytest  # noqa: E402

pytest.importorskip("num2words")  # ставит cli/scripts/voice-setup.sh
import segment  # noqa: E402
import silero_say  # noqa: E402
import translit  # noqa: E402

CHECK = "Запускаю deploy на production, проверь pull request в GitHub, ADR 0001"

PHRASES = [
    CHECK,
    "Сделай PR на nb, HTTP 404, версия v5.1, en_44, sessionId, HTTPServer",
    "Weather forecast predicts thunderstorms tonight across mountain villages",
    "Gardener carefully trimmed purple hydrangeas beside crumbling stone fountain",
    "Commits, branches, hooks, PRs, README, don't, it's, Ünicode café naïve Straße",
    "Смотри https://github.com/popstas/ccfzf/pull/83 и `npm test`, файл cli/lib/say.mjs",
    "head, coord, worktree, main, master, merge, push, commit, branch, review, bot, Claude",
    "Telegram, Silero, Whisper, session, CamelCaseWord, XMLHttpRequest, qwerty, rhythm",
]


def test_check_phrase():
    assert translit.to_cyrillic(CHECK) == (
        "Запускаю деплой на продакшн, проверь пулл реквест в гитхаб, эй ди ар ноль ноль ноль один"
    )


@pytest.mark.parametrize("text", PHRASES)
def test_no_latin_left(text):
    out = translit.to_cyrillic(text)
    assert not segment.LAT.search(out), out
    assert not segment.lost_letters("ru", out)


def test_dictionary_and_plurals():
    assert translit.to_cyrillic("deploy, production, pull request, GitHub") == "деплой, продакшн, пулл реквест, гитхаб"
    assert translit.to_cyrillic("Pull  Request") == "пулл реквест"
    assert translit.to_cyrillic("commits, branches, hooks, sessions, deploys") == "коммиты, бранчи, хуки, сессии, деплои"
    assert translit.to_cyrillic("icons, features, nodes") == "иконки, фичи, ноды"
    # у служебных слов множественного нет: its - не «иты»
    assert translit.to_cyrillic("its, it's") == "итс, итс"


def test_reading_rules_rough_with_accent():
    assert translit.word("make") == "мэйк"
    assert translit.word("file") == "файл"
    assert translit.word("update") == "апдэйт"
    assert translit.word("weather") == "уизер"
    assert translit.word("nice") == "найс"
    assert translit.word("table") == "тэбл"
    assert translit.word("station") == "стэйшн"
    assert translit.word("configuration") == "конфигарэйшн"


def test_abbreviations_by_russian_letter_names():
    assert translit.to_cyrillic("PR") == "пи ар"
    assert translit.to_cyrillic("ADR, CLI") == "эй ди ар, си эл ай"
    assert translit.to_cyrillic("HTTP") == "эйч ти ти пи"
    assert translit.to_cyrillic("nb") == "эн би"
    assert translit.spell("wxyz") == "дабл ю экс уай зед"
    # строчные сокращения из списка - тоже по буквам
    assert translit.to_cyrillic("cli, id, api, url, uuid") == "си эл ай, ай ди, эй пи ай, ю ар эл, ю ю ай ди"
    # заглавными служебное слово - сокращение: IT - «ай ти», it - «ит»; OK - по словарю
    assert translit.to_cyrillic("IT, it, OK") == "ай ти, ит, окей"
    # пять заглавных - уже слово, по правилам
    assert translit.to_cyrillic("LINUX") == "линукс"


def test_camel_case_is_split():
    assert translit.to_cyrillic("sessionId") == "сессия ай ди"
    assert translit.to_cyrillic("HTTPServer") == "эйч ти ти пи сервер"


def test_numbers_in_russian_words():
    assert translit.to_cyrillic("2026 год") == "две тысячи двадцать шесть год"
    assert translit.to_cyrillic("версия 2.15") == "версия два точка пятнадцать"
    assert translit.to_cyrillic("v5") == "ви пять"
    assert translit.to_cyrillic("en_44") == "эн сорок четыре"


def test_hash_before_number_is_nomer():
    assert translit.to_cyrillic("PR #84") == "пи ар номер восемьдесят четыре"
    assert translit.to_cyrillic("задача # 7, тег #важно") == "задача номер семь, тег #важно"


def test_leading_zeros_digit_by_digit():
    assert translit.to_cyrillic("ADR 0001") == "эй ди ар ноль ноль ноль один"
    assert translit.to_cyrillic("007") == "ноль ноль семь"


def test_code_paths_and_urls():
    assert translit.to_cyrillic("Смотри https://github.com/x/y/pull/83, там всё") == "Смотри ссылка, там всё"
    assert translit.to_cyrillic("запусти `npm test` сейчас") == "запусти сейчас"
    assert translit.to_cyrillic("в ~/projects/x и /tmp/y лежит") == "в и лежит"
    assert translit.to_cyrillic("файл cli/lib/say.mjs готов") == "файл готов"
    assert translit.to_cyrillic("до:\n```\nnpm test\n```\nи всё") == "до:\n \nи всё"
    # ru/en - не путь
    assert translit.to_cyrillic("ru/en") == "ру/эн"


def test_plan_default_is_one_ru_segment():
    env = {"CLAUDE_WT_VOICE_CONFIG": "/nonexistent"}
    parts = silero_say.plan(CHECK, env)
    assert parts == [("ru", translit.to_cyrillic(CHECK))]
    long = " ".join(f"Предложение номер {i} про deploy." for i in range(100))
    parts = silero_say.plan(long, env)
    assert len(parts) > 1 and {lang for lang, _ in parts} == {"ru"}
    assert not any(segment.LAT.search(c) for _, c in parts)


def test_plan_mixed_is_the_old_split():
    env = {"CLAUDE_WT_VOICE_CONFIG": "/nonexistent", "SILERO_MIXED": "1"}
    assert silero_say.plan(CHECK, env) == segment.plan(CHECK)
    assert silero_say.plan(CHECK, env)[-1] == ("en", "GitHub, ay dee ar zero zero zero one")


def test_diacritics_are_latin_too():
    assert translit.to_cyrillic("Ünicode, naïve") == "юникоуд, нэйв"


def test_lost_letters_catches_latin_in_ru_only():
    assert segment.lost_letters("ru", "проверь GitHub")
    assert segment.lost_letters("ru", "проверь café")
    # не-латиницу to_cyrillic не стирает молча: её ловит проверка перед синтезом
    assert segment.lost_letters("ru", translit.to_cyrillic("угол α"))
    assert not segment.lost_letters("ru", "ёжик и йод")
    assert not segment.lost_letters("ru", "проверь гитхаб")
    assert not segment.lost_letters("en", "GitHub")


def test_read_config(tmp_path):
    f = tmp_path / "v.env"
    f.write_text(
        "# голос\n\nSILERO_RU_SPEAKER=baya  # женский\nexport SILERO_MIXED='1'\nBAD LINE\nX=\"a # b\"\n",
        encoding="utf-8",
    )
    assert silero_say.read_config(str(f)) == {"SILERO_RU_SPEAKER": "baya", "SILERO_MIXED": "1", "X": "a # b"}
    assert silero_say.read_config(str(tmp_path / "none.env")) == {}


def test_conf_order_env_then_file_then_default(tmp_path):
    f = tmp_path / "v.env"
    f.write_text("SILERO_RU_SPEAKER=baya\nSILERO_MIXED=1\n", encoding="utf-8")
    env = {"CLAUDE_WT_VOICE_CONFIG": str(f)}
    assert silero_say.conf("SILERO_RU_SPEAKER", env) == "baya"
    assert silero_say.mixed(env)
    assert silero_say.conf("SILERO_RU_SPEAKER", {**env, "SILERO_RU_SPEAKER": "eugene"}) == "eugene"
    assert silero_say.conf("SILERO_RU_SPEAKER", {**env, "SILERO_RU_SPEAKER": ""}) == "baya"
    none = {"CLAUDE_WT_VOICE_CONFIG": str(tmp_path / "none.env")}
    assert silero_say.conf("SILERO_RU_SPEAKER", none) == "aidar"
    assert not silero_say.mixed(none)


def test_unknown_voice_lists_the_available():
    with pytest.raises(RuntimeError, match=r"unknown voice 'foo' in v5_1_ru.pt; available: aidar, baya"):
        silero_say.check_voice("foo", ["aidar", "baya"], "v5_1_ru.pt")
    many = [f"en_{i}" for i in range(118)] + ["random"]
    with pytest.raises(RuntimeError, match=r"available: en_0 … en_117 \(118 voices\)"):
        silero_say.check_voice("en_999", many, "v3_en.pt")
    silero_say.check_voice("aidar", ["aidar"], "v5_1_ru.pt")

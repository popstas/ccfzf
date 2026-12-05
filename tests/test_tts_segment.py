"""tts/segment.py: разрез текста по письму и нормализация для Silero (без torch)."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "tts"))
import pytest  # noqa: E402

pytest.importorskip("num2words")  # ставит cli/scripts/voice-setup.sh
import segment  # noqa: E402

CHECK = "Запускаю deploy на production, проверь pull request в GitHub, ADR 0001"


def test_split_by_script_glues_back_to_the_original():
    parts = segment.split(CHECK)
    assert "".join(t for _, t in parts) == CHECK
    assert parts == [
        ("ru", "Запускаю "), ("en", "deploy "), ("ru", "на "), ("en", "production, "),
        ("ru", "проверь "), ("en", "pull request "), ("ru", "в "), ("en", "GitHub, ADR 0001"),
    ]


def test_digits_and_marks_stick_to_the_previous_segment_or_the_next_at_start():
    assert segment.split("v2 готов") == [("en", "v2 "), ("ru", "готов")]
    assert segment.split("2026 год, CI") == [("ru", "2026 год, "), ("en", "CI")]
    assert segment.split("pc-virt") == [("en", "pc-virt")]


def test_case_is_kept_and_no_letters_means_default_language():
    assert segment.split("Сделай PR") == [("ru", "Сделай "), ("en", "PR")]
    assert segment.split("123") == [("ru", "123")]
    assert segment.split("") == []


def test_numbers_become_words_in_the_segment_language():
    assert segment.normalize("версии 2.15", "ru") == "версии два точка пятнадцать"
    assert segment.normalize("2026 год", "ru") == "две тысячи двадцать шесть год"
    assert segment.normalize("v 15", "en") == "vee fifteen"


def test_leading_zero_is_read_digit_by_digit():
    assert segment.number_words("0001", "en") == "zero zero zero one"
    assert segment.number_words("007", "ru") == "ноль ноль семь"


def test_abbreviations_and_vowelless_words_are_spelled_with_letter_names():
    assert segment.normalize("PR", "en") == "pee ar"
    assert segment.normalize("ADR, CLI", "en") == "ay dee ar, see el eye"
    assert segment.normalize("nb", "en") == "en bee"
    assert segment.normalize("GitHub deploy", "en") == "GitHub deploy"
    assert segment.normalize("OK", "en") == "oh kay"
    assert segment.normalize("HTTP", "en") == "aitch tee tee pee"


def test_long_capitals_and_contractions_stay_words():
    assert segment.normalize("README, ERROR, POST", "en") == "README, ERROR, POST"
    assert segment.normalize("don't, it's, I'll", "en") == "don't, it's, I'll"


def test_no_space_before_punctuation_after_a_number():
    assert segment.normalize("число 5.", "ru") == "число пять."


def test_plan_of_the_check_phrase():
    assert segment.plan(CHECK)[-1] == ("en", "GitHub, ay dee ar zero zero zero one")


def test_plan_drops_segments_without_letters_and_reads_lone_numbers():
    assert segment.plan("!!!") == []
    assert segment.plan("42") == [("ru", "сорок два")]


def test_long_text_is_chunked_at_sentences_and_nothing_is_lost():
    text = " ".join(f"Предложение номер {i}." for i in range(200))
    norm = segment.normalize(text, "ru")
    parts = segment.chunks(norm, limit=300)
    assert all(len(p) <= 300 for p in parts)
    assert " ".join(parts) == norm
    assert all(p.endswith(".") for p in parts)


def test_chunk_falls_back_to_spaces_and_hard_cut_without_losing_text():
    words = " ".join(["слово"] * 100)
    parts = segment.chunks(words, limit=50)
    assert all(len(p) <= 50 for p in parts) and " ".join(parts) == words
    blob = "а" * 120
    assert "".join(segment.chunks(blob, limit=50)) == blob

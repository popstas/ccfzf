"""Свободное имя новой сессии."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness

CC = harness.load()


def test_free_name_is_taken_as_is():
    assert CC["free_session_name"]("api", set()) == "api"
    assert CC["free_session_name"]("api", {"other"}) == "api"


def test_taken_name_gets_a_suffix():
    assert CC["free_session_name"]("api", {"api"}) == "api-2"
    assert CC["free_session_name"]("api", {"api", "api-2"}) == "api-3"


def test_the_gap_is_filled_not_skipped():
    # Номер — это первое свободное имя, а не счётчик сессий.
    assert CC["free_session_name"]("api", {"api", "api-3"}) == "api-2"

"""dump.py arms a chip it recognises by itself, so it must stop where a person would.

Runs the real command against the fake board."""
import builtins

import pytest

import dump
from tests.fake_chip import STATE_PUSHED, STATE_UNKNOWN, FakeChip

LOW_VOLTAGE, RAW_ONLY = "MX35UF1G14AC", "GD5F1GQ4UExxH"


@pytest.fixture
def board(tmp_path, monkeypatch):
    monkeypatch.setattr(dump, "CONFIG_PATH", str(tmp_path / "cfg.json"))
    fake = FakeChip()
    fake.run = lambda *args: dump.main(
        ["--ip", "127.0.0.1", "--port", str(fake.port), "--out-dir", str(tmp_path),
         "--start-page", "0", "--pages", "2", *args])
    yield fake
    fake.close()


@pytest.fixture
def answer(monkeypatch):
    """A person at the terminal who gives this answer to every question."""
    asked = []

    def give(text):
        def reply(prompt=""):
            asked.append(prompt)
            return text
        monkeypatch.setattr("sys.stdin.isatty", lambda: True, raising=False)
        monkeypatch.setattr(builtins, "input", reply)
        return asked
    return give


def test_low_voltage_match_asks_and_no_sends_nothing(board, answer, capsys):
    board.swap(LOW_VOLTAGE, STATE_UNKNOWN)
    asked = answer("")                      # just pressing Enter means no
    with pytest.raises(SystemExit):
        board.run()
    assert len(asked) == 1
    assert board.state == STATE_UNKNOWN and board.dumps == []
    out = capsys.readouterr().out
    assert "1.8 V" in out and "disconnect it now" in out


def test_low_voltage_match_is_armed_after_yes(board, answer):
    board.swap(LOW_VOLTAGE, STATE_UNKNOWN)
    answer("y")
    board.run()
    assert board.state == STATE_PUSHED and len(board.dumps) == 1


@pytest.mark.parametrize("chip_flag", [[], ["--chip", LOW_VOLTAGE]])
def test_low_voltage_without_a_terminal_stops_unless_allowed(board, monkeypatch, capsys, chip_flag):
    monkeypatch.setattr("sys.stdin.isatty", lambda: False, raising=False)
    board.swap(LOW_VOLTAGE, STATE_UNKNOWN)
    with pytest.raises(SystemExit):
        board.run(*chip_flag)
    assert board.state == STATE_UNKNOWN and board.dumps == []
    assert "--allow-low-voltage" in capsys.readouterr().out
    board.run("--allow-low-voltage", *chip_flag)
    assert board.state == STATE_PUSHED and len(board.dumps) == 1


def test_normal_chip_is_not_asked_about(board, answer):
    board.swap("MX35LF1GE4AB", STATE_UNKNOWN)
    asked = answer("")
    board.run()
    assert asked == [] and len(board.dumps) == 1


def test_raw_only_chip_is_dumped_with_ecc_off(board, capsys):
    board.swap(RAW_ONLY, STATE_UNKNOWN)
    board.ecc = True                        # left on by an earlier session
    board.run()
    assert board.dumps[0]["ecc"] is False
    assert "ECC off" in capsys.readouterr().out


def test_raw_only_chip_refuses_ecc_on_before_anything_is_sent(board, capsys):
    board.swap(RAW_ONLY, STATE_UNKNOWN)
    with pytest.raises(SystemExit):
        board.run("--ecc", "on")
    assert board.state == STATE_UNKNOWN and board.dumps == []
    assert "raw" in capsys.readouterr().out


def test_raw_only_rule_still_holds_when_the_board_already_has_the_profile(board):
    board.swap(RAW_ONLY, STATE_PUSHED)
    board.ecc = True
    board.run()
    assert board.dumps[0]["ecc"] is False
    with pytest.raises(SystemExit):
        board.run("--ecc", "on")
    assert len(board.dumps) == 1


def test_ecc_on_still_works_for_a_chip_with_a_known_rule(board):
    board.run("--ecc", "on")
    assert board.dumps[0]["ecc"] is True

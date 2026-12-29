import os

# После выкатки на машине живёт служба состояния: настоящая обёртка из теста в неё не ходит.
os.environ["CCFZF_STATE_SOCKET"] = ""

# Настоящий ~/.config/claude-wt-telegram.env тесты не читают: с ним у них появилась бы живая папка обмена.
os.environ["CLAUDE_WT_TELEGRAM_CONFIG"] = "/dev/null"
os.environ.pop("CLAUDE_WT_TELEGRAM_DIR", None)

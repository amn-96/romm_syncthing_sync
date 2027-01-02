"""Rewrite src/library/external_emu/data/switch_peanuts_titles.tsv from Peanuts Native's games.tsv."""
import json
import urllib.request
from pathlib import Path

REPO = "igawa6/peanuts-native"
GAMES_PATH = "peanuts/games.tsv"
SOURCE_URL = f"https://raw.githubusercontent.com/{REPO}/main/{GAMES_PATH}"
COMMITS_URL = f"https://api.github.com/repos/{REPO}/commits?path={GAMES_PATH}&per_page=1"
VENDORED_TSV = Path(__file__).parent.parent / "src/library/external_emu/data/switch_peanuts_titles.tsv"


def render_titles(games_tsv: str, commit_sha: str) -> str:
    header = [
        f"# Source: {SOURCE_URL}",
        f"# Upstream commit: {commit_sha}",
        "# Licence: GPL-3.0-or-later, Peanuts Native contributors",
        "# Trimmed to title ID and name. Regenerate with scripts/refresh_switch_titles.py",
    ]
    rows = [line.split("\t")[:2] for line in games_tsv.splitlines() if line.strip() and not line.startswith("#")]
    return "\n".join(header + ["\t".join(row) for row in rows]) + "\n"


def fetch(url: str) -> str:
    with urllib.request.urlopen(url) as response:
        return response.read().decode()


if __name__ == "__main__":
    latest_commit_sha = json.loads(fetch(COMMITS_URL))[0]["sha"]
    VENDORED_TSV.write_text(render_titles(fetch(SOURCE_URL), latest_commit_sha))

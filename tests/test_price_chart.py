"""The price chart card's data and model code, tested on Node (skipped without it)."""

from pathlib import Path
import shutil
import subprocess

import pytest

TEST = Path(__file__).parent / "price_chart.test.js"


def test_price_chart_card() -> None:
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node.js is not installed")
    result = subprocess.run(
        [node, str(TEST)], capture_output=True, text=True, timeout=60, check=False
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert "tests passed" in result.stdout

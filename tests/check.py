# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Build and check Spyfall. Browser checks are opt-in."""

import argparse
from pathlib import Path
import subprocess


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--browser", action="store_true", help="Also run Selenium with independent Chrome profiles")
    parser.add_argument("--require-direct", action="store_true", help="Require a direct host link in Selenium")
    args = parser.parse_args()
    if args.require_direct and not args.browser:
        parser.error("--require-direct requires --browser")

    root = Path(__file__).resolve().parents[1]
    steps = [
        ("Build Rust/Wasm", ["sh", "build.sh"]),
        ("Compiled Wasm", ["node", "tests/wasm.mjs"]),
        ("Browser game state with simulated peers", ["node", "tests/state.mjs"]),
        ("Connection fallback and upgrade", ["node", "tests/transport.mjs"]),
    ]
    if args.browser:
        browser = ["uv", "run", "tests/browser.py"]
        if args.require_direct:
            browser.append("--require-direct")
        steps.append(("Selenium with live iroh transport", browser))
    for label, command in steps:
        print(f"\n{label}", flush=True)
        subprocess.run(command, cwd=root, check=True)


if __name__ == "__main__":
    main()

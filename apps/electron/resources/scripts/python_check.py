# /// script
# requires-python = ">=3.12"
# dependencies = ["Pillow>=12.1,<13"]
# ///
"""Readiness probe for the bundled Python 3.12 runtime (POO-286).

Invoked by `polo-python check` as `uv run --quiet --python 3.12 python_check.py`.
Prints exactly one line of JSON to stdout:

    {"ok": bool, "reason": str|null, "python": str|null, "pillow": str|null}

Exit code is 0 when the runtime is ready, 1 otherwise.
"""

from __future__ import annotations

import json
import platform
import sys


def emit(ok: bool, reason: str | None, python: str | None, pillow: str | None) -> None:
    print(json.dumps(
        {"ok": ok, "reason": reason, "python": python, "pillow": pillow},
        ensure_ascii=False,
    ))


def main() -> int:
    python_version = platform.python_version()
    try:
        from PIL import Image
    except Exception as error:  # pragma: no cover - depends on environment
        emit(False, f"pillow_import_failed: {error}", python_version, None)
        return 1

    try:
        import PIL

        pillow_version = PIL.__version__
        probe = Image.new("RGB", (2, 2))
        if probe.size != (2, 2):
            emit(False, "pillow_probe_failed: unexpected image size", python_version, pillow_version)
            return 1
    except Exception as error:  # pragma: no cover - depends on environment
        emit(False, f"pillow_probe_failed: {error}", python_version, None)
        return 1

    emit(True, None, python_version, pillow_version)
    return 0


if __name__ == "__main__":
    sys.exit(main())

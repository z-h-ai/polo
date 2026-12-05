# Python Runtime (`polo-python`)

A bundled Python 3.12 runtime for Skills, provisioned through the app's pinned `uv` install. Use it for any Python or Pillow work; never assume a user-installed `python` or `pip`, and never modify the user's own Python/uv configuration.

## Commands

| Command | Behavior |
|---------|----------|
| `polo-python check` | One-shot readiness probe. Prints exactly one JSON line to stdout; exit code `0` = ready, `1` = not ready. |
| `polo-python run <script> [args...]` | Runs a Python script on the bundled Python 3.12 (equivalent to `uv run --python 3.12 <script> [args...]`). Inherits stdin/stdout/stderr and the exit code; there is no timeout. |

- Script paths may be absolute or **relative to the current working directory**.
- Dependencies are declared inline with PEP 723 metadata and are installed automatically from the configured mirrors:

```python
# /// script
# requires-python = ">=3.12"
# dependencies = ["Pillow>=12.1,<13"]
# ///
from PIL import Image
print(Image.new("RGB", (2, 2)).size)
```

## `check` output

```json
{"ok":true,"reason":null,"python":"3.12.12","pillow":"12.1.0"}
```

| Field | Meaning |
|-------|---------|
| `ok` | `true` means the bundled runtime is ready for `polo-python run`. |
| `reason` | `null` when ready; otherwise a machine-readable cause: `uv_missing`, `uv_failed`, `timeout`, `invalid_output`, or a `pillow_*` failure from the probe. |
| `python` | Resolved Python version, or `null` when not reached. |
| `pillow` | Resolved Pillow version, or `null` when not reached. |

The probe has a **180-second timeout** (configurable via `POLO_AI_PYTHON_CHECK_TIMEOUT_MS`). On first use it may download Python 3.12 and Pillow, so the first `check` is slower; later calls hit the cache.

## Failure handling

- Run `polo-python check` once before a Python task, or trust a failed `run` result — both fail closed.
- On failure (`timeout`, `uv_missing`, network problems), **degrade gracefully**: tell the user Python tooling is unavailable right now and fall back to non-Python tools. Do not retry in a loop; report the `reason` as-is.
- If a `run` fails because a dependency is missing or a script is broken, report the real stderr — do not silently substitute a non-Python answer when the user asked for Python behavior.

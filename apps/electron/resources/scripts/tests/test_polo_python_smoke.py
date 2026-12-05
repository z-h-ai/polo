from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

from ._tool_test_harness import build_env, run_tool

CHECK_KEYS = {"ok", "reason", "python", "pillow"}

PIXEL_PROBE_SCRIPT = """# /// script
# requires-python = ">=3.12"
# dependencies = ["Pillow>=12.1,<13"]
# ///
import json

from PIL import Image

import PIL

probe = Image.new("RGB", (2, 2), (250, 10, 10))
pixel = probe.getpixel((1, 1))
print(json.dumps({"pixel": list(pixel), "pillow": PIL.__version__}))
"""

EXIT_CODE_SCRIPT = """import sys

print("to stdout")
print("to stderr", file=sys.stderr)
sys.exit(3)
"""


@unittest.skipIf(shutil.which("bun") is None, "polo-python wrappers need bun on PATH")
class PoloPythonSmokeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.env = build_env()
        cls.tmpdir_obj = tempfile.TemporaryDirectory(prefix="polo-python-smoke-")
        cls.tmpdir = Path(cls.tmpdir_obj.name)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.tmpdir_obj.cleanup()

    def run_tool(self, *args: str, env: dict[str, str] | None = None):
        return run_tool("polo-python", *args, env=env or self.env)

    def test_usage_errors_report_without_touching_uv(self) -> None:
        for args in ([], ["snapshot"], ["check", "--json"], ["run"]):
            with self.subTest(args=args):
                result = self.run_tool(*args)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Usage:", result.stderr)

    def test_help_exits_zero(self) -> None:
        result = self.run_tool("--help")
        self.assertEqual(result.returncode, 0, msg=result.stderr)
        self.assertIn("polo-python check", result.stdout)

    def test_check_prints_single_line_ready_json(self) -> None:
        result = self.run_tool("check")
        self.assertEqual(result.returncode, 0, msg=result.stderr)
        self.assertEqual(result.stdout.count("\n"), 1, msg=result.stdout)
        payload = json.loads(result.stdout)
        self.assertEqual(set(payload), CHECK_KEYS)
        self.assertTrue(payload["ok"], msg=payload)
        self.assertIsNone(payload["reason"])
        self.assertIsInstance(payload["python"], str)
        self.assertTrue(payload["python"].startswith("3.12"), msg=payload)
        self.assertRegex(payload["pillow"], r"^\d+")

    def test_check_ignores_conflicting_shell_uv_index_variables(self) -> None:
        # POO-286/D14: inherited UV_* index variables must not reach the child.
        env = dict(self.env)
        env["UV_INDEX_URL"] = "https://shell-exported.example.invalid/simple/"
        env["UV_EXTRA_INDEX_URL"] = "https://extra.example.invalid/simple/"
        result = self.run_tool("check", env=env)
        self.assertEqual(result.returncode, 0, msg=result.stderr)
        self.assertTrue(json.loads(result.stdout)["ok"], msg=result.stdout)

    def test_run_executes_pep723_pillow_script_and_keeps_cwd(self) -> None:
        script = self.tmpdir / "pixel_probe.py"
        script.write_text(PIXEL_PROBE_SCRIPT, encoding="utf-8")

        absolute = self.run_tool("run", str(script))
        self.assertEqual(absolute.returncode, 0, msg=absolute.stderr)
        payload = json.loads(absolute.stdout)
        self.assertEqual(payload["pixel"], [250, 10, 10])
        self.assertRegex(payload["pillow"], r"^12\.")

        # Doc contract: script paths may be relative to the current directory.
        relative = subprocess.run(
            ["polo-python", "run", "pixel_probe.py"],
            cwd=self.tmpdir,
            env=self.env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(relative.returncode, 0, msg=relative.stderr)
        self.assertEqual(json.loads(relative.stdout)["pixel"], [250, 10, 10])

    def test_run_inherits_exit_code_and_stdio(self) -> None:
        script = self.tmpdir / "exit_code_probe.py"
        script.write_text(EXIT_CODE_SCRIPT, encoding="utf-8")

        result = self.run_tool("run", str(script))
        self.assertEqual(result.returncode, 3, msg=result.stderr)
        self.assertIn("to stdout", result.stdout)
        self.assertIn("to stderr", result.stderr)

    @unittest.skipIf(os.name == "nt", "timeout fixture uses a POSIX shell script")
    def test_check_timeout_synthesizes_failure_json(self) -> None:
        fake_uv = self.tmpdir / "hanging-uv"
        fake_uv.write_text("#!/bin/sh\nsleep 60\n", encoding="utf-8")
        fake_uv.chmod(fake_uv.stat().st_mode | stat.S_IXUSR)

        env = dict(self.env)
        env["POLO_AI_UV"] = str(fake_uv)
        # Floor of the clamp window (5s): fast enough for smoke, still real.
        env["POLO_AI_PYTHON_CHECK_TIMEOUT_MS"] = "5000"

        result = self.run_tool("check", env=env)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout.count("\n"), 1, msg=result.stdout)
        payload = json.loads(result.stdout)
        self.assertEqual(set(payload), CHECK_KEYS)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["reason"], "timeout")
        self.assertIsNone(payload["python"])
        self.assertIsNone(payload["pillow"])

    @unittest.skipIf(os.name == "nt", "missing-binary fixture uses a POSIX path")
    def test_check_missing_uv_synthesizes_failure_json(self) -> None:
        env = dict(self.env)
        env["POLO_AI_UV"] = str(self.tmpdir / "definitely-missing-uv")

        result = self.run_tool("check", env=env)
        self.assertEqual(result.returncode, 1)
        payload = json.loads(result.stdout)
        self.assertEqual(payload["reason"], "uv_missing")
        self.assertFalse(payload["ok"])


if __name__ == "__main__":
    unittest.main()

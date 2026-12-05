# Document Tool Smoke Tests

This folder contains smoke tests for bundled CLI tools under `apps/electron/resources/scripts/`.

## Run all tool smoke tests

From repo root:

```bash
python3 -m unittest \
  apps.electron.resources.scripts.tests.test_pdf_tool_smoke \
  apps.electron.resources.scripts.tests.test_xlsx_tool_smoke \
  apps.electron.resources.scripts.tests.test_docx_tool_smoke \
  apps.electron.resources.scripts.tests.test_pptx_tool_smoke \
  apps.electron.resources.scripts.tests.test_img_tool_smoke \
  apps.electron.resources.scripts.tests.test_ical_tool_smoke \
  apps.electron.resources.scripts.tests.test_doc_diff_smoke \
  apps.electron.resources.scripts.tests.test_markitdown_smoke \
  apps.electron.resources.scripts.tests.test_polo_python_smoke \
  apps.electron.resources.scripts.tests.test_polo_wrapper_smoke
```

Or use the root script:

```bash
bun run test:doc-tools
```

## Run a single suite

```bash
python3 -m unittest apps.electron.resources.scripts.tests.test_xlsx_tool_smoke
```

## Notes

- Tests execute the **wrapper binaries** in `resources/bin/*` (not scripts directly).
- Windows wrapper changes are also exercised by `windows-wrapper-smoke.test.ps1`
  in the native Windows full-artifact job.
- The shared harness configures `POLO_AI_UV`, `POLO_AI_SCRIPTS`, and `PATH`.
- If bundled `uv` is missing for your platform, harness falls back to `uv` on PATH.
- Tests create temporary fixtures at runtime and clean them up automatically.
- `test_polo_python_smoke` exercises the `polo-python` wrappers (`resources/bin/polo-python`, `polo-python.cmd`) and `resources/scripts/polo_python.ts`: PEP 723 dependency installs through the bundled `uv` with the China Python/PyPI mirrors, inherited `UV_*` variables being stripped, the bounded `check` probe, and timeout termination.
- First `polo-python` runs download a managed Python and Pillow when the isolated cache is cold (about 30 s on a fast network); later runs take about a second.

## Contributor expectation

If you modify any script in `apps/electron/resources/scripts/` or wrapper in `apps/electron/resources/bin/`, update/add relevant smoke tests in this folder.

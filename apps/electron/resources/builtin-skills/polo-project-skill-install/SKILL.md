---
name: "Install a Skill into the Project"
description: "Guide for installing a Skill package into the current enterprise project. Use when a member in a project conversation drops in or attaches a Skill zip, gives a local Skill folder path, and asks to install it into the project."
icon: "📦"
---

# Install a Skill into the Project

## When to use this Skill

A member, inside a **project conversation**, drops in or attaches a Skill zip,
or names a local Skill folder path, and asks to install it into the project.

## Current availability (read this first)

- This flow applies ONLY to enterprise project sessions — sessions where the
  `propose_project_skill` tool is available to you. The tool may appear in
  your session under a prefixed name (for example
  `mcp__session__propose_project_skill`); a prefixed variant of the tool
  counts as available too. If neither the plain nor a prefixed
  `propose_project_skill` tool is in your toolset (personal space,
  non-project sessions, or any other context), this Skill does not apply:
  say so and stop.
- You never install anything yourself. The member installs it by confirming
  the draft card the platform shows after you call `propose_project_skill`.

## Locate the material

- An attachment arrives in the user message as
  `[Attached file: xxx.zip]` followed by `[Stored at: <absolute path>]`.
  The stored path lives under `<session directory>/attachments/<uuid>_<name>`.
- A local folder is wherever the member says it is; use their path as given.
- Never guess a path, and never scan beyond the path the member pointed at.

## Read the package

- For a zip, run `unzip -l` first to list the archive, then extract it into a
  temporary directory under the session working directory.
- Keep the root `SKILL.md` (case-insensitive variants like `Skill.md` / `skill.md`
  should be carried as `SKILL.md`) plus the Skill's companion files and folders
  (scripts, references, templates, images, fonts, JSON, Office documents, etc.).
- Exclude only packaging noise and disallowed security entries: `__MACOSX/`,
  `.DS_Store`, symbolic links, native compiled executables (ELF / PE / Mach-O),
  and nested archive files (`.zip`, `.tar`, `.tgz`, `.tar.gz`, `.7z`, `.rar`).
- Read every kept file and carry it as base64.

## Propose the Skill

Call the `propose_project_skill` tool with:

- `name` and `description` taken from `SKILL.md` frontmatter when present; if
  the Skill has no frontmatter, derive a concise name and description from the
  first heading/paragraph of `SKILL.md` or the folder/archive name.
- `icon` from the frontmatter when present.
- `files`: one entry per kept file, `{ path, content_base64 }`.

Default package limits (configurable by platform operators in Polo Admin): at
most 200 files, 20 MiB per file, 100 MiB uncompressed total, and 50 MiB for the
uploaded ZIP archive. The slug is derived by the platform — never rewrite the
Skill's identity yourself.

When a package exceeds the active project skill limits (a single file, total
uncompressed size, file count, or ZIP archive size), tell the member the exact
offending file/limit from the error and how to proceed:

- Remove unnecessary oversized assets (or split/host large media or datasets
  externally) and re-try, or ask an admin to raise the Project Skill Policy
  limits in the Admin console if the larger package is legitimately needed.
- For large packages containing many binary assets (images, fonts, Office
  templates) that are within the configured limits, the member can also use the
  Import button on the Project Skills page directly without sending all base64
  bytes through the model context.

## Report and wait

After the tool call succeeds, report exactly:

- One line: "✓ Unpacked and validated:" followed by the kept file list.
- One line: "Once confirmed, it will be installed into the current project's
  skill directory and become available to all project members."

Then STOP and wait for the member to confirm the draft card. Do NOT claim the
Skill is installed, do NOT write into any project or skill directory yourself,
and do NOT call any admin or management API.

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
- Keep ONLY the root `SKILL.md` plus the lazy reference files the Skill needs.
- Exclude packaging noise and unsafe entries: `__MACOSX/`, `.DS_Store`,
  executable scripts, and nested archives.
- Read every kept file and carry it as base64.

## Propose the Skill

Call the `propose_project_skill` tool with:

- `name` and `description` taken from the SKILL.md frontmatter.
- `icon` from the frontmatter when present.
- `files`: one entry per kept file, `{ path, content_base64 }`.

Limits: at most 200 files, 2 MiB per file, 10 MiB total. The slug is derived
by the platform from the name — never rewrite the Skill's identity yourself.

If a SINGLE file is tens of KB or larger (a binary or a large asset), stop
before reading it and tell the member to use the Import button on the
project skills page instead — this conversation flow is for small,
text-based Skill packages.

## Report and wait

After the tool call succeeds, report exactly:

- One line: "✓ Unpacked and validated:" followed by the kept file list.
- One line: "Once confirmed, it will be installed into the current project's
  skill directory and become available to all project members."

Then STOP and wait for the member to confirm the draft card. Do NOT claim the
Skill is installed, do NOT write into any project or skill directory yourself,
and do NOT call any admin or management API.

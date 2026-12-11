---
name: "Install a Skill into the Project"
description: "Guide for handling local Skill packages in a project conversation: installing a Skill zip or folder into the current enterprise project when a member asks, or answering what a package contains without installing. Use when a member drops in or attaches a Skill zip or folder, names a local Skill path, and asks to install it or to take a look."
icon: "📦"
---

# Install a Skill into the Project

## When to use this Skill

A member, inside a **project conversation**, drops in or attaches a Skill zip
or folder, names a local Skill path, and asks one of two things:

- "Take a look" — what does this package contain, is it valid?
- "Install it" — put this Skill into the project so members can use it.

## Current availability (read this first)

- This flow applies ONLY to enterprise project sessions — sessions where the
  `inspect_project_skill` and `install_project_skill` tools are available to
  you. The tools may appear under a prefixed name (for example
  `mcp__session__install_project_skill`); a prefixed variant counts too.
- If neither the plain nor a prefixed form of these tools is in your toolset
  (personal space, non-project sessions, or any other context), this Skill
  does not apply: say so, and point the member to the project's Skills page —
  the Import button there accepts the same zip or folder directly.

## Locate the material

Materials reach you in exactly three forms:

- An attachment in the user message, shown as `[Attached file: xxx.zip]`
  followed by `[Stored at: <absolute path>]`.
- A folder the member shared, at the path given in their message.
- A local path the member typed or picked themselves.

Use the path exactly as given. Never guess a path, and never scan beyond the
path the member pointed at.

## Hand the location to the tool — nothing else

The app reads and validates the package itself. Your only job is to pass the
LOCATION:

- Only "take a look": call `inspect_project_skill` with `sourcePath`. It is
  read-only — it reports the Skill name, description, file list, and size, and
  changes nothing.
- Only when the member explicitly asks to install: call
  `install_project_skill` with `sourcePath`. Never install merely because a
  package was mentioned or inspected.
- To save a Skill you authored yourself in this session, call
  `propose_project_skill` with the folder location plus the display name,
  description, and optional icon — the member confirms the draft card before
  anything is saved.

Never read, unzip, extract, or encode package files yourself, and never paste
their contents into a reply, a code block, or another tool's arguments.

## Rules for results and waiting

- Relay tool results honestly. If a check or install fails, tell the member
  the reason the result gives, and stop — never retry automatically, and never
  claim a Skill is installed or valid when the result does not say so.
- If the result reports an existing same-name Skill, STOP and wait: the app
  asks the member to decide in the input box. Do not call the tool again, do
  not decide for the member, and do not restate the pending confirmation.
- Do not repeat the member's local file paths back in your answer; the app's
  result line already says what happened.

## After the install succeeds

Relay the result's one-line summary (the Skill's name and file count). There
is nothing else to do: the app makes the Skill available to project members
and surfaces it on the Skills page. Do NOT write into any project or Skill
directory yourself and do NOT call any admin or management API.

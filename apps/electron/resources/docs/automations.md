# Workspace Automations (retired)

Workspace-level automations — the matchers configured in a workspace's `automations.json` (including the older `hooks` and `tasks` containers) — are retired. Polo no longer runs them: when the workspace starts, every matcher in that file is switched off (`enabled: false`), and nothing in it fires. The file is kept only so that nothing is deleted behind the user's back.

**Do not create or edit `automations.json`.** A matcher added there never runs, and the user would believe something is scheduled when it is not. If the user asks to "set up an automation" or mentions an old one, use project automations (below) and say plainly that the old workspace automations no longer run.

## What to use instead: project automations

Automation now lives in **projects**. The user describes what should happen in a conversation inside the project, and the assistant sets it up with the session tools:

| Tool | Purpose |
|------|---------|
| `automations_create` | Create a scheduled or triggered task for the current project |
| `automations_update` | Change a task's name, trigger, schedule or instruction |
| `automations_set_enabled` | Pause or resume a task |

A task has three parts:

- **Trigger** — a label added to a session in this project, a session's status changing to a given status, or a schedule (daily, weekly or monthly at a Beijing time). Refer to labels and statuses **by the name the user says**; the tool resolves it. If the name matches nothing, the tool returns the list of available labels or statuses: correct and retry when the list has it, otherwise show the list and ask — never substitute a similar one.
- **Instruction** — what to do each time, written for the session that will carry it out.
- **Scope** — the task belongs to the project; every member sees the task and its run records in the project's automations page.

Creating a task also starts a first run; the tool's result says whether that run really started and what it produced, and that must be reported to the user as it is.

When a task fires, Polo opens a separate run session inside the project and carries out the instruction there. The first message of that run carries the trigger context (which session triggered it, what happened, where that session's record file is), so an instruction such as "把那次会话的结论整理成摘要" refers to that session.

The old `automations.json` features that have **no** equivalent in project automations: webhook actions, matchers on app events, conditions and permission-mode gates. If the user asks for one of those, say plainly that it is not available.

## `config_validate({ target: "automations" })`

The target still exists and only checks the syntax of the retired file. It is not needed for project automations.

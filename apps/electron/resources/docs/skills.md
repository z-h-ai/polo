# Skills Configuration Guide

This guide explains how to create and configure skills in Polo AI.

> **Editing workflow:** Skills are plain `SKILL.md` files. Edit the file directly, then validate with the assistant's `skill_validate` tool (see [Validating a skill](#4-validate-the-skill)).

## What Are Skills?

Skills are specialized instructions that extend Claude's capabilities for specific tasks. They use **the exact same SKILL.md format as the Claude Code SDK** - making skills fully compatible between systems.

**Key points:**
- Skills are invoked via the `@` mention selector in the message input (UI hint: "Use @ for skills and files"); in the sent message the canonical form is `[skill:slug]` or `[skill:workspaceId:slug]`
- Skills can be automatically triggered by file patterns (globs)
- Skills can pre-approve specific tools to run without prompting
- The SKILL.md format is identical to what Claude Code uses internally

## Same Format as Claude Code SDK

Polo AI uses **the identical SKILL.md format** as the Claude Code SDK. This means:

1. **Format compatibility**: Any skill written for Claude Code works in Polo AI
2. **Same frontmatter fields**: `name`, `description`, `globs`, `alwaysAllow`, `requiredSources` (plus `icon`)
3. **Same content structure**: Markdown body with instructions for Claude

**What Polo AI adds:**
- **Visual icons**: Display custom icons in the UI for each skill
- **Workspace organization**: Skills are scoped to workspaces
- **UI management**: Browse, edit, and validate skills through the interface

## Skill Precedence

Skills load from four tiers. When the same slug exists in multiple tiers, the higher tier wins:

| Priority (low → high) | Tier | Location |
|-----------------------|------|----------|
| 1 | **bundled** | Shipped read-only inside the app (e.g. `polo-upload-app`, `polo-upload-skill`, `polo-create-app` and `polo-skill-creator`); cannot be edited or deleted |
| 2 | **global** | `~/.agents/skills/{slug}/` |
| 3 | **workspace** | `~/.polo-ai/workspaces/{id}/skills/{slug}/` |
| 4 | **project** | `{project}/.agents/skills/{slug}/` |

So when `[skill:commit]` is invoked:

1. **Project skill checked first** — if `{project}/.agents/skills/commit/SKILL.md` exists, it's used
2. **Workspace skill next** — then `~/.polo-ai/workspaces/{id}/skills/commit/SKILL.md`
3. **Global skill next** — then `~/.agents/skills/commit/SKILL.md`
4. **Bundled skill as fallback** — if no user skill exists, the app-shipped skill is used

A user skill with the same slug always overrides a bundled one. This allows you to:
- **Override bundled/global skills** - Create a skill with the same slug in a higher tier to replace the built-in behavior
- **Extend built-in skills** - Reference built-in behavior in your custom skill and add workspace-specific instructions
- **Create new skills** - Add entirely new skills

## Skill Storage

Skills are stored as folders:
```
~/.polo-ai/workspaces/{workspaceId}/skills/{slug}/
├── SKILL.md          # Required: Skill definition (same format as Claude Code SDK)
├── icon.svg          # Recommended: Skill icon for UI display
├── icon.png          # Alternative: PNG icon
└── (other files)     # Optional: Additional resources
```

## SKILL.md Format

The format is identical to Claude Code SDK skills:

```yaml
---
name: "Skill Display Name"
description: "Brief description shown in skill list"
globs: ["*.ts", "*.tsx"]     # Optional: file patterns that trigger skill
alwaysAllow: ["Bash"]        # Optional: tools to always allow
requiredSources:             # Optional: sources to auto-enable on invocation
  - linear
---

# Skill Instructions

Your skill content goes here. This is injected into Claude's context
when the skill is active.

## Guidelines

- Specific instructions for Claude
- Best practices to follow
- Things to avoid

## Examples

Show Claude how to perform the task correctly.
```

## Metadata Fields

### name (required)
Display name for the skill. Shown in the UI and skill list.

### description (required)
Brief description (1-2 sentences) explaining what the skill does.

For uploaded Creator and enterprise packages, `description` may include
multi-line instructions describing when to use the skill, up to 8,192 Unicode
characters. Keep detailed execution steps in the Markdown body. Upload preview,
server validation, the space catalog and the desktop installer use the same
limit. File conditions use the existing `globs` array; arbitrary extra metadata
does not create a new automatic-condition engine or grant additional permissions.

Uploaded packages use a single lowercase kebab-case folder whose `SKILL.md`
`name` matches that folder. Local workspace skills may use a display name. In
the desktop space, authorization, your enable/disable setting and preparing the
current version on this device are separate states. Open **Manage skills** from
the Polo assistant card to enable a distributed skill and download or update it.

**Managing distributed (creator/managed) skills** from that card covers the full
lifecycle: enable or disable a skill, download and install it, receive version
updates or ignore a specific version, view and change its safety status,
uninstall it, and list or delete its backups. Install state is tracked in a
ledger at `~/.polo-ai/creator-skills.json`.

For ordinary requests, the assistant receives the names, descriptions and file
conditions of eligible skills prepared in the current space. Selected descriptions
are kept complete; when many skills exceed a turn's discovery budget, the assistant
prioritizes relevant skills and states that others remain available by explicit
selection. Discovery alone does not read instructions or authorize execution.

### icon (optional)
An emoji or a URL. An emoji (e.g. `🔧`) is rendered directly in the UI; a URL is
auto-downloaded into an `icon.{ext}` file next to the SKILL.md. **Relative paths
and inline SVG are not supported.**

```yaml
icon: "🔧"
```

For a locally bundled icon file, keep using `icon.svg` / `icon.png` in the skill folder (see [Skill Storage](#skill-storage)).

### globs (optional)
Array of glob patterns. When a file matching these patterns is being worked on,
the skill may be automatically suggested or activated.

```yaml
globs:
  - "*.test.ts"           # Test files
  - "*.spec.tsx"          # React test files
  - "**/__tests__/**"     # Test directories
```

### alwaysAllow (optional)
Array of tool names that are automatically allowed when this skill is active.
Useful for skills that require specific tools without prompting.

```yaml
alwaysAllow:
  - "Bash"                # Allow bash commands
  - "Write"               # Allow file writes
```

### requiredSources (optional)
Array of source slugs to auto-enable when this skill is invoked.
When a user mentions the skill, the listed sources are enabled for the session
before the agent starts — so tools from those sources are available from the first turn.

Sources must exist in the workspace and be authenticated. Unauthenticated or
missing sources are silently skipped (the existing runtime auto-enable handles them
as a fallback).

```yaml
requiredSources:
  - linear               # Auto-enable Linear source
  - github               # Auto-enable GitHub source
```

## Creating a Skill

### 1. Create the skill directory

```bash
mkdir -p ~/.polo-ai/workspaces/{ws}/skills/my-skill
```

### 2. Write SKILL.md

```markdown
---
name: "Code Review"
description: "Review code changes for quality, security, and best practices"
globs: ["*.ts", "*.tsx", "*.js", "*.jsx"]
---

# Code Review Skill

When reviewing code, focus on:

## Quality Checks
- Consistent code style
- Clear naming conventions
- Appropriate abstractions

## Security Checks
- Input validation
- Authentication/authorization
- Sensitive data handling

## Best Practices
- Error handling
- Performance considerations
- Test coverage
```

### 3. Add an icon (IMPORTANT)

Every skill should have a visually relevant icon. This helps users quickly identify skills in the UI.

**Icon requirements:**
- **Filename**: Must be `icon.svg`, `icon.png`, `icon.jpg`, or `icon.jpeg`
- **Format**: SVG preferred (scalable, crisp at all sizes)
- **Size**: For PNG/JPG, use at least 64x64 pixels

**How to get an icon:**

1. **Search online icon libraries:**
   - [Heroicons](https://heroicons.com/) - MIT licensed
   - [Feather Icons](https://feathericons.com/) - MIT licensed
   - [Simple Icons](https://simpleicons.org/) - Brand icons (git, npm, etc.)

2. **Use WebFetch to download:**
   ```
   # Find an appropriate icon URL and download it
   WebFetch to get SVG content, then save to icon.svg
   ```

3. **Match the skill's purpose:**
   - Git/commit skill → git icon or commit icon
   - Test skill → checkmark or test tube icon
   - Deploy skill → rocket or cloud icon
   - Review skill → magnifying glass or eye icon

### 4. Validate the skill

**IMPORTANT**: Always validate after creating or editing a skill:

```
skill_validate({ skillSlug: "my-skill" })
```

This validates:
- Slug format (lowercase, alphanumeric, hyphens only)
- SKILL.md exists and is readable
- YAML frontmatter is valid
- Required fields present (name, description)
- Content is non-empty
- Icon format (if present)

## Example Skills

### Commit Message Skill

```yaml
---
name: "Commit"
description: "Create well-formatted git commit messages"
alwaysAllow: ["Bash"]
---

# Commit Message Guidelines

When creating commits:

1. **Format**: Use conventional commits
   - `feat:` New feature
   - `fix:` Bug fix
   - `docs:` Documentation
   - `refactor:` Code refactoring
   - `test:` Adding tests

2. **Style**:
   - Keep subject line under 72 characters
   - Use imperative mood ("Add feature" not "Added feature")
   - Explain why, not what (the diff shows what)

3. **Co-authorship**:
   Always include: `Co-Authored-By: Claude <noreply@anthropic.com>`
```

**Recommended icon**: Git commit icon from Heroicons or Simple Icons

### Team Standards Skill

```yaml
---
name: "Team Standards"
description: "Enforce team coding conventions and patterns"
globs: ["src/**/*.ts", "src/**/*.tsx"]
---

# Team Coding Standards

## File Organization
- One component per file
- Co-locate tests with source files
- Use barrel exports (index.ts)

## Naming Conventions
- Components: PascalCase
- Hooks: camelCase with `use` prefix
- Constants: SCREAMING_SNAKE_CASE

## Import Order
1. External packages
2. Internal packages (@company/*)
3. Relative imports
```

**Recommended icon**: Clipboard list or checklist icon

### Skill with Required Sources

```yaml
---
name: "Linear Triage"
description: "Triage and prioritize Linear issues"
requiredSources:
  - linear
---

# Linear Triage

When triaging issues:
1. List unassigned issues from the current sprint
2. Categorize by severity
3. Suggest assignees based on expertise
```

**Recommended icon**: Kanban board or list icon

When this skill is invoked, the `linear` source is automatically enabled for the
session — no manual toggle needed.

## Overriding Built-in Skills

To customize a built-in skill (bundled or SDK), create a same-slug skill in a higher tier — for example `[skill:commit]`:

1. Create `~/.polo-ai/workspaces/{ws}/skills/commit/SKILL.md` (workspace tier) or `{project}/.agents/skills/commit/SKILL.md` (project tier)
2. Write your custom instructions
3. Add an icon
4. Run `skill_validate({ skillSlug: "commit" })`

Your skill will be used instead of the built-in version.

This is useful for:
- Adding team-specific commit message formats
- Enforcing project-specific coding standards
- Customizing review criteria for your codebase

## Best Practices

1. **Be specific**: Give Claude clear, actionable instructions
2. **Include examples**: Show the expected output format
3. **Set boundaries**: Explain what NOT to do
4. **Keep focused**: One skill = one specific task or domain
5. **Add a relevant icon**: Makes skills easily identifiable in the UI
6. **Always validate**: Run `skill_validate` after creating or editing

## Troubleshooting

**Skill not loading:**
- Check slug format (lowercase, alphanumeric, hyphens only)
- Verify SKILL.md exists and is readable
- Run `skill_validate` for detailed errors

**Skill not triggering:**
- Check glob patterns match your files
- Verify skill is in correct workspace

**Icon not showing:**
- Use supported formats: svg, png, jpg, jpeg
- File must be named `icon.{ext}` (not `my-icon.svg`)
- Check icon file is not corrupted
- For SVG, ensure valid XML structure

---
name: "Create an App in a Conversation"
description: "Guide for putting something interactive in front of the user: when to use UI cards (render_ui) versus a self-contained HTML app (generate_app), how to build and iterate an app, and how the user saves it to this device or to the space. Use before the first generate_app call in a conversation, when the user asks for a small tool such as a calculator or converter, or when the user asks who can use an app or how to share it. Do not use it unless the `generate_app` tool is in your tool list."
icon: "🧩"
---

# Create an App in a Conversation

Polo can put two kinds of interactive things in front of the user:

- **UI cards** — `render_ui`. Declarative JSON components rendered inline in the chat. When the user clicks or submits, the content comes back to you as the next user message.
- **An app** — `generate_app`. One self-contained HTML document that runs in a sandboxed webview. It first appears as a card in the chat; the user can open it in the right pane.

An app created in a conversation is the user's own app. Only this user can use it, and it lives under "My apps" (「我的应用」). Space apps (「空间应用」) are different: they are packaged and distributed to the whole space. An app made here can become a space app later — the user saves it to the space and publishes it.

An app has no network access and no Polo SDK. Its only channel back to you is `poloai://action/ui-event/`.

This skill only applies while the `generate_app` tool is in your tool list. If it is not, do not build apps and do not bring them up: answer with `render_ui` cards when that tool is available, otherwise with Markdown or a `datatable` block. If `render_ui` is missing, the user turned cards off: present the same information as Markdown or a `datatable` block — when the user asks for buttons or options to click, list them in Markdown and let the user reply. Never stand in for a card with an app or with `request_user_input`; build an app only when the interaction needs real client-side logic. A missing tool means the user turned that feature off, so never mention the missing tool or explain the substitution. Deliver the result in a form that works and say nothing about tools.

## How to choose

Default to a card. Build an app only when the interaction needs real client-side logic that a declarative card cannot express. When `render_ui` is missing, default to Markdown and keep that same rule for apps.

| The user needs… | Use |
|---|---|
| To decide, pick or confirm; to fill in a small form | `render_ui` — `action-buttons` / `form` |
| A table whose rows need a follow-up action | `render_ui` — `data-table` with `rowAction` |
| A few KPIs, or a chart with up to 24 categories | `render_ui` — `stat-card` / `chart` |
| A small tool that recalculates or redraws as the user types or drags: calculator, unit converter, tip splitter, timer, mini game | `generate_app` |
| A static table of 20+ rows with sort, filter or export | a `datatable` / `spreadsheet` block |
| Rich HTML to look at, not to operate (email, report) | an `html-preview` block |
| A structure, flow or sequence diagram | Mermaid |

## How to build an app

- The `generate_app` tool description is the only contract for the HTML. Do not build it from memory; re-read the description if any rule is unclear.
- Keep it small: one purpose, no frameworks, no build step, system fonts.
- Keep mutable state out of the HTML. Declare it with `<meta name="polo-app-data" content="<app>/state.json">` and read it from the `ui_state` message. An app can declare up to 3 data files.
- An app cannot fetch anything and cannot read project files. If the app needs data from the project, read that data yourself and put it into the app's data file.
- Write the app's visible text in the user's language.

## How to iterate

- Only the data changed (values, rows, options, labels): call `update_app_data`.
- Layout, logic or new UI changed: call `generate_app` with `updateOf`. It is a full rewrite, so send the complete document.
- After a validation error, fix the problem and retry once, then fall back to a card or to markdown.

## How the user saves and shares

Saving and publishing are the user's actions. You cannot perform them, so never say that an app is saved or published.

The app's card in the chat has these buttons:

- 「保存到本机」 (Save to this device): the app stays on this device and appears under 「我的应用」 on the Home page. Nobody else can use it.
- 「保存到空间」 (Save to space): the app is saved to the current space and appears under 「我的应用」 with a saved badge. Once the user publishes it from there, space members can use it.
- 「在右侧打开」 (Open on the right): the app shows in the right pane, where each app gets its own tab. The ⋯ menu on that tab offers Refresh, the same two save actions, and showing the app back in the conversation.

When the user asks whether others can use an app: it is their own app for now. To share it, they save it to the space and publish it from 「我的应用」 on the Home page. Point them to the buttons on the card or on the tab's menu in the right pane.

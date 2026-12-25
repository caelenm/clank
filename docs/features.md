# clank features

A tour of clank, one screenshot per feature. The screenshots are from clank's test stack, driven by a scripted demo model.

## Code sessions

Each session gets its own git worktree and branch, so two sessions on one repo never collide. Tool calls fold into rows, edits show as diffs, and **View diff** / **Push** sit in the header.

![A Code session: the agent runs the tests, finds the bug, fixes it and shows the diff](screenshots/session.png)

## See your app running

The side panel's **Preview** tab starts the project's dev server in the sandbox and shows the app live. Click and type in it, try it at phone size, read its console, and send a screenshot or an error to the chat. It reads the same `.claude/launch.json` as Claude Code, or detects what to run. Details are in [App preview](../apps/clank/README.md#app-preview).

## Work alongside the agent

Open the side panel to watch the agent's terminal, browse files, or use the app it is building.

![The side panel with the agent's terminal next to the conversation](screenshots/panel.png)

## Asks before it pushes

![A permission card for git commit and push, with Allow once, Always allow and Deny](screenshots/permission.png)

## Edit files yourself

**Files → All files** in the side panel is the project's folder tree with a real editor: VS Code's shortcuts and colours, suggestions as you type, find and replace, a minimap and tabs. Press the blue **+** beside a line to put a comment on it into your message. If the agent changed a file while you were editing, you see both versions and choose. Details are in [The editor](../apps/clank/README.md#the-editor).

## Images

Describe a picture and it is made in the background, with an image endpoint of its own: OpenAI, OpenRouter, xAI, or your own server. Start from pictures you have, and take the result into a chat. Details are in [Images](../apps/clank/README.md#images).

## Automations

Have a prompt run by itself: once, every so often, or on days of the week. Each run is a chat you can open. On a paid endpoint you set a spending limit, and the automation stops when it is reached. The agent can suggest automations, and they wait until you approve them. Details are in [Automations](../apps/clank/README.md#automations).

## Chat, without a repo

Chat is for questions that don't need a repo, with web search when you set one up.

![A chat answer comparing merge and rebase in a table](screenshots/chat.png)

## Tools and connectors

Remote MCP servers are reached through clank's gateway, which adds their secrets and sign-in tokens
on the way out. Local servers that need a secret run in a container of their own.

| Signed in to a remote server | Connector catalog |
|---|---|
| ![Tools settings with a signed-in remote MCP server](screenshots/tools.png) | ![The connector catalog: GitHub, Linear, Notion, Atlassian, Sentry](screenshots/connectors.png) |

## Sandbox and limits

The kill switch cuts everything but your self-hosted models. In the Windows, Mac and Linux apps,
the agent's memory, CPU and process limits are set from Settings; on Umbrel, Settings gives you the
snippet to add to the app's compose file.

| Internet & sandbox | Container limits |
|---|---|
| ![Network kill switch, internet modes and local services](screenshots/sandbox.png) | ![Editing the container's memory, CPU and process limits](screenshots/limits.png) |

## Doctor

One page that says what clank can reach and run right now, with a fix next to anything that isn't.

![Doctor: model endpoint, internet, disk, GPU, packs, tool servers and speech](screenshots/doctor.png)

## On your phone

<img src="screenshots/phone.png" alt="A session on a phone" width="300">

clank is a PWA: install it from the browser menu on Android and desktop, or Share → *Add to Home
Screen* on iOS.


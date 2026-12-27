# Changelog

## 0.8.0 (Preview)

- **Walk me through uncommitted changes**, a button on the map: the agent shows what you haven't committed as a walkthrough. It runs read-only and uses your Anthropic API key.
- Walkthroughs play like slides: each step shows what happens and example data (made up by the agent), a packet travels along the arrow that brings the data, and **Play** moves through the steps. Start a new agent or Claude Code session to get the example data.

## 0.7.0 (Preview)

- A **Connect Claude Code** button in the sidebar, so you don't need the command palette. It greys out and reads "Already connected" once the server is running and Claude Code is set up.
- The sidebar's **Inspector** view is now called **CodedraMap**.
- Unused components no longer count as out of date. Update never describes them, so the count could never reach zero. They keep their "unused" badge.

## 0.6.0 (Preview)

- Walkthroughs: ask the agent how something works and it shows the path on the map, with numbered steps, a note for each and arrows that flow. Steps the map can't confirm are marked. Start a new agent session to use it.
- Claude Code and other MCP clients can now use the map while VS Code is open, and show walkthroughs on it. It's off by default: run **Codedra: Connect Claude Code**.
- **Update** now shows on the map what it's doing, step by step, and how it went.
- A description call with no reply is now given up after a minute or two and three tries, not five tries of five minutes. The map says when it's retrying and why it failed.
- Impact checks list the calls the parser couldn't follow, so no news isn't read as safe.
- The agent's map search also returns partial matches, best first, so it finds code under a different name than you used.

## 0.5.0 (Preview)

- Dots flow along the arrows to show which way a request goes: through a whole route flow, and along whatever lights up when you click a box. They're hidden when reduced motion is on.
- The code map is now called CodedraMap.

## 0.4.1 (Preview)

- In a group's view, the list of changes shows only that group's changes.
- Fixed on Windows: no changes showed on the map in a repository with very long file paths, such as a committed Godot shader cache.

## 0.4.0 (Preview)

- Changes on the map are much easier to see: changed boxes have a coloured tab, border and glow, everything else fades, and a list of the changes lets you step through them.

## 0.3.0 (Preview)

- The agent now edits your files directly, on the branch you have checked out. The separate worktree, Apply, Discard and "Open terminal in change" are gone: review, commit or undo with git. It doesn't commit or push unless you ask.
- The map shows how your files differ from your branch on GitHub, committed or not, whether you or the agent made the change. The highlights clear once you push.
- A branch that isn't on GitHub yet is compared with the default branch, and a repository with no remote with its last commit.
- The Agent view lists the files that differ, with each file's diff and "Show on map".
- The agent's descriptions go on the map as soon as it writes them.
- Saving a GDScript file now updates the map.
- If you have an agent change from 0.2.0 that you haven't applied, apply it before updating: this version can't show it.

## 0.2.0 (Preview)

- Godot games written in GDScript: scripts, the calls between them, and the engine's callbacks, signal handlers and `@rpc` functions as entry points.
- Codedra's own coding agent, in the Agent view. It works in a separate git worktree, so your files don't change until you click Apply. Needs a git repository and your Anthropic API key. What the agent reads, its edits and the output of commands it runs are sent to Anthropic's API; its worktrees are kept in the extension's storage folder.
- Plan first: the agent shows a plan, with numbered steps on the map boxes they touch, before it changes anything.
- Change preview: boxes and arrows the agent adds, edits or removes are highlighted on the map, with each changed file's diff one click away.

## 0.1.0 (Preview)

First release.

- An interactive code map of Express and FastAPI backends: every route, the functions it runs, and the databases and services it reaches, with each request's full path ("flows").
- React and React Native frontends: screens and components as boxes, with an arrow for every backend call labelled with what triggers it.
- VS Code extensions: webview messages and commands as entry points.
- Database schema read from SQLAlchemy, SQLModel and Prisma models (never from the live database), with reads and writes marked on every arrow into a table.
- Plain-English descriptions, an app brief and feature groups, written with your own Anthropic API key. Only new or changed code is described again.
- Findings: calls no route answers, routes no screen calls, unused frontend code, unused tables, and cycles.
- Ask for a change from any box: Codedra packages the code and context and opens Claude Code on it.

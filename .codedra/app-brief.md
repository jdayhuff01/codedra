# App brief: harness

<!-- Written by Codedra from the code. Edit it freely: Codedra uses your version as the context for every description, and never overwrites it. Delete this file to have it written again. -->

## What it is
Codedra (the project folder is called "harness") is a VS Code extension. It scans a workspace's code and builds a map of routes, screens, functions and their calls. It then uses Anthropic Claude models to write plain-English descriptions of each part, so people who haven't read the code can follow how requests and screens flow through it. It can also hand a change request, with focused context, to a coding agent.

## Who uses it
- Developers who are new to a codebase and want to understand it
- Developers or reviewers who want to see end-to-end flows (route to function to database or external service)
- People who want to give a coding agent (Claude Code) a focused change request

## Main features
- **Guided setup and scan**: Webview screens: Welcome, Setup (API key, model choice), Preflight (counts of files, languages and frameworks before scanning), Progress (stages, tokens, cost) and the Map.
- **Code map**: A graph of routes, middleware, functions, methods, jobs, databases and external services. Frontend screens, components and UI helpers are also mapped, including HTTP calls from the frontend to backend routes. Each node and flow has a description.
- **App brief**: An LLM agent reads the codebase using workspace tools and writes a brief like this one. It is saved and used as shared context for the descriptions.
- **Descriptions**: Each function, screen and flow gets a short description, with the meaning of its inputs and outputs. Haiku is the default model for this.
- **Incremental updates**: When files change, only those files are re-parsed. An impact review marks descriptions stale, or rewrites them, only when the change is visible from a node's point of view.
- **Handoff to a coding agent**: Builds a context package for a box or route (code, callers, callees, flows, relevant brief sections). It saves the package to .codedra/handoffs/, then opens Claude Code in a terminal or copies the package to the clipboard.
- **Editor integration**: A main panel, a routes tree view, an inspector view and a status bar item.

## Domain terms
- **Scan**: A run that indexes files, parses them, resolves calls, finds routes, matches node IDs, analyzes the graph, builds flows, then runs the LLM passes. A scan is either full or incremental.
- **Preflight**: A pre-scan check that reports files, languages and detected frameworks without running the scan.
- **Parser map**: The graph of nodes and edges produced by static parsing, before LLM work.
- **Node / box**: One item on the map (route, function, method, db, external, screen, component and so on). The UI calls it a box.
- **Edge**: A link between nodes. Kinds are call, handler, middleware, dependency, renders, http and navigates.
- **symbol_key**: A node's path-based identity, such as path#key or route:METHOD /path. The NodeMatcher maps it to a stable UUID across scans.
- **Flow**: A step-by-step path starting at a route or screen and following its calls.
- **Layer**: A node's layout column. 0 is routes and screens, 1 is middleware and components, 2 is functions, 3 is db and external.
- **Trigger**: What starts a frontend call or navigation, either 'open' (on open) or 'action' (a user action).
- **Stale description**: A description whose code changed, so it may need rewriting.
- **Handoff**: A saved change-request package for a coding agent.
- **App brief**: The generated summary of the whole app, used as context for descriptions and handoffs.
- **Unresolved call**: A call the parser couldn't link to a definition. Reasons include dynamic_target, unknown_import, unknown_receiver_type, dynamic_route_prefix and dynamic_url.
- **resolvedBy**: How an edge was resolved: parser, imports, definition_provider (VS Code) or llm.

## How it's built
A TypeScript VS Code extension with two parts. The host (src/host, entry src/extension.ts) runs in the extension process. The webview (webview/src, TSX) is the UI, with screens Welcome, Setup, Preflight, Progress and Map. A typed message protocol in src/shared/protocol.ts connects them. Requests go through router.ts to services, and events such as scan.progress are broadcast to the webviews. Scan pipeline in src/host: indexer (file walk, framework detection), parser (tree-sitter with JS/TS and Python extractors), resolve (call resolver, VS Code definition provider fallback, routes, externals), graph (matcher, analyzer, flows), frontend (app detection, linking screens to HTTP routes), store (SQLite), and llm (brief agent, describer, frontend describer, grouper, gap fill, impact review, Anthropic client, pricing). The scan service runs in the background with cancellation and progress throttled to about 4 updates per second. The LLM stages are skipped if no API key is set. The IncrementalUpdater and a shared parse cache re-parse single files after edits. The parser summary found no routes or frameworks because Codedra is the tool, not an app that uses a web framework.

## Data
One SQLite database file per workspace, accessed through node-sqlite3-wasm (WebAssembly SQLite) in store/store.ts, with migrations. It stores projects, files, scans, nodes, edges, flows, frontend apps, LLM descriptions, brief and token/cost data, and handoff records. Handoff packages are written to .codedra/handoffs/ in the workspace. The brief is stored at BRIEF_PATH, which is defined in briefAgent.ts.

## External services
- **Anthropic API (Claude)**: Writes the app brief and the node and flow descriptions, and runs the impact review. Models are Haiku, Sonnet, Opus and Fable, chosen in Setup. Defaults are Sonnet for the brief and Haiku for descriptions.
- **VS Code API**: Webview panels, the tree view, the status bar, and the definition provider for unresolved calls.
- **Claude Code (terminal)**: Receives the handoff file for a change request.
- **git**: Reads HEAD to record the commit for each scan.

## Conventions
- Comments cite sections of a design spec (for example 'spec §4e'), but the spec isn't in the repo.
- Host code is split by pipeline stage, one folder each.
- Nodes are identified by symbol_key, then given stable UUIDs by the matcher.
- Long-running work emits typed events through an Emit function and honours AbortSignal, with dedicated Cancelled error classes.
- LLM calls use structured JSON schemas with strict additionalProperties: false.
- Descriptions are 1-3 plain sentences in the app's own terms and don't start with 'This function'.
- Shared types and constants for the host and webview live in src/shared.

## Open questions
- No package.json or manifest was found, so commands, settings and activation events can't be confirmed.
- The spec the comments refer to isn't available.
- The exact SQLite table schema wasn't read (see store/migrations.ts).
- The webview's build setup and UI details weren't inspected.
- The parser summary lists 9 unresolved calls and 7 cycles, and the causes weren't investigated.
- Which languages and frameworks Codedra can analyze is only partly known: JS/TS and Python extractors exist, and route support is in resolve/routes.ts and indexer/frameworks.ts.

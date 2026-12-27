# Codedra

A VS Code extension that draws an interactive map of how your app works: the routes a backend answers, the functions each one runs, the databases and services they reach, and the screens in your frontend that call them. Every box carries a plain-English description, so you can stay connected to code that you, your team or an AI agent wrote.

> **Preview.** Codedra is in early release: expect rough edges, and please report problems on the issue tracker.

## What it does

- **Maps your code with a parser, not guesses.** Tree-sitter reads your source and Codedra works out which function calls which, which routes exist, and the full path each request takes ("flows"). This part is free and runs on every save.
- **Describes it in plain English.** With an Anthropic API key, Codedra writes a short brief of the app, then a description of every function, route flow, screen and component. Only new or changed code is described again, so updates are cheap.
- **Groups it into features.** Routes and the code behind them are sorted into named feature groups ("Reviews and comments", "Sign-in and accounts").
- **Connects the frontend to the backend.** Screens and components become boxes, with an arrow for every backend call labelled with what triggers it ("on open", "Post comment") and the route (or message handler) that answers it.
- **Shows your database schema.** Tables, columns and relations are read from your ORM models (never from the live database), and every arrow into a table says whether it reads or writes.
- **Points out problems.** Calls to paths no route handles, routes no screen calls, unused frontend code, tables nothing uses, and cycles.
- **Hands work to Claude Code.** From any box, write a change request; Codedra packages the relevant code and flows and opens Claude Code on it.

## Supported frameworks

### Languages

| Language | Supported |
|---|---|
| TypeScript, JavaScript (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`) | Yes |
| Python | Yes |
| GDScript (`.gd`, Godot games) | Yes |
| Other languages | Counted on the scan screen and skipped |

### Backends (routes and flows)

| Framework | Status |
|---|---|
| **Express** (Node.js) | Supported: `app.get(...)`, `Router()`, `router.route()`, mounted routers, middleware chains |
| **FastAPI** (Python) | Supported: decorators, `APIRouter` prefixes, `Depends(...)` dependencies, middleware |
| **Godot** (GDScript) | Supported: `class_name` and `preload` links between scripts, typed variables, signal connections, `@rpc` functions. The engine's callbacks (`_ready`, `_process`, `_input`…), signal handlers and `@rpc` functions are the entry points, shown as `EVENT` and `RPC` boxes. Scenes (`.tscn`) and autoloads aren't read yet |
| Koa, Fastify, NestJS, Hono, Next.js API routes | Detected and reported on the scan screen, not mapped yet |
| Django, Flask, Starlette, Sanic, Tornado, aiohttp | Detected and reported on the scan screen, not mapped yet |

### Frontends (screens, components and their backend calls)

| Framework | Status |
|---|---|
| **React** (web) | Supported |
| **React Native** (including Expo) | Supported |
| **React Navigation** | Supported: screens come from `Stack.Screen`, `Tab.Screen` and other navigators |
| **React Router** | Supported: `<Route>`, `<Routes>`, `createBrowserRouter` and nested route objects |
| Apps with no navigation library Codedra can read | Screens are suggested by name (`*Screen`, `*Page`) or folder (`screens/`, `pages/`) |
| Next.js and Expo Router (screens from file names), Vue, Angular | Not yet |

Backend calls are found when they use **`fetch`** or **`axios`**, directly or through your own helper functions (`api.get(...)`, `request(...)`). URLs built from template strings and base-URL constants are followed. The frontend and backend need to be in the same workspace.

### VS Code extensions (messages and commands)

For apps whose halves talk through messages instead of HTTP. VS Code extensions are supported:

| What | How it shows on the map |
|---|---|
| Messages a webview panel sends to its extension (`acquireVsCodeApi().postMessage(...)`, directly or through your own helper such as `request('scan.start')`) | A backend call from the screen, labelled with its trigger, to the handler that answers it |
| Handlers: a table keyed by message name (`{ 'scan.start': (p) => … }`), a `switch (msg.type)`, or `if (msg.type === '…')` on the extension side | An entry point with an **MSG** tag in the routes column, with its own flow |
| Commands registered with `vscode.commands.registerCommand` | An entry point with a **CMD** tag, named by its title from `package.json` ("Codedra: Rescan") |
| Messages the extension sends back that a screen listens for | Listed in the **CodedraMap** sidebar view under **Listens for** |
| A separate panel or sidebar view with its own root component | A screen of its own |

Messages sent but not handled, and handlers nothing sends, are reported like unmatched HTTP calls. Look-alikes are ignored: Redux and `useReducer` actions, translation keys, logging, Node and DOM events, `window.parent.postMessage`, and VS Code's built-in commands.

Electron, browser extensions, Socket.IO and web workers are planned next.

### Database schema

Codedra reads the schema from your models, so it needs no connection string and never touches the database. The map labels it "schema from code": it's what the code declares, which can differ from production if a migration hasn't run.

| ORM | Read from |
|---|---|
| **SQLAlchemy** (including Flask-SQLAlchemy) | Classes whose bases reach a declarative base (`DeclarativeBase`, `declarative_base()`, `db.Model`): `mapped_column`, `Column`, `ForeignKey`, `relationship`, `__tablename__`, `__table_args__`, mixins and abstract bases, and `Table(...)` objects |
| **SQLModel** | Classes with `table=True`: `Field`, `Relationship` |
| **Prisma** | `.prisma` files: models, fields, `@relation`, `@map` / `@@map`, `@@unique` / `@@index`, and the datasource provider |
| TypeORM, Sequelize, Mongoose, Django, `.sql` files | Not yet |

Each database gets a box on the right of the Groups view; click it twice to see its tables, with their columns, keys and the links between them. Relations joined in code with no foreign key are drawn dashed. Look-alikes such as Pydantic schemas, dataclasses and SQLModel classes without `table=True` are never treated as tables.

### Databases and outside services

Calls to these show up as their own boxes at the end of a flow:

| Kind | Recognised |
|---|---|
| ORMs and query builders | Prisma and SQLAlchemy (with the table each query reads or writes), Sequelize, TypeORM, Knex |
| Database clients | PostgreSQL (`pg`, `postgres`, `psycopg`, `asyncpg`), MySQL, MongoDB (`mongodb`, `mongoose`, `pymongo`, `motor`), Redis, SQLite |
| Services | Stripe, Firebase, Supabase, AWS, OpenAI, Anthropic, Twilio, SendGrid, Resend, Nodemailer, Slack, GitHub (Octokit), Google sign-in, OAuth (Expo) |
| Queues and messaging | Bull, BullMQ, Kafka, RabbitMQ |
| Outbound HTTP from the backend | axios, node-fetch, got, undici, httpx, requests, aiohttp |

## Requirements

- VS Code 1.90 or later.
- An [Anthropic API key](https://console.anthropic.com/) for descriptions, the app brief and feature groups. Without one, Codedra still draws the full map from the parser, with no descriptions.
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) for "Ask for a change" (optional: without it, the request is copied to the clipboard for any coding agent).

## Using it

1. Open your project in VS Code.
2. Run **Codedra: Open Map** (or click the Codedra icon in the activity bar).
3. Add an Anthropic API key when asked, or skip it to get the parser map only. Pick the models (Sonnet for the app brief, Haiku for descriptions by default).
4. On the scan screen, check the detected frameworks and untick folders you don't want mapped, then start the scan.

On the map:
- **Groups** is the starting view: screens on the left, feature groups in the middle, databases on the right, with arrows for the calls between them.
- **Click a box once** to see its description and light up everything connected to it. **Click it again** to zoom in: a group opens, a screen shows end to end, a route shows its flow, a database shows its tables, and any other box (a table included) shows everything connected to it. **← Back** returns. Double-click opens the code.
- The **CodedraMap** view in the sidebar shows the selected box: description, inputs and outputs, callers and callees, the flows it's part of, and its code.
- Saving a file updates the map's structure straight away. **Update** describes what's new or changed, and a line under the toolbar shows each step and then how it went; **Rescan** scans the whole workspace again.

## Walkthroughs

Ask the agent how something works ("How does placing an order work?") and it answers on the map as well as in chat. It opens the map, lights the path, fades everything else, numbers the steps and runs dots along the arrows. A panel lists each step with a short note. It plays like slides: **Play** moves through the steps, or pick one, or use **Back** and **Next** (or the left and right arrow keys). Each slide shows what happens there and example data, and a packet travels along the arrow that brings the data. The example data is made up by the agent to illustrate, not captured from your app. **Close** (or Escape) gets your map back.

The steps are checked against the map, without an AI call:
- A step that no arrow joins to an earlier one is marked **not confirmed by the parser**. No arrow is drawn for it.
- A link the AI inferred is labelled as inferred.
- A screen's call made from inside one of its components is shown through that component.

While a walkthrough is open, plan and change highlighting are hidden. A walkthrough only changes what's displayed, so it works in plan mode and needs no approval. It isn't saved: reloading VS Code closes it. Sessions started before this version don't have the tool, so start a new one.

**Uncommitted changes:** click **Walk me through uncommitted changes** above the map, and the agent shows them as a walkthrough. It sends the diff (up to about 40,000 characters; files that may hold secrets are left out) to the model, uses your Anthropic API key, and runs in plan mode, so it can't change anything.

## Using the map from Claude Code (MCP)

While VS Code is open, Claude Code and other MCP clients on the same computer can read the map and show walkthroughs on it. It is off until you turn it on.

1. Open the project in VS Code and scan it.
2. Click **Connect Claude Code** at the top of the **CodedraMap** sidebar view (or run **Codedra: Connect Claude Code**). It turns on `codedra.mcp.enabled`, starts the server, and either sets Claude Code up for this folder or copies the command so you can.
3. Start a new Claude Code session in the folder (or run `/mcp` in an open one) and ask, for example, "Use Codedra to show me how placing an order works."

The copied command looks like this:

```sh
claude mcp add --transport http codedra http://127.0.0.1:<port>/mcp --header "Authorization: Bearer <token>"
```

| Tool | What it gives |
|---|---|
| `map_search` | Boxes matching a few words |
| `map_get_node` | One box: what it does, where its code is, what calls it and what it calls |
| `map_get_flow` | A route's flow, step by step |
| `map_impact` | What a change could affect, and the calls the parser couldn't follow there |
| `map_changes` | How the map differs from your branch on GitHub |
| `map_get_selection` | The box you have selected on the map |
| `map_show` | A walkthrough on the map |

None of them edits files, runs commands, changes the map or makes an AI call.

**What a connected agent can see:** the names and kinds of boxes, file paths and line numbers, function signatures, the text of calls (short pieces of your code), descriptions with their inputs and outputs, database tables and columns, feature groups, screens and their actions, and what has changed. Whole files aren't sent, though the agent may be able to read them itself. Text that looks like an API key is blanked. Whatever the agent reads goes to the model it uses.

**Security:** the server listens only on `127.0.0.1`, needs a random token on every request and refuses requests from web pages. The token is kept in VS Code's secret storage; Claude Code keeps its copy in its own settings in your home folder, not in the repo. Don't share the command or commit it. To stop the server, turn off `codedra.mcp.enabled`.

**Restarts and windows:** each project keeps its own port and token, so the connection still works after VS Code restarts. If Claude Code lost it while VS Code was closed, run `/mcp` and reconnect. Each window serves its own project (the first folder, in a multi-root workspace), so several can be open at once. If another program has taken the port, Codedra moves to a new one and asks you to connect again. With no scan yet, the tools say so.

## The `.codedra` folder

Codedra keeps a few files in your repo, meant to be committed and shared:

| File | What it's for |
|---|---|
| `.codedra/app-brief.md` | The app brief: what the app is for, its parts and its vocabulary. Sent as background with every description. Edit it freely; Codedra never overwrites it. Edits apply to code described afterwards. |
| `.codedra/.codedraignore` | Files and folders to leave off the map, in `.gitignore` syntax (for example test apps, scripts or generated code). Saving it updates the map. |
| `.codedra/handoffs/` | Change requests sent to Claude Code. Git-ignored. |

The map itself is stored in VS Code's workspace storage, not in your repo.

## Cost and privacy

- The parser map costs nothing and never leaves your machine, unless you connect an agent to it (see above).
- Descriptions use your own Anthropic API key, stored in VS Code's secret storage. To write them, Codedra sends the code of each function (with its callers, callees and the app brief) to Anthropic's API, and nowhere else. Each function is described once, and again only when its code changes. Grouping is one call per scan for new routes.
- Files that may hold secrets (`.env`, keys, certificates) are never read or sent.
- Codedra collects no usage data.

## Building from source

Requirements: Node.js 20+ and VS Code 1.90+.

```bash
npm install
npm run build        # bundle the extension and the webview into dist/
npm test             # vitest
npm run typecheck
```

Press **F5** in VS Code to start an Extension Development Host. `.vscode/launch.json` has configurations for the Express fixture, a sibling `music_mobile_app` folder, and this repo itself (through a workspace file, since VS Code won't open one folder in two windows).

Other scripts:

| Script | What it does |
|---|---|
| `npm run map -- <folder>` | Builds the parser map for a folder and prints it (routes, flows, screens, database schema, findings). No API calls. |
| `npm run llm-smoke` | Checks the API connection with a few small calls (uses your API key). |
| `npm run fetch-grammars` | Downloads the tree-sitter grammars into `grammars/`. |
| `npm run package` | Builds a `.vsix` with `vsce`. |
| `npm run notices` | Rewrites `THIRD_PARTY_NOTICES.md` from the licenses of the bundled packages. Run it after changing dependencies. |

### Layout

| Folder | Contents |
|---|---|
| `src/extension.ts` | Activation, commands, file watchers |
| `src/host/mcp/` | The MCP server for other agents |
| `src/host/indexer/` | Walks the workspace, applies ignore rules, detects frameworks |
| `src/host/parser/` | Tree-sitter extraction for JavaScript, TypeScript, Python and GDScript |
| `src/host/resolve/` | Call resolution, route detection, databases and services |
| `src/host/frontend/` | Screens, components and their backend calls |
| `src/host/messages/` | Message handlers and commands as entry points |
| `src/host/schema/` | Database schema read from SQLAlchemy, SQLModel and Prisma models |
| `src/host/graph/` | Graph analysis (cycles, layers) and flows |
| `src/host/llm/` | App brief, gap fill, descriptions, impact review, grouping |
| `src/host/store/` | SQLite storage and migrations |
| `src/host/scan/` | Full scans and incremental updates |
| `webview/src/` | The React UI: map, sidebar and setup screens |
| `fixtures/` | Small Express, FastAPI, React Native, React, VS Code extension and Godot apps the tests scan |
| `test/` | Tests |

## License

MIT, see [LICENSE](LICENSE). Codedra includes third-party software under its own licenses, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

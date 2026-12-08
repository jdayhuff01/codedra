# Changelog

## 0.1.0 (Preview)

First release.

- An interactive code map of Express and FastAPI backends: every route, the functions it runs, and the databases and services it reaches, with each request's full path ("flows").
- React and React Native frontends: screens and components as boxes, with an arrow for every backend call labelled with what triggers it.
- VS Code extensions: webview messages and commands as entry points.
- Database schema read from SQLAlchemy, SQLModel and Prisma models (never from the live database), with reads and writes marked on every arrow into a table.
- Plain-English descriptions, an app brief and feature groups, written with your own Anthropic API key. Only new or changed code is described again.
- Findings: calls no route answers, routes no screen calls, unused frontend code, unused tables, and cycles.
- Ask for a change from any box: Codedra packages the code and context and opens Claude Code on it.

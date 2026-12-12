# DevMate AI

DevMate AI is a local developer assistant for inspecting a project without changing it. Use the dashboard to explore the project, run read-only tools, or ask Gemini a question. The same eight tools are available to a standalone Model Context Protocol (MCP) client without the dashboard, API, or a Gemini key.

## Architecture

| Component | Location | Responsibility |
| --- | --- | --- |
| Web dashboard | `apps/web/` | React and Vite frontend for project selection, tool results, chat, and evidence review. |
| Local API | `apps/api/` | Express server on loopback. Manages project sessions, MCP clients, approvals, and backend-only Gemini requests. |
| MCP server | `src/` | TypeScript server using standard input/output (stdio). Each API project session launches a child process scoped to the selected directory. |
| Shared types | `shared/` | Tool activity records used by the API and dashboard. |

The browser talks to the API. The API talks to the MCP child over stdio and, for AI requests, to Gemini. A manual tool call does not need Gemini.

## Tools

| MCP tool | What it does |
| --- | --- |
| `get_project_info` | Returns the project name, absolute path, entry counts, and a directory tree without reading file contents. |
| `search_code` | Finds literal text in eligible source files, optionally in one file or with surrounding lines. |
| `find_todos` | Finds supported task markers in comments and reports their paths and line numbers. |
| `find_references` | Locates textual occurrences of an identifier; these are candidate references, not compiler-resolved symbols. |
| `analyze_dependencies` | Lists direct dependencies declared in a `package.json`, grouped by dependency type. Does not install packages. |
| `check_project_scripts` | Lists declared package scripts with redacted command previews. Does not execute scripts. |
| `git_status` | Summarizes working-tree and index changes for a selected repository root. |
| `git_history` | Shows bounded recent commit history from `HEAD`, without patches. |

## Prerequisites and installation

- **Node.js:** use Node **24.12 or newer in the 24.x line** for a consistent workspace setup. Verified environment: Node 24.19.0 and npm 11.17.0 on Windows. The API declares `>=22.9.0`; locked Vite and its React plugin require `^20.19.0 || >=22.12.0`, so Node 20 and Node 22.9 alone do not satisfy the full app. Some optional platform dependencies in the lockfile have stricter engines (including `^22.20 || ^24.12 || >=25`).
- **npm** with workspace support. Run commands below from the repository root. In PowerShell, use `npm.cmd` if local policy blocks the `npm` script.
- **Git** on an absolute `PATH` entry outside the inspected project for status and history.

Install all workspaces from the checked-in lockfile:

```sh
npm ci
```

## Configuration

No key is required to browse a project or run its tools. For Gemini chat, create `apps/api/.env` from [`apps/api/.env.example`](apps/api/.env.example) **only if you do not already have a local file**. Set `GEMINI_API_KEY` there; set `GEMINI_MODEL` only to override the backend default (`gemini-3.5-flash-lite`). Restart the API after changing these settings. The API workspace start script loads its own optional `.env`, not a file at the repository root.

The frontend uses `http://127.0.0.1:4317` as its default backend API base URL. The dashboard itself runs at `http://127.0.0.1:5173`. Its optional `VITE_API_BASE_URL` setting is a public loopback origin, without `/api`. Never put credentials in frontend configuration or any `VITE_` variable. Keep local environment files out of version control.

## Start the full application

First build the workspace, including the root MCP entry point that the API launches:

```sh
npm run build --workspaces --include-workspace-root
```

Then run **two processes**, in separate terminals at the repository root:

| Terminal | Command | Local address |
| --- | --- | --- |
| 1 — API | `npm run start --workspace @devmate/api` | Health: <http://127.0.0.1:4317/api/health> |
| 2 — frontend | `npm run dev --workspace @devmate/web` | Dashboard: <http://127.0.0.1:5173> |

Open the dashboard using the exact `127.0.0.1` address above; it is the allowed cross-origin frontend. Connect an absolute local project directory. Filesystem roots and network shares are not supported selections. To serve the built frontend instead of the dev server, run `npm run preview --workspace @devmate/web` in terminal 2.

To stop, close the project session, then press **Ctrl+C** in each terminal. The API handles shutdown signals and closes its managed sessions and MCP children. Closing the browser tab alone does not stop the servers.

### Standalone MCP

At the root, `npm run build` compiles **only the MCP server** and `npm start` runs it on **stdio**, not HTTP. Neither starts the API or dashboard. For a stdio MCP host, configure the command as `node`, the argument as the absolute path to this installation's `dist/index.js`, and the host-provided environment variable `DEVMATE_TARGET_DIR` as the absolute directory to inspect. Without it, the target defaults to the process working directory. Stop the server by disconnecting the host or pressing Ctrl+C if launched interactively.

## What Gemini receives

1. **Sending a chat message sends your question to Gemini.** Any previous question or answer excerpt you explicitly select as follow-up context is user-supplied text and goes with it. Do not paste secrets. Tool descriptions and generation instructions can accompany the request.
2. Gemini may propose a tool call. The API validates it and runs the read-only tool **locally**. You see the tool, its arguments, and a bounded preview. Approval gates **sharing the evidence**, not local execution.
3. **Each result requires explicit approval** before its preview can be included in a Gemini follow-up. Review the actual text: paths, snippets, and commit messages may be sensitive. Rejecting a result or letting its five-minute approval expire does not send that result. Earlier approval does not authorize a new result.

This workflow belongs to DevMate’s API and dashboard. A separate MCP host that calls the standalone server receives the result directly and controls its own sharing policy.

## Checks

Build before testing: root and API tests import compiled `dist` modules, and API integration tests launch the built MCP server. The root and web packages do not define an npm `test` script.

| Scope | Typecheck | Build | Tests |
| --- | --- | --- | --- |
| Root MCP | `npm run typecheck` | `npm run build` | `node --test test/*.test.mjs` |
| API | `npm run typecheck --workspace @devmate/api` | `npm run build --workspace @devmate/api` | `npm test --workspace @devmate/api` |
| Web | `npm run typecheck --workspace @devmate/web` | `npm run build --workspace @devmate/web` | `npm exec -- tsx --tsconfig apps/web/tsconfig.json --test apps/web/test/*.test.mjs` |

To typecheck or build all three packages at once, run `npm run typecheck --workspaces --include-workspace-root` or `npm run build --workspaces --include-workspace-root`. The tests use fixtures and mocked AI responses; a provider key is not required.

## Security boundaries and limitations

- Sessions and pending approvals live in API memory. Restarting the API loses them; reconnect the project to continue. The API is intended for local use, not as a remotely exposed multi-user service.
- Source searches exclude sensitive names and ignored directories. `find_todos` and `search_code` cap reads at 1 MiB per file and 25 MiB per scan, counting bytes even when a changed file is discarded. These filters do not guarantee that otherwise ordinary source files contain no secrets.
- Canonical paths, single-link regular files, and before/after identity and metadata checks reduce risks from junctions, symlinks, growth, and replacement. These checks are separate filesystem operations, not an atomic snapshot of a concurrently changing tree.
- Both Git entry points use an executable outside the target, restrict the child environment, and check local config keys before status or history. Unsupported helper/filter/diff settings can cause even a legitimate repository to be refused. The preflight and the Git operation are separate processes: concurrent config replacement is not ruled out. The selected Git installation must be trusted.
- Release verification was performed on Windows. POSIX filesystem flags, link behavior, and process shutdown have not been verified for this release.

See the [release inventory](RELEASE-INVENTORY.md) for the pending source, tests, configuration, and excluded experiments.

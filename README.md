# DevMate AI

**Explore a codebase locally. Choose what Gemini gets to see.**

![React](https://img.shields.io/badge/React-19-087EA4) ![TypeScript](https://img.shields.io/badge/TypeScript-3178C6) ![Node.js](https://img.shields.io/badge/Node.js-417E38) ![Express](https://img.shields.io/badge/Express-5-333333) ![MCP](https://img.shields.io/badge/Protocol-MCP-5646A4) ![Gemini](https://img.shields.io/badge/Google-Gemini-4968C9)

When you join an unfamiliar project, even a simple question like “Where is this error raised?” can mean switching between file searches, manifests, and Git history. DevMate AI brings those checks into one dashboard. Run any of its eight read-only tools yourself, or ask Gemini to suggest a check and review the result before sharing it.

[Screenshots](#screenshots) · [Architecture](#architecture) · [Tool reference](#mcp-tool-reference) · [Run locally](#prerequisites-and-installation)

## Screenshots

**Tool library** — inspect the eight tools available for a connected project and choose one to run.

![Eight read-only MCP tools arranged in the DevMate tool library](docs/screenshots/tools.png)

**Project chat** — start with a question about references, history, or dependencies. The composer explains what will be sent to Gemini.

![AI Chat empty state with example questions and the evidence-sharing notice](docs/screenshots/ai-chat-empty-state.png)

<!-- Dashboard capture: enable this image only after the local project path has been redacted.
![Project dashboard with connection status and project actions](docs/screenshots/dashboard.png)
-->

## Key features

- **Local inspection:** connect a directory and explore its structure, source, manifests, and Git metadata. Manual tools work without an AI key.
- **Controlled tool selection:** Gemini can answer directly or propose a read-only check. The API validates the request against the available tools.
- **Evidence review:** see the tool, arguments, and result preview. Each result needs its own approval before it can be shared.
- **Tool activity and recovery:** track what was proposed, executed locally, reviewed, or sent. The UI can retrieve a still-pending approval from a live session without rerunning the tool.
- **Explicit follow-ups:** select a previous question or a passage to accompany a new question. Selection does not grant approval for new tool results.
- **Readable answers:** chat renders Markdown headings, emphasis, lists, inline code, and fenced code blocks; evidence previews remain plain text.

## Architecture

The React/Vite dashboard talks to an Express API on loopback. For each project session the API acts as an MCP client, launching a local TypeScript MCP server over standard input/output (stdio). Only the backend calls the Gemini API. The diagram follows a chat turn that needs project evidence:

```mermaid
sequenceDiagram
    participant UI as React dashboard
    participant API as Local Express API and MCP client
    participant MCP as Local MCP server
    participant AI as Google Gemini
    UI->>API: Question and explicitly selected context
    API->>AI: Question, selected context, tool declarations
    AI-->>API: Proposed tool and arguments
    API->>MCP: Validate and invoke tool over stdio
    MCP->>MCP: Inspect selected project locally
    MCP-->>API: Read-only result
    API-->>UI: Bounded preview for review
    alt User approves
        UI->>API: Approve this preview
        API->>AI: Include approved preview in follow-up
        AI-->>API: Answer or another tool proposal
        API-->>UI: Answer when ready
    else User rejects or approval expires
        API-->>UI: End turn without sharing this preview
    end
```

## MCP tool reference

| Tool | What it returns | How to interpret it |
| --- | --- | --- |
| `get_project_info` | Project name, absolute path, entry counts, and a directory tree. | Maps structure without reading file contents. |
| `search_code` | Literal matches with relative paths and line numbers; optionally search one file or include surrounding lines. | Useful for locating a specific error message or expression. |
| `find_todos` | Supported task markers such as `TODO` and `FIXME` in comments, with paths and line numbers. | Finds explicit annotations, not inferred bugs. |
| `git_status` | Branch and working-tree/index status, including staged, modified, and untracked paths. | Describes current changes at a repository root; does not return patch contents. |
| `git_history` | Bounded recent commit metadata from `HEAD`, newest first. | Commit messages describe intent; they do not establish what a diff changed. |
| `analyze_dependencies` | Direct dependencies grouped as declared in one `package.json`. | Declared ranges are not proof of installed versions. |
| `check_project_scripts` | Script names and command previews with sensitive values redacted. | Inspects declarations without running project scripts. |
| `find_references` | Textual whole-identifier matches in eligible files. | Candidates can include declarations, strings, comments, or unrelated symbols with the same name. |

## Security and privacy

**Questions go to Gemini; local tool results do not go automatically.** A chat request includes the text you submit and any follow-up context you explicitly select. If Gemini requests evidence, the tool runs locally first. You then have five minutes to approve or reject a preview of up to 4,096 UTF-16 code units. Approval authorizes sharing that preview, not the entire file or future results.

- The API binds to loopback and checks request hosts and browser origins. The Gemini key stays on the backend.
- Tools are read-only. There is no arbitrary shell tool or project-script execution. Git commands use an executable outside the inspected project and a restricted environment.
- Source searches skip sensitive names and ignored directories. `search_code` and `find_todos` limit reads to 1 MiB per file and 25 MiB per scan, including bytes read from files later discarded. Ordinary source and commit messages can still contain secrets; review the preview itself.
- Approval is a property of the DevMate API and dashboard. An independent MCP host receives tool results directly and sets its own sharing policy.

## Technology stack

| Layer | Technologies |
| --- | --- |
| Interface | React, TypeScript, Vite, Tailwind CSS, `markdown-to-jsx` |
| Local services | Node.js, Express, Zod validation, MCP client and server SDKs |
| AI | Google Gen AI SDK and Gemini API, called from the backend |
| Verification | Node.js test runner, TypeScript checks, Vite production build |

## Repository structure

```text
apps/web/          React dashboard, chat, and frontend tests
apps/api/          Express API, MCP sessions, Gemini agent, and API tests
src/tools/         Eight standalone MCP tool implementations
src/utils/         Shared file, path, manifest, and Git safeguards
src/index.ts       Stdio MCP server entry point
shared/            Tool activity types shared by API and web
test/              MCP tool regression tests
docs/screenshots/  Product screenshots
```

## Prerequisites and installation

- **Node.js:** use Node **24.12 or newer in the 24.x line** for a consistent workspace setup. Verified environment: Node 24.19.0 and npm 11.17.0 on Windows. The API declares `>=22.9.0`; locked Vite and its React plugin require `^20.19.0 || >=22.12.0`, so Node 20 and Node 22.9 alone do not satisfy the full app. Some optional platform dependencies in the lockfile have stricter engines (including `^22.20 || ^24.12 || >=25`).
- **npm** with workspace support. Run commands below from the repository root. In PowerShell, use `npm.cmd` if local policy blocks the `npm` script.
- **Git** on an absolute `PATH` entry outside the inspected project for status and history.

Install all workspaces from the checked-in lockfile:

```sh
npm ci
```

## Backend configuration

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

## Tests, typechecks, and builds

Build before testing: root and API tests import compiled `dist` modules, and API integration tests launch the built MCP server. The root and web packages do not define an npm `test` script.

| Scope | Typecheck | Build | Tests |
| --- | --- | --- | --- |
| Root MCP | `npm run typecheck` | `npm run build` | `node --test test/*.test.mjs` |
| API | `npm run typecheck --workspace @devmate/api` | `npm run build --workspace @devmate/api` | `npm test --workspace @devmate/api` |
| Web | `npm run typecheck --workspace @devmate/web` | `npm run build --workspace @devmate/web` | `npm exec -- tsx --tsconfig apps/web/tsconfig.json --test apps/web/test/*.test.mjs` |

To typecheck or build all three packages at once, run `npm run typecheck --workspaces --include-workspace-root` or `npm run build --workspaces --include-workspace-root`. The tests use fixtures and mocked AI responses; a provider key is not required.

**Reported Windows verification:** root **21/21**, API **30/30**, and web **4/4** tests passed. Typechecks and production builds passed for all three packages. These results used an existing installation; they do not verify a fresh `npm ci`.

## Known limitations

- Sessions and pending approvals live in API memory; there is no persistent database. Restarting the API loses session state. Recovery works only while the original session is live.
- Canonical paths, single-link regular files, and before/after identity and metadata checks reduce risks from junctions, symlinks, growth, and replacement. These checks are separate filesystem operations, not an atomic snapshot of a concurrently changing tree.
- Both Git entry points use an executable outside the target, restrict the child environment, and check local config keys before status or history. Unsupported helper/filter/diff settings can cause even a legitimate repository to be refused. The preflight and the Git operation are separate processes: concurrent config replacement is not ruled out. The selected Git installation must be trusted.
- Release verification was performed on Windows. POSIX filesystem flags, link behavior, and process shutdown have not been verified for this release.

## Future improvements

Potential next steps are to verify filesystem and shutdown behavior on Linux and macOS, and to exercise the clean-install workflow in CI. These are future checks, not claims of current platform support.

## Who it is for

DevMate AI is for developers onboarding to a repository, tracing an unfamiliar identifier, or reviewing a change. Start with the tool library when you know what to look for; use chat when you want help choosing the next check and interpreting the evidence.

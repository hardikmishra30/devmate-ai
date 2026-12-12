# Release preparation inventory

Scope: modified tracked files and untracked, non-ignored files in the release-preparation working tree. `M` means tracked and modified; `?` means untracked. This is a classification for review, not a staging manifest or a list of all files needed for a clean checkout. Unchanged tracked files remain part of the project.

## 1. Required DevMate application source

```text
M apps/api/src/app.ts
M apps/api/src/sessions.ts
? apps/api/src/ai/agent.ts
? apps/api/src/ai/gemini.ts
M apps/web/src/App.tsx
M apps/web/src/api.ts
M apps/web/src/styles.css
M apps/web/src/useWorkspace.ts
? apps/web/src/components/ToolActivityList.tsx
? apps/web/src/followUp.ts
? apps/web/src/pages/Chat.tsx
? shared/tool-activity.d.ts
M src/tools/find-todos.ts
M src/tools/git-history.ts
M src/tools/git-status.ts
M src/tools/search-code.ts
M src/types/index.ts
M src/utils/git.ts
? src/utils/source-reader.ts
```

## 2. Required tests

```text
M apps/api/test/api.test.mjs
? apps/api/test/agent.test.mjs
? apps/api/test/gemini.test.mjs
? apps/api/test/git-safety.test.mjs
? apps/web/test/follow-up.test.mjs
? apps/web/test/tool-activity.test.mjs
? test/find-todos.test.mjs
? test/search-code.test.mjs
```

## 3. Documentation and run configuration

```text
M apps/api/package.json
M package-lock.json
? apps/api/.env.example
? README.md
? RELEASE-INVENTORY.md
```

The API manifest and workspace lockfile belong together. The API example is a public template for an optional local configuration file. The inventory is release-review documentation, not a runtime dependency.

## 4. Experimental or temporary — exclude from release

```text
? experiments/appcontainer/Gate.cs
? experiments/appcontainer/probe.cjs
? experiments/appcontainer/run.ps1
? experiments/babel-security-gate.mjs
? experiments/ts7-isolation.mjs
```

These isolation and tooling experiments are not required for installation, builds, tests, or startup. Leave them in place outside the release. Ignored local environment files, backups (`src-backup/`), installed dependencies (`node_modules/`), and generated `dist/` trees are not working-tree release inputs.

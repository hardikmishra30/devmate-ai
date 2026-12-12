// The git_status tool: reports the Git status of the target project. Read-only.
//
// It runs exactly two Git commands, `git rev-parse` and `git status`, and never anything that
// could change the repository (no add, commit, checkout, reset, pull, push, or config changes).
// It returns file NAMES only, never file contents.
//
// Safety summary (details are next to the code that does each thing):
//   * Git is started with execFile and an argument array, never through a shell.
//   * Git is located by us, from absolute PATH entries only, and run by absolute path.
//   * Git gets a small allow-list of environment variables, so secrets are not passed to it.
//   * `--no-optional-locks` stops `git status` from refreshing (writing) .git/index.
//   * The target directory must itself be the repository root, so nothing outside it is listed.

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { DevMateError } from '../types/index.js';
import { describeNotARepository, locateGit, logGitFailure, printable, probeRepository, runGit } from '../utils/git.js';
import type { NotARepositoryKind } from '../utils/git.js';
import { resolveTargetRoot } from '../utils/path-security.js';
import { textResult } from '../utils/tool-result.js';

// ---------------------------------------------------------------------------
// Limits and Git settings
// ---------------------------------------------------------------------------

const MAX_STATUS_OUTPUT_BYTES = 8 * 1024 * 1024; // `git status` output larger than this is an error

/** How `git status` wants its "output too large" error worded (see runGit in utils/git.ts). */
const STATUS_OVERSIZE = {
    reason: 'too many changed or untracked files',
    advice: 'Consider adding a .gitignore entry for generated folders.'
} as const;
const DEFAULT_MAX_FILES_PER_CATEGORY = 100;
const MAX_ALLOWED_FILES_PER_CATEGORY = 500;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type ChangeKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'typechange';

interface BranchInfo {
    name: string | undefined; // undefined when HEAD is detached
    detached: boolean;
    commit: string | undefined; // full commit id; undefined in a repository with no commits
    hasCommits: boolean;
    upstream: string | undefined;
    ahead: number | undefined;
    behind: number | undefined;
}

/** A tracked file with a change in the index ("staged") and/or the working tree. */
interface TrackedChange {
    path: string;
    originalPath: string | undefined; // set for renames and copies
    index: ChangeKind | undefined; // staged change, if any
    worktree: ChangeKind | undefined; // not-yet-staged change, if any
}

interface Conflict {
    path: string;
    description: string;
}

interface ParsedStatus {
    branch: BranchInfo;
    changes: TrackedChange[];
    untracked: string[];
    conflicts: Conflict[];
}

/** What inspectGitStatus() found. A "discriminated union": `kind` tells you which shape you have. */
type GitStatusOutcome =
    | { kind: NotARepositoryKind }
    | { kind: 'repository'; status: ParsedStatus; expandedUntracked: boolean };

// ---------------------------------------------------------------------------
// Running Git safely
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Parsing `git status --porcelain=v2 --branch -z`
// ---------------------------------------------------------------------------

function malformedOutput(): DevMateError {
    return new DevMateError('UNEXPECTED', 'Git returned status output in an unexpected format.');
}

const CHANGE_KINDS: Readonly<Record<string, ChangeKind>> = {
    M: 'modified',
    T: 'typechange',
    A: 'added',
    D: 'deleted',
    R: 'renamed',
    C: 'copied'
};

/** Git's two-letter codes for merge conflicts, in plain words. */
const CONFLICT_DESCRIPTIONS: Readonly<Record<string, string>> = {
    DD: 'both deleted',
    AU: 'added by us',
    UD: 'deleted by them',
    UA: 'added by them',
    DU: 'deleted by us',
    AA: 'both added',
    UU: 'both modified'
};

/** One letter of Git's "XY" status code. "." means "no change". */
function kindFromCode(code: string): ChangeKind | undefined {
    return code === '.' ? undefined : (CHANGE_KINDS[code] ?? 'modified');
}

/**
 * Splits off the first `count` space-separated fields and returns the rest untouched.
 * The rest is the file path, which may itself contain spaces, so it must not be split.
 */
function splitLeadingFields(record: string, count: number): { fields: string[]; rest: string } | undefined {
    const fields: string[] = [];
    let start = 0;
    for (let field = 0; field < count; field += 1) {
        const space = record.indexOf(' ', start);
        if (space === -1) {
            return undefined;
        }
        fields.push(record.slice(start, space));
        start = space + 1;
    }
    return { fields, rest: record.slice(start) };
}

function applyBranchHeader(record: string, branch: BranchInfo): void {
    const value = (prefix: string): string => record.slice(prefix.length);

    if (record.startsWith('# branch.oid ')) {
        const oid = value('# branch.oid ');
        branch.hasCommits = oid !== '(initial)';
        branch.commit = branch.hasCommits ? oid : undefined;
    } else if (record.startsWith('# branch.head ')) {
        const head = value('# branch.head ');
        branch.detached = head === '(detached)';
        branch.name = branch.detached ? undefined : head;
    } else if (record.startsWith('# branch.upstream ')) {
        branch.upstream = value('# branch.upstream ');
    } else if (record.startsWith('# branch.ab ')) {
        const match = /^\+(\d+) -(\d+)$/.exec(value('# branch.ab '));
        if (match) {
            branch.ahead = Number(match[1] ?? '0');
            branch.behind = Number(match[2] ?? '0');
        }
    }
}

/**
 * Record types in porcelain v2 (fields before the path, separated by spaces):
 *   "# ..."  branch header
 *   "1 XY sub mH mI mW hH hI <path>"                          changed file        (8 fields)
 *   "2 XY sub mH mI mW hH hI Xscore <path>" NUL "<old path>"   renamed or copied   (9 fields)
 *   "u XY sub m1 m2 m3 mW h1 h2 h3 <path>"                     merge conflict      (10 fields)
 *   "? <path>"                                                 untracked
 *   "! <path>"                                                 ignored (never requested)
 */
function parseStatusOutput(output: string): ParsedStatus {
    const branch: BranchInfo = {
        name: undefined,
        detached: false,
        commit: undefined,
        hasCommits: true,
        upstream: undefined,
        ahead: undefined,
        behind: undefined
    };
    const changes: TrackedChange[] = [];
    const untracked: string[] = [];
    const conflicts: Conflict[] = [];

    const records = output.split('\0');
    for (let position = 0; position < records.length; position += 1) {
        const record = records[position];
        if (record === undefined || record === '') {
            continue;
        }

        if (record.startsWith('# ')) {
            applyBranchHeader(record, branch);
        } else if (record.startsWith('1 ')) {
            const parts = splitLeadingFields(record, 8);
            if (parts === undefined) throw malformedOutput();
            const code = parts.fields[1] ?? '..';
            changes.push({
                path: parts.rest,
                originalPath: undefined,
                index: kindFromCode(code.charAt(0)),
                worktree: kindFromCode(code.charAt(1))
            });
        } else if (record.startsWith('2 ')) {
            const parts = splitLeadingFields(record, 9);
            const originalPath = records[position + 1];
            if (parts === undefined || originalPath === undefined) throw malformedOutput();
            position += 1; // the old path is the NEXT record; we have just consumed it
            const code = parts.fields[1] ?? '..';
            changes.push({
                path: parts.rest,
                originalPath,
                index: kindFromCode(code.charAt(0)),
                worktree: kindFromCode(code.charAt(1))
            });
        } else if (record.startsWith('u ')) {
            const parts = splitLeadingFields(record, 10);
            if (parts === undefined) throw malformedOutput();
            conflicts.push({ path: parts.rest, description: CONFLICT_DESCRIPTIONS[parts.fields[1] ?? ''] ?? 'unmerged' });
        } else if (record.startsWith('? ')) {
            untracked.push(record.slice(2));
        } else if (!record.startsWith('! ')) {
            throw malformedOutput();
        }
    }

    return { branch, changes, untracked, conflicts };
}

// ---------------------------------------------------------------------------
// Inspecting the repository
// ---------------------------------------------------------------------------

async function inspectGitStatus(expandUntrackedDirectories: boolean): Promise<GitStatusOutcome> {
    const root = await resolveTargetRoot(); // existing helper: DEVMATE_TARGET_DIR, real path, must be a directory
    const git = await locateGit(root);

    // Step 1: is the target the top level of a Git work tree? (shared with git_history)
    const probe = await probeRepository(git, root);
    if (probe !== 'repository') {
        return { kind: probe };
    }

    // Step 2: the status itself. Only fixed, constant arguments; no user text reaches this list.
    const untrackedMode = expandUntrackedDirectories ? 'all' : 'normal';
    const run = await runGit(
        git,
        ['status', '--porcelain=v2', '--branch', '-z', `--untracked-files=${untrackedMode}`],
        root,
        MAX_STATUS_OUTPUT_BYTES,
        STATUS_OVERSIZE
    );
    if (run.exitCode !== 0) {
        logGitFailure('status', run);
        throw new DevMateError('UNEXPECTED', `Git could not report the status (exit code ${run.exitCode}).`);
    }

    return { kind: 'repository', status: parseStatusOutput(run.stdout), expandedUntracked: expandUntrackedDirectories };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function kindLabel(kind: ChangeKind): string {
    return kind === 'typechange' ? 'type changed' : kind;
}

function describePath(change: TrackedChange): string {
    const current = printable(change.path);
    return change.originalPath === undefined ? current : `${printable(change.originalPath)} -> ${current}`;
}

/** Plain-language lists, one per category. A file can appear in more than one of them. */
interface CategoryLists {
    staged: string[];
    modified: string[];
    newFiles: string[];
    deleted: string[];
    renamed: string[];
    conflicted: string[];
    newStagedCount: number;
    untrackedCount: number;
}

function buildCategories(status: ParsedStatus): CategoryLists {
    const lists: CategoryLists = {
        staged: [],
        modified: [],
        newFiles: [],
        deleted: [],
        renamed: [],
        conflicted: [],
        newStagedCount: 0,
        untrackedCount: status.untracked.length
    };

    for (const change of status.changes) {
        const where = describePath(change);
        const plainPath = printable(change.path);

        if (change.index !== undefined) {
            lists.staged.push(`${kindLabel(change.index)}: ${where}`);
        }
        if (change.worktree === 'modified' || change.worktree === 'typechange') {
            lists.modified.push(change.worktree === 'typechange' ? `${plainPath} (type changed)` : plainPath);
        }
        if (change.index === 'deleted') {
            lists.deleted.push(`${plainPath} (staged)`);
        } else if (change.worktree === 'deleted') {
            lists.deleted.push(`${plainPath} (not staged)`);
        }
        if (change.index === 'added') {
            lists.newFiles.push(`${plainPath} (staged)`);
            lists.newStagedCount += 1;
        } else if (change.worktree === 'added') {
            lists.newFiles.push(`${plainPath} (intent to add)`);
            lists.newStagedCount += 1;
        }
        const renamedIn = change.index === 'renamed' || change.index === 'copied' ? change.index : undefined;
        const renamedWt = change.worktree === 'renamed' || change.worktree === 'copied' ? change.worktree : undefined;
        if (renamedIn !== undefined) {
            lists.renamed.push(`${where} (${renamedIn}, staged)`);
        } else if (renamedWt !== undefined) {
            lists.renamed.push(`${where} (${renamedWt}, not staged)`);
        }
    }

    for (const untrackedPath of status.untracked) {
        lists.newFiles.push(`${printable(untrackedPath)} (untracked)`);
    }
    for (const conflict of status.conflicts) {
        lists.conflicted.push(`${printable(conflict.path)} (${conflict.description})`);
    }
    return lists;
}

/** Appends a titled list (capped at `limit` lines). Returns true if some lines were left out. */
function appendSection(lines: string[], title: string, entries: readonly string[], limit: number): boolean {
    if (entries.length === 0) {
        return false;
    }
    lines.push('', `${title} (${entries.length}):`);
    for (const entry of entries.slice(0, limit)) {
        lines.push(`  ${entry}`);
    }
    const hidden = entries.length - limit;
    if (hidden > 0) {
        lines.push(`  ... and ${hidden} more not shown`);
        return true;
    }
    return false;
}

function describeBranch(branch: BranchInfo): string {
    if (branch.detached) {
        return `(detached HEAD${branch.commit ? ` at ${branch.commit.slice(0, 7)}` : ''})`;
    }
    const name = printable(branch.name ?? '(unknown)');
    return branch.hasCommits ? name : `${name} (no commits yet)`;
}

function formatGitStatus(outcome: GitStatusOutcome, maxFilesPerCategory: number): string {
    if (outcome.kind !== 'repository') {
        return describeNotARepository(outcome.kind, 'git_status');
    }

    const { status } = outcome;
    const lists = buildCategories(status);
    const totalChangedPaths = status.changes.length + status.untracked.length + status.conflicts.length;
    const isClean = totalChangedPaths === 0;

    const sections: string[] = [];
    const truncated = [
        appendSection(sections, 'Conflicted', lists.conflicted, maxFilesPerCategory),
        appendSection(sections, 'Staged (in the index, ready to commit)', lists.staged, maxFilesPerCategory),
        appendSection(sections, 'Modified, not staged', lists.modified, maxFilesPerCategory),
        appendSection(sections, 'New files (staged or untracked)', lists.newFiles, maxFilesPerCategory),
        appendSection(sections, 'Deleted', lists.deleted, maxFilesPerCategory),
        appendSection(sections, 'Renamed or copied', lists.renamed, maxFilesPerCategory)
    ].some(Boolean);

    const { branch } = status;
    const lines = ['Git repository: yes', `Branch: ${describeBranch(branch)}`];
    if (branch.upstream !== undefined) {
        const tracking = branch.ahead !== undefined && branch.behind !== undefined ? ` (ahead ${branch.ahead}, behind ${branch.behind})` : '';
        lines.push(`Upstream: ${printable(branch.upstream)}${tracking}`);
    }
    lines.push(
        `Working tree clean: ${isClean ? 'yes' : 'no'}`,
        `Summary: staged ${lists.staged.length} | modified, not staged ${lists.modified.length} | ` +
            `new ${lists.newFiles.length} (${lists.newStagedCount} staged, ${lists.untrackedCount} untracked) | ` +
            `deleted ${lists.deleted.length} | renamed ${lists.renamed.length} | conflicted ${lists.conflicted.length} | ` +
            `total changed paths ${totalChangedPaths}`,
        `Lists truncated (maxFilesPerCategory = ${maxFilesPerCategory}): ${truncated ? 'yes' : 'no'}`
    );

    if (isClean) {
        lines.push('', 'Nothing to report: no staged, modified, new, deleted, renamed or conflicted files.');
        return lines.join('\n');
    }

    lines.push('Note: a file can appear in more than one list (for example, a staged new file is both "Staged" and "New").');
    if (!outcome.expandedUntracked && status.untracked.some((item) => item.endsWith('/'))) {
        lines.push('Note: untracked directories are collapsed to one "dir/" entry; set expandUntrackedDirectories to true to list every file.');
    }
    return [...lines, ...sections].join('\n');
}

// ---------------------------------------------------------------------------
// MCP registration
// ---------------------------------------------------------------------------

const gitStatusInput = z.object({
    maxFilesPerCategory: z
        .number()
        .int()
        .min(1)
        .max(MAX_ALLOWED_FILES_PER_CATEGORY)
        .optional()
        .describe(
            `Maximum file names to list per category (1-${MAX_ALLOWED_FILES_PER_CATEGORY}). Counts always cover every file. Defaults to ${DEFAULT_MAX_FILES_PER_CATEGORY}.`
        ),
    expandUntrackedDirectories: z
        .boolean()
        .optional()
        .describe('If true, list every untracked file individually instead of collapsing a wholly untracked directory into one "dir/" entry. Defaults to false.')
});

/** Registers git_status on the given server. */
export function registerGitStatusTool(server: McpServer): void {
    server.registerTool(
        'git_status',
        {
            title: 'Git Status',
            description:
                'Reports the Git status of the configured project: whether it is a Git repository, the current branch, whether the working tree is clean, and the staged, modified, new/untracked, deleted, renamed and conflicted files with counts. Read-only: runs only `git status` and `git rev-parse`, never changes the repository, and returns file names only, never file contents.',
            inputSchema: gitStatusInput,
            annotations: { readOnlyHint: true }
        },
        async ({ maxFilesPerCategory, expandUntrackedDirectories }) => {
            console.error(`[devmate-ai] git_status called (expandUntracked=${expandUntrackedDirectories ?? false})`);
            try {
                const outcome = await inspectGitStatus(expandUntrackedDirectories ?? false);
                console.error(`[devmate-ai] git_status finished: ${outcome.kind}`);
                return textResult(formatGitStatus(outcome, maxFilesPerCategory ?? DEFAULT_MAX_FILES_PER_CATEGORY));
            } catch (error) {
                if (error instanceof DevMateError) {
                    console.error(`[devmate-ai] git_status failed (${error.code}): ${error.message}`);
                    return textResult(`Error (${error.code}): ${error.message}`, true);
                }
                console.error('[devmate-ai] git_status crashed:', error);
                return textResult('Error (UNEXPECTED): the Git status could not be determined.', true);
            }
        }
    );
}

// The git_history tool: the most recent commits of the target project, newest first.
// Read-only. It runs only `git rev-parse` and `git log` (through the shared helpers in
// utils/git.ts), never anything that could change the repository.
//
// What it returns per commit: full hash, author NAME, commit date and commit message.
// It deliberately does NOT return author e-mail addresses, file paths or file contents.

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { DevMateError } from '../types/index.js';
import {
    describeNotARepository,
    locateGit,
    logGitFailure,
    MAX_PROBE_OUTPUT_BYTES,
    printable,
    probeRepository,
    runGit
} from '../utils/git.js';
import type { NotARepositoryKind } from '../utils/git.js';
import { resolveTargetRoot } from '../utils/path-security.js';
import { textResult } from '../utils/tool-result.js';

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

const DEFAULT_LIMIT = 10;
const MIN_LIMIT = 1;
const MAX_LIMIT = 50;

const MAX_LOG_OUTPUT_BYTES = 2 * 1024 * 1024; // `git log` output larger than this is an error
const MAX_MESSAGE_CHARS = 1000; // longer commit messages are shortened in the result

/** How `git log` wants its "output too large" error worded (see runGit in utils/git.ts). */
const LOG_OVERSIZE = {
    reason: 'unusually large commit messages',
    advice: 'Try a smaller limit.'
} as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface CommitSummary {
    hash: string;
    author: string;
    date: string; // strict ISO 8601, e.g. 2025-01-02T10:20:30+01:00
    message: string; // normalised and possibly shortened; may be empty
    messageTruncated: boolean;
}

/** What inspectGitHistory() found. `kind` tells you which shape you have. */
type GitHistoryOutcome =
    | { kind: NotARepositoryKind }
    | { kind: 'no-commits' }
    | { kind: 'history'; commits: CommitSummary[]; hasMore: boolean; limit: number };

// ---------------------------------------------------------------------------
// Parsing `git log`
// ---------------------------------------------------------------------------

/**
 * We never parse Git's human-readable output. Instead we ask for four fields per commit, each one
 * preceded by a NUL byte (%x00):  hash, committer date (strict ISO 8601), author name, raw message.
 * Git cannot store a NUL byte in any of those fields, so splitting on NUL is unambiguous no matter
 * what punctuation, quotes, newlines or look-alike "commit ..." lines a message contains.
 */
const LOG_FORMAT = '--format=%x00%H%x00%cI%x00%an%x00%B';
const FIELDS_PER_COMMIT = 4;

const HASH_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/; // SHA-1 or SHA-256 repositories
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/;

function malformedOutput(): DevMateError {
    return new DevMateError('UNEXPECTED', 'Git returned the commit history in an unexpected format.');
}

/** Normalises line endings and shortens very long messages (by characters, not UTF-16 halves). */
function prepareMessage(raw: string): { message: string; truncated: boolean } {
    const normalised = raw.replace(/\r\n/g, '\n').trim();
    if (normalised.length <= MAX_MESSAGE_CHARS) {
        return { message: normalised, truncated: false };
    }
    const characters = Array.from(normalised); // one entry per character, so emoji are never cut in half
    if (characters.length <= MAX_MESSAGE_CHARS) {
        return { message: normalised, truncated: false };
    }
    return { message: characters.slice(0, MAX_MESSAGE_CHARS).join(''), truncated: true };
}

/**
 * The output looks like:  NUL hash NUL date NUL author NUL message-and-newline  NUL hash ...
 * so splitting on NUL gives: "", hash1, date1, author1, message1, hash2, ...  (1 + 4 per commit).
 */
function parseLogOutput(output: string): CommitSummary[] {
    const tokens = output.split('\0');
    if (tokens.length < 1 + FIELDS_PER_COMMIT || tokens[0] !== '' || (tokens.length - 1) % FIELDS_PER_COMMIT !== 0) {
        throw malformedOutput();
    }

    const commits: CommitSummary[] = [];
    for (let position = 1; position < tokens.length; position += FIELDS_PER_COMMIT) {
        const hash = tokens[position];
        const date = tokens[position + 1];
        const author = tokens[position + 2];
        const rawMessage = tokens[position + 3];
        if (
            hash === undefined || date === undefined || author === undefined || rawMessage === undefined ||
            !HASH_PATTERN.test(hash) || !DATE_PATTERN.test(date)
        ) {
            throw malformedOutput();
        }
        const { message, truncated } = prepareMessage(rawMessage);
        commits.push({ hash, author: author.trim(), date, message, messageTruncated: truncated });
    }
    return commits;
}

// ---------------------------------------------------------------------------
// Inspecting the repository
// ---------------------------------------------------------------------------

async function inspectGitHistory(limit: number): Promise<GitHistoryOutcome> {
    // Zod has already checked this. We check again because the number ends up in a command line.
    if (!Number.isInteger(limit) || limit < MIN_LIMIT || limit > MAX_LIMIT) {
        throw new DevMateError('UNEXPECTED', `The commit limit must be a whole number from ${MIN_LIMIT} to ${MAX_LIMIT}.`);
    }

    const root = await resolveTargetRoot(); // existing helper: DEVMATE_TARGET_DIR, real path, must be a directory
    const git = await locateGit(root);

    // Step 1: is the target the top level of a Git work tree? (shared with git_status)
    const probe = await probeRepository(git, root);
    if (probe !== 'repository') {
        return { kind: probe };
    }

    // Step 2: does HEAD point at a commit? `--verify --quiet` exits with 1 (and prints nothing) when the
    // repository has no commits yet. That is a reliable check that does not depend on Git's message text.
    const head = await runGit(git, ['rev-parse', '--verify', '--quiet', 'HEAD'], root, MAX_PROBE_OUTPUT_BYTES);
    if (head.exitCode === 1 && head.stdout.trim() === '') {
        return { kind: 'no-commits' };
    }
    if (head.exitCode !== 0) {
        logGitFailure('rev-parse HEAD', head);
        throw new DevMateError('UNEXPECTED', `Git could not read the current commit (exit code ${head.exitCode}).`);
    }

    // Step 3: the log. Only fixed arguments plus the validated number; no user text reaches this list.
    // We ask for one commit more than requested, just to learn whether older commits exist.
    //   --no-patch            never print diffs            --no-show-signature  never run gpg
    //   --encoding=UTF-8      always output UTF-8          HEAD --              the history of the current commit
    const run = await runGit(
        git,
        ['log', '-n', String(limit + 1), '--no-color', '--no-patch', '--no-ext-diff', '--no-textconv', '--no-show-signature', '--encoding=UTF-8', LOG_FORMAT, 'HEAD', '--'],
        root,
        MAX_LOG_OUTPUT_BYTES,
        LOG_OVERSIZE
    );
    if (run.exitCode !== 0) {
        logGitFailure('log', run);
        throw new DevMateError('UNEXPECTED', `Git could not read the commit history (exit code ${run.exitCode}).`);
    }

    const all = parseLogOutput(run.stdout);
    return { kind: 'history', commits: all.slice(0, limit), hasMore: all.length > limit, limit };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/** One line of a commit message: tabs become spaces, other control characters are escaped. */
function printableMessageLine(line: string): string {
    return printable(line.replace(/\t/g, '    '));
}

function formatGitHistory(outcome: GitHistoryOutcome): string {
    if (outcome.kind !== 'history' && outcome.kind !== 'no-commits') {
        return describeNotARepository(outcome.kind, 'git_history');
    }
    if (outcome.kind === 'no-commits') {
        return ['Git repository: yes', 'Commits: none (this repository has no commits yet).'].join('\n');
    }

    const { commits, hasMore, limit } = outcome;
    const lines = [
        'Git repository: yes',
        `Commits shown: ${commits.length} (limit: ${limit})`,
        `Older commits not shown: ${hasMore ? 'yes' : 'no'}`
    ];

    commits.forEach((commit, index) => {
        lines.push(
            '',
            `Commit ${index + 1} of ${commits.length}`,
            `  Hash:   ${commit.hash}`,
            `  Author: ${printable(commit.author) || '(unknown)'}`,
            `  Date:   ${commit.date}`,
            '  Message:'
        );
        if (commit.message === '') {
            lines.push('    (no message)');
        } else {
            for (const line of commit.message.split('\n')) {
                lines.push(line === '' ? '' : `    ${printableMessageLine(line)}`);
            }
        }
        if (commit.messageTruncated) {
            lines.push(`    [message shortened to ${MAX_MESSAGE_CHARS} characters]`);
        }
    });

    if (hasMore) {
        lines.push('', limit < MAX_LIMIT ? `More commits exist: raise "limit" (maximum ${MAX_LIMIT}) to see more.` : `More commits exist, but ${MAX_LIMIT} is the maximum "limit".`);
    }
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// MCP registration
// ---------------------------------------------------------------------------

const gitHistoryInput = z.object({
    limit: z
        .number()
        .int()
        .min(MIN_LIMIT)
        .max(MAX_LIMIT)
        .optional()
        .describe(`How many of the most recent commits to return (${MIN_LIMIT}-${MAX_LIMIT}). Defaults to ${DEFAULT_LIMIT}.`)
});

/** Registers git_history on the given server. */
export function registerGitHistoryTool(server: McpServer): void {
    server.registerTool(
        'git_history',
        {
            title: 'Git History',
            description:
                'Returns the most recent commits of the configured project (the history of the current commit), newest first: full commit hash, author name, commit date and commit message. Read-only: runs only `git rev-parse` and `git log`, never changes the repository, and does not return author e-mail addresses, file paths or file contents.',
            inputSchema: gitHistoryInput,
            annotations: { readOnlyHint: true }
        },
        async ({ limit }) => {
            console.error(`[devmate-ai] git_history called (limit=${limit ?? DEFAULT_LIMIT})`);
            try {
                const outcome = await inspectGitHistory(limit ?? DEFAULT_LIMIT);
                console.error(
                    `[devmate-ai] git_history finished: ${outcome.kind}${outcome.kind === 'history' ? ` (${outcome.commits.length} commits)` : ''}`
                );
                return textResult(formatGitHistory(outcome));
            } catch (error) {
                if (error instanceof DevMateError) {
                    console.error(`[devmate-ai] git_history failed (${error.code}): ${error.message}`);
                    return textResult(`Error (${error.code}): ${error.message}`, true);
                }
                console.error('[devmate-ai] git_history crashed:', error);
                return textResult('Error (UNEXPECTED): the commit history could not be read.', true);
            }
        }
    );
}

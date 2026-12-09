// The search_code tool: literal-text search through source files in the target project.
// Read-only. This is the only place that reads file CONTENTS, so it carries the most safeguards:
// secret-file exclusion, binary/size checks, symlink refusal, and several scan budgets.

import { constants } from 'node:fs';
import type { Dirent } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { DevMateError } from '../types/index.js';
import type { SearchContext, SearchOutcome, SearchRequest } from '../types/index.js';
import {
    DEFAULT_SEARCH_EXTENSIONS,
    LOCKFILE_NAMES,
    SEARCH_EXCLUDED_DIRECTORIES,
    isSensitiveFile,
    looksBinary
} from '../utils/file-filters.js';
import { compareEntries, isErrnoException, toDevMateError } from '../utils/filesystem.js';
import { assertNotSensitivePath, resolveScanBase, resolveTargetRoot } from '../utils/path-security.js';
import { textResult } from '../utils/tool-result.js';

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

const MAX_QUERY_LENGTH = 200;
const DEFAULT_MAX_RESULTS = 50;
const MAX_ALLOWED_RESULTS = 200;

const MAX_FILE_SIZE_BYTES = 1024 * 1024; // files bigger than 1 MiB are skipped
const MAX_FILES_SCANNED = 2000; // files actually opened and read
const MAX_TOTAL_BYTES_SCANNED = 25 * 1024 * 1024; // across all files
const MAX_ENTRIES_VISITED = 50_000; // directory entries looked at, even if skipped
const MAX_SEARCH_DEPTH = 30; // directory levels below the searched path; deeper ones are not entered

const MAX_SNIPPET_LENGTH = 200; // longest line text we return

// ---------------------------------------------------------------------------
// Searching
// ---------------------------------------------------------------------------

function limitReached(ctx: SearchContext): boolean {
    return ctx.limitHit !== undefined;
}

/** Trims a matching line; for very long lines, returns a window around the match. */
function makeSnippet(line: string, matchColumn: number): string {
    if (line.length <= MAX_SNIPPET_LENGTH) {
        return line.trim();
    }
    const start = Math.max(0, matchColumn - 80);
    const end = Math.min(line.length, start + MAX_SNIPPET_LENGTH);
    return `${start > 0 ? '…' : ''}${line.slice(start, end).trim()}${end < line.length ? '…' : ''}`;
}

function searchText(text: string, relativePath: string, ctx: SearchContext): void {
    const lines = text.split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
        const haystack = ctx.caseSensitive ? line : line.toLowerCase();
        const column = haystack.indexOf(ctx.needle);
        if (column === -1) {
            continue;
        }
        // Keep counting even after the result list is full, so the total is accurate.
        ctx.totalMatches += 1;
        if (ctx.matches.length < ctx.maxResults) {
            ctx.matches.push({ file: relativePath, line: index + 1, text: makeSnippet(line, column) });
        }
    }
}

async function searchFile(absolutePath: string, ctx: SearchContext): Promise<void> {
    let handle: FileHandle | undefined;
    try {
        // O_RDONLY: read-only. O_NOFOLLOW (POSIX only): fail if the LAST part of the path is a symlink.
        // On Windows O_NOFOLLOW is undefined, so `?? 0` means this open does NOT refuse symlinks there.
        // Parent directories are never checked by O_NOFOLLOW on any platform.
        handle = await open(absolutePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));

        // Ask the *open file* about itself, so the answer cannot go stale.
        const info = await handle.stat();
        if (!info.isFile()) {
            ctx.skipped.unreadable += 1;
            return;
        }
        if (info.size > MAX_FILE_SIZE_BYTES) {
            ctx.skipped.tooLarge += 1;
            return;
        }
        if (ctx.bytesScanned + info.size > MAX_TOTAL_BYTES_SCANNED) {
            ctx.limitHit = 'bytes';
            return;
        }

        ctx.filesScanned += 1;
        ctx.bytesScanned += info.size;

        const buffer = await handle.readFile();
        if (looksBinary(buffer)) {
            ctx.skipped.binary += 1;
            return;
        }

        const relativePath = path.relative(ctx.root, absolutePath).split(path.sep).join('/');
        searchText(buffer.toString('utf8'), relativePath, ctx);
    } catch (error) {
        if (isErrnoException(error) && error.code === 'ELOOP') {
            ctx.skipped.symlinks += 1; // it was swapped for a symlink: refused by O_NOFOLLOW
        } else {
            ctx.skipped.unreadable += 1; // permission denied, vanished, I/O error, ...
        }
    } finally {
        await handle?.close();
    }
}

async function searchDirectory(absoluteDir: string, depth: number, ctx: SearchContext): Promise<void> {
    let entries: Dirent[];
    try {
        entries = await readdir(absoluteDir, { withFileTypes: true });
    } catch (error) {
        if (depth === 0) {
            throw toDevMateError(error, 'The directory');
        }
        ctx.skipped.unreadable += 1;
        return;
    }

    entries.sort(compareEntries);

    for (const entry of entries) {
        if (limitReached(ctx)) {
            return;
        }
        ctx.entriesVisited += 1;
        if (ctx.entriesVisited > MAX_ENTRIES_VISITED) {
            ctx.limitHit = 'entries';
            return;
        }

        if (entry.isSymbolicLink()) {
            ctx.skipped.symlinks += 1; // never followed
            continue;
        }

        const fullPath = path.join(absoluteDir, entry.name);

        if (entry.isDirectory()) {
            if (SEARCH_EXCLUDED_DIRECTORIES.has(entry.name)) {
                continue;
            }
            if (depth >= MAX_SEARCH_DEPTH) {
                ctx.depthLimited = true; // remember that we skipped something, but keep searching elsewhere
                continue;
            }
            await searchDirectory(fullPath, depth + 1, ctx);
            continue;
        }
        if (!entry.isFile()) {
            continue; // sockets, FIFOs, ...
        }

        if (isSensitiveFile(entry.name)) {
            ctx.skipped.sensitive += 1;
            continue;
        }
        if (LOCKFILE_NAMES.has(entry.name)) {
            continue;
        }
        if (!ctx.extensions.has(path.extname(entry.name).toLowerCase())) {
            continue;
        }
        if (ctx.filesScanned >= MAX_FILES_SCANNED) {
            ctx.limitHit = 'files';
            return;
        }

        await searchFile(fullPath, ctx);
    }
}

async function searchCode(request: SearchRequest): Promise<SearchOutcome> {
    const root = await resolveTargetRoot();
    const baseDir = await resolveScanBase(root, request.subPath);
    assertNotSensitivePath(root, baseDir);

    const extensions: ReadonlySet<string> = request.extensions
        ? new Set(request.extensions.map((extension) => extension.toLowerCase()))
        : DEFAULT_SEARCH_EXTENSIONS;

    const ctx: SearchContext = {
        root,
        needle: request.caseSensitive ? request.query : request.query.toLowerCase(),
        caseSensitive: request.caseSensitive,
        extensions,
        maxResults: request.maxResults,
        matches: [],
        totalMatches: 0,
        filesScanned: 0,
        bytesScanned: 0,
        entriesVisited: 0,
        skipped: { sensitive: 0, binary: 0, tooLarge: 0, unreadable: 0, symlinks: 0 },
        limitHit: undefined,
        depthLimited: false
    };

    await searchDirectory(baseDir, 0, ctx);

    return {
        query: request.query,
        caseSensitive: request.caseSensitive,
        scannedRelativePath: path.relative(root, baseDir).split(path.sep).join('/') || '.',
        extensions: [...extensions],
        maxResults: request.maxResults,
        matches: ctx.matches,
        totalMatches: ctx.totalMatches,
        truncated: ctx.totalMatches > ctx.matches.length,
        filesScanned: ctx.filesScanned,
        skipped: ctx.skipped,
        limitHit: ctx.limitHit,
        depthLimited: ctx.depthLimited
    };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function formatSearchOutcome(outcome: SearchOutcome): string {
    const { skipped } = outcome;
    const lines = [
        `Query: "${outcome.query}" (${outcome.caseSensitive ? 'case-sensitive' : 'case-insensitive'}, literal text)`,
        `Searched path (relative to project): ${outcome.scannedRelativePath}`,
        `Extensions searched: ${outcome.extensions.join(', ')}`,
        `Files scanned: ${outcome.filesScanned}`,
        `Total matching lines: ${outcome.totalMatches}`,
        `Results shown: ${outcome.matches.length}`,
        `Truncated by result limit: ${outcome.truncated ? `yes (maxResults = ${outcome.maxResults})` : 'no'}`,
        `Depth limit reached (max ${MAX_SEARCH_DEPTH} levels): ${outcome.depthLimited ? 'yes' : 'no'}`,
        `Skipped: ${skipped.sensitive} sensitive, ${skipped.binary} binary, ${skipped.tooLarge} too large (over 1 MiB), ` +
            `${skipped.unreadable} unreadable, ${skipped.symlinks} symbolic links (not followed)`
    ];

    if (outcome.limitHit !== undefined) {
        lines.push(`Note: the search stopped early because the ${outcome.limitHit} limit was reached; totals are a lower bound.`);
    }

    if (outcome.depthLimited) {
        lines.push(
            `Note: directories nested more than ${MAX_SEARCH_DEPTH} levels below the searched path were not searched; the search is incomplete and totals are a lower bound.`
        );
    }

    lines.push('');
    if (outcome.matches.length === 0) {
        lines.push('No matches found.');
    } else {
        let currentFile = '';
        for (const match of outcome.matches) {
            if (match.file !== currentFile) {
                lines.push(match.file);
                currentFile = match.file;
            }
            lines.push(`  ${match.line}: ${match.text}`);
        }
    }
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// MCP registration
// ---------------------------------------------------------------------------

const searchCodeInput = z.object({
    query: z
        .string()
        .min(1)
        .max(MAX_QUERY_LENGTH)
        .refine((value) => value.trim().length > 0 && !/[\r\n\0]/.test(value), {
            message: 'The query must be a single non-blank line of text.'
        })
        .describe('Text to search for. Matched literally (not as a regular expression), within a single line.'),
    subPath: z
        .string()
        .optional()
        .describe('Optional sub-directory to search, relative to the project root, e.g. "src". Defaults to the whole project.'),
    extensions: z
        .array(z.string().regex(/^\.[A-Za-z0-9]{1,10}$/, 'Each extension must start with a dot, e.g. ".ts"'))
        .min(1)
        .max(20)
        .optional()
        .describe('Optional file extensions to search, e.g. [".ts", ".tsx"]. Defaults to common source, config and docs files.'),
    caseSensitive: z.boolean().optional().describe('Whether matching is case-sensitive. Defaults to false.'),
    maxResults: z
        .number()
        .int()
        .min(1)
        .max(MAX_ALLOWED_RESULTS)
        .optional()
        .describe(`Maximum matching lines to return (1-${MAX_ALLOWED_RESULTS}). Defaults to ${DEFAULT_MAX_RESULTS}.`)
});

/** Registers search_code on the given server. */
export function registerSearchCodeTool(server: McpServer): void {
    server.registerTool(
        'search_code',
        {
            title: 'Search Code',
            description:
                'Searches file contents in the configured project for a literal text query and returns matching lines with relative file paths and line numbers. Read-only. Skips node_modules, .git, dist, .next, coverage, binary files, large files, symbolic links, and likely secret files such as .env and private keys.',
            inputSchema: searchCodeInput,
            annotations: { readOnlyHint: true }
        },
        async ({ query, subPath, extensions, caseSensitive, maxResults }) => {
            // Log the query's length, not its text: a query could itself be a secret.
            console.error(`[devmate-ai] search_code called (queryLength=${query.length}, subPath=${subPath ?? '.'})`);
            try {
                const outcome = await searchCode({
                    query,
                    subPath,
                    extensions,
                    caseSensitive: caseSensitive ?? false,
                    maxResults: maxResults ?? DEFAULT_MAX_RESULTS
                });
                console.error(
                    `[devmate-ai] search finished: ${outcome.totalMatches} matching lines in ${outcome.filesScanned} files`
                );
                return textResult(formatSearchOutcome(outcome));
            } catch (error) {
                if (error instanceof DevMateError) {
                    console.error(`[devmate-ai] search_code failed (${error.code}): ${error.message}`);
                    return textResult(`Error (${error.code}): ${error.message}`, true);
                }
                console.error('[devmate-ai] search_code crashed:', error);
                return textResult('Error (UNEXPECTED): the search could not be completed.', true);
            }
        }
    );
}
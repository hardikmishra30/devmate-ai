// The search_code tool: literal-text search through source files in the target project.
// Read-only, with bounded source reads and opt-in context around literal hits.

import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { DevMateError } from '../types/index.js';
import type { SearchContext, SearchOutcome, SearchRequest } from '../types/index.js';
import {
    DEFAULT_SEARCH_EXTENSIONS,
    LOCKFILE_NAMES,
    SEARCH_EXCLUDED_DIRECTORIES,
    isSensitiveFile
} from '../utils/file-filters.js';
import { compareEntries, toDevMateError } from '../utils/filesystem.js';
import { resolveTargetRoot } from '../utils/path-security.js';
import { assertCanonical, readSource, searchDirectoryBase, searchPath } from '../utils/source-reader.js';
import { textResult } from '../utils/tool-result.js';

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

const MAX_QUERY_LENGTH = 200;
const DEFAULT_MAX_RESULTS = 50;
const MAX_ALLOWED_RESULTS = 200;

const MAX_FILES_SCANNED = 2000; // files actually opened and read
const MAX_ENTRIES_VISITED = 50_000; // directory entries looked at, even if skipped
const MAX_SEARCH_DEPTH = 30; // directory levels below the searched path; deeper ones are not entered

const MAX_SNIPPET_LENGTH = 200; // longest line text we return
const MAX_CONTEXT_LINES = 3; // per side of a displayed hit
const MAX_OUTPUT_BYTES = 64 * 1024;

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
    let lastIncluded = -1;
    const columnOf = (line: string) => (ctx.caseSensitive ? line : line.toLowerCase()).indexOf(ctx.needle);
    for (const [index, line] of lines.entries()) {
        const column = columnOf(line);
        if (column === -1) {
            continue;
        }
        // Keep counting even after the result list is full, so the total is accurate.
        ctx.totalMatches += 1;
        if (ctx.matches.length < ctx.maxResults) {
            const start = Math.max(lastIncluded + 1, index - ctx.contextLines);
            const before = lines.slice(start, index).map(line => makeSnippet(line, 0));
            const after: string[] = [];
            for (let i = index + 1; i < lines.length && i <= index + ctx.contextLines; i++) {
                if (columnOf(lines[i]) !== -1) break; // another hit needs its own result slot
                after.push(makeSnippet(lines[i], 0));
            }
            lastIncluded = index + after.length;
            ctx.matches.push({ file: relativePath, line: index + 1, text: makeSnippet(line, column), before, after });
        }
    }
}

async function searchFile(absolutePath: string, ctx: SearchContext, exact = false): Promise<void> {
    const text = await readSource(absolutePath, ctx, exact);
    if (text !== undefined) searchText(text, path.relative(ctx.root, absolutePath).split(path.sep).join('/'), ctx);
}

async function searchDirectory(absoluteDir: string, depth: number, ctx: SearchContext): Promise<void> {
    let entries: Dirent[];
    try {
        await assertCanonical(absoluteDir);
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
            if (SEARCH_EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase())) {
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
        if (LOCKFILE_NAMES.has(entry.name.toLowerCase())) {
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
    if (request.file !== undefined && request.subPath !== undefined) {
        throw new DevMateError('INVALID_PATH', 'Specify either file or subPath, not both.');
    }
    const baseDir = await searchDirectoryBase(root, request.subPath);

    const extensions: ReadonlySet<string> = request.extensions
        ? new Set(request.extensions.map((extension) => extension.toLowerCase()))
        : DEFAULT_SEARCH_EXTENSIONS;

    const ctx: SearchContext = {
        root,
        needle: request.caseSensitive ? request.query : request.query.toLowerCase(),
        caseSensitive: request.caseSensitive,
        extensions,
        contextLines: request.contextLines,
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

    let target = baseDir;
    if (request.file === undefined) {
        await searchDirectory(baseDir, 0, ctx);
    } else {
        const relative = searchPath(request.file, true);
        const name = path.basename(relative);
        if (isSensitiveFile(name) || LOCKFILE_NAMES.has(name.toLowerCase()) || !extensions.has(path.extname(name).toLowerCase())) {
            throw new DevMateError('PATH_IGNORED', 'The file is excluded or does not match the selected extensions.');
        }
        target = path.join(root, relative);
        await searchFile(target, ctx, true);
    }

    return {
        query: request.query,
        caseSensitive: request.caseSensitive,
        scannedRelativePath: path.relative(root, target).split(path.sep).join('/') || '.',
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
        `Total matching lines: ${outcome.totalMatches}`
    ];
    const shownIndex = lines.length;
    lines.push(
        `Results shown: ${outcome.matches.length}`,
        `Truncated by result limit: ${outcome.truncated ? `yes (maxResults = ${outcome.maxResults})` : 'no'}`,
        `Depth limit reached (max ${MAX_SEARCH_DEPTH} levels): ${outcome.depthLimited ? 'yes' : 'no'}`,
        `Skipped: ${skipped.sensitive} sensitive, ${skipped.binary} binary, ${skipped.tooLarge} too large (over 1 MiB), ` +
            `${skipped.unreadable} unreadable, ${skipped.symlinks} symbolic links (not followed)`
    );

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
        const marker = 'Output truncated at 64 KiB; additional results omitted.';
        let bytes = Buffer.byteLength(lines.join('\n')) + Buffer.byteLength(marker) + 1;
        let shown = 0;
        for (const { file, line, text, before, after } of outcome.matches) {
            const block = [
                ...(file !== currentFile ? [file] : []),
                ...before.map((value, i) => `  ${line - before.length + i} | ${value}`),
                `  ${line}: ${text}`,
                ...after.map((value, i) => `  ${line + i + 1} | ${value}`)
            ].join('\n');
            bytes += Buffer.byteLength(block) + 1;
            if (bytes > MAX_OUTPUT_BYTES) {
                lines[shownIndex] = `Results shown: ${shown}`;
                lines.splice(shownIndex + 1, 0, marker);
                break;
            }
            lines.push(block);
            currentFile = file;
            shown++;
        }
    }
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// MCP registration
// ---------------------------------------------------------------------------

const searchCodeInput = z.strictObject({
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
        .max(4096)
        .optional()
        .describe('Optional sub-directory to search, relative to the project root, e.g. "src". Defaults to the whole project.'),
    file: z.string().regex(/\S/, 'Select a non-blank file path.').max(4096).optional()
        .describe('Only search this exact project-relative file. Cannot be combined with subPath. Extension and exclusion filters still apply.'),
    contextLines: z.number().int().min(0).max(MAX_CONTEXT_LINES).optional()
        .describe('Surrounding lines on each side of a hit (0-3; default 0). Overlap is shown once; output is capped at 64 KiB.'),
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
        async ({ query, subPath, file, contextLines, extensions, caseSensitive, maxResults }) => {
            // Log the query's length, not its text: a query could itself be a secret.
            console.error(`[devmate-ai] search_code called (queryLength=${query.length}, subPath=${subPath ?? '.'})`);
            try {
                const outcome = await searchCode({
                    query,
                    subPath,
                    file,
                    contextLines: contextLines ?? 0,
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

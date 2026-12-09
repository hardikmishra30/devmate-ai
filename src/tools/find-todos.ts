// The find_todos tool: finds unfinished-work markers (TODO, FIXME, HACK, XXX, BUG) that appear
// inside code COMMENTS in the target project. Read-only.
//
// How it differs from search_code: search_code finds any text on any line. find_todos first works
// out which parts of a line are comments (depends on the file type), then only accepts a marker
// that starts a comment, so `const todoList`, URLs, and prose like "fixes a bug" are ignored.
//
// Reuse note: the directory walker below (scanDirectoryForTodos / scanFileForTodos) is a
// mechanical copy of the one in tools/search-code.ts, because that walker is private to that file.
// The security behaviour is meant to stay identical. A future refactor should move the shared
// walker and the scan limits into utils/ so both tools use ONE implementation.

import { constants } from 'node:fs';
import type { Dirent } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { DevMateError } from '../types/index.js';
import type { SearchLimit, SkipCounts } from '../types/index.js';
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

const DEFAULT_MAX_RESULTS = 50;
const MAX_ALLOWED_RESULTS = 200;
const MAX_LINE_LENGTH = 300; // longer lines are shortened with an ellipsis

// Scan budgets. KEEP THESE IN SYNC with the same constants in tools/search-code.ts
// (they are private there, so they are repeated here; see the reuse note at the top).
const MAX_FILE_SIZE_BYTES = 1024 * 1024; // files bigger than 1 MiB are skipped
const MAX_FILES_SCANNED = 2000; // files actually opened and read
const MAX_TOTAL_BYTES_SCANNED = 25 * 1024 * 1024; // across all files
const MAX_ENTRIES_VISITED = 50_000; // directory entries looked at, even if skipped
const MAX_SEARCH_DEPTH = 30; // directory levels below the searched path; deeper ones are not entered

// ---------------------------------------------------------------------------
// Markers
// ---------------------------------------------------------------------------

/** `as const` makes TypeScript remember the exact strings instead of just "string[]". */
const SUPPORTED_MARKERS = ['TODO', 'FIXME', 'HACK', 'XXX', 'BUG'] as const;

/** The union 'TODO' | 'FIXME' | 'HACK' | 'XXX' | 'BUG', derived from the list above. */
type TodoMarker = (typeof SUPPORTED_MARKERS)[number];

/**
 * Matches a marker at the START of comment text (after optional whitespace and decoration such as
 * `*`, `/`, `!`, `#`, `-`, and an optional `@` as in JSDoc's @todo), but only if the next character
 * is not a letter, digit, underscore or hyphen. That rejects TODOLIST, FIXME123 and XXX-XXX-XXXX.
 * Flags: i = case-insensitive, u = Unicode-aware (needed for \p{L} / \p{N}).
 */
function buildMarkerPattern(markers: readonly TodoMarker[]): RegExp {
    return new RegExp(`^[\\s*/!#-]*@?(${markers.join('|')})(?![\\p{L}\\p{N}_-])`, 'iu');
}

// ---------------------------------------------------------------------------
// Comment syntax per file type
// ---------------------------------------------------------------------------

interface BlockCommentSyntax {
    open: string;
    close: string;
}

interface CommentSyntax {
    lineOpeners: readonly string[]; // a comment that runs to the end of the line
    blockComments: readonly BlockCommentSyntax[]; // comments that can span several lines
    hasStrings: boolean; // whether "quotes" must be tracked so openers inside strings are ignored
}

const SLASH_STAR: BlockCommentSyntax = { open: '/*', close: '*/' };
const HTML_COMMENT: BlockCommentSyntax = { open: '<!--', close: '-->' };

const C_LIKE: CommentSyntax = { lineOpeners: ['//'], blockComments: [SLASH_STAR], hasStrings: true };
const CSS_LIKE: CommentSyntax = { lineOpeners: [], blockComments: [SLASH_STAR], hasStrings: true };
const HASH_LIKE: CommentSyntax = { lineOpeners: ['#'], blockComments: [], hasStrings: true };
const SQL_LIKE: CommentSyntax = { lineOpeners: ['--'], blockComments: [SLASH_STAR], hasStrings: true };
// In HTML/Markdown, apostrophes are ordinary prose, so strings are not tracked.
const MARKUP: CommentSyntax = { lineOpeners: [], blockComments: [HTML_COMMENT], hasStrings: false };

const SYNTAX_GROUPS: ReadonlyArray<readonly [CommentSyntax, readonly string[]]> = [
    [C_LIKE, ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.json', '.jsonc', '.scss', '.less',
              '.prisma', '.java', '.go', '.rs', '.c', '.h', '.cpp', '.cs', '.kt', '.swift']],
    [CSS_LIKE, ['.css']],
    [HASH_LIKE, ['.py', '.sh', '.bash', '.zsh', '.yml', '.yaml', '.toml', '.rb', '.graphql', '.gql']],
    [SQL_LIKE, ['.sql']],
    [MARKUP, ['.html', '.htm', '.xml', '.md', '.mdx']]
];

const SYNTAX_BY_EXTENSION = new Map<string, CommentSyntax>();
for (const [syntax, extensions] of SYNTAX_GROUPS) {
    for (const extension of extensions) {
        SYNTAX_BY_EXTENSION.set(extension, syntax);
    }
}

/** Comment syntax for a lower-case extension such as ".ts". Unknown types are treated as C-like. */
function commentSyntaxFor(extension: string): CommentSyntax {
    return SYNTAX_BY_EXTENSION.get(extension) ?? C_LIKE;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface TodoRequest {
    subPath: string | undefined;
    markers: readonly TodoMarker[] | undefined;
    extensions: string[] | undefined;
    maxResults: number;
}

interface TodoFinding {
    marker: TodoMarker;
    file: string; // relative to the project root, always with "/" separators
    line: number; // 1-based
    text: string; // the full source line, trimmed
}

/** Mutable bookkeeping shared by every step of one scan. */
interface TodoContext {
    root: string;
    markerPattern: RegExp;
    markerLookup: ReadonlyMap<string, TodoMarker>; // "TODO" -> "TODO" (upper-case key)
    markerWords: readonly string[]; // lower-case marker names, for a fast pre-check
    extensions: ReadonlySet<string>;
    maxResults: number;
    findings: TodoFinding[];
    totalFindings: number;
    totalsByMarker: Record<TodoMarker, number>;
    filesScanned: number;
    bytesScanned: number;
    entriesVisited: number;
    skipped: SkipCounts;
    limitHit: SearchLimit | undefined;
    depthLimited: boolean;
}

interface TodoOutcome {
    markers: readonly TodoMarker[];
    scannedRelativePath: string;
    extensions: string[];
    maxResults: number;
    findings: TodoFinding[];
    totalFindings: number;
    totalsByMarker: Record<TodoMarker, number>;
    truncated: boolean;
    filesScanned: number;
    skipped: SkipCounts;
    limitHit: SearchLimit | undefined;
    depthLimited: boolean;
}

/** Remembers, between lines of ONE file, which block comment (if any) is still open. */
interface BlockState {
    closeWith: string | undefined;
}

// ---------------------------------------------------------------------------
// Finding comments and markers
// ---------------------------------------------------------------------------

function limitReached(ctx: TodoContext): boolean {
    return ctx.limitHit !== undefined;
}

/**
 * Returns the pieces of `line` that are comment text. Comment openers inside "strings" are
 * ignored. `state` carries an unfinished block comment over to the next line.
 * Known limitation: strings that span several lines (e.g. multi-line template literals) are not tracked.
 */
function extractCommentSegments(line: string, syntax: CommentSyntax, state: BlockState): string[] {
    const segments: string[] = [];
    let position = 0;

    // A block comment from an earlier line may still be open.
    if (state.closeWith !== undefined) {
        const end = line.indexOf(state.closeWith);
        if (end === -1) {
            return [line]; // the whole line is comment text
        }
        segments.push(line.slice(0, end));
        position = end + state.closeWith.length;
        state.closeWith = undefined;
    }

    let quote: string | undefined;
    while (position < line.length) {
        const char = line.charAt(position);

        if (quote !== undefined) {
            // Inside a string: skip escaped characters, and look for the closing quote.
            if (char === '\\') {
                position += 2;
            } else {
                if (char === quote) {
                    quote = undefined;
                }
                position += 1;
            }
            continue;
        }

        const block = syntax.blockComments.find((candidate) => line.startsWith(candidate.open, position));
        if (block !== undefined) {
            const bodyStart = position + block.open.length;
            const end = line.indexOf(block.close, bodyStart);
            if (end === -1) {
                segments.push(line.slice(bodyStart)); // runs on to the next line
                state.closeWith = block.close;
                return segments;
            }
            segments.push(line.slice(bodyStart, end));
            position = end + block.close.length;
            continue;
        }

        // A "#" only starts a comment at the start of a line or after whitespace
        // (so shell's `$#` and URLs like `page#section` are not mistaken for comments).
        const opener = syntax.lineOpeners.find(
            (candidate) =>
                line.startsWith(candidate, position) &&
                (candidate !== '#' || position === 0 || /\s/.test(line.charAt(position - 1)))
        );
        if (opener !== undefined) {
            segments.push(line.slice(position + opener.length)); // the rest of the line
            return segments;
        }

        if (syntax.hasStrings && (char === '"' || char === "'" || char === '`')) {
            quote = char;
        }
        position += 1;
    }

    return segments;
}

/** Returns the marker that starts one of the comment segments, if any. */
function findMarker(segments: readonly string[], ctx: TodoContext): TodoMarker | undefined {
    for (const segment of segments) {
        const found = ctx.markerPattern.exec(segment)?.[1];
        if (found !== undefined) {
            return ctx.markerLookup.get(found.toUpperCase());
        }
    }
    return undefined;
}

function describeLine(line: string): string {
    const trimmed = line.trim();
    return trimmed.length <= MAX_LINE_LENGTH ? trimmed : `${trimmed.slice(0, MAX_LINE_LENGTH)}…`;
}

function scanTextForTodos(text: string, relativePath: string, syntax: CommentSyntax, ctx: TodoContext): void {
    const state: BlockState = { closeWith: undefined };
    const lines = text.split(/\r?\n/);

    for (const [index, line] of lines.entries()) {
        // Cheap pre-check so big files stay fast: only look closely at a line if it mentions a
        // marker word, or if it could open/close a multi-line comment (which we must keep track of).
        const lower = line.toLowerCase();
        const mentionsMarker = ctx.markerWords.some((word) => lower.includes(word));
        const touchesBlockComment =
            state.closeWith !== undefined || syntax.blockComments.some((block) => line.includes(block.open));
        if (!mentionsMarker && !touchesBlockComment) {
            continue;
        }

        const marker = findMarker(extractCommentSegments(line, syntax, state), ctx);
        if (marker === undefined) {
            continue;
        }

        // One finding per line. Keep counting after the list is full, so the totals stay accurate.
        ctx.totalFindings += 1;
        ctx.totalsByMarker[marker] += 1;
        if (ctx.findings.length < ctx.maxResults) {
            ctx.findings.push({ marker, file: relativePath, line: index + 1, text: describeLine(line) });
        }
    }
}

// ---------------------------------------------------------------------------
// Walking the directory tree (mechanical copy of the walker in tools/search-code.ts)
// ---------------------------------------------------------------------------

async function scanFileForTodos(absolutePath: string, ctx: TodoContext): Promise<void> {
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
        const syntax = commentSyntaxFor(path.extname(absolutePath).toLowerCase());
        scanTextForTodos(buffer.toString('utf8'), relativePath, syntax, ctx);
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

async function scanDirectoryForTodos(absoluteDir: string, depth: number, ctx: TodoContext): Promise<void> {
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
            await scanDirectoryForTodos(fullPath, depth + 1, ctx);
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

        await scanFileForTodos(fullPath, ctx);
    }
}

// ---------------------------------------------------------------------------
// Orchestration and formatting
// ---------------------------------------------------------------------------

async function findTodos(request: TodoRequest): Promise<TodoOutcome> {
    const root = await resolveTargetRoot();
    const baseDir = await resolveScanBase(root, request.subPath);
    assertNotSensitivePath(root, baseDir);

    // Keep the markers in the canonical order, without duplicates.
    const markers = SUPPORTED_MARKERS.filter(
        (marker) => request.markers === undefined || request.markers.includes(marker)
    );

    const extensions: ReadonlySet<string> = request.extensions
        ? new Set(request.extensions.map((extension) => extension.toLowerCase()))
        : DEFAULT_SEARCH_EXTENSIONS;

    const ctx: TodoContext = {
        root,
        markerPattern: buildMarkerPattern(markers),
        markerLookup: new Map(markers.map((marker) => [marker, marker])),
        markerWords: markers.map((marker) => marker.toLowerCase()),
        extensions,
        maxResults: request.maxResults,
        findings: [],
        totalFindings: 0,
        totalsByMarker: { TODO: 0, FIXME: 0, HACK: 0, XXX: 0, BUG: 0 },
        filesScanned: 0,
        bytesScanned: 0,
        entriesVisited: 0,
        skipped: { sensitive: 0, binary: 0, tooLarge: 0, unreadable: 0, symlinks: 0 },
        limitHit: undefined,
        depthLimited: false
    };

    await scanDirectoryForTodos(baseDir, 0, ctx);

    return {
        markers,
        scannedRelativePath: path.relative(root, baseDir).split(path.sep).join('/') || '.',
        extensions: [...extensions],
        maxResults: request.maxResults,
        findings: ctx.findings,
        totalFindings: ctx.totalFindings,
        totalsByMarker: ctx.totalsByMarker,
        truncated: ctx.totalFindings > ctx.findings.length,
        filesScanned: ctx.filesScanned,
        skipped: ctx.skipped,
        limitHit: ctx.limitHit,
        depthLimited: ctx.depthLimited
    };
}

function formatTodoOutcome(outcome: TodoOutcome): string {
    const { skipped } = outcome;
    const byMarker = outcome.markers.map((marker) => `${marker} ${outcome.totalsByMarker[marker]}`).join(', ');
    const lines = [
        `Markers searched: ${outcome.markers.join(', ')} (case-insensitive, only at the start of a code comment)`,
        `Searched path (relative to project): ${outcome.scannedRelativePath}`,
        `Extensions searched: ${outcome.extensions.join(', ')}`,
        `Files scanned: ${outcome.filesScanned}`,
        `Total findings: ${outcome.totalFindings}`,
        `Findings shown: ${outcome.findings.length}`,
        `Truncated by result limit: ${outcome.truncated ? `yes (maxResults = ${outcome.maxResults})` : 'no'}`,
        `Depth limit reached (max ${MAX_SEARCH_DEPTH} levels): ${outcome.depthLimited ? 'yes' : 'no'}`,
        `Findings by marker (all findings, not just those shown): ${byMarker}`,
        `Skipped: ${skipped.sensitive} sensitive, ${skipped.binary} binary, ${skipped.tooLarge} too large (over 1 MiB), ` +
            `${skipped.unreadable} unreadable, ${skipped.symlinks} symbolic links (not followed)`
    ];

    if (outcome.limitHit !== undefined) {
        lines.push(`Note: the scan stopped early because the ${outcome.limitHit} limit was reached; totals are a lower bound.`);
    }
    if (outcome.depthLimited) {
        lines.push(
            `Note: directories nested more than ${MAX_SEARCH_DEPTH} levels below the searched path were not searched; the scan is incomplete and totals are a lower bound.`
        );
    }

    lines.push('');
    if (outcome.findings.length === 0) {
        lines.push('No findings.');
    } else {
        let currentFile = '';
        for (const finding of outcome.findings) {
            if (finding.file !== currentFile) {
                lines.push(finding.file);
                currentFile = finding.file;
            }
            lines.push(`  ${finding.line}: [${finding.marker}] ${finding.text}`);
        }
    }
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// MCP registration
// ---------------------------------------------------------------------------

const findTodosInput = z.object({
    subPath: z
        .string()
        .optional()
        .describe('Optional sub-directory to scan, relative to the project root, e.g. "src". Defaults to the whole project.'),
    markers: z
        .array(z.enum(SUPPORTED_MARKERS))
        .min(1)
        .max(SUPPORTED_MARKERS.length)
        .optional()
        .describe('Optional markers to look for, upper-case, e.g. ["TODO", "FIXME"]. Defaults to all five: TODO, FIXME, HACK, XXX, BUG.'),
    extensions: z
        .array(z.string().regex(/^\.[A-Za-z0-9]{1,10}$/, 'Each extension must start with a dot, e.g. ".ts"'))
        .min(1)
        .max(20)
        .optional()
        .describe('Optional file extensions to scan, e.g. [".ts", ".py"]. Defaults to common source, config and docs files.'),
    maxResults: z
        .number()
        .int()
        .min(1)
        .max(MAX_ALLOWED_RESULTS)
        .optional()
        .describe(`Maximum findings to return (1-${MAX_ALLOWED_RESULTS}). Defaults to ${DEFAULT_MAX_RESULTS}.`)
});

/** Registers find_todos on the given server. */
export function registerFindTodosTool(server: McpServer): void {
    server.registerTool(
        'find_todos',
        {
            title: 'Find TODOs',
            description:
                'Finds unfinished-work markers (TODO, FIXME, HACK, XXX, BUG) written in code comments in the configured project, and returns each with its relative file path, line number and full line. Read-only. Skips node_modules, .git, dist, .next, coverage, binary files, large files, symbolic links, and likely secret files such as .env and private keys.',
            inputSchema: findTodosInput,
            annotations: { readOnlyHint: true }
        },
        async ({ subPath, markers, extensions, maxResults }) => {
            console.error(`[devmate-ai] find_todos called (subPath=${subPath ?? '.'}, markers=${(markers ?? SUPPORTED_MARKERS).join(',')})`);
            try {
                const outcome = await findTodos({
                    subPath,
                    markers,
                    extensions,
                    maxResults: maxResults ?? DEFAULT_MAX_RESULTS
                });
                console.error(`[devmate-ai] find_todos finished: ${outcome.totalFindings} findings in ${outcome.filesScanned} files`);
                return textResult(formatTodoOutcome(outcome));
            } catch (error) {
                if (error instanceof DevMateError) {
                    console.error(`[devmate-ai] find_todos failed (${error.code}): ${error.message}`);
                    return textResult(`Error (${error.code}): ${error.message}`, true);
                }
                console.error('[devmate-ai] find_todos crashed:', error);
                return textResult('Error (UNEXPECTED): the scan could not be completed.', true);
            }
        }
    );
}
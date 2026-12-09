import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { DevMateError } from '../types/index.js';
import { DEFAULT_SEARCH_EXTENSIONS, LOCKFILE_NAMES, SEARCH_EXCLUDED_DIRECTORIES, isSensitiveFile, looksBinary } from '../utils/file-filters.js';
import { toDevMateError } from '../utils/filesystem.js';
import { assertNotSensitivePath, resolveScanBase, resolveTargetRoot } from '../utils/path-security.js';
import { textResult } from '../utils/tool-result.js';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_SCAN_BYTES = 25 * MAX_FILE_BYTES;
const MAX_FILES = 2000;
const MAX_ENTRIES = 50_000;
const MAX_DEPTH = 30;
const DEFAULT_EXTENSIONS = [...DEFAULT_SEARCH_EXTENSIONS, '.mts', '.cts', '.java', '.go', '.rs', '.c', '.h', '.cpp', '.cs'];
const EXCLUDED = new Set([...SEARCH_EXCLUDED_DIRECTORIES, 'build', 'out', 'vendor', '__pycache__']);
const DESCRIPTION = 'Text-based whole-identifier search. Matches can include declarations, comments, strings, and unrelated symbols with the same spelling; no semantic resolution is performed.';
const input = z.object({
    query: z.string().min(1).max(200).regex(/^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u, 'Expected a single identifier.'),
    subPath: z.string().max(4096).optional().describe('Optional directory relative to the configured project root.'),
    extensions: z.array(z.string().regex(/^\.[a-z0-9]{1,10}$/i)).min(1).max(20).optional(),
    caseSensitive: z.boolean().default(true),
    maxResults: z.number().int().min(1).max(200).default(50)
});

async function findReferences({ query, subPath, extensions, caseSensitive, maxResults }: z.infer<typeof input>): Promise<string> {
    if (subPath && (path.win32.isAbsolute(subPath) || /^[a-z]:/i.test(subPath))) {
        throw new DevMateError('INVALID_PATH', 'Select a directory relative to the project root.');
    }
    const root = await resolveTargetRoot();
    const base = await resolveScanBase(root, subPath);
    assertNotSensitivePath(root, base);
    if (path.relative(root, base).split(path.sep).some(part => EXCLUDED.has(part.toLowerCase()))) {
        throw new DevMateError('PATH_IGNORED', 'The selected directory is excluded from reference searches.');
    }

    const allowed = new Set((extensions ?? DEFAULT_EXTENSIONS).map(ext => ext.toLowerCase()));
    // Tokenize whole identifier-like runs (including leading digits), so '$', Unicode
    // letters, and combining marks cannot accidentally create substring matches.
    const needle = caseSensitive ? query : query.toLowerCase();
    const results: string[] = [];
    const skipped = { filtered: 0, sensitive: 0, binary: 0, oversized: 0, unreadable: 0 };
    let scanned = 0, total = 0, bytes = 0, entries = 0, attempts = 0;
    let skippedDirs = 0, links = 0, depthLimited = false;
    let stop = '';
    const buffer = Buffer.allocUnsafe(MAX_FILE_BYTES + 1);

    function matchFile(file: string, text: string): void {
        const relative = path.relative(root, file).split(path.sep).join('/');
        for (const [index, line] of text.split(/\r\n?|\n/).entries()) {
            // A hyphen joins adjacent identifier runs (auth-page), but a lone
            // or trailing hyphen is still punctuation (e.g. count--).
            for (const match of line.matchAll(/[$\u200c\u200d\p{ID_Continue}]+(?:-[$\u200c\u200d\p{ID_Continue}]+)*/gu)) {
                if ((caseSensitive ? match[0] : match[0].toLowerCase()) !== needle) continue;
                total++;
                if (results.length < maxResults) {
                    const start = Math.max(0, match.index - 60);
                    results.push(`${relative}:${index + 1}:${match.index + 1}: ${line.slice(start, start + 260).trim()}`);
                }
            }
        }
    }

    async function scanFile(file: string): Promise<void> {
        if (++attempts > MAX_FILES) {
            stop = 'file limit';
            return;
        }
        const info = await lstat(file, { bigint: true });
        if (!info.isFile() || path.relative(file, await realpath(file)) !== '') {
            links++;
            return;
        }
        const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
            const opened = await handle.stat({ bigint: true });
            if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) {
                skipped.unreadable++;
                return;
            }
            if (opened.size > MAX_FILE_BYTES) {
                skipped.oversized++;
                return;
            }
            let size = 0;
            while (size < buffer.length) {
                const remaining = MAX_SCAN_BYTES - bytes;
                if (remaining === 0 || opened.size > size + remaining) {
                    stop = 'byte limit';
                    return;
                }
                const { bytesRead } = await handle.read(buffer, size, Math.min(buffer.length - size, remaining), null);
                if (!bytesRead) break;
                bytes += bytesRead;
                size += bytesRead;
            }
            if (size > MAX_FILE_BYTES) skipped.oversized++;
            else if (looksBinary(buffer.subarray(0, size))) skipped.binary++;
            else {
                scanned++;
                matchFile(file, buffer.toString('utf8', 0, size));
            }
        } finally {
            await handle.close();
        }
    }

    async function walk(directory: string, depth: number): Promise<void> {
        try {
            if (path.relative(directory, await realpath(directory)) !== '') {
                throw new DevMateError('INVALID_PATH', 'The selected directory changed during inspection.');
            }
            for await (const entry of await opendir(directory)) {
                if (++entries > MAX_ENTRIES) {
                    stop = 'entry limit';
                    return;
                }
                const file = path.join(directory, entry.name);
                if (entry.isSymbolicLink()) links++;
                else if (entry.isDirectory()) {
                    if (EXCLUDED.has(entry.name.toLowerCase())) skippedDirs++;
                    else if (depth === MAX_DEPTH) {
                        skippedDirs++;
                        depthLimited = true;
                    } else await walk(file, depth + 1);
                } else if (entry.isFile()) {
                    if (isSensitiveFile(entry.name)) skipped.sensitive++;
                    else if (LOCKFILE_NAMES.has(entry.name.toLowerCase()) || !allowed.has(path.extname(file).toLowerCase())) skipped.filtered++;
                    else {
                        try {
                            await scanFile(file);
                        } catch {
                            skipped.unreadable++;
                        }
                    }
                }
                if (stop) return;
            }
        } catch (error) {
            if (depth === 0) throw toDevMateError(error, 'The selected directory');
            skippedDirs++;
        }
    }

    await walk(base, 0);
    return [
        DESCRIPTION,
        `Identifier: ${query} (${caseSensitive ? 'case-sensitive' : 'case-insensitive'})`,
        `Total matches: ${total}`, `Results shown: ${results.length}`, `Files scanned: ${scanned}`,
        `Files skipped: ${Object.values(skipped).reduce((sum, count) => sum + count, 0)} (${Object.entries(skipped).map(([reason, count]) => `${reason}: ${count}`).join(', ')})`,
        `Directories skipped: ${skippedDirs}; symbolic links skipped: ${links}`,
        `Truncated: ${total > results.length || stop || depthLimited ? 'yes' : 'no'}`,
        ...(stop || depthLimited ? [`Incomplete scan: ${[stop, depthLimited && 'depth limit'].filter(Boolean).join(', ')}. Totals are a lower bound.`] : []),
        '', ...(results.length ? results : ['No matches found.'])
    ].join('\n');
}

export function registerFindReferencesTool(server: McpServer): void {
    server.registerTool('find_references', {
        title: 'Find References', description: DESCRIPTION, inputSchema: input, annotations: { readOnlyHint: true }
    }, async args => {
        try {
            return textResult(await findReferences(args));
        } catch (error) {
            const failure = toDevMateError(error, 'The project');
            return textResult(`Error (${failure.code}): ${failure.message}`, true);
        }
    });
}

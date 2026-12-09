// Low-level file-system helpers shared by the tools.
//
// Everything here reads directory entries or metadata only; nothing in this file reads file
// contents or writes anything.

import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { DevMateError } from '../types/index.js';
import type { ScanContext, TreeNode } from '../types/index.js';
import { IGNORED_DIRECTORIES } from './file-filters.js';

// ---------------------------------------------------------------------------
// Error helpers
// ---------------------------------------------------------------------------

/** Type guard: tells TypeScript that an unknown value is a Node.js system error. */
export function isErrnoException(value: unknown): value is NodeJS.ErrnoException {
    return value instanceof Error && 'code' in value;
}

/** Converts raw Node.js file-system errors into friendly DevMateErrors. */
export function toDevMateError(error: unknown, subject: string): DevMateError {
    if (error instanceof DevMateError) {
        return error;
    }
    if (isErrnoException(error)) {
        switch (error.code) {
            case 'ENOENT':
                return new DevMateError('NOT_FOUND', `${subject} does not exist.`);
            case 'EACCES':
            case 'EPERM':
                return new DevMateError('PERMISSION_DENIED', `Permission denied: ${subject} cannot be accessed.`);
            case 'ENOTDIR':
                return new DevMateError('NOT_A_DIRECTORY', `${subject} is not a directory.`);
        }
    }
    return new DevMateError('UNEXPECTED', `Unexpected error: ${subject} could not be accessed.`);
}

export async function assertIsDirectory(absolutePath: string, subject: string): Promise<void> {
    try {
        const info = await stat(absolutePath);
        if (!info.isDirectory()) {
            throw new DevMateError('NOT_A_DIRECTORY', `${subject} is not a directory.`);
        }
    } catch (error) {
        throw toDevMateError(error, subject);
    }
}

// ---------------------------------------------------------------------------
// Scanning (reads directory entries only, never file contents)
// ---------------------------------------------------------------------------

/** Hard safety cap so a huge directory cannot freeze the server or flood the model. */
export const MAX_ENTRIES = 2000;

/** Directories first, then alphabetical, so output is stable between runs. */
export function compareEntries(a: Dirent, b: Dirent): number {
    const aIsDir = a.isDirectory();
    const bIsDir = b.isDirectory();
    if (aIsDir !== bIsDir) {
        return aIsDir ? -1 : 1;
    }
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    return 0;
}

export async function scanDirectory(absoluteDir: string, depth: number, ctx: ScanContext): Promise<TreeNode[]> {
    let entries: Dirent[];
    try {
        entries = await readdir(absoluteDir, { withFileTypes: true });
    } catch (error) {
        if (depth === 0) {
            // We cannot even read the starting directory: report a real error.
            throw toDevMateError(error, 'The directory');
        }
        // A nested directory is unreadable: note it and keep going.
        ctx.unreadable.push(path.relative(ctx.baseDir, absoluteDir));
        return [];
    }

    entries.sort(compareEntries);
    const nodes: TreeNode[] = [];

    for (const entry of entries) {
        if (entry.isDirectory() && IGNORED_DIRECTORIES.has(entry.name)) {
            continue;
        }
        if (ctx.entriesSeen >= MAX_ENTRIES) {
            ctx.entryLimitReached = true;
            break;
        }

        if (entry.isSymbolicLink()) {
            // Never follow symlinks: they could point outside the target directory.
            ctx.entriesSeen += 1;
            ctx.symlinkCount += 1;
            nodes.push({ name: entry.name, kind: 'symlink' });
        } else if (entry.isDirectory()) {
            ctx.entriesSeen += 1;
            ctx.directoryCount += 1;
            const node: TreeNode = { name: entry.name, kind: 'directory', children: [] };
            if (depth + 1 < ctx.maxDepth) {
                node.children = await scanDirectory(path.join(absoluteDir, entry.name), depth + 1, ctx);
            } else {
                ctx.depthLimited = true;
            }
            nodes.push(node);
        } else if (entry.isFile()) {
            ctx.entriesSeen += 1;
            ctx.fileCount += 1;
            nodes.push({ name: entry.name, kind: 'file' });
        }
        // Sockets, FIFOs and other special entries are skipped on purpose.
    }

    return nodes;
}
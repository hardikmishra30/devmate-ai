import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { DevMateError, type SearchContext } from '../types/index.js';
import { looksBinary, SEARCH_EXCLUDED_DIRECTORIES } from './file-filters.js';
import { isErrnoException, toDevMateError } from './filesystem.js';
import { resolveScanBase } from './path-security.js';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_SCAN_BYTES = 25 * MAX_FILE_BYTES;
type ReadBudget = Pick<SearchContext, 'bytesScanned' | 'filesScanned' | 'skipped' | 'limitHit'>;

export async function assertCanonical(candidate: string): Promise<void> {
    if (path.relative(candidate, await realpath(candidate)) !== '') {
        throw new DevMateError('INVALID_PATH', 'Symbolic links and aliased paths cannot be searched.');
    }
}

export function searchPath(input: string, file: boolean): string {
    const parts = input.split(/[/\\]/);
    if (path.win32.isAbsolute(input) || parts.some(part => part === '..' || /[:\x00-\x1f]/.test(part)
        || (process.platform === 'win32' && part !== '.' && (/[ .]$|~\d/i.test(part)
            || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))))) {
        throw new DevMateError('INVALID_PATH', 'Use a project-relative path without traversal, devices or streams.');
    }
    const directories = file ? parts.slice(0, -1) : parts;
    if (directories.some(part => SEARCH_EXCLUDED_DIRECTORIES.has(part.toLowerCase()))) {
        throw new DevMateError('PATH_IGNORED', 'The requested directory is excluded from searches.');
    }
    return parts.join(path.sep);
}

export async function searchDirectoryBase(root: string, subPath?: string): Promise<string> {
    const sub = searchPath(subPath ?? '', false);
    const base = await resolveScanBase(root, sub);
    if (path.relative(path.resolve(root, sub), base) !== '') {
        throw new DevMateError('INVALID_PATH', 'Symbolic links cannot be used as the search directory.');
    }
    return base;
}

/** Read one already-filtered path. Never refund bytes consumed by an invalidated read. */
export async function readSource(file: string, ctx: ReadBudget, exact = false): Promise<string | undefined> {
    try {
        const expected = await lstat(file, { bigint: true });
        await assertCanonical(file);
        if (!expected.isFile() || expected.nlink !== 1n) {
            throw new DevMateError('INVALID_PATH', 'Select a regular, non-linked source file.');
        }
        const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
            const info = await handle.stat({ bigint: true });
            await assertCanonical(file);
            if (!info.isFile() || info.dev !== expected.dev || info.ino !== expected.ino || info.nlink !== 1n
                || info.size !== expected.size || info.ctimeNs !== expected.ctimeNs) {
                throw new DevMateError('INVALID_PATH', 'The selected file changed during inspection.');
            }
            if (info.size > MAX_FILE_BYTES) {
                ctx.skipped.tooLarge++;
                return;
            }
            const size = Number(info.size);
            if (ctx.bytesScanned + size > MAX_SCAN_BYTES) {
                ctx.limitHit = 'bytes';
                return;
            }
            const buffer = Buffer.allocUnsafe(size);
            let offset = 0;
            while (offset < size) {
                const { bytesRead } = await handle.read(buffer, offset, size - offset, null);
                if (!bytesRead) break;
                offset += bytesRead;
                ctx.bytesScanned += bytesRead;
            }
            const final = await handle.stat({ bigint: true });
            await assertCanonical(file);
            const current = await lstat(file, { bigint: true });
            if (current.dev !== info.dev || current.ino !== info.ino || offset !== size
                || final.size !== info.size || final.ctimeNs !== info.ctimeNs || current.ctimeNs !== final.ctimeNs) {
                throw new DevMateError('INVALID_PATH', 'The file changed while being read; no lines were returned from it.');
            }
            ctx.filesScanned++;
            if (looksBinary(buffer)) {
                ctx.skipped.binary++;
                return;
            }
            return buffer.toString('utf8');
        } finally {
            await handle.close();
        }
    } catch (error) {
        if (exact) throw toDevMateError(error, 'The selected file');
        if (isErrnoException(error) && error.code === 'ELOOP') ctx.skipped.symlinks++;
        else ctx.skipped.unreadable++;
        return;
    }
}

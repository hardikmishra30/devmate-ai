// Path validation and path-traversal protection.
//
// Every tool gets its starting directory from here. The rule: nothing outside the configured
// target directory may ever be inspected, no matter what path a client asks for.

import { realpath } from 'node:fs/promises';
import path from 'node:path';

import { getConfiguredTargetDir } from '../config/index.js';
import { DevMateError } from '../types/index.js';
import { IGNORED_DIRECTORIES, SENSITIVE_DIRECTORIES } from './file-filters.js';
import { assertIsDirectory, toDevMateError } from './filesystem.js';

/**
 * True if `candidate` is `root` itself or somewhere beneath it.
 * Both arguments must already be absolute paths.
 */
function isInside(root: string, candidate: string): boolean {
    const relative = path.relative(root, candidate);
    if (relative === '') {
        return true;
    }
    const escapes = relative === '..' || relative.startsWith(`..${path.sep}`);
    return !escapes && !path.isAbsolute(relative);
}

/**
 * Reads DEVMATE_TARGET_DIR (falling back to the current working directory),
 * resolves symlinks, and checks that the result is a real directory.
 */
export async function resolveTargetRoot(): Promise<string> {
    const candidate = getConfiguredTargetDir();

    let real: string;
    try {
        real = await realpath(candidate);
    } catch (error) {
        throw toDevMateError(error, 'The target directory');
    }
    await assertIsDirectory(real, 'The target directory');
    return real;
}

/**
 * Turns the (optional) user-supplied sub-path into a verified absolute directory
 * that is guaranteed to be inside `root`.
 */
export async function resolveScanBase(root: string, subPath: string | undefined): Promise<string> {
    if (subPath === undefined || subPath.trim() === '') {
        return root;
    }
    if (subPath.includes('\0')) {
        throw new DevMateError('INVALID_PATH', 'The path contains an invalid character.');
    }

    // Check 1 (lexical): catches "../../etc" and absolute paths like "/etc".
    const candidate = path.resolve(root, subPath);
    if (!isInside(root, candidate)) {
        throw new DevMateError('PATH_OUTSIDE_TARGET', 'The requested path is outside the target directory.');
    }

    let real: string;
    try {
        real = await realpath(candidate);
    } catch (error) {
        throw toDevMateError(error, `The path "${subPath}"`);
    }

    // Check 2 (real location): catches a symlink inside the project that points elsewhere.
    if (!isInside(root, real)) {
        throw new DevMateError('PATH_OUTSIDE_TARGET', 'The requested path is outside the target directory.');
    }

    const segments = path.relative(root, real).split(path.sep);
    if (segments.some((segment) => IGNORED_DIRECTORIES.has(segment))) {
        throw new DevMateError('PATH_IGNORED', 'The requested path is inside an ignored directory.');
    }

    await assertIsDirectory(real, `The path "${subPath}"`);
    return real;
}

/** A subPath may not point into .ssh, .aws, ... (resolveScanBase only knows IGNORED_DIRECTORIES). */
export function assertNotSensitivePath(root: string, baseDir: string): void {
    const segments = path.relative(root, baseDir).split(path.sep);
    if (segments.some((segment) => SENSITIVE_DIRECTORIES.has(segment))) {
        throw new DevMateError('PATH_IGNORED', 'The requested path is inside a directory that is excluded from searches.');
    }
}
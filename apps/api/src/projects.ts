import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';

export class ApiError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

export async function selectDirectory(input: string): Promise<string> {
    // Reject UNC, device paths and drive-relative paths before touching the disk.
    const local = process.platform === 'win32' ? /^[a-z]:[\\/]/i.test(input) : path.isAbsolute(input);
    if (!local || /^[/\\]{2}/.test(input) || /[\x00-\x1f]/.test(input)) {
        throw new ApiError(400, 'Expected an absolute local project directory.');
    }
    let directory: string;
    try {
        directory = await realpath(input);
        if (!(await stat(directory)).isDirectory()) throw new Error();
    } catch {
        throw new ApiError(400, 'Project directory does not exist or is inaccessible.');
    }
    if (directory === path.parse(directory).root || /^[/\\]{2}/.test(directory)) {
        throw new ApiError(400, 'Filesystem roots and network shares cannot be selected.');
    }
    return directory;
}

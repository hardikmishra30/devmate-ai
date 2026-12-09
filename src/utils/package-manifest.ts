import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

import { DevMateError } from '../types/index.js';
import { assertNotSensitivePath, resolveScanBase, resolveTargetRoot } from './path-security.js';

const MAX_BYTES = 1024 * 1024;

async function readManifest(directory: string): Promise<string> {
    const file = path.join(directory, 'package.json');
    const info = await lstat(file, { bigint: true });
    if (!info.isFile() || path.relative(file, await realpath(file)) !== '') {
        throw new DevMateError('INVALID_PATH', 'package.json must be a regular, non-linked file.');
    }
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) {
            throw new DevMateError('INVALID_PATH', 'package.json changed during inspection.');
        }
        const tooLarge = new DevMateError('UNEXPECTED', 'package.json exceeds the 1 MiB size limit.');
        if (opened.size > MAX_BYTES) throw tooLarge;

        // Allow one extra byte to detect growth without ever reading an unbounded file.
        const buffer = Buffer.allocUnsafe(MAX_BYTES + 1);
        let length = 0;
        while (length <= MAX_BYTES) {
            const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
            if (bytesRead === 0) return buffer.toString('utf8', 0, length);
            length += bytesRead;
        }
        throw tooLarge;
    } finally {
        await handle.close();
    }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function readPackageManifest(subPath?: string): Promise<Record<string, unknown>> {
    if (subPath && (path.win32.isAbsolute(subPath) || /^[a-z]:/i.test(subPath))) {
        throw new DevMateError('INVALID_PATH', 'Select a directory relative to the project root.');
    }
    const root = await resolveTargetRoot();
    const directory = await resolveScanBase(root, subPath);
    assertNotSensitivePath(root, directory);
    const text = await readManifest(directory);
    let manifest: unknown;
    try {
        manifest = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
        throw new DevMateError('UNEXPECTED', 'package.json contains malformed JSON.');
    }
    if (!isRecord(manifest)) throw new DevMateError('UNEXPECTED', 'package.json must contain a JSON object.');

    return manifest;
}

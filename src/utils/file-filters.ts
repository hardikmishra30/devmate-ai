// Rules about WHICH files and directories DevMate may look at.
//
// Pure data and small yes/no functions: no disk access, no MCP, no environment. Keeping every
// exclusion rule in this one file means a security review only has to read one place.

import path from 'node:path';

// ---------------------------------------------------------------------------
// Directories
// ---------------------------------------------------------------------------

/** Directory names that are never scanned (matched at any depth). */
export const IGNORED_DIRECTORIES: ReadonlySet<string> = new Set([
    'node_modules',
    '.git',
    'dist',
    '.next',
    'coverage'
]);

/** Directories that commonly hold secrets. Never searched, never entered. */
export const SENSITIVE_DIRECTORIES: ReadonlySet<string> = new Set(['.ssh', '.aws', '.gnupg']);

export const SEARCH_EXCLUDED_DIRECTORIES: ReadonlySet<string> = new Set([
    ...IGNORED_DIRECTORIES,
    ...SENSITIVE_DIRECTORIES
]);

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** Searched when the caller does not pass `extensions`. */
export const DEFAULT_SEARCH_EXTENSIONS: ReadonlySet<string> = new Set([
    '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.json', '.md', '.mdx',
    '.css', '.scss', '.html', '.yml', '.yaml', '.sql', '.prisma', '.graphql', '.sh', '.py'
]);

/** Generated files that are huge and rarely useful to search. */
export const LOCKFILE_NAMES: ReadonlySet<string> = new Set([
    'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml'
]);

const SENSITIVE_FILE_NAMES: ReadonlySet<string> = new Set([
    '.npmrc', '.yarnrc.yml', '.pypirc', '.netrc', '.pgpass', '.htpasswd',
    '.git-credentials', '.dockercfg',
    'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'
]);

const SENSITIVE_EXTENSIONS: ReadonlySet<string> = new Set([
    '.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.ppk', '.gpg', '.kdbx'
]);

/**
 * Matches "credentials" or "secrets" (or the singular) as a whole word inside a
 * file name, e.g. "credentials.json" or "client_secret_1.json", but NOT
 * "secretsManager.ts". Names are lower-cased before testing.
 */
const SENSITIVE_NAME_PATTERN = /(^|[._-])(credentials?|secrets?)([._-]|$)/;

/** True for files that commonly contain secrets. Decided by name only. */
export function isSensitiveFile(fileName: string): boolean {
    const name = fileName.toLowerCase();
    return (
        name.startsWith('.env') ||
        name.endsWith('.env') ||
        SENSITIVE_FILE_NAMES.has(name) ||
        SENSITIVE_EXTENSIONS.has(path.extname(name)) ||
        SENSITIVE_NAME_PATTERN.test(name)
    );
}

// ---------------------------------------------------------------------------
// Binary detection
// ---------------------------------------------------------------------------

const BINARY_SNIFF_BYTES = 8000; // how much of a file we inspect for null bytes

/** Git's heuristic: a null byte near the start means "binary". */
export function looksBinary(buffer: Buffer): boolean {
    return buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}
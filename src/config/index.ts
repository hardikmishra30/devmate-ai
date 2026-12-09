// Configuration for DevMate AI: everything that comes from the environment.
//
// This module only READS settings. It does not touch the disk, so it is safe to import anywhere.
// Note: loading a `.env` file is not done here (and never was). Start the server with
// `node --env-file=.env ...` or set the variable in your MCP host's configuration.

import path from 'node:path';
import process from 'node:process';

/** Name of the environment variable that points at the project DevMate should inspect. */
export const TARGET_DIR_ENV_VAR = 'DEVMATE_TARGET_DIR';

/** Identity the server announces to MCP clients during the handshake. */
export const SERVER_NAME = 'devmate-ai';
export const SERVER_VERSION = '0.3.0';

/**
 * Returns the configured project directory as an absolute path, WITHOUT checking the disk.
 * Uses DEVMATE_TARGET_DIR if it is set and not blank, otherwise the current working directory.
 * (A relative value is resolved against the server's working directory.)
 * Verifying that it exists, is a directory, and resolving symlinks is done by
 * resolveTargetRoot() in utils/path-security.ts.
 */
export function getConfiguredTargetDir(): string {
    const configured = process.env[TARGET_DIR_ENV_VAR]?.trim();
    return path.resolve(configured ? configured : process.cwd());
}
// Shared helpers for every tool that runs Git (git_status, git_history, ...). Read-only by design.
//
// This is where the safe way of running Git lives, so each Git tool does not need its own copy:
//   * Git is started with execFile and an argument array, never through a shell.
//   * Git is located by us, from absolute PATH entries only, and run by absolute path.
//   * Git gets a small allow-list of environment variables, so secrets are not passed to it.
//   * `--no-optional-locks` stops Git from refreshing (writing) .git/index.
//   * probeRepository() checks that the target directory IS a repository root before any tool reads from it.

import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';

import { DevMateError } from '../types/index.js';

// ---------------------------------------------------------------------------
// Git settings
// ---------------------------------------------------------------------------

const GIT_TIMEOUT_MS = 15_000; // a Git process still running after this is killed

/** Output limit for tiny probe commands such as `git rev-parse`. */
export const MAX_PROBE_OUTPUT_BYTES = 64 * 1024; // `git rev-parse` prints a few bytes

/**
 * The ONLY environment variables passed on to Git. Everything else in this server's environment
 * (API keys, tokens, GIT_DIR, GIT_WORK_TREE, ...) is deliberately withheld. Git still needs to
 * find its executables, your home folder (for global config) and, on Windows, SystemRoot.
 */
const GIT_ENV_ALLOWLIST = [
    'PATH',
    'HOME',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'SystemRoot',
    'TEMP',
    'TMP',
    'TMPDIR',
    'APPDATA',
    'LOCALAPPDATA',
    'XDG_CONFIG_HOME'
] as const;

/** Settings we force: no prompts, no pager, no opportunistic index writes, English messages. */
const GIT_FIXED_ENV = {
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    LC_ALL: 'C'
} as const;

/**
 * Global options placed before every Git subcommand:
 *   --no-optional-locks     do not take the index lock to refresh (rewrite) .git/index
 *   --no-pager              never start a pager program
 *   -c core.fsmonitor=false a repository's config must not make Git launch an external helper
 */
const GIT_SAFETY_ARGS = ['--no-optional-locks', '--no-pager', '-c', 'core.fsmonitor=false'] as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface GitRun {
    exitCode: number;
    stdout: string;
    stderr: string;
}

/** How a tool wants the "Git output was too large" error worded. */
export interface OversizeExplanation {
    reason: string; // e.g. "too many changed files"; may be empty
    advice: string; // e.g. "Try a smaller limit."; may be empty
}

/** The extra properties Node adds to the error thrown when a child process fails. */
interface ProcessFailure extends Error {
    code?: string | number | null;
    killed?: boolean;
    stdout?: string;
    stderr?: string;
}

function isProcessFailure(value: unknown): value is ProcessFailure {
    return value instanceof Error;
}

// ---------------------------------------------------------------------------
// Running Git safely
// ---------------------------------------------------------------------------

const execFileAsync = promisify(execFile);

let cachedGitPath: string | undefined;

/**
 * Finds the `git` executable, looking ONLY in absolute PATH directories.
 * A relative or empty PATH entry means "the current directory", and on some systems (notably
 * Windows) a program in the working directory wins. The working directory here is the repository
 * we are inspecting, which could contain a fake `git`. So those entries are never used.
 */
export async function locateGit(): Promise<string> {
    if (cachedGitPath !== undefined) {
        return cachedGitPath;
    }

    const fileNames = process.platform === 'win32' ? ['git.exe'] : ['git'];
    for (const directory of (process.env['PATH'] ?? '').split(path.delimiter)) {
        if (directory === '' || !path.isAbsolute(directory)) {
            continue;
        }
        for (const fileName of fileNames) {
            const candidate = path.join(directory, fileName);
            try {
                const info = await stat(candidate);
                if (!info.isFile()) {
                    continue;
                }
                await access(candidate, constants.X_OK);
                cachedGitPath = candidate;
                return candidate;
            } catch {
                // Not in this directory (or not executable): try the next one.
            }
        }
    }

    throw new DevMateError('NOT_FOUND', 'Git is not installed, or its folder is not in the PATH of the DevMate server.');
}

/** Builds the child's environment from the allow-list above. */
function buildGitEnvironment(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...GIT_FIXED_ENV };
    for (const name of GIT_ENV_ALLOWLIST) {
        const value = process.env[name];
        if (value !== undefined) {
            env[name] = value;
        }
    }
    return env;
}

/**
 * Runs `git <safety args> <args>` inside `cwd`.
 * A non-zero exit code is RETURNED (the caller decides what it means, e.g. "not a repository").
 * Problems starting Git, timeouts and oversized output are THROWN as DevMateError.
 * `oversize` lets each tool word the "output too large" error for its own situation.
 */
export async function runGit(
    gitPath: string,
    args: readonly string[],
    cwd: string,
    maxOutputBytes: number,
    oversize: OversizeExplanation = { reason: '', advice: '' }
): Promise<GitRun> {
    try {
        const env = buildGitEnvironment();
        const command = [...GIT_SAFETY_ARGS, ...args];
        if (process.env.DEVMATE_LOCAL_API === '1') {
            // The HTTP host selects projects dynamically. Do not activate user/system
            // filters, fetch missing objects, or descend into a submodule's own config.
            Object.assign(env, { GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
                GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_CEILING_DIRECTORIES: path.dirname(cwd) });
            if (args[0] === 'status') command.push('--ignore-submodules=dirty');
        }
        const { stdout, stderr } = await execFileAsync(gitPath, command, {
            cwd,
            env,
            shell: false, // never interpret the arguments with a shell
            timeout: GIT_TIMEOUT_MS,
            killSignal: 'SIGKILL',
            maxBuffer: maxOutputBytes,
            windowsHide: true,
            encoding: 'utf8'
        });
        return { exitCode: 0, stdout, stderr };
    } catch (error) {
        if (!isProcessFailure(error)) {
            throw new DevMateError('UNEXPECTED', 'Git could not be run.');
        }
        if (error.code === 'ENOENT') {
            throw new DevMateError('NOT_FOUND', 'Git could not be started: the executable is missing or invalid.');
        }
        if (error.code === 'EACCES' || error.code === 'EPERM') {
            throw new DevMateError('PERMISSION_DENIED', 'Permission denied while starting Git.');
        }
        if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            const reason = oversize.reason === '' ? '' : ` (${oversize.reason})`;
            throw new DevMateError(
                'UNEXPECTED',
                `Git produced more than ${maxOutputBytes / (1024 * 1024)} MiB of output${reason}. ${oversize.advice}`.trimEnd()
            );
        }
        if (error.killed === true) {
            throw new DevMateError('UNEXPECTED', `Git did not finish within ${GIT_TIMEOUT_MS / 1000} seconds and was stopped.`);
        }
        if (typeof error.code === 'number') {
            return { exitCode: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
        }
        throw new DevMateError('UNEXPECTED', 'Git could not be run.');
    }
}

/** Logs a short, single-line excerpt of Git's error output to stderr (the server log, not the client). */
export function logGitFailure(what: string, run: GitRun): void {
    const excerpt = run.stderr.trim().split('\n')[0]?.slice(0, 200) ?? '';
    console.error(`[devmate-ai] git ${what} exited with code ${run.exitCode}: ${excerpt}`);
}

// ---------------------------------------------------------------------------
// Output hygiene
// ---------------------------------------------------------------------------

/**
 * File names are untrusted text, and on Linux they may contain newlines or other control
 * characters. Those are escaped (\xNN) so a crafted name cannot fake extra lines in the output.
 */
export function printable(text: string): string {
    return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (character) => {
        return `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`;
    });
}

// ---------------------------------------------------------------------------
// Is the target a Git repository?
// ---------------------------------------------------------------------------

/** The ways the target directory can fail to be a usable repository root. These are results, not errors. */
export type NotARepositoryKind = 'not-a-repository' | 'no-work-tree' | 'not-repository-root';

/**
 * Checks that the target directory is the top level of a Git work tree.
 * Returns 'repository', or the reason it is not one. Throws DevMateError for real failures.
 */
export async function probeRepository(git: string, root: string): Promise<'repository' | NotARepositoryKind> {
    if (process.env.DEVMATE_LOCAL_API === '1') {
        // Clean/process filters can execute repository-defined programs even during
        // git status. Inspect keys only, before probing or reading the working tree.
        const config = await runGit(git, ['config', '--no-includes', '--name-only', '--get-regexp',
            '^(filter\\.|include(if)?\\.|core\\.(worktree|alternaterefscommand)$|extensions\\.worktreeconfig$)'],
            root, MAX_PROBE_OUTPUT_BYTES);
        if (config.exitCode !== 1) throw new DevMateError('PERMISSION_DENIED',
            'Git configuration could not be verified or contains settings unsupported by the local API.');
    }
    // Is the target inside a work tree, and is it the TOP of that work tree?
    // `--show-cdup` prints the path up to the top-level directory; it is empty exactly at the top.
    const probe = await runGit(git, ['rev-parse', '--is-inside-work-tree', '--show-cdup'], root, MAX_PROBE_OUTPUT_BYTES);
    if (probe.exitCode !== 0) {
        if (/not a git repository/i.test(probe.stderr)) {
            return 'not-a-repository';
        }
        if (/dubious ownership/i.test(probe.stderr)) {
            throw new DevMateError(
                'PERMISSION_DENIED',
                'Git refuses to work in this repository because it is owned by a different user ("dubious ownership"). ' +
                    'DevMate never changes Git configuration; fix the ownership or add the directory to safe.directory yourself.'
            );
        }
        logGitFailure('rev-parse', probe);
        throw new DevMateError('UNEXPECTED', `Git could not inspect the directory (exit code ${probe.exitCode}).`);
    }

    const [insideWorkTree, topLevelPath] = probe.stdout.split('\n');
    if (insideWorkTree?.trim() !== 'true') {
        return 'no-work-tree'; // e.g. inside a .git directory, or a bare repository
    }
    if ((topLevelPath ?? '').trim() !== '') {
        return 'not-repository-root';
    }

    return 'repository';
}

/** The plain-language message each tool shows for a target that is not a usable repository root. */
export function describeNotARepository(kind: NotARepositoryKind, toolName: string): string {
    if (kind === 'not-a-repository') {
        return [
            'Git repository: no',
            'The target directory is not a Git repository (no .git was found here or in a parent directory).'
        ].join('\n');
    }
    if (kind === 'no-work-tree') {
        return [
            'Git repository: no working tree',
            'The target directory is inside Git\'s own data (a .git directory) or is a bare repository, so there is no working tree to report on.'
        ].join('\n');
    }
    return [
        'Git repository: no (the target directory is inside a Git repository, but is not its root)',
        `${toolName} only reports on a repository whose root is the target directory itself, so nothing outside the target directory is inspected.`
    ].join('\n');
}

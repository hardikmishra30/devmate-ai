import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { DevMateError } from '../types/index.js';
import { toDevMateError } from '../utils/filesystem.js';
import { isRecord, readPackageManifest } from '../utils/package-manifest.js';
import { textResult } from '../utils/tool-result.js';

const MAX_SCRIPTS = 100;
const MAX_COMMAND_LENGTH = 256;
const SAFE_NAME = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.:-]+$/i;
const TOKEN_PREFIX = /(?:gh[pousr]_|github_pat_|npm_|sk[-_]|AKIA[0-9A-Z]{16})/i;

function displayName(name: string): string {
    if (name.length > 128 || !SAFE_NAME.test(name) || TOKEN_PREFIX.test(name)) return '[name withheld]';
    return name;
}

const REDACTED = '[redacted]';
const SENSITIVE_KEY = /pass(?:word|wd|phrase)|secret|token|credential|api[-_]?key|private[-_]?key|access[-_]?key|auth(?:orization)?/i;
const SECRET_VALUE = /(?:gh[pousr]_|github_pat_|npm_[a-z0-9]{10}|sk[-_](?:live_|test_)?|xox[baprs]-|AKIA[0-9A-Z]{16}|AIza[\w-]{20}|eyJ[\w-]+\.[\w-]+\.[\w-]+|-----BEGIN [\w ]*PRIVATE KEY|:\/\/[^/\s]+@)/i;
const SAFE_SETTING = /^(?:NODE_ENV=(?:production|development|test)|(?:PORT|CI)=(?:\d{1,5}|true|false))$/i;

function containsCredential(word: string): boolean {
    return SECRET_VALUE.test(word) || /\b(?:bearer|basic)\s+\S/i.test(word)
        || /(?:^|[^a-z0-9])[a-f0-9]{32,}(?:$|[^a-z0-9])/i.test(word);
}

// Keep quoted strings and escaped spaces in one word. Operators are display
// boundaries only: no shell, interpolation, or environment lookup is involved.
const SHELL_PART = /(?:\\.|"(?:\\.|[^"\\])*"|'[^']*'|[^\s"'\\&|;<>])+|[&|;<>]+|\s+|./gs;

function displayCommand(command: string): string {
    if (!command.trim()) return '[empty command]';
    if (command.length > 4096 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(command)) {
        return '[preview withheld: long or non-single-line command]';
    }
    if (/\$\(|`|<<|\$\{[^}]*[:=]/.test(command)) return '[preview withheld: shell expansion]';
    let hideNext = false;
    let preview = '';
    for (const [part] of command.matchAll(SHELL_PART)) {
        if (part === '"' || part === "'" || part === '\\') return '[preview withheld: incomplete quoting]';
        if (/^\s/.test(part)) {
            preview += part;
            continue;
        }
        const word = part.replace(/["']/g, '').replace(/\\(.)/g, '$1');
        if (/^[&|;<>]+$/.test(part)) {
            hideNext = false;
            preview += part;
        } else if (hideNext) {
            preview += REDACTED;
            hideNext = /^(?:Bearer|Basic)$/i.test(word);
        } else if (/^(?:--?[\w.-]+|[A-Za-z_]\w*)=/.test(word) && !SAFE_SETTING.test(word)) {
            const key = word.slice(0, word.indexOf('='));
            // Ordinary CLI options aren't environment assignments.
            const safeOption = key.startsWith('-') && !SENSITIVE_KEY.test(key) && !containsCredential(word)
                && !SENSITIVE_KEY.test(word.slice(key.length + 1));
            if (containsCredential(key)) preview += REDACTED;
            else preview += safeOption ? part : `${key}=${REDACTED}`;
        } else if (/^--?[\w.-]+$/.test(word) && (SENSITIVE_KEY.test(word) || /^(?:-u|--user|-p)$/i.test(word))) {
            preview += part;
            hideNext = true;
        } else if (/^(?:[\w.-]+|\/\/[\w.-]+\/:[\w.-]+)$/.test(word) && SENSITIVE_KEY.test(word) && !containsCredential(word)) {
            // npm config set <key> <value> and similar positional settings.
            preview += part;
            hideNext = true;
        } else if (containsCredential(word)
            || (SENSITIVE_KEY.test(word) && /[:=\s]/.test(word))) {
            preview += REDACTED;
            hideNext = /[:=]$/.test(word);
        } else if (/^(?:bearer|basic)$/i.test(word)) {
            preview += part;
            hideNext = true;
        } else {
            preview += part;
        }
    }
    return preview.length <= MAX_COMMAND_LENGTH ? preview : `${preview.slice(0, MAX_COMMAND_LENGTH - 1)}…`;
}

function formatScripts(manifest: Record<string, unknown>): string {
    const scripts = manifest.scripts === undefined ? {} : manifest.scripts;
    if (!isRecord(scripts) || Object.values(scripts).some(value => typeof value !== 'string')) {
        throw new DevMateError('UNEXPECTED', 'scripts must be an object with string commands.');
    }
    const names = Object.keys(scripts).sort();
    const lines: string[] = [];
    if (typeof manifest.name === 'string' && manifest.name) lines.push(`Package: ${displayName(manifest.name)}`);
    lines.push(`Total scripts: ${names.length}`);
    if (names.length === 0) lines.push('No scripts are defined.');
    for (const name of names.slice(0, MAX_SCRIPTS)) {
        lines.push(`  ${displayName(name)}: ${displayCommand(scripts[name] as string)}`);
    }
    if (names.length > MAX_SCRIPTS) lines.push(`Showing the first ${MAX_SCRIPTS} scripts.`);
    return lines.join('\n');
}

export function registerCheckProjectScriptsTool(server: McpServer): void {
    server.registerTool('check_project_scripts', {
        title: 'Check Project Scripts',
        description: 'List scripts from one package.json without executing them. Command previews redact sensitive values.',
        inputSchema: z.object({
            subPath: z.string().max(4096).optional().describe('Directory relative to the configured project root. Defaults to the root.')
        }),
        annotations: { readOnlyHint: true }
    }, async ({ subPath }) => {
        try {
            return textResult(formatScripts(await readPackageManifest(subPath)));
        } catch (error) {
            const failure = toDevMateError(error, 'package.json');
            // Directory validation errors can include the caller's raw path.
            const message = failure.message.includes('The path "') ? 'The selected directory could not be accessed.' : failure.message;
            return textResult(`Error (${failure.code}): ${message}`, true);
        }
    });
}

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { DevMateError } from '../types/index.js';
import { toDevMateError } from '../utils/filesystem.js';
import { isRecord, readPackageManifest } from '../utils/package-manifest.js';
import { textResult } from '../utils/tool-result.js';

const GROUPS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;
const PACKAGE_NAME = /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/i;

function describeSpec(raw: string): string {
    const spec = raw.trim();
    if (/^(?:file:|link:|portal:|[a-z]:|[\\/]|\.{1,2}(?:[\\/]|$)|~[\\/])/i.test(spec)) return '[local path]';
    if (/^(?:git(?:[+:]|@)|ssh:|github:|gitlab:|bitbucket:|gist:|[^/@\s]+@[^/:\s]+:)/i.test(spec)) return '[Git]';
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(spec)) return '[URL]';
    if (/^[\w.-]+\/[\w.-]+(?:#.*)?$/.test(spec)) return '[Git]';
    if (/\.(?:tgz|tar\.gz)$/i.test(spec) && !spec.includes(':')) return '[local path]';
    // Only echo registry ranges/tags and ordinary workspace ranges. Other protocols
    // can wrap URLs or filesystem locations and must never be printed verbatim.
    if (/^(?:workspace:)?[a-zA-Z0-9.*~^<>=|+ -]+$/.test(spec)) return spec;
    return spec === '' ? '[empty specification]' : '[unrecognized source]';
}

function summarize(manifest: Record<string, unknown>): string {
    const lines = ['Declared dependencies in package.json:'];
    for (const group of GROUPS) {
        const entries = manifest[group] === undefined ? {} : manifest[group];
        if (!isRecord(entries)) throw new DevMateError('UNEXPECTED', `${group} must be an object.`);
        const names = Object.keys(entries).sort();
        lines.push('', `${group} (${names.length}):`);
        for (const name of names) {
            const spec = entries[name];
            if (!PACKAGE_NAME.test(name) || typeof spec !== 'string') {
                throw new DevMateError('UNEXPECTED', `${group} contains an invalid package name or specification.`);
            }
            lines.push(`  ${name}: ${describeSpec(spec)}`);
        }
    }
    return lines.join('\n');
}

export function registerAnalyzeDependenciesTool(server: McpServer): void {
    server.registerTool('analyze_dependencies', {
        title: 'Analyze Dependencies',
        description: 'List the direct dependencies declared in one package.json by group. Local and remote sources are labeled without revealing their locations.',
        inputSchema: z.object({
            subPath: z.string().optional().describe('Directory relative to the configured project root. Defaults to the root.')
        }),
        annotations: { readOnlyHint: true }
    }, async ({ subPath }) => {
        try {
            return textResult(summarize(await readPackageManifest(subPath)));
        } catch (error) {
            const failure = toDevMateError(error, 'package.json');
            return textResult(`Error (${failure.code}): ${failure.message}`, true);
        }
    });
}

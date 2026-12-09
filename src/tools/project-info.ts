// The get_project_info tool: name, path, counts and a directory tree of the target project.
// Read-only and never reads file contents.

import path from 'node:path';

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { DevMateError } from '../types/index.js';
import type { InspectionResult, ScanContext, TreeNode } from '../types/index.js';
import { IGNORED_DIRECTORIES } from '../utils/file-filters.js';
import { MAX_ENTRIES, scanDirectory } from '../utils/filesystem.js';
import { resolveScanBase, resolveTargetRoot } from '../utils/path-security.js';
import { textResult } from '../utils/tool-result.js';

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

const DEFAULT_MAX_DEPTH = 6;

const MAX_ALLOWED_DEPTH = 20;

// ---------------------------------------------------------------------------
// Inspection
// ---------------------------------------------------------------------------

async function inspectProject(subPath: string | undefined, maxDepth: number): Promise<InspectionResult> {
    const root = await resolveTargetRoot();
    const baseDir = await resolveScanBase(root, subPath);

    const ctx: ScanContext = {
        baseDir,
        maxDepth,
        entriesSeen: 0,
        fileCount: 0,
        directoryCount: 0,
        symlinkCount: 0,
        unreadable: [],
        depthLimited: false,
        entryLimitReached: false
    };
    const tree = await scanDirectory(baseDir, 0, ctx);

    return {
        projectName: path.basename(root) || root,
        projectPath: root,
        scannedRelativePath: path.relative(root, baseDir) || '.',
        maxDepth,
        fileCount: ctx.fileCount,
        directoryCount: ctx.directoryCount,
        symlinkCount: ctx.symlinkCount,
        unreadable: ctx.unreadable,
        depthLimited: ctx.depthLimited,
        entryLimitReached: ctx.entryLimitReached,
        tree
    };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function renderTree(rootLabel: string, nodes: TreeNode[]): string {
    const lines: string[] = [`${rootLabel}/`];

    const walk = (children: TreeNode[], prefix: string): void => {
        children.forEach((node, index) => {
            const isLast = index === children.length - 1;
            const marker = node.kind === 'directory' ? '/' : node.kind === 'symlink' ? ' @' : '';
            lines.push(`${prefix}${isLast ? '└── ' : '├── '}${node.name}${marker}`);
            if (node.children && node.children.length > 0) {
                walk(node.children, prefix + (isLast ? '    ' : '│   '));
            }
        });
    };

    walk(nodes, '');
    return lines.join('\n');
}

function formatResult(result: InspectionResult): string {
    const lines = [
        `Project directory name: ${result.projectName}`,
        `Absolute project path: ${result.projectPath}`,
        `Scanned path (relative to project): ${result.scannedRelativePath}`,
        `Total files: ${result.fileCount}`,
        `Total directories (excluding the scanned root): ${result.directoryCount}`,
        `Symbolic links (listed with "@", not followed): ${result.symlinkCount}`,
        `Ignored directories: ${[...IGNORED_DIRECTORIES].join(', ')}`
    ];

    if (result.depthLimited) {
        lines.push(`Note: depth limit of ${result.maxDepth} reached; deeper contents are not included in the counts or tree.`);
    }
    if (result.entryLimitReached) {
        lines.push(`Note: stopped after ${MAX_ENTRIES} entries; counts and tree are incomplete.`);
    }
    if (result.unreadable.length > 0) {
        lines.push(`Note: could not read these directories (permission denied or error): ${result.unreadable.join(', ')}`);
    }

    const treeLabel =
        result.scannedRelativePath === '.'
            ? result.projectName
            : `${result.projectName}/${result.scannedRelativePath.split(path.sep).join('/')}`;
    lines.push('', 'Directory tree:', renderTree(treeLabel, result.tree));
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// MCP registration
// ---------------------------------------------------------------------------

const getProjectInfoInput = z.object({
    subPath: z
        .string()
        .optional()
        .describe('Optional sub-directory to inspect, relative to the project root, e.g. "src". Defaults to the whole project.'),
    maxDepth: z
        .number()
        .int()
        .min(1)
        .max(MAX_ALLOWED_DEPTH)
        .optional()
        .describe(`How many directory levels to scan (1-${MAX_ALLOWED_DEPTH}). Defaults to ${DEFAULT_MAX_DEPTH}.`)
});

/** Registers get_project_info on the given server. */
export function registerProjectInfoTool(server: McpServer): void {
    server.registerTool(
        'get_project_info',
        {
            title: 'Get Project Info',
            description:
                'Inspects the configured project directory and returns its name, absolute path, file and directory counts, and a directory tree. Read-only: never reads file contents.',
            inputSchema: getProjectInfoInput,
            annotations: { readOnlyHint: true }
        },
        async ({ subPath, maxDepth }) => {
            console.error(`[devmate-ai] get_project_info called (subPath=${subPath ?? '.'}, maxDepth=${maxDepth ?? DEFAULT_MAX_DEPTH})`);
            try {
                const result = await inspectProject(subPath, maxDepth ?? DEFAULT_MAX_DEPTH);
                console.error(`[devmate-ai] scan finished: ${result.fileCount} files, ${result.directoryCount} directories`);
                return textResult(formatResult(result));
            } catch (error) {
                if (error instanceof DevMateError) {
                    console.error(`[devmate-ai] get_project_info failed (${error.code}): ${error.message}`);
                    return textResult(`Error (${error.code}): ${error.message}`, true);
                }
                console.error('[devmate-ai] get_project_info crashed:', error);
                return textResult('Error (UNEXPECTED): the project could not be inspected.', true);
            }
        }
    );
}
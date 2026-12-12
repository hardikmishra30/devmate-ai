// Shared types for DevMate AI.
//
// Almost everything here is a TypeScript `interface` or `type`, which exists only while
// type-checking and disappears at runtime. The one exception is the DevMateError class, which
// is a real runtime value; it lives here so that every module can import it without importing
// each other (which could create circular imports).

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type DevMateErrorCode =
    | 'NOT_FOUND'
    | 'PERMISSION_DENIED'
    | 'NOT_A_DIRECTORY'
    | 'PATH_OUTSIDE_TARGET'
    | 'PATH_IGNORED'
    | 'INVALID_PATH'
    | 'UNEXPECTED';

/** An error whose message is safe to show to the MCP client. */
export class DevMateError extends Error {
    readonly code: DevMateErrorCode;

    constructor(code: DevMateErrorCode, message: string) {
        super(message);
        this.name = 'DevMateError';
        this.code = code;
    }
}

// ---------------------------------------------------------------------------
// get_project_info types
// ---------------------------------------------------------------------------

export interface TreeNode {
    name: string;
    kind: 'file' | 'directory' | 'symlink';
    children?: TreeNode[];
}

/** Mutable bookkeeping shared by every step of one scan. */
export interface ScanContext {
    baseDir: string;
    maxDepth: number;
    entriesSeen: number;
    fileCount: number;
    directoryCount: number;
    symlinkCount: number;
    unreadable: string[];
    depthLimited: boolean;
    entryLimitReached: boolean;
}

export interface InspectionResult {
    projectName: string;
    projectPath: string;
    scannedRelativePath: string;
    maxDepth: number;
    fileCount: number;
    directoryCount: number;
    symlinkCount: number;
    unreadable: string[];
    depthLimited: boolean;
    entryLimitReached: boolean;
    tree: TreeNode[];
}

// ---------------------------------------------------------------------------
// search_code types
// ---------------------------------------------------------------------------

export interface SearchRequest {
    query: string;
    subPath: string | undefined;
    file: string | undefined;
    contextLines: number;
    extensions: string[] | undefined;
    caseSensitive: boolean;
    maxResults: number;
}

export interface SearchMatch {
    file: string; // relative to the project root, always with "/" separators
    line: number; // 1-based
    text: string;
    before: string[];
    after: string[];
}

export interface SkipCounts {
    sensitive: number;
    binary: number;
    tooLarge: number;
    unreadable: number;
    symlinks: number;
}

export type SearchLimit = 'files' | 'bytes' | 'entries';

/** Mutable bookkeeping shared by every step of one search. */
export interface SearchContext {
    root: string;
    needle: string; // the query, already lower-cased if the search is case-insensitive
    caseSensitive: boolean;
    extensions: ReadonlySet<string>;
    contextLines: number;
    maxResults: number;
    matches: SearchMatch[];
    totalMatches: number;
    filesScanned: number;
    bytesScanned: number;
    entriesVisited: number;
    skipped: SkipCounts;
    limitHit: SearchLimit | undefined;
    depthLimited: boolean; // true if at least one directory was not entered because of MAX_SEARCH_DEPTH
}

export interface SearchOutcome {
    query: string;
    caseSensitive: boolean;
    scannedRelativePath: string;
    extensions: string[];
    maxResults: number;
    matches: SearchMatch[];
    totalMatches: number;
    truncated: boolean;
    filesScanned: number;
    skipped: SkipCounts;
    limitHit: SearchLimit | undefined;
    depthLimited: boolean;
}

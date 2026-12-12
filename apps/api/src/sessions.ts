import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, type Tool } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { ApiError, selectDirectory } from './projects.js';

const installation = fileURLToPath(new URL('../../../', import.meta.url));
export const toolNames = ['get_project_info', 'search_code', 'find_todos', 'git_status', 'git_history',
    'analyze_dependencies', 'check_project_scripts', 'find_references'] as const;

class Session {
    readonly id = randomUUID();
    readonly client = new Client({ name: 'devmate-local-api', version: '0.1.0' });
    readonly transport: StdioClientTransport;
    readonly tools = new Map<string, Tool>();
    closed = false;
    readonly lifetime = new AbortController();

    constructor(readonly directory: string) {
        const trustedPath = (process.env.PATH ?? '').split(path.delimiter).filter(entry => {
            if (!path.isAbsolute(entry)) return false;
            const relative = path.relative(directory, entry);
            return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
        }).join(path.delimiter);
        this.transport = new StdioClientTransport({
            command: process.execPath, args: [path.join(installation, 'dist/index.js')],
            cwd: installation, env: { PATH: trustedPath, DEVMATE_TARGET_DIR: directory }, stderr: 'ignore'
        });
        this.client.onclose = () => { this.closed = true; this.lifetime.abort(); };
    }

    async start() {
        await this.client.connect(this.transport, { timeout: 10_000 });
        const { tools } = await this.client.listTools({}, { timeout: 10_000 });
        for (const tool of tools) {
            if (!toolNames.some(name => name === tool.name) || tool.annotations?.readOnlyHint !== true) continue;
            this.tools.set(tool.name, tool);
        }
        if (this.tools.size !== toolNames.length || this.closed) throw new Error('Incomplete discovery');
    }

    async close() {
        this.closed = true;
        this.lifetime.abort();
        await this.client.close();
        await this.transport.close(); // Also handles failures before client ownership.
    }

    get info() {
        return { sessionId: this.id, project: { name: path.basename(this.directory), path: this.directory } };
    }
}

export class Sessions {
    private active?: Session;
    private pending?: Promise<unknown>;
    private stopping = false;

    get current() { return this.active?.closed ? undefined : this.active?.info; }
    // Internal diagnostic for lifecycle tests; never sent over HTTP.
    get childPid() { return this.active?.transport.pid; }

    private exclusive<T>(operation: () => Promise<T>): Promise<T> {
        if (this.stopping) throw new ApiError(503, 'API is shutting down.');
        if (this.pending) throw new ApiError(409, 'Another session operation is in progress.');
        const task = operation().finally(() => { this.pending = undefined; });
        this.pending = task;
        return task;
    }

    private require(id: string) {
        if (!this.active || this.active.closed || this.active.id !== id) throw new ApiError(404, 'Session not found.');
        return this.active;
    }

    start(input: string) {
        return this.exclusive(async () => {
            const directory = await selectDirectory(input);
            await this.active?.close();
            this.active = undefined;
            const session = new Session(directory);
            try {
                await session.start();
                this.active = session;
                return session.info;
            } catch {
                await session.close();
                throw new ApiError(503, 'MCP startup failed. Check the root build and SDK compatibility.');
            }
        });
    }

    list(id: string) {
        return [...this.require(id).tools.values()];
    }

    signal(id: string) { return this.require(id).lifetime.signal; }

    call(id: string, name: string, args: Record<string, unknown>, timeout = 30_000) {
        return this.exclusive(async () => {
            const session = this.require(id);
            const tool = session.tools.get(name);
            if (!tool || Object.keys(args).some(key => !Object.hasOwn(tool.inputSchema.properties ?? {}, key))
                || tool.inputSchema.required?.some(key => !Object.hasOwn(args, key))) {
                throw new ApiError(400, 'Invalid tool or arguments.');
            }
            for (const field of ['subPath', 'file']) {
                const value = args[field];
                if (typeof value === 'string' && (path.win32.isAbsolute(value) || /^[a-z]:/i.test(value)
                    || value.includes('\0') || value.split(/[/\\]/).includes('..'))) {
                    throw new ApiError(400, `${field} must be inside the selected project.`);
                }
            }
            try {
                return await session.client.callTool({ name, arguments: args }, { timeout: Math.min(timeout, 30_000) });
            } catch {
                // A cancelled scan may still be running: discard the child before accepting new work.
                await session.close();
                throw new ApiError(502, 'MCP call failed or timed out. Start a new session.');
            }
        });
    }

    remove(id: string) {
        return this.exclusive(async () => {
            await this.require(id).close();
            this.active = undefined;
        });
    }

    async shutdown() {
        this.stopping = true;
        await this.pending?.catch(() => {});
        await this.active?.close();
        this.active = undefined;
    }
}

import express, { type ErrorRequestHandler } from 'express';
import { z } from 'zod/v4';
import { ApiError } from './projects.js';
import { Sessions, toolNames } from './sessions.js';
import { createGeminiProbe } from './ai/gemini.js';
import { ChatAgent, chatMessage } from './ai/agent.js';

export function startApi(port = 4317, testGemini = createGeminiProbe(), generate?: ConstructorParameters<typeof ChatAgent>[1]) {
    const sessions = new Sessions();
    const agent = new ChatAgent(sessions, generate);
    const app = express();
    app.disable('x-powered-by');
    app.use((req, res, next) => {
        const host = req.get('host');
        const origin = req.get('origin');
        const frontend = origin === 'http://127.0.0.1:5173';
        if (!host || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) || (origin && origin !== `http://${host}` && !frontend)) {
            throw new ApiError(403, 'Local same-origin requests only.');
        }
        res.vary('Origin');
        if (frontend) {
            res.set('Access-Control-Allow-Origin', origin);
            if (req.method === 'OPTIONS') {
                res.set('Access-Control-Allow-Methods', 'GET, POST, DELETE');
                res.set('Access-Control-Allow-Headers', 'Content-Type');
                res.sendStatus(204);
                return;
            }
        }
        if (req.method === 'POST' && !req.is('application/json')) throw new ApiError(415, 'Expected application/json.');
        res.set('Cache-Control', 'no-store');
        next();
    });
    app.use(express.json({ limit: '16kb', inflate: false }));
    app.param('id', (_req, _res, next, id) => {
        next(z.uuidv4().safeParse(id).success ? undefined : new ApiError(400, 'Invalid session ID.'));
    });
    app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
    app.post('/api/ai/test', async (req, res) => {
        z.strictObject({}).parse(req.body);
        res.json(await testGemini());
    });
    app.get('/api/projects', (_req, res) => res.json({ projects: sessions.current ? [sessions.current] : [] }));
    app.post('/api/project-session', async (req, res) => {
        const { path } = z.strictObject({ path: z.string().min(1).max(4096) }).parse(req.body);
        res.status(201).json(await sessions.start(path));
    });
    app.get('/api/sessions/:id/tools', (req, res) => res.json({ tools: sessions.list(req.params.id) }));
    app.get('/api/sessions/:id/chat/status', (req, res) => res.json(agent.status(req.params.id)));
    app.post('/api/sessions/:id/chat', async (req, res) => {
        const { message, context } = z.strictObject({ message: chatMessage, context: z.unknown().optional() }).parse(req.body);
        res.json(await agent.start(req.params.id, message, context));
    });
    app.post('/api/sessions/:id/chat/:turnId/approve', async (req, res) => {
        z.strictObject({}).parse(req.body);
        res.json(await agent.approve(req.params.id, z.uuidv4().parse(req.params.turnId)));
    });
    app.post('/api/sessions/:id/chat/:turnId/reject', (req, res) => {
        z.strictObject({}).parse(req.body);
        res.json(agent.reject(req.params.id, z.uuidv4().parse(req.params.turnId)));
    });
    app.post('/api/sessions/:id/tool-calls', async (req, res) => {
        const call = z.strictObject({ name: z.enum(toolNames), arguments: z.record(z.string(), z.unknown()) }).parse(req.body);
        // The MCP server validates argument values with its original Zod schema.
        const result = await sessions.call(req.params.id, call.name, call.arguments);
        res.status(result.isError ? 422 : 200).json(result);
    });
    app.delete('/api/sessions/:id', async (req, res) => {
        await sessions.remove(req.params.id);
        res.sendStatus(204);
    });
    app.use((_req, res) => res.status(404).json({ error: 'Unknown endpoint.' }));
    const errors: ErrorRequestHandler = (error, _req, res, _next) => {
        const status = error instanceof ApiError ? error.status : error instanceof z.ZodError ? 400 :
            [400, 413, 415].includes(error?.status) ? error.status : 500;
        res.status(status).json({ error: error instanceof ApiError ? error.message :
            status === 500 ? 'Internal API error.' : 'Invalid request.' });
    };
    app.use(errors);
    const server = app.listen(port, '127.0.0.1');
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;
    let closing: Promise<void> | undefined;
    function shutdown() {
        if (!closing) {
            const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
            server.closeAllConnections();
            closing = Promise.all([stopped, sessions.shutdown()]).then(() => {});
        }
        return closing;
    }
    return { server, sessions, shutdown };
}

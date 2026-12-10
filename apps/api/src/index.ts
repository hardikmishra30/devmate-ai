import { startApi } from './app.js';

const { server, shutdown } = startApi();
server.on('listening', () => console.error('DevMate API: http://127.0.0.1:4317'));
server.on('error', () => {
    console.error('Could not start the DevMate API listener.');
    process.exitCode = 1;
    void shutdown();
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) {
    process.once(signal, () => { void shutdown(); });
}

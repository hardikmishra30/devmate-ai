import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { startApi } from '../dist/app.js';
import { createGeminiProbe } from '../dist/ai/gemini.js';

test('Gemini probe uses only a fixed synthetic request behind the local API protections', async t => {
    // node --test isolates this file in its own process and does not load the API .env.
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_MODEL;
    const log = t.mock.method(console, 'info', () => {});
    let created = 0;
    const create = t.mock.fn(async () => ({ output_text: 'OK' }));
    const probe = createGeminiProbe(() => {
        created++;
        return { interactions: { create } };
    });
    const api = startApi(0, probe);
    t.after(() => api.shutdown());
    await once(api.server, 'listening');
    const base = `http://127.0.0.1:${api.server.address().port}/api`;
    const post = (body = {}, headers = {}) => fetch(`${base}/ai/test`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body)
    });

    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await post()).status, 503);
    process.env.GEMINI_API_KEY = 'mock-only';
    assert.equal((await post({ prompt: 'not allowed' })).status, 400);
    assert.equal((await post({}, { origin: 'https://example.invalid' })).status, 403);
    assert.equal((await post({}, { 'content-type': 'text/plain' })).status, 415);
    assert.equal(created, 0);

    const success = await post();
    assert.equal(success.status, 200);
    assert.deepEqual(await success.json(), { ok: true, model: 'gemini-3.5-flash-lite' });
    const [payload, options] = create.mock.calls[0].arguments;
    assert.deepEqual(payload, {
        model: 'gemini-3.5-flash-lite', input: 'Connectivity test. Reply with the single word OK.', store: false,
        automatic_continuation: false
    });
    assert.equal(options.maxRetries, 0);
    assert.equal(options.timeout_ms, 60_000);
    assert.ok(options.signal instanceof AbortSignal);

    create.mock.mockImplementation(async () => { throw new Error('sensitive mock diagnostic'); });
    const failed = await post();
    assert.equal(failed.status, 502);
    assert.doesNotMatch(await failed.text(), /sensitive mock diagnostic|mock-only/);
    create.mock.mockImplementation(async () => { throw Object.assign(new Error('private'), { status: 503 }); });
    const unavailable = await post();
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { error: 'Gemini is temporarily unavailable.' });
    for (const [status, category, message] of [
        [401, 'authentication', 'Gemini rejected the backend credentials.'],
        [403, 'access', 'Gemini denied access.'],
        [429, 'quota', 'Gemini quota or rate limit reached.'],
        [502, 'network', 'Could not connect to Gemini.']
    ]) {
        const error = new Error('private');
        Object.assign(error, category === 'network' ? { name: 'APIConnectionError' } : { status });
        create.mock.mockImplementation(async () => { throw error; });
        const response = await post();
        assert.equal(response.status, status);
        assert.deepEqual(await response.json(), { error: message });
        const [entry] = log.mock.calls.at(-1).arguments;
        assert.deepEqual(entry, { status, category, model: 'gemini-3.5-flash-lite', elapsedMs: entry.elapsedMs });
        assert.ok(Number.isInteger(entry.elapsedMs) && entry.elapsedMs >= 0);
    }
    create.mock.mockImplementation(async () => ({ output_text: ' ' }));
    assert.equal((await post()).status, 502);
    assert.equal(created, 1);
});

test('deadline aborts the pending SDK request at 60 seconds', async t => {
    process.env.GEMINI_MODEL = 'test-model';
    process.env.GEMINI_API_KEY = 'mock-only';
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const log = t.mock.method(console, 'info', () => {});
    let signal;
    const create = t.mock.fn((_payload, options) => new Promise((_resolve, reject) => {
        signal = options.signal;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const pending = createGeminiProbe(() => ({ interactions: { create } }))();
    assert.equal(create.mock.calls[0].arguments[0].model, 'test-model');
    t.mock.timers.tick(59_999);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(signal.aborted, true);
    await assert.rejects(pending, { status: 504, message: 'Gemini connection test timed out.' });
    assert.equal(create.mock.callCount(), 1);
    assert.equal(log.mock.calls[0].arguments[0].category, 'timeout');
});

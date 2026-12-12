import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startApi } from '../dist/app.js';

test('local HTTP API with real MCP children', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'devmate api '));
    const first = path.join(root, 'first'), second = path.join(root, 'second');
    const file = path.join(first, 'sample.ts');
    await Promise.all([mkdir(first), mkdir(second)]);
    await writeFile(file, 'const auth = 1; // auth-page\n');
    const api = startApi(0);
    t.after(async () => {
        await api.shutdown();
        await rm(root, { recursive: true, force: true });
    });
    await once(api.server, 'listening');
    const base = `http://127.0.0.1:${api.server.address().port}/api`;
    const post = (url, body) => fetch(base + url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const select = async directory => {
        const response = await post('/project-session', { path: directory });
        assert.equal(response.status, 201);
        const result = await response.json();
        assert.equal(result.project.path, await realpath(directory));
        return `/sessions/${result.sessionId}`;
    };
    const assertDead = pid => {
        assert.ok(Number.isInteger(pid));
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    };

    assert.equal((await fetch(base + '/health')).status, 200);
    assert.equal((await fetch(base + '/projects', { headers: { Origin: 'https://example.invalid' } })).status, 403);
    const frontendOrigin = 'http://127.0.0.1:5173';
    const preflight = await fetch(base + '/project-session', { method: 'OPTIONS', headers: {
        Origin: frontendOrigin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type'
    } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), frontendOrigin);
    assert.equal((await fetch(base + '/projects', { headers: { Origin: 'http://127.0.0.1:5174' } })).status, 403);
    assert.deepEqual(await (await fetch(base + '/projects')).json(), { projects: [] });
    for (const invalid of ['.', '', path.parse(root).root, path.join(root, 'missing'), file, '\\\\host\\share']) {
        assert.equal((await post('/project-session', { path: invalid })).status, 400);
    }
    const one = await select(first);
    const pid = api.sessions.childPid;
    const listed = await (await fetch(base + one + '/tools')).json();
    assert.deepEqual(listed.tools.map(t => t.name).sort(), [
        'get_project_info', 'search_code', 'find_todos', 'git_status', 'git_history',
        'analyze_dependencies', 'check_project_scripts', 'find_references'
    ].sort());
    const call = (name, args) => post(one + '/tool-calls', { name, arguments: args });
    const search = args => call('search_code', { query: 'marker', ...args });
    await writeFile(path.join(first, 'context.ts'), 'before\nconst marker = 1;\nafter');
    const scoped = await search({ file: 'context.ts', contextLines: 1 });
    assert.equal(scoped.status, 200);
    assert.match((await scoped.json()).content[0].text, /context.ts\n  1 \| before\n  2: const marker = 1;\n  3 \| after/);
    assert.equal((await search({ file: '..\\context.ts' })).status, 400);
    for (const args of [{ file: '.env.ts' }, { file: 'dist/app.ts' }, { contextLines: 4 },
        { file: 'context.ts', subPath: '.' }]) assert.equal((await search(args)).status, 422);
    const info = await (await call('get_project_info', {})).json();
    assert.match(info.content[0].text, /sample\.ts/);
    const refs = await (await call('find_references', { query: 'auth' })).json();
    assert.match(refs.content[0].text, /Total matches: 1\b/);
    assert.match((await (await call('git_status', {})).json()).content[0].text, /Git repository: no/);
    execFileSync('git', ['init', '-q'], { cwd: first });
    assert.match((await (await call('git_status', {})).json()).content[0].text, /Git repository: yes/);
    execFileSync('git', ['config', 'filter.fixture.clean', 'unused-fixture-value'], { cwd: first });
    assert.equal((await call('git_status', {})).status, 422);
    for (const [name, args] of [['anything', {}], ['git_status', { extra: true }], ['find_references', {}],
        ['search_code', { query: 'auth', subPath: '..' }]]) {
        assert.equal((await call(name, args)).status, 400);
    }
    assert.equal((await call('find_references', { query: 'x', maxResults: 201 })).status, 422);
    assert.equal((await fetch(base + '/sessions/not-a-uuid/tools')).status, 400);
    const two = await select(second);
    assertDead(pid);
    assert.equal((await fetch(base + one + '/tools')).status, 404);
    const pid2 = api.sessions.childPid;
    assert.equal((await fetch(base + two, { method: 'DELETE' })).status, 204);
    assertDead(pid2);
    await select(first);
    const last = api.sessions.childPid;
    await api.shutdown();
    assertDead(last);
});

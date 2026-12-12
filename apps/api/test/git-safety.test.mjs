import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { startApi } from '../dist/app.js';

// Synthetic loose objects: exercise a populated history without running a project's
// hooks, creating a user commit, or depending on the developer's identity/config.
async function fixtureObject(repo, type, body) {
    const bytes = Buffer.from(`${type} ${Buffer.byteLength(body)}\0${body}`);
    const hash = createHash('sha1').update(bytes).digest('hex');
    const directory = path.join(repo, '.git', 'objects', hash.slice(0, 2));
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, hash.slice(2)), deflateSync(bytes));
    return hash;
}

test('standalone stdio and HTTP Git tools use the same isolated policy', async t => {
    const repo = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'devmate-git-policy-')));
    const git = (...args) => execFileSync('git', args, { cwd: repo, env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null'
    } });
    const api = startApi(0);
    const standalone = new Client({ name: 'fixture', version: '1' });
    t.after(async () => {
        await standalone.close();
        await api.shutdown();
        await fs.rm(repo, { recursive: true, force: true });
    });
    await once(api.server, 'listening');
    git('init', '-q', '--object-format=sha1', '--initial-branch=fixture', '--template=');
    const tree = await fixtureObject(repo, 'tree', '');
    const identity = 'Fixture <fixture@example.invalid> 1700000000 +0000';
    const head = await fixtureObject(repo, 'commit', `tree ${tree}\nauthor ${identity}\ncommitter ${identity}\n\nFixture history\n`);
    await fs.writeFile(path.join(repo, '.git/refs/heads/fixture'), head);
    await fs.writeFile(path.join(repo, 'sample.ts'), '// synthetic fixture');
    // Deliberately unusable paths/settings. They must not change Git discovery,
    // configuration or helper lookup; do not supply executable helper programs.
    const global = path.join(repo, 'untrusted-config');
    await fs.writeFile(global, '[filter "fixture"]\n clean = nonexistent-fixture-helper\n');
    const overrides = {
        GIT_CONFIG_GLOBAL: global, GIT_DIR: path.join(repo, 'absent'), GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'filter.override.clean', GIT_CONFIG_VALUE_0: 'nonexistent-fixture-helper',
        GIT_EXTERNAL_DIFF: 'nonexistent-fixture-helper'
    };
    // The HTTP server launches its child when the project session is created.
    for (const [key, value] of Object.entries(overrides)) {
        const previous = process.env[key];
        process.env[key] = value;
        t.after(() => {
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
        });
    }
    await standalone.connect(new StdioClientTransport({
        command: process.execPath, args: [fileURLToPath(new URL('../../../dist/index.js', import.meta.url))],
        env: { DEVMATE_TARGET_DIR: repo, PATH: process.env.PATH, ...overrides }, stderr: 'ignore'
    }));
    const base = `http://127.0.0.1:${api.server.address().port}/api`;
    const post = (route, body) => fetch(base + route, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const session = await post('/project-session', { path: repo });
    assert.equal(session.status, 201);
    const { sessionId } = await session.json();
    async function both(name, denied = false) {
        const direct = await standalone.callTool({ name, arguments: {} });
        const response = await post(`/sessions/${sessionId}/tool-calls`, { name, arguments: {} });
        assert.equal(response.status, denied ? 422 : 200);
        const http = await response.json();
        assert.deepEqual(direct.content, http.content);
        assert.equal(Boolean(direct.isError), denied);
        return direct.content[0].text;
    }
    assert.match(await both('git_status'), /sample\.ts/);
    assert.match(await both('git_history'), /Fixture history/);
    for (const key of ['filter.fixture.clean', 'filter.fixture.process', 'diff.external', 'diff.fixture.command',
        'diff.fixture.textconv', 'core.alternateRefsCommand', 'include.path']) {
        git('config', '--local', key, 'nonexistent-fixture-helper');
        for (const tool of ['git_status', 'git_history']) assert.match(await both(tool, true), /PERMISSION_DENIED/);
        git('config', '--local', '--unset', key);
    }
    assert.match(await both('git_history'), /Fixture history/);
});

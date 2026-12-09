import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerFindReferencesTool } from '../dist/tools/find-references.js';

test('find_references', async t => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'devmate-refs-'));
    const previous = process.env.DEVMATE_TARGET_DIR;
    process.env.DEVMATE_TARGET_DIR = root;
    t.after(async () => {
        if (previous === undefined) delete process.env.DEVMATE_TARGET_DIR;
        else process.env.DEVMATE_TARGET_DIR = previous;
        await fs.rm(root, { recursive: true });
    });
    for (const dir of ['src', 'dist', '.aws', 'node_modules']) await fs.mkdir(path.join(root, dir));
    const files = {
        'main.ts': 'user(user);\r\nusername user_id $user überuser user2 2user\nUser\n',
        'src/app.js': '// user\nconst text = "user";',
        'dist/bundle.ts': 'user', '.aws/cache.ts': 'user', 'node_modules/lib.ts': 'user',
        '.env.ts': 'user', 'key.pem': 'user', 'package-lock.json': 'user',
        'image.ts': '\0user', 'ignored.xyz': 'user'
    };
    for (const [file, text] of Object.entries(files)) await fs.writeFile(path.join(root, file), text);
    let call, schema;
    registerFindReferencesTool({ registerTool(name, metadata, handler) {
        assert.equal(name, 'find_references');
        assert.equal(metadata.annotations.readOnlyHint, true);
        schema = metadata.inputSchema;
        call = handler;
    } });
    async function search(options = {}, error = false) {
        const result = await call(schema.parse({ query: 'user', ...options }));
        assert.equal(result.isError, error);
        return result.content[0].text;
    }
    await t.test('counts occurrences, including comments and strings, at exact identifier boundaries', async () => {
        const text = await search();
        for (const line of ['Total matches: 4', 'Files scanned: 2', 'Files skipped: 5', 'Truncated: no',
            'main.ts:1:1: user(user);', 'main.ts:1:6:', 'src/app.js:1:4:', 'src/app.js:2:15:']) assert.ok(text.includes(line), line);
        assert.match(await search({ query: '$user' }), /Total matches: 1\b/);
        assert.match(await search({ query: 'absent' }), /No matches found/);
        assert.match(await search({ caseSensitive: false }), /Total matches: 5\b/);
    });
    await t.test('extension, path and output limits', async () => {
        assert.match(await search({ extensions: ['.TS', '.pem'] }), /Total matches: 2\b/);
        assert.match(await search({ subPath: 'src' }), /Files scanned: 1\b/);
        const limited = await search({ maxResults: 1 });
        for (const line of ['Total matches: 4', 'Results shown: 1', 'Truncated: yes']) assert.ok(limited.includes(line));
    });
    await t.test('auth matches standalone identifiers but not parts of compound names', async () => {
        const standalone = ['const auth = service;', 'auth: { enabled: true }', 'auth.uid()', 'import { auth } from "./service";'];
        const compounds = ['auth-page', 'auth-container', 'auth-title', 'auth-form', 'auth-link', 'auth_title',
            'auth123', 'myauth', 'authUser', 'pre-auth', 'pre-auth-page', 'AUTH-page'];
        const lines = [...standalone, 'AUTH.uid()', ...compounds, 'count--;'];
        await fs.writeFile(path.join(root, 'src/auth.ts'), lines.join('\n'));
        for (const caseSensitive of [true, false]) {
            const text = await search({ query: 'auth', subPath: 'src', caseSensitive });
            const expected = caseSensitive ? standalone : [...standalone, 'AUTH.uid()'];
            assert.deepEqual(text.split('\n').filter(line => line.startsWith('src/auth.ts:')).map(line =>
                line.replace(/^src\/auth\.ts:\d+:\d+: /, '')), expected);
        }
        assert.match(await search({ query: 'count' }), /Total matches: 1\b/);
    });
    await t.test('invalid input, traversal and exclusions', async () => {
        for (const subPath of ['..', root, 'main.ts', 'not-here', 'dist', '.aws', '\0']) {
            assert.match(await search({ subPath }, true), /Error \(/);
        }
        for (const options of [{ query: 'u.*' }, { maxResults: 201 }, { extensions: ['ts'] }]) {
            assert.equal(schema.safeParse({ query: 'user', ...options }).success, false);
        }
    });
    await t.test('continues when opening a file is denied', async () => {
        // chmod does not reliably deny reads on Windows or as root. Fail the real
        // open boundary for one fixture while allowing all other filesystem calls.
        const open = fs.open;
        const mock = t.mock.method(fs, 'open', async (file, ...args) => {
            if (path.basename(file) === 'main.ts') throw Object.assign(new Error('denied'), { code: 'EACCES' });
            return open(file, ...args);
        });
        syncBuiltinESMExports();
        try {
            const text = await search();
            assert.match(text, /unreadable: 1/);
            assert.match(text, /Total matches: 2\b/);
        } finally {
            mock.mock.restore();
            syncBuiltinESMExports();
        }
    });
});

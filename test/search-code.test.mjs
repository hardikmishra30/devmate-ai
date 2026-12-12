import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerSearchCodeTool } from '../dist/tools/search-code.js';

test('search_code on synthetic files', async t => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'devmate-search-')));
    const original = process.env.DEVMATE_TARGET_DIR;
    process.env.DEVMATE_TARGET_DIR = root;
    t.after(async () => {
        if (original === undefined) delete process.env.DEVMATE_TARGET_DIR;
        else process.env.DEVMATE_TARGET_DIR = original;
        await fs.rm(root, { recursive: true, force: true });
    });
    const sample = path.join(root, 'src', 'sample.ts');
    await fs.mkdir(path.dirname(sample));
    await fs.writeFile(sample, 'private preamble\r\nbefore\r\nHIT here\r\nbetween\r\nhit again\r\nafter\r\nprivate tail');
    await fs.writeFile(path.join(root, 'other.js'), 'hit elsewhere');
    let schema, handler;
    registerSearchCodeTool({ registerTool(_name, metadata, fn) { schema = metadata.inputSchema; handler = fn; } });
    async function search(args, expectError = false) {
        const reply = await handler(schema.parse({ query: 'hit', ...args }));
        assert.equal(reply.isError, expectError, reply.content[0].text);
        return reply.content[0].text;
    }

    await t.test('default literal, case, extension and line-only behavior', async () => {
        const text = await search({});
        assert.match(text, /Files scanned: 2\nTotal matching lines: 3/);
        assert.match(text, /src\/sample.ts\n  3: HIT here\n  5: hit again/);
        assert.doesNotMatch(text, /between|private|before|after/);
        assert.match(await search({ subPath: 'src', caseSensitive: true }), /Total matching lines: 1/);
        assert.match(await search({ extensions: ['.js'] }), /Files scanned: 1/);
    });
    await t.test('exact file opens only the target, never enumerates a directory, and merges context', async t => {
        const open = t.mock.method(fs, 'open');
        const list = t.mock.method(fs, 'readdir');
        syncBuiltinESMExports();
        try {
            const text = await search({ file: 'src/sample.ts', contextLines: 1 });
            assert.deepEqual(open.mock.calls.map(c => path.relative(root, c.arguments[0])), [path.relative(root, sample)]);
            assert.equal(list.mock.callCount(), 0);
            assert.match(text, /  2 \| before\n  3: HIT here\n  4 \| between\n  5: hit again\n  6 \| after$/);
            assert.equal(text.split('between').length, 2);
            assert.ok(!text.includes(root));
            assert.doesNotMatch(text, /private|elsewhere/);
            assert.doesNotMatch(await search({ file: 'src/sample.ts', query: 'missing', contextLines: 3 }), /between|private|hit again/);
        } finally {
            open.mock.restore(); list.mock.restore(); syncBuiltinESMExports();
        }
    });
    await t.test('rejects malformed arguments, traversal, sensitive and ignored targets', async () => {
        for (const args of [{ file: ' ' }, { file: 1 }, { contextLines: -1 }, { contextLines: 4 },
            { contextLines: 0.5 }, { contextLines: '2' }, { maxResults: 201 }, { other: true }]) {
            assert.equal(schema.safeParse({ query: 'hit', ...args }).success, false);
        }
        for (const file of ['../sample.ts', 'src\\..\\sample.ts', sample, 'C:sample.ts', '\\\\host\\share\\x.ts',
            'src/sample.ts:stream.ts', '.env.ts', 'key.pem', 'credentials.json', 'package-lock.json',
            'DiSt/main.ts', '.git/index.ts', '.aws/test.ts', 'node_modules/lib.ts']) {
            assert.match(await search({ file }, true), /Error \((PATH_IGNORED|INVALID_PATH)\)/);
        }
        assert.match(await search({ file: 'src/sample.ts', subPath: 'src' }, true), /either file or subPath/);
        assert.match(await search({ subPath: 'src/../src' }, true), /INVALID_PATH/);
        assert.match(await search({ file: 'src/sample.ts', extensions: ['.js'] }, true), /PATH_IGNORED/);
    });
    await t.test('rejects linked directories including Windows junctions', async () => {
        await fs.symlink(path.dirname(sample), path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
        assert.match(await search({ file: 'linked/sample.ts' }, true), /INVALID_PATH/);
        assert.match(await search({ subPath: 'linked' }, true), /INVALID_PATH/);
        assert.match(await search({}), /Total matching lines: 3/);
    });
    await t.test('an opened handle must identify the original regular file', async t => {
        const open = fs.open;
        const mock = t.mock.method(fs, 'open', (_file, flags) => open(path.join(root, 'other.js'), flags));
        syncBuiltinESMExports();
        try {
            const error = await search({ file: 'src/sample.ts' }, true);
            assert.match(error, /changed during inspection/);
            assert.doesNotMatch(error, /elsewhere/);
        } finally { mock.mock.restore(); syncBuiltinESMExports(); }
    });
    await t.test('skips oversized files; discards a growing file without consuming appended bytes', async t => {
        await fs.writeFile(path.join(root, 'large.ts'), Buffer.alloc(1024 * 1024 + 1, 'x'));
        assert.match(await search({ file: 'large.ts' }), /1 too large/);
        const open = fs.open;
        const initial = (await fs.stat(sample)).size;
        let actual = 0;
        const mock = t.mock.method(fs, 'open', async (...args) => {
            const handle = await open(...args);
            const read = handle.read.bind(handle);
            handle.read = async (...params) => {
                await fs.appendFile(sample, '\nhit appended');
                const result = await read(...params);
                actual += result.bytesRead;
                return result;
            };
            return handle;
        });
        syncBuiltinESMExports();
        try {
            const text = await search({ file: 'src/sample.ts' }, true);
            assert.match(text, /changed while being read/);
            assert.doesNotMatch(text, /hit again|appended/);
            assert.equal(actual, initial);
        } finally { mock.mock.restore(); syncBuiltinESMExports(); }
    });
    await t.test('reports match and UTF-8 output limits independently', async () => {
        const file = 'many.ts';
        await fs.writeFile(path.join(root, file), ('hit' + '界'.repeat(197) + '\n').repeat(201));
        const one = await search({ file, maxResults: 1, contextLines: 3 });
        assert.match(one, /Total matching lines: 201\nResults shown: 1\nTruncated by result limit: yes/);
        assert.doesNotMatch(one, /  2 [|:]/);
        const capped = await search({ file, maxResults: 200 });
        assert.match(capped, /Output truncated at 64 KiB/);
        assert.ok(Buffer.byteLength(capped) <= 65536);
        assert.equal(Number(/Results shown: (\d+)/.exec(capped)[1]), capped.match(/^  \d+: /gm).length);
    });
    await t.test('directory reads stop at the aggregate 25 MiB budget', async () => {
        const dir = path.join(root, 'budget');
        await fs.mkdir(dir);
        const content = Buffer.alloc(1024 * 1024, 'x');
        for (let i = 0; i < 26; i++) await fs.writeFile(path.join(dir, `${i}.js`), content);
        const text = await search({ subPath: 'budget' });
        assert.match(text, /Files scanned: 25\b/);
        assert.match(text, /bytes limit was reached; totals are a lower bound/);
    });
});

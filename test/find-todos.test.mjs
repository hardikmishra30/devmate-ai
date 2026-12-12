import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerFindTodosTool } from '../dist/tools/find-todos.js';

test('find_todos preserves comment discovery with a verified, bounded reader', async t => {
    const temp = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'devmate-todos-')));
    const root = path.join(temp, 'project');
    await fs.mkdir(root);
    const previous = process.env.DEVMATE_TARGET_DIR;
    process.env.DEVMATE_TARGET_DIR = root;
    t.after(async () => {
        if (previous === undefined) delete process.env.DEVMATE_TARGET_DIR;
        else process.env.DEVMATE_TARGET_DIR = previous;
        await fs.rm(temp, { recursive: true, force: true });
    });
    let run;
    registerFindTodosTool({ registerTool(_name, metadata, handler) {
        run = async (args = {}, error = false) => {
            const reply = await handler(metadata.inputSchema.parse(args));
            assert.equal(reply.isError, error, reply.content[0].text);
            return reply.content[0].text;
        };
    } });
    await t.test('line numbers, marker filters, result limits and excluded paths', async () => {
        await fs.writeFile(path.join(root, 'sample.ts'), 'const msg = "// TODO not a comment";\r\n// TODO fix\r\n/* FIXME later */');
        for (const dir of ['DiSt', '.aws']) {
            await fs.mkdir(path.join(root, dir));
            await fs.writeFile(path.join(root, dir, 'hidden.ts'), '// TODO hidden');
            assert.match(await run({ subPath: dir }, true), /PATH_IGNORED/);
        }
        await fs.writeFile(path.join(root, 'credentials.json'), '// TODO hidden');
        const output = await run({ maxResults: 1 });
        assert.match(output, /Total findings: 2\nFindings shown: 1\nTruncated by result limit: yes/);
        assert.match(output, /sample.ts\n  2: \[TODO\] \/\/ TODO fix/);
        assert.doesNotMatch(output, /not a comment|hidden/);
        assert.match(await run({ markers: ['FIXME'] }), /3: \[FIXME\]/);
    });
    await t.test('does not enter directory symlinks or Windows junctions, even as scan bases', async () => {
        const external = path.join(temp, 'outside');
        await fs.mkdir(external);
        await fs.writeFile(path.join(external, 'outside.ts'), '// TODO external');
        await fs.symlink(external, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
        assert.match(await run(), /1 symbolic links/);
        assert.doesNotMatch(await run(), /outside\.ts/);
        assert.match(await run({ subPath: 'linked' }, true), /Error \(/);
        assert.match(await run({ subPath: '../outside' }, true), /INVALID_PATH/);
    });
    await t.test('detects replacement after opening; reports neither file', async t => {
        const dir = path.join(root, 'replacement');
        await fs.mkdir(dir);
        const file = path.join(dir, 'file.ts');
        await fs.writeFile(file, '// TODO old contents');
        const open = fs.open;
        const mock = t.mock.method(fs, 'open', async (...args) => {
            const handle = await open(...args);
            await fs.rename(file, path.join(temp, 'old.ts'));
            await fs.writeFile(file, '// TODO new contents');
            return handle;
        });
        syncBuiltinESMExports();
        try {
            const output = await run({ subPath: 'replacement' });
            assert.match(output, /1 unreadable/);
            assert.match(output, /No findings/);
        } finally { mock.mock.restore(); syncBuiltinESMExports(); }
    });
    await t.test('oversize skipped, growing file discarded, bytes consumed still count toward 25 MiB', async t => {
        const dir = path.join(root, 'budget');
        await fs.mkdir(dir);
        const mib = 1024 * 1024;
        const content = Buffer.alloc(mib, 'x');
        content.write('// TODO ');
        await fs.writeFile(path.join(dir, '00.ts'), Buffer.alloc(mib + 1));
        for (let i = 10; i < 36; i++) await fs.writeFile(path.join(dir, `${i}.ts`), content);
        const open = fs.open;
        let bytes = 0;
        const mock = t.mock.method(fs, 'open', async (file, ...flags) => {
            const handle = await open(file, ...flags);
            const read = handle.read.bind(handle);
            handle.read = async (...params) => {
                if (path.basename(file) === '10.ts' && !bytes) await fs.appendFile(file, '\n// TODO appended');
                const result = await read(...params);
                bytes += result.bytesRead;
                return result;
            };
            return handle;
        });
        syncBuiltinESMExports();
        try {
            const output = await run({ subPath: 'budget' });
            assert.equal(bytes, 25 * mib);
            assert.match(output, /Total findings: 24\b/);
            assert.match(output, /1 too large.*1 unreadable/);
            assert.match(output, /bytes limit was reached/);
            assert.doesNotMatch(output, /10\.ts|appended/);
        } finally { mock.mock.restore(); syncBuiltinESMExports(); }
    });
});

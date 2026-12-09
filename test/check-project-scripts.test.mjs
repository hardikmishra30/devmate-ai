import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerCheckProjectScriptsTool } from '../dist/tools/check-project-scripts.js';

test('package script command previews', async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'devmate-previews-'));
    const previous = process.env.DEVMATE_TARGET_DIR;
    process.env.DEVMATE_TARGET_DIR = dir;
    t.after(async () => {
        if (previous === undefined) delete process.env.DEVMATE_TARGET_DIR;
        else process.env.DEVMATE_TARGET_DIR = previous;
        await rm(dir, { recursive: true });
    });
    let inspect;
    registerCheckProjectScriptsTool({
        registerTool(name, metadata, handler) {
            assert.equal(name, 'check_project_scripts');
            assert.equal(metadata.annotations.readOnlyHint, true);
            inspect = handler;
        }
    });

    const ordinary = [
        'vite', 'node server.js', 'tsc', 'vite build',
        'cd client && npm run build',
        'concurrently "npm run start:client" "npm run start:server"',
        'npm install && npm install --prefix client && npm install --prefix server',
        'npm run dev --prefix client', 'npm start --prefix server',
        'NODE_ENV=production PORT=3000 node server.js',
        'npm test || npm run lint; echo "a & b" | cat > result.txt'
    ];
    const examples = new Map(ordinary.map(command => [command, command]));
    for (const pair of [
        ['cross-env API_KEY="demo value" vite && npm test', 'cross-env API_KEY=[redacted] vite && npm test'],
        ['OTHER=private node server.js', 'OTHER=[redacted] node server.js'],
        ['tool --password "demo & value" && vite', 'tool --password [redacted] && vite'],
        ['tool --token=demo', 'tool --token=[redacted]'],
        ['npm config set //registry.example.invalid/:_authToken dummy', 'npm config set //registry.example.invalid/:_authToken [redacted]'],
        ['curl -H "Authorization: Bearer dummy" https://user:pass@example.invalid', 'curl -H [redacted] [redacted]'],
        ['echo ghp_example', 'echo [redacted]'],
        ['echo 0123456789abcdef0123456789abcdef', 'echo [redacted]'],
        ['node --header="Bearer demo"', 'node --header=[redacted]'],
        ['echo `example`', '[preview withheld: shell expansion]'],
        ['echo "unclosed', '[preview withheld: incomplete quoting]'],
        ['echo first\nsecond', '[preview withheld: long or non-single-line command]'],
        ['z'.repeat(300), 'z'.repeat(255) + '…']
    ]) examples.set(...pair);
    const scripts = Object.fromEntries([...examples.keys()].map((command, i) => [`example-${i}`, command]));
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts }));
    const result = await inspect({});
    assert.equal(result.isError, false);
    const lines = result.content[0].text.split('\n');
    let index = 0;
    for (const [command, expected] of examples) {
        assert.ok(lines.includes(`  example-${index++}: ${expected}`), command);
    }
});

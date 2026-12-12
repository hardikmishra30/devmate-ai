import assert from 'node:assert/strict';
import test from 'node:test';
import { followUpRequest, selectContext } from '../src/followUp.ts';

test('selecting a question or passage sends only the reviewed text', () => {
    const question = selectContext('s', 'question', 'Why this check?');
    assert.deepEqual(followUpRequest('s', 'Explain', question), { message: 'Explain', context: {
        sessionId: 's', kind: 'question', text: 'Why this check?'
    } });
    const excerpt = selectContext('s', 'excerpt', 'omit\nfile.ts:17\nomit', 5, 15);
    assert.deepEqual(followUpRequest('s', 'Why?', excerpt), { message: 'Why?', context: {
        sessionId: 's', kind: 'excerpt', text: 'file.ts:17'
    } });
});

test('long passages are bounded without cutting a surrogate pair; cleared or stale selections send nothing extra', () => {
    const selection = selectContext('s', 'excerpt', 'a'.repeat(999) + '🙂suffix');
    assert.equal(selection.context.text, 'a'.repeat(999));
    assert.deepEqual(followUpRequest('new-session', 'Next', selection), { message: 'Next' });
    assert.deepEqual(followUpRequest('s', 'Next', undefined), { message: 'Next' });
});

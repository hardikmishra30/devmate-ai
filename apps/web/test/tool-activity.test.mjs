import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ToolActivityList } from '../src/components/ToolActivityList.tsx';

const call = (states, delivery = 'not_attempted') => ({
    tool: 'find_references', argumentSummary: 'query supplied', states, delivery
});
const render = calls => renderToStaticMarkup(createElement(ToolActivityList, { record: { id: 'turn', calls, omitted: 0 } }));

test('renders the backend batch in order without inventing delivery or adding decision controls', () => {
    const review = ['proposed', 'executed_locally', 'awaiting_review'];
    const html = render([call([...review, 'approved']), call([...review, 'rejected']), call(['proposed', 'not_run'])]);
    assert.match(html, /Proposed → Executed locally → Awaiting review → Approved/);
    assert.match(html, /Not sent to Gemini\..*Rejected.*Not run/);
    assert.equal(html.match(/query supplied/g).length, 3);
    assert.doesNotMatch(html, /Sent to Gemini|<button/);
});

test('uses explicit backend confirmation, failure and expiry states', () => {
    assert.match(render([call(['approved'], 'confirmed')]), /Sent to Gemini\./);
    const html = render([call(['approved'], 'unconfirmed'), call(['failed']), call(['expired'])]);
    assert.match(html, /delivery not confirmed.*Failed.*Expired/);
    assert.doesNotMatch(html, /Sent to Gemini/);
});

import type { ActivityState, TurnActivity } from '../../../../shared/tool-activity';

const labels: Record<ActivityState, string> = {
  proposed: 'Proposed', executed_locally: 'Executed locally', awaiting_review: 'Awaiting review',
  approved: 'Approved', rejected: 'Rejected', expired: 'Expired', failed: 'Failed', not_run: 'Not run',
};
const deliveryText = {
  confirmed: 'Sent to Gemini.',
  unconfirmed: 'Gemini delivery not confirmed.',
  not_attempted: 'Not sent to Gemini.',
};

export function ToolActivityList({ record }: { record: TurnActivity }) {
  return <section className="tool-activity" aria-label="Tool activity">
    <strong>Tool activity</strong>
    <ol>{record.calls.map((item, i) => {
      const state = item.states[item.states.length - 1];
      return <li key={i}>
        <div><code>{item.tool}</code> · <strong>{labels[state]}</strong></div>
        <small>{item.argumentSummary}</small>
        {item.states.length > 1 && <small>{item.states.map(s => labels[s]).join(' → ')}</small>}
        {state === 'approved' && <small>{deliveryText[item.delivery]}</small>}
      </li>;
    })}</ol>
    {record.omitted > 0 && <small>{record.omitted} additional proposals not run.</small>}
  </section>;
}

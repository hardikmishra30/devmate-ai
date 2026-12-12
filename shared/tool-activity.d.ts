export type ActivityState = 'proposed' | 'executed_locally' | 'awaiting_review' | 'approved'
    | 'rejected' | 'expired' | 'failed' | 'not_run';

export interface ToolActivity {
    tool: string;
    argumentSummary: string;
    states: ActivityState[];
    delivery: 'not_attempted' | 'unconfirmed' | 'confirmed';
}

export interface TurnActivity {
    id: string;
    calls: ToolActivity[]; // Stable proposal order; repeated tool names are separate entries.
    omitted: number;
}

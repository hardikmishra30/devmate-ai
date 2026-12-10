import { useEffect, useState } from 'react';
import { GitBranch, GitCommitHorizontal, History, RefreshCw } from 'lucide-react';
import { message, resultText, type Result } from '../api';
import type { Workspace } from '../useWorkspace';
import { Output } from '../components/common';

export function Git({ w }: { w: Workspace }) {
  const [tab, setTab] = useState<'git_status' | 'git_history'>('git_status');
  const [results, setResults] = useState<Partial<Record<typeof tab, Result>>>({});
  const [errors, setErrors] = useState<Partial<Record<typeof tab, string>>>({});
  async function read() {
    try {
      const result = await w.run(tab);
      setResults((prev) => ({ ...prev, [tab]: result }));
      setErrors((prev) => ({ ...prev, [tab]: undefined }));
    } catch (e) {
      setResults((prev) => ({ ...prev, [tab]: undefined }));
      setErrors((prev) => ({ ...prev, [tab]: message(e) }));
    }
  }
  useEffect(() => {
    if (!w.busy && !results[tab] && !errors[tab]) void read();
  }, [tab, w.busy]);
  const result = results[tab];
  const text = result ? resultText(result) : '';
  const branch = tab === 'git_status' && /^Branch: (.+)$/m.exec(text)?.[1];
  const clean = /^Working tree clean: (yes|no)$/m.exec(text)?.[1];
  const commits =
    tab === 'git_history'
      ? [
          ...text.matchAll(
            /^Commit \d+ of \d+\n  Hash: +([a-f0-9]+)\n  Author: (.+)\n  Date: +(.+)\n  Message:\n((?:    [^\n]*(?:\n|$)|\n)+)/gm,
          ),
        ]
      : [];
  return (
    <section className="panel">
      <div className="sectionhead">
        <div className="tabs">
          <button aria-pressed={tab === 'git_status'} onClick={() => setTab('git_status')}>
            <GitBranch size={16} />
            Git Status
          </button>
          <button aria-pressed={tab === 'git_history'} onClick={() => setTab('git_history')}>
            <History size={16} />
            Git History
          </button>
        </div>
        <button disabled={!!w.busy} onClick={read}>
          <RefreshCw size={15} />
          Refresh
        </button>
      </div>
      {w.busy === `Running ${tab}` && <p role="status">Reading repository…</p>}
      {branch && <div className="mt-4 flex flex-wrap items-center gap-3">
        <h2><GitBranch />{branch}</h2>
        {clean && <span className="tag">{clean === 'yes' ? 'Clean working tree' : 'Working tree has changes'}</span>}
      </div>}
      {errors[tab] && (
        <p className="error" role="alert">
          {errors[tab]}
        </p>
      )}
      {commits.length > 0 && (
        <ol className="timeline">
          {commits.map(([, hash, author, date, msg]) => (
            <li key={hash}>
              <GitCommitHorizontal />
              <div>
                <code>{hash.slice(0, 10)}</code>
                <h3>{msg.trim()}</h3>
                <small>
                  {author} · {date}
                </small>
              </div>
            </li>
          ))}
        </ol>
      )}
      {result && (
        <Output
          key={tab}
          label={tab === 'git_status' ? 'Working tree report' : 'Full history report'}
          result={result}
        />
      )}
    </section>
  );
}

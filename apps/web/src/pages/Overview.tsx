import { useState } from 'react';
import { Code2, File, Folder, FolderTree, Link2, RefreshCw } from 'lucide-react';
import { message, resultText } from '../api';
import type { Workspace } from '../useWorkspace';
import { Output } from '../components/common';

export function projectInfo(w: Workspace) {
  const text = w.overview ? resultText(w.overview) : '';
  const marker = '\nDirectory tree:\n';
  const i = text.indexOf(marker);
  const header = i < 0 ? text : text.slice(0, i);
  return {
    tree: i < 0 ? undefined : text.slice(i + marker.length),
    files: /^Total files: (\d+)$/m.exec(header)?.[1],
    directories: /^Total directories \(excluding the scanned root\): (\d+)$/m.exec(header)?.[1],
    links: /^Symbolic links .*: (\d+)$/m.exec(header)?.[1],
    ignored: /^Ignored directories: (.*)$/m.exec(header)?.[1],
    notes: header.split('\n').filter((line) => line.startsWith('Note:')),
  };
}
export function Stats({ w }: { w: Workspace }) {
  const info = projectInfo(w);
  const metrics = [
    { Icon: File, label: 'Files', count: info.files },
    { Icon: Folder, label: 'Directories', count: info.directories },
    { Icon: Link2, label: 'Symlinks', count: info.links },
    { Icon: Code2, label: 'Available tools', count: w.tools.length },
  ];
  return (
    <div className="metrics">
      {metrics
        .filter((m) => m.count !== undefined)
        .map(({ Icon, label, count }) => (
          <div key={label}>
            <Icon />
            <span>
              <strong>{count}</strong>
              <small>{label}</small>
            </span>
          </div>
        ))}
    </div>
  );
}
export function Overview({ w }: { w: Workspace }) {
  const [error, setError] = useState('');
  const info = projectInfo(w);
  return (
    <div className="stack">
      <section className="panel">
        <div className="sectionhead">
          <h2>
            <Folder />
            {w.session?.project.name}
          </h2>
          <button
            disabled={!!w.busy}
            onClick={async () => {
              setError('');
              try {
                await w.run('get_project_info');
              } catch (e) {
                setError(message(e));
              }
            }}
          >
            <RefreshCw size={15} />
            Refresh overview
          </button>
        </div>
        <p className="path">{w.session?.project.path}</p>
        <Stats w={w} />
        {(error || w.overviewError) && (
          <p className="error" role="alert">
            {error || w.overviewError}
          </p>
        )}
        {info.ignored && (
          <p>
            Ignored directories: <code>{info.ignored}</code>
          </p>
        )}
        {info.notes.map((note) => (
          <small key={note}>{note}</small>
        ))}
      </section>
      {info.tree ? (
        <section className="panel">
          <h2>
            <FolderTree /> Directory tree
          </h2>
          <pre className="tree">{info.tree}</pre>
        </section>
      ) : (
        w.overview && <Output result={w.overview} />
      )}
    </div>
  );
}

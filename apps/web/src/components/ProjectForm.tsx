import { useState, type FormEvent } from 'react';
import { FolderOpen, ArrowRight, LockKeyhole } from 'lucide-react';
import { message } from '../api';
import type { Workspace } from '../useWorkspace';

export function ProjectForm({
  w,
  done,
  focus = false,
}: {
  w: Workspace;
  done?: () => void;
  focus?: boolean;
}) {
  const [path, setPath] = useState('');
  const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    if (!path.trim()) {
      setError('Enter an absolute local folder path.');
      return;
    }
    try {
      await w.connect(path.trim());
      done?.();
    } catch (e) {
      setError(message(e));
    }
  }
  return (
    <form className="project-form" onSubmit={submit}>
      <span className="eyebrow">PROJECT CONNECTION</span>
      <h2>
        <FolderOpen /> Open a local project
      </h2>
      <p>
        Enter the absolute path to a folder on this computer. DevMate opens a read-only MCP session for that
        project.
      </p>
      <label>
        Project folder
        <input
          autoFocus={focus}
          value={path}
          placeholder={'C:\\Projects\\my-app'}
          onChange={(e) => setPath(e.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <button className="primary" disabled={!!w.busy}>
        {w.busy === 'Connecting project' ? 'Connecting…' : 'Connect Project'}
        <ArrowRight size={16} />
      </button>
      <small>
        <LockKeyhole size={13} /> Local filesystem · Read-only access
      </small>
    </form>
  );
}

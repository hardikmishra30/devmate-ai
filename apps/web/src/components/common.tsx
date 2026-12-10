import {
  Braces,
  CheckSquare,
  Clock3,
  Code2,
  Copy,
  FileSearch,
  GitBranch,
  Info,
  Layers3,
  Link2,
  Search,
  Terminal,
  type LucideIcon,
} from 'lucide-react';
import { useState } from 'react';
import type { Result } from '../api';
import { resultText } from '../api';

const icons: Record<string, LucideIcon> = {
  get_project_info: Info,
  search_code: Search,
  find_todos: CheckSquare,
  git_status: GitBranch,
  git_history: Clock3,
  analyze_dependencies: Layers3,
  check_project_scripts: Terminal,
  find_references: Link2,
};
export function ToolIcon({ name }: { name: string }) {
  const Icon = icons[name] ?? FileSearch;
  return <Icon className="accent" size={21} />;
}
export function Mark() {
  return (
    <span className="mark">
      <Code2 size={24} />
    </span>
  );
}
export function Status({ value }: { value: string }) {
  return (
    <span className={`status ${value.toLowerCase()}`}>
      <i />
      {value}
    </span>
  );
}
export function Output({ result, label = 'Tool output' }: { result: Result; label?: string }) {
  const [expanded, expand] = useState(false);
  const [copied, setCopied] = useState('');
  const text = resultText(result);
  const long = text.length > 1400 || text.split('\n').length > 16;
  return (
    <section className="output">
      <div className="sectionhead">
        <span>
          <Braces size={15} /> {label}
        </span>
        <button
          className="quiet"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(text);
              setCopied('Copied');
            } catch {
              setCopied('Copy unavailable');
            }
          }}
        >
          <Copy size={14} />
          {copied || 'Copy'}
        </button>
      </div>
      <pre className={long && !expanded ? 'compact' : ''}>{text}</pre>
      {long && (
        <button className="textbtn" onClick={() => expand(!expanded)}>
          {expanded ? 'Collapse output' : 'Expand output'}
        </button>
      )}
    </section>
  );
}

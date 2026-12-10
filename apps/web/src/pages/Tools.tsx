import { useState } from 'react';
import { ArrowLeft, ArrowUpRight, Play, SquareDashedMousePointer } from 'lucide-react';
import { message, type Result, type Tool } from '../api';
import type { Workspace } from '../useWorkspace';
import { Output, ToolIcon } from '../components/common';

export const toolHref = (name: string) => `#tools/${encodeURIComponent(name)}`;
export function ToolCards({ tools, detailed = false }: { tools: Tool[]; detailed?: boolean }) {
  return (
    <div className={`tool-grid ${detailed ? 'detailed' : ''}`}>
      {tools.map((tool) => (
        <a className="tool-card" href={toolHref(tool.name)} key={tool.name}>
          <div className="flex items-center justify-between">
            <ToolIcon name={tool.name} />
            <ArrowUpRight size={14} className="hint" />
          </div>
          <h3>{tool.name}</h3>
          <p>{tool.description}</p>
          {detailed && (
            <span className="textbtn">
              <Play size={13} /> Run Tool
            </span>
          )}
        </a>
      ))}
    </div>
  );
}
function ToolRunner({ w, tool }: { w: Workspace; tool: Tool }) {
  const [args, setArgs] = useState(() =>
    JSON.stringify(
      Object.fromEntries(
        (tool.inputSchema.required ?? []).map((key) => [
          key,
          tool.inputSchema.properties?.[key]?.default ?? '',
        ]),
      ),
      null,
      2,
    ),
  );
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState('');
  async function execute() {
    setError('');
    setResult(undefined);
    let values;
    try {
      values = JSON.parse(args);
    } catch {
      setError('Arguments must be valid JSON.');
      return;
    }
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      setError('Arguments must be a JSON object.');
      return;
    }
    try {
      setResult(await w.run(tool.name, values));
    } catch (e) {
      setError(message(e));
    }
  }
  return (
    <div className="panel runner">
      <a className="textbtn" href="#tools">
        <ArrowLeft size={15} /> Tool library
      </a>
      <h2>
        <ToolIcon name={tool.name} />
        {tool.name}
      </h2>
      <p>{tool.description}</p>
      <details>
        <summary>Input schema</summary>
        <pre>{JSON.stringify(tool.inputSchema, null, 2)}</pre>
      </details>
      <label>
        Arguments <span className="tag">JSON</span>
        <textarea spellCheck={false} value={args} onChange={(e) => setArgs(e.target.value)} />
      </label>
      <button className="primary" disabled={!!w.busy} onClick={execute}>
        <Play size={16} />
        {w.busy === `Running ${tool.name}` ? 'Running…' : 'Run Tool'}
      </button>
      {error && (
        <pre className="error" role="alert">
          {error}
        </pre>
      )}
      {result && <Output result={result} />}
    </div>
  );
}
export function Tools({ w, selected }: { w: Workspace; selected?: string }) {
  const tool = w.tools.find((t) => t.name === selected);
  if (tool) return <ToolRunner key={tool.name} w={w} tool={tool} />;
  return (
    <section className="panel">
      <div className="sectionhead">
        <h2>
          <SquareDashedMousePointer /> Tool library
        </h2>
        <span className="tag">{w.tools.length} discovered</span>
      </div>
      <p>Choose a tool to inspect its input schema and run it against this project.</p>
      <ToolCards tools={w.tools} detailed />
    </section>
  );
}

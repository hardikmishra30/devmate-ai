import {
  ArrowRight,
  Check,
  Clock3,
  Code2,
  Folder,
  FolderOpen,
  Grid2X2,
  Layers3,
  Play,
  RefreshCw,
  Unplug,
  Zap,
} from 'lucide-react';
import type { Workspace } from '../useWorkspace';
import { message } from '../api';
import { ProjectForm } from '../components/ProjectForm';
import { Status } from '../components/common';
import { projectInfo, Stats } from './Overview';
import { ToolCards } from './Tools';

export function Dashboard({ w, connect }: { w: Workspace; connect: () => void }) {
  const project = w.session?.project;
  const scanning = w.busy === 'Running get_project_info';
  async function refreshScan() {
    try {
      await w.run('get_project_info');
    } catch (error) {
      w.notify(`Project scan failed: ${message(error)}`);
    }
  }
  return (
    <div className="stack">
      <section className="hero">
        <div className="hero-copy">
          <span className="eyebrow">LOCAL DEVELOPMENT WORKSPACE</span>
          <h1>
            Welcome to <em>DevMate AI</em>
          </h1>
          <p>
            A local developer assistant powered by MCP. Connect a project, explore your codebase, and use
            powerful tools to analyze and understand it.
          </p>
          <div className="flex flex-wrap gap-3">
            <button className="primary" onClick={connect}>
              <FolderOpen size={17} />
              {project ? 'Switch Project' : 'Connect Project'}
            </button>
            {!project && (
              <a className="button" href="#connection-guide">
                <Play size={16} /> How it works
              </a>
            )}
          </div>
        </div>
        <div className="hero-art" aria-hidden="true">
          <i />
          <i />
          <b>
            <Code2 />
          </b>
        </div>
      </section>
      <div className="dashboard-grid">
        <div className="stack">
          {project ? (
            <>
              <section className="panel">
                <div className="project-line">
                  <span className="tile">
                    <Folder />
                  </span>
                  <div>
                    <h2>{project.name}</h2>
                    <small className="path">{project.path}</small>
                  </div>
                  <Status value="Connected" />
                </div>
                <Stats w={w} />
                {w.overviewError && (
                  <p className="error">
                    {w.overviewError} <a href="#overview">Open overview</a>
                  </p>
                )}
                {projectInfo(w).notes.length > 0 && (
                  <a href="#overview" className="footnote">
                    Counts cover the scanned tree · View scan notes →
                  </a>
                )}
              </section>
              <section className="panel">
                <div className="sectionhead">
                  <h2>
                    <Grid2X2 /> MCP Tools
                  </h2>
                  <a className="textbtn" href="#tools">
                    View all tools <ArrowRight size={14} />
                  </a>
                </div>
                <small>{w.tools.length} tools available for this project</small>
                <ToolCards tools={w.tools} />
              </section>
            </>
          ) : (
            <section className="panel">
              <ProjectForm w={w} />
            </section>
          )}
        </div>
        <aside className="stack">
          <section className="panel actions">
            <h2>
              <Zap /> Project Actions
            </h2>
            <a href="#tools">
              <Play size={17} /> Run a Tool <ArrowRight size={15} />
            </a>
            <button
              type="button"
              disabled={!project || !!w.busy}
              aria-busy={scanning}
              title={!project ? 'Connect a project to refresh its scan.' : undefined}
              onClick={refreshScan}
            >
              <RefreshCw size={17} className={scanning ? 'motion-safe:animate-spin' : undefined} />
              {scanning ? 'Refreshing scan…' : 'Refresh Project Scan'}
            </button>
          </section>
          {w.activity.length > 0 ? (
            <section className="panel">
              <h2>
                <Clock3 /> Recent Activity
              </h2>
              <div className="activity">
                {w.activity.map((a, i) => (
                  <div key={`${a.time}-${i}`}>
                    <span className="event-icon">
                      {a.label === 'Project connected' ? <Check /> : <Play />}
                    </span>
                    <div>
                      <strong>{a.label}</strong>
                      <small>{new Date(a.time).toLocaleTimeString()}</small>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : (
            <section className="panel guide" id="connection-guide">
              <h2>
                <Layers3 /> How it works
              </h2>
              <ol>
                <li>
                  <b>01</b>
                  <div>
                    Select a folder<small>Use the path to a local project.</small>
                  </div>
                </li>
                <li>
                  <b>02</b>
                  <div>
                    Discover its tools<small>The backend starts a dedicated MCP session.</small>
                  </div>
                </li>
                <li>
                  <b>03</b>
                  <div>
                    Inspect your code<small>Run read-only tools and explore their output.</small>
                  </div>
                </li>
              </ol>
            </section>
          )}
          {project && (
            <button className="quiet disconnect" disabled={!!w.busy} onClick={w.disconnect}>
              <Unplug size={15} />
              Disconnect project
            </button>
          )}
        </aside>
      </div>
    </div>
  );
}

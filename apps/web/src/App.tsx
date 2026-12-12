import { useEffect, useRef, useState } from 'react';
import {
  ChevronRight,
  CircleAlert,
  Folder,
  GitBranch,
  Grid2X2,
  House,
  Layers3,
  LoaderCircle,
  Menu,
  MessageSquare,
  Plus,
  RefreshCw,
  Settings,
  X,
} from 'lucide-react';
import { apiOrigin } from './api';
import { useWorkspace } from './useWorkspace';
import { Mark, Status } from './components/common';
import { ProjectForm } from './components/ProjectForm';
import { Dashboard } from './pages/Dashboard';
import { Tools } from './pages/Tools';
import { Overview } from './pages/Overview';
import { Git } from './pages/Git';
import { Chat } from './pages/Chat';

const pages = [
  {
    id: 'dashboard',
    title: 'Dashboard',
    Icon: House,
    description:
      'Connect a local project and use MCP tools to inspect, analyze, and understand your codebase.',
  },
  {
    id: 'chat',
    title: 'AI Chat',
    Icon: MessageSquare,
    description: 'Ask Gemini about your project and review the evidence it can use.',
  },
  {
    id: 'overview',
    title: 'Project Overview',
    Icon: Layers3,
    description: 'Explore the structure, scan statistics, and directory tree of your project.',
  },
  {
    id: 'tools',
    title: 'Tools',
    Icon: Grid2X2,
    description: 'Discover and run the read-only tools available in your MCP session.',
  },
  {
    id: 'git',
    title: 'Git Activity',
    Icon: GitBranch,
    description: 'Inspect the working tree and recent commits without changing your repository.',
  },
];
export default function App() {
  const w = useWorkspace();
  const [hash, setHash] = useState(location.hash);
  const [mobile, setMobile] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const navigate = () => {
      setHash(location.hash);
      setMobile(false);
    };
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);
  const [id, tool] = hash.slice(1).split('/');
  const page = pages.find((p) => p.id === id) ?? pages[0];
  const connect = () => {
    setMobile(false);
    dialog.current?.showModal();
    dialog.current?.querySelector('input')?.focus();
  };
  return (
    <div className="app">
      {mobile && <button className="scrim" aria-label="Close navigation" onClick={() => setMobile(false)} />}
      <aside className={`sidebar ${mobile ? 'open' : ''}`}>
        <a className="brand" href="#dashboard" onClick={() => setMobile(false)}>
          <Mark />
          <div>
            <strong>DevMate AI</strong>
            <small>Local Developer Assistant</small>
          </div>
        </a>
        <nav aria-label="Main navigation">
          {pages.map(({ id, Icon, title }) => (
            <a
              key={id}
              href={`#${id}`}
              aria-current={page.id === id ? 'page' : undefined}
              onClick={() => setMobile(false)}
            >
              <Icon size={18} />
              {title}
            </a>
          ))}
          <div className="settings">
            <Settings size={17} />
            Settings <small>Soon</small>
          </div>
        </nav>
        <div className="sidebar-bottom">
          <section className="connection">
            <Status value={w.health} />
            <small>{apiOrigin}</small>
            <hr />
            <small>Active project</small>
            <button onClick={connect}>
              <Folder size={16} />
              {w.session?.project.name ?? 'No project selected'}
              <ChevronRight size={14} />
            </button>
          </section>
          <span className="version">
            LOCAL MVP <i /> v0.1.0
          </span>
        </div>
      </aside>
      <main>
        <header>
          <button className="mobile-toggle" aria-label="Open navigation" onClick={() => setMobile(true)}>
            <Menu />
          </button>
          <page.Icon className="page-icon" />
          <div className="page-title">
            <h1>{page.title}</h1>
            <p>{page.description}</p>
          </div>
          <div className="header-actions">
            <Status value={w.health} />
            <button
              className="icon"
              aria-label="Refresh backend connection"
              disabled={!!w.busy}
              onClick={() => void w.refresh()}
            >
              <RefreshCw size={16} />
            </button>
            <button className="primary" onClick={connect}>
              <Plus size={16} />
              Connect Project
            </button>
          </div>
        </header>
        {w.health === 'Disconnected' && (
          <div className="error offline" role="alert">
            <CircleAlert size={16} /> Local backend disconnected. Start the API, then refresh the connection.
          </div>
        )}
        {w.busy && (
          <div role="status" className="operation">
            <LoaderCircle size={15} />
            {w.busy}…
          </div>
        )}
        <div key={w.session?.sessionId ?? 'empty'}>
          {w.session && (
            <div hidden={page.id !== 'chat'}>
              <Chat session={w.session} visible={page.id === 'chat'} workspaceBusy={!!w.busy} />
            </div>
          )}
          {page.id === 'dashboard' ? (
            <Dashboard w={w} connect={connect} />
          ) : !w.session ? (
            <section className="panel">
              <ProjectForm w={w} />
            </section>
          ) : page.id === 'overview' ? (
            <Overview w={w} />
          ) : page.id === 'git' ? (
            <Git w={w} />
          ) : page.id === 'tools' ? (
            <Tools w={w} selected={tool} />
          ) : null}
        </div>
      </main>
      <dialog ref={dialog} aria-label="Connect a local project">
        <button
          className="dialog-close icon"
          aria-label="Close project dialog"
          onClick={() => dialog.current?.close()}
        >
          <X size={16} />
        </button>
        <ProjectForm w={w} done={() => dialog.current?.close()} />
      </dialog>
      {w.notice && (
        <div className="toast" role="status">
          {w.notice}
          <button aria-label="Dismiss notification" onClick={() => w.notify('')}>
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, message, type Result, type Session, type Tool } from './api';

export function useWorkspace() {
  const [session, setSession] = useState<Session>();
  const current = useRef<Session | undefined>(undefined);
  const [tools, setTools] = useState<Tool[]>([]);
  const [overview, setOverview] = useState<Result>();
  const [overviewError, setOverviewError] = useState('');
  const [activity, setActivity] = useState<{ label: string; time: number }[]>([]);
  const [health, setHealth] = useState<'Checking' | 'Connected' | 'Disconnected'>('Checking');
  const [busy, setBusy] = useState('');
  const lock = useRef(false);
  const [notice, notify] = useState('');
  const log = (label: string) => setActivity((items) => [{ label, time: Date.now() }, ...items].slice(0, 8));

  function replace(next?: Session) {
    current.current = next;
    setSession(next);
    setTools([]);
    setOverview(undefined);
    setOverviewError('');
    setActivity([]);
  }
  async function inspect(id: string) {
    try {
      const result = await api.call(id, 'get_project_info', {});
      setOverview(result);
      setOverviewError('');
      log('Executed get_project_info');
    } catch (e) {
      if (e instanceof ApiError && [0, 404, 502].includes(e.status)) throw e;
      setOverviewError(message(e));
    }
  }
  async function load(next: Session) {
    const discovered = await api.tools(next.sessionId);
    replace(next);
    setTools(discovered.tools);
    log('Project connected');
  }
  // A single operation owns selection, discovery and results until it finishes;
  // the backend also rejects concurrent calls. Polls never replace an in-flight session.
  async function exclusive<T>(label: string, work: () => Promise<T>) {
    if (lock.current) throw new Error('An operation is already in progress.');
    lock.current = true;
    setBusy(label);
    try {
      return await work();
    } finally {
      lock.current = false;
      setBusy('');
    }
  }
  const refresh = useCallback(async (manual = true) => {
    if (lock.current) return;
    await exclusive('Checking connection', async () => {
      if (manual) setHealth('Checking');
      try {
        const response = await api.health();
        if (response.status !== 'ok') throw new Error('API is not ready.');
        setHealth('Connected');
        const next = (await api.projects()).projects[0];
        if (next?.sessionId !== current.current?.sessionId) {
          replace();
          if (next) await load(next);
        }
      } catch (e) {
        replace();
        const reachable = e instanceof ApiError && e.status !== 0;
        setHealth(reachable ? 'Connected' : 'Disconnected');
        if (manual || reachable) notify(message(e));
      }
    });
  }, []);
  useEffect(() => {
    void refresh(false);
    const timer = setInterval(() => void refresh(false), 12_000);
    return () => clearInterval(timer);
  }, [refresh]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => notify(''), 4500);
    return () => clearTimeout(timer);
  }, [notice]);
  async function connect(path: string) {
    await exclusive('Connecting project', async () => {
      try {
        const next = await api.connect(path);
        replace();
        await load(next);
        await inspect(next.sessionId);
        setHealth('Connected');
        notify(`Connected to ${next.project.name}`);
      } catch (e) {
        // An invalid path preserves the backend session; a startup failure may have closed it.
        const next = await api
          .projects()
          .then((value) => value.projects[0])
          .catch(() => undefined);
        if (next?.sessionId !== current.current?.sessionId) replace();
        if (e instanceof ApiError && !e.status) setHealth('Disconnected');
        throw e;
      }
    });
  }
  async function run(name: string, args: Record<string, unknown> = {}) {
    return exclusive(`Running ${name}`, async () => {
      const id = current.current?.sessionId;
      if (!id || !tools.some((tool) => tool.name === name))
        throw new Error('Connect a project and discover its tools first.');
      try {
        const result = await api.call(id, name, args);
        if (name === 'get_project_info' && !Object.keys(args).length) {
          setOverview(result);
          setOverviewError('');
        }
        log(`Executed ${name}`);
        return result;
      } catch (e) {
        if (e instanceof ApiError && [0, 404, 502].includes(e.status)) {
          replace();
          notify(message(e));
          if (!e.status) setHealth('Disconnected');
        } else log(`Failed ${name}`);
        throw e;
      }
    });
  }
  async function disconnect() {
    try {
      await exclusive('Closing session', async () => {
        if (current.current) await api.close(current.current.sessionId);
        replace();
        notify('Project disconnected');
      });
    } catch (e) {
      notify(message(e));
    }
  }
  return {
    session,
    tools,
    overview,
    overviewError,
    activity,
    health,
    busy,
    notice,
    notify,
    refresh,
    connect,
    run,
    disconnect,
  };
}
export type Workspace = ReturnType<typeof useWorkspace>;

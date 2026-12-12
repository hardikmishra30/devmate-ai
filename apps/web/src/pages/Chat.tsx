import { createElement, Fragment, useEffect, useRef, useState } from 'react';
import { compiler, type MarkdownToJSX } from 'markdown-to-jsx/react';
import { ArrowUp, Check, Clock3, Folder, LoaderCircle, LockKeyhole, MessageSquare, Trash2, Wrench, X } from 'lucide-react';
import { api, message, type ChatReply, type PendingApproval, type Session } from '../api';
import type { TurnActivity } from '../../../../shared/tool-activity';
import { ToolActivityList } from '../components/ToolActivityList';
import { followUpRequest, selectContext, type Selection } from '../followUp';

type Entry = { kind: 'user' | 'answer' | 'partial' | 'notice'; text: string; time: number; reviewedPreview?: string };
type ActivityEntry = { kind: 'activity'; record: TurnActivity };
const prompts = ['Find references to authentication.', 'What changed in recent commits?', 'Which dependencies does this project use?'];
const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const formattingTags = new Set(['p', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em',
  'ul', 'ol', 'li', 'pre', 'code', 'blockquote', 'hr']);
const answerMarkdown: MarkdownToJSX.Options = {
  wrapper: null,
  disableParsingRawHTML: true,
  disableAutoLink: true,
  disableFrontmatter: true,
  createElement(tag, props, ...children) {
    // Only presentation: never forward model-provided URLs, HTML attributes, or components.
    if (typeof tag !== 'string' || !formattingTags.has(tag)) {
      return createElement(Fragment, { key: props.key }, ...children);
    }
    const start = tag === 'ol' && 'start' in props ? Number(props.start) : undefined;
    return createElement(tag, { key: props.key, start }, ...children);
  },
};
const terminalNotices = {
  completed: 'The last chat turn completed. Its answer is not stored for recovery.',
  partial: 'The last chat turn ended with a partial result.',
  failed: 'The last chat turn failed. There is no pending preview.',
  rejected: 'The last preview was rejected. Earlier approvals are unchanged.',
  expired: 'This approval has expired. Ask again for a fresh preview.',
};

function Review({ item, disabled, decide }: {
  item: PendingApproval;
  disabled: boolean;
  decide: (action: 'approve' | 'reject') => void;
}) {
  return (
    <section className="review" aria-label="Review tool result">
      <div className="sectionhead"><h3><Wrench size={16} /> Review tool result</h3><span className="tag">LOCAL PREVIEW</span></div>
      <strong><code>{item.tool}</code></strong>
      <div><small>Arguments</small><pre>{JSON.stringify(item.arguments, null, 2)}</pre></div>
      <div><small>{item.truncated ? 'Truncated preview' : 'Full text preview'}</small>
        <pre tabIndex={0} aria-label="Tool result preview">{item.preview}</pre>
      </div>
      <p>Approve to share only the preview above with Google Gemini. Reject to discard it without sharing.</p>
      <small className="chat-inline"><Clock3 size={14} /> Expires at <time dateTime={item.expiresAt}>{clock.format(new Date(item.expiresAt))}</time></small>
      <div className="chat-actions">
        <button className="primary" disabled={disabled} onClick={event => { if (event.detail <= 1) decide('approve'); }}><Check size={16} /> Approve preview</button>
        <button disabled={disabled} onClick={() => decide('reject')}><X size={16} /> Reject</button>
      </div>
    </section>
  );
}

// App keys this component by session, but keeps it mounted across page navigation.
export function Chat({ session, visible, workspaceBusy }: { session: Session; visible: boolean; workspaceBusy: boolean }) {
  const [entries, setEntries] = useState<(Entry | ActivityEntry)[]>([]);
  const [draft, setDraft] = useState('');
  const [selection, setSelection] = useState<Selection>();
  const [pending, setPending] = useState<PendingApproval>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [recovery, setRecovery] = useState<'checking' | 'ready' | 'retry'>('checking');
  const lock = useRef(false);
  const feed = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const passage = useRef<HTMLTextAreaElement>(null);
  const disabled = !!busy || workspaceBusy || recovery !== 'ready';
  const selectedText = selection?.context.text ?? '';
  const combinedLength = draft.trim().length + selectedText.length;
  const canSend = !disabled && !pending && !!draft.trim() && (!selection || !!selectedText.trim()) && combinedLength <= 4000;

  function append(kind: Entry['kind'], text: string, reviewedPreview?: string) {
    const entry = { kind, text, time: Date.now(), reviewedPreview };
    setEntries(previous => [...previous, entry]);
  }
  function showActivity(record?: TurnActivity) {
    if (!record) return;
    setEntries(previous => {
      const next: ActivityEntry = { kind: 'activity', record };
      const index = previous.findIndex(entry => entry.kind === 'activity' && entry.record.id === record.id);
      if (index >= 0) return previous.map((entry, i) => i === index ? next : entry);
      const older = previous.filter(entry => entry.kind === 'activity');
      return [...previous.filter(entry => older.length < 20 || entry !== older[0]), next];
    });
  }
  useEffect(() => {
    if (recovery !== 'checking') return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function lookup() {
      try {
        const state = await api.chatStatus(session.sessionId);
        if (!current) return;
        showActivity(state.activity);
        if (state.status === 'processing' || (state.status === 'pending_approval' && Date.parse(state.expiresAt) <= Date.now())) {
          timer = setTimeout(lookup, 1000);
          return;
        }
        if (state.status === 'pending_approval') setPending(state);
        else {
          setPending(undefined);
          if (state.status !== 'idle') append('notice', terminalNotices[state.status]);
        }
        setRecovery('ready');
      } catch (e) {
        if (!current) return;
        setPending(undefined);
        setError(message(e));
        setRecovery('retry');
      }
    }
    void lookup();
    return () => { current = false; clearTimeout(timer); };
  }, [session.sessionId, recovery]);
  useEffect(() => {
    if (visible && feed.current) feed.current.scrollTop = feed.current.scrollHeight;
  }, [visible, entries, pending, busy, error]);
  useEffect(() => {
    if (!pending || busy || recovery !== 'ready') return;
    const timer = setTimeout(() => {
      setPending(undefined);
      setRecovery('checking');
    }, Math.max(0, Date.parse(pending.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [pending, busy, recovery]);

  function apply(reply: ChatReply) {
    showActivity(reply.activity);
    if (reply.status === 'pending_approval') setPending(reply);
    else {
      setPending(undefined);
      append(reply.status, reply.answer);
    }
  }
  async function run(label: string, action: () => Promise<void>) {
    if (lock.current || disabled) return;
    lock.current = true;
    setError('');
    setBusy(label);
    try {
      await action();
    } catch (e) {
      setError(message(e));
      // Reconcile ambiguous writes by reading state, never by resending the decision.
      setPending(undefined);
      setRecovery('checking');
    } finally {
      lock.current = false;
      setBusy('');
    }
  }
  function send() {
    if (!canSend) return;
    const text = draft.trim();
    const request = followUpRequest(session.sessionId, text, selection);
    void run('Gemini is processing your question', async () => {
      append('user', text);
      setDraft('');
      setSelection(undefined);
      apply(await api.chat(session.sessionId, request));
    });
  }
  function clear() {
    setEntries([]);
    setDraft('');
    setSelection(undefined);
    setError('');
  }
  function decide(action: 'approve' | 'reject', clearAfter = false) {
    if (!pending || Date.parse(pending.expiresAt) <= Date.now()) return;
    const { turnId, tool } = pending;
    if (action === 'approve') {
      void run('Processing approved preview', async () => {
        const reply = await api.approve(session.sessionId, turnId);
        append('notice', `Approved the ${tool} preview.`, pending.preview);
        apply(reply);
      });
    } else {
      void run('Rejecting preview', async () => {
        const reply = await api.reject(session.sessionId, turnId);
        showActivity(reply.activity);
        setPending(undefined);
        if (clearAfter) clear();
        else append('notice', 'Analysis stopped. This preview was not sent to Gemini. Earlier approvals are unchanged.');
      });
    }
  }

  return (
    <section className="panel chat" aria-label="Project chat">
      <div className="sectionhead chat-heading">
        <div><span className="eyebrow">PROJECT CHAT</span><h2><Folder />{session.project.name}</h2></div>
        <button disabled={disabled || (!pending && !entries.length && !draft && !error)} onClick={() => pending ? decide('reject', true) : clear()}>
          <Trash2 size={15} />{pending ? 'Reject & clear chat' : 'Clear chat'}
        </button>
      </div>
      <div className="chat-feed" ref={feed} role="log" aria-label="Conversation" aria-live="polite">
        {!entries.length && !pending && recovery === 'ready' && (
          <div className="chat-empty">
            <span className="tile"><MessageSquare size={22} /></span>
            <h2>What would you like to explore?</h2>
            <p>Ask a question about this project, or start with an example.</p>
            <div className="chat-prompts">{prompts.map(prompt => (
              <button key={prompt} onClick={() => { setDraft(prompt); input.current?.focus(); }}>{prompt}</button>
            ))}</div>
          </div>
        )}
        {entries.map((entry, index) => entry.kind === 'activity' ? <ToolActivityList key={entry.record.id} record={entry.record} /> : (
          <div key={index} className={`chat-entry ${entry.kind}`}>
            <div className="chat-meta"><strong>{entry.kind === 'user' ? 'You' : entry.kind === 'answer' ? 'Gemini' : 'DevMate'}</strong>
              {entry.kind === 'partial' && <span className="tag">Partial result</span>}
              <time dateTime={new Date(entry.time).toISOString()}>{clock.format(entry.time)}</time>
            </div>
            {entry.kind === 'answer' || entry.kind === 'partial'
              ? <div className="chat-text chat-markdown">{compiler(entry.text, answerMarkdown)}</div>
              : <div className="chat-text">{entry.text}</div>}
            {(entry.kind !== 'notice' || entry.reviewedPreview) && <button type="button" disabled={disabled || !!pending}
              onClick={() => setSelection(selectContext(session.sessionId, entry.kind === 'user' ? 'question' : 'excerpt',
                entry.reviewedPreview ?? entry.text))}>
              {entry.kind === 'user' ? 'Use previous question' : entry.reviewedPreview ? 'Use approved preview excerpt' : 'Use response excerpt'}
            </button>}
          </div>
        ))}
        {pending && <Review key={pending.turnId} item={pending} disabled={disabled} decide={decide} />}
        {busy && <div role="status" className="chat-working"><LoaderCircle size={16} />{busy}…</div>}
        {recovery === 'checking' && <div role="status">Checking chat status…</div>}
        {recovery === 'retry' && <button onClick={() => { setError(''); setRecovery('checking'); }}>Retry status lookup</button>}
        {error && <div className="error" role="alert">{error}</div>}
      </div>
      <form className="chat-composer" onSubmit={e => { e.preventDefault(); send(); }}>
        <small className="chat-privacy"><LockKeyhole size={15} /> Gemini receives your question and any context you select below. New tool results require approval.</small>
        {selection && <section className="follow-up-context" aria-label="Selected follow-up context">
          <div className="sectionhead"><strong>Previous {selection.context.kind} · next question only</strong>
            <button type="button" onClick={() => setSelection(undefined)}>Remove context</button></div>
          <pre>{selectedText}</pre>
          <details key={`${selection.context.kind}:${selection.source}`}>
            <summary>Choose a different passage (up to 1,000 characters)</summary>
            <label>Select text from the original message:
              <textarea ref={passage} readOnly value={selection.source} rows={3} />
            </label>
            <button type="button" onClick={() => {
              const field = passage.current;
              if (field && field.selectionEnd > field.selectionStart) {
                setSelection(selectContext(session.sessionId, selection.context.kind, field.value, field.selectionStart, field.selectionEnd));
              }
            }}>Use highlighted passage</button>
          </details>
          <small>{combinedLength}/4000 characters with question. {combinedLength > 4000 && 'Shorten the question or excerpt to send.'}</small>
        </section>}
        <label htmlFor="chat-question" className="sr-only">Your question</label>
        <textarea id="chat-question" ref={input} value={draft} rows={2} maxLength={4000}
          placeholder="Ask a question about this project…" onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!e.repeat) send();
            }
          }} />
        <div className="sectionhead">
          <small>{pending ? 'Review the preview before asking another question.' : 'Each question starts a new turn. Shift+Enter adds a line.'}</small>
          <button type="submit" className="primary" disabled={!canSend}>Send <ArrowUp size={16} /></button>
        </div>
      </form>
    </section>
  );
}

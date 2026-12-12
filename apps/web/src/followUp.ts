import type { ChatRequest } from './api';

type Context = NonNullable<ChatRequest['context']>;
export interface Selection {
  source: string;
  context: Context;
}

export function selectContext(sessionId: string, kind: Context['kind'], source: string, start = 0, end = source.length): Selection {
  // DOM selection offsets, textarea maxLength and the API limit all use UTF-16 units.
  const text = source.slice(start, Math.min(end, start + 1000)).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
  return { source, context: { sessionId, kind, text } };
}

export function followUpRequest(sessionId: string, message: string, selection?: Selection): ChatRequest {
  return selection?.context.sessionId === sessionId ? { message, context: selection.context } : { message };
}

import type { TurnActivity } from '../../../shared/tool-activity';
interface WithActivity { activity?: TurnActivity }

export interface Session {
  sessionId: string;
  project: { name: string; path: string };
}
export interface Tool {
  name: string;
  description?: string;
  title?: string;
  inputSchema: { properties?: Record<string, { type?: string; default?: unknown }>; required?: string[] };
}
export interface Result {
  content: { type: string; text?: string }[];
  isError?: boolean;
}
export interface ChatRequest {
  message: string;
  context?: { sessionId: string; kind: 'question' | 'excerpt'; text: string };
}
export interface PendingApproval extends WithActivity {
  status: 'pending_approval';
  turnId: string;
  tool: string;
  arguments: Record<string, unknown>;
  preview: string;
  truncated: boolean;
  expiresAt: string;
}
export type ChatReply = PendingApproval | (WithActivity & { status: 'answer' | 'partial'; answer: string });
export type ChatStatus = PendingApproval | (WithActivity & { status: 'idle' | 'processing' | 'completed' | 'partial' | 'failed' | 'rejected' | 'expired' });
export interface ChatCancellation extends WithActivity { status: 'cancelled' }
export const apiOrigin = import.meta.env.VITE_API_BASE_URL || 'http://127.0.0.1:4317';
export const message = (error: unknown) => (error instanceof Error ? error.message : 'Request failed.');
export function resultText(result: Result) {
  return result.content.every((block) => block.type === 'text')
    ? result.content.map((block) => block.text).join('\n')
    : JSON.stringify(result, null, 2);
}
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
async function request<T>(route: string, method = 'GET', body?: unknown, timeout = 45_000): Promise<T> {
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(apiOrigin))
    throw new Error('Configure a loopback VITE_API_BASE_URL.');
  let response: Response;
  try {
    response = await fetch(`${apiOrigin}/api${route}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw new ApiError('The local API did not respond. Check the backend and refresh the connection.', 0);
  }
  if (response.status === 204) return undefined as T;
  const data = await response.json();
  if (!response.ok || data.isError) {
    throw new ApiError(
      data.content ? resultText(data) : data.error || `Request failed (${response.status}).`,
      response.status,
    );
  }
  return data as T;
}
export const api = {
  health: () => request<{ status: string }>('/health', 'GET', undefined, 4000),
  projects: () => request<{ projects: Session[] }>('/projects'),
  connect: (path: string) => request<Session>('/project-session', 'POST', { path }),
  tools: (id: string) => request<{ tools: Tool[] }>(`/sessions/${id}/tools`),
  call: (id: string, name: string, args: Record<string, unknown>) =>
    request<Result>(`/sessions/${id}/tool-calls`, 'POST', { name, arguments: args }),
  close: (id: string) => request<void>(`/sessions/${id}`, 'DELETE'),
  chat: (id: string, body: ChatRequest) => request<ChatReply>(`/sessions/${id}/chat`, 'POST', body, 70_000),
  chatStatus: (id: string) => request<ChatStatus>(`/sessions/${id}/chat/status`, 'GET', undefined, 5000),
  approve: (id: string, turnId: string) =>
    request<ChatReply>(`/sessions/${id}/chat/${encodeURIComponent(turnId)}/approve`, 'POST', {}, 70_000),
  reject: (id: string, turnId: string) =>
    request<ChatCancellation>(`/sessions/${id}/chat/${encodeURIComponent(turnId)}/reject`, 'POST', {}),
};

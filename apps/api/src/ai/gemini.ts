import { GoogleGenAI, type Interactions } from '@google/genai';
import { ApiError } from '../projects.js';

const timeoutMs = 60_000;

function classify(error: unknown, aborted: boolean) {
    if (aborted || (error instanceof Error && error.name === 'APIConnectionTimeoutError')) {
        return [504, 'timeout', 'Gemini connection test timed out.'] as const;
    }
    const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined;
    switch (status) {
        case 401: return [401, 'authentication', 'Gemini rejected the backend credentials.'] as const;
        case 403: return [403, 'access', 'Gemini denied access.'] as const;
        case 429: return [429, 'quota', 'Gemini quota or rate limit reached.'] as const;
        case 503: return [503, 'unavailable', 'Gemini is temporarily unavailable.'] as const;
    }
    if (error instanceof Error && error.name === 'APIConnectionError') {
        return [502, 'network', 'Could not connect to Gemini.'] as const;
    }
    return [502, 'failure', 'Gemini connection test failed.'] as const;
}

function createClient(apiKey: string) {
    return new GoogleGenAI({ apiKey, enterprise: false });
}

type Request = Pick<Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming,
    'input' | 'system_instruction' | 'tools' | 'generation_config'>;

export function createGeminiProvider(clientFactory = createClient) {
    const model = process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite';
    let client: GoogleGenAI | undefined;
    return async (request: Request, lifetime?: AbortSignal) => {
        const start = performance.now();
        const log = (status: number, category: string) => {
            console.info({ status, category, elapsedMs: Math.round(performance.now() - start), model });
        };
        const apiKey = process.env.GEMINI_API_KEY?.trim();
        if (!apiKey) {
            log(503, 'not_configured');
            throw new ApiError(503, 'Gemini is not configured on the backend.');
        }

        const controller = new AbortController();
        const signal = lifetime ? AbortSignal.any([controller.signal, lifetime]) : controller.signal;
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            client ??= clientFactory(apiKey);
            const reply = await client.interactions.create({
                ...request,
                model,
                store: false,
                automatic_continuation: false
            }, { timeout_ms: timeoutMs, maxRetries: 0, signal });
            if (reply.output_text?.trim() || reply.steps?.some(step => step.type === 'function_call')) {
                log(200, 'success');
                return { reply, model };
            }
        } catch (error) {
            const [status, category, message] = classify(error, signal.aborted);
            log(status, category);
            throw new ApiError(status, message);
        } finally {
            clearTimeout(timer);
        }
        log(502, 'empty_reply');
        throw new ApiError(502, 'Gemini did not return a text reply.');
    };
}

export function createGeminiProbe(clientFactory = createClient) {
    const generate = createGeminiProvider(clientFactory);
    return async () => {
        const { reply, model } = await generate({ input: 'Connectivity test. Reply with the single word OK.' });
        if (!reply.output_text?.trim()) throw new ApiError(502, 'Gemini did not return a text reply.');
        return { ok: true, model };
    };
}

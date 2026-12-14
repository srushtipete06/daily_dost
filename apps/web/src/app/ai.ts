import { api } from './session';

/**
 * C25 · What a person reads when AI cannot answer. Every AI screen goes through `aiCall`, so each
 * failure has one specific, calm message and never a raw code: AI off, quota used up, provider
 * down or slow, an unusable answer, or no internet. None of them loses what the person typed.
 */
export const AI_MESSAGES: Record<string, string> = {
  offline: "You're offline. AI needs the internet; what you typed is kept, so try again once you're connected.",
  ai_not_enabled: 'AI is off for this workspace. An owner can turn it on in Settings.',
  ai_quota_exhausted: "This month's AI requests are used up. They reset on the 1st of next month.",
  ai_disabled: "AI isn't set up on this server yet.",
  ai_unavailable: 'AI is not responding right now. Try again in a minute.',
  ai_invalid_output: "The AI's answer wasn't usable, so nothing was changed. Try again.",
  forbidden: "Your role can't use this AI tool.",
};

export class AiError extends Error {
  constructor(public code: string) { super(AI_MESSAGES[code] ?? 'Something went wrong with AI. Try again.'); }
}

/** Calls an AI route; throws AiError with a readable message. */
export async function aiCall<T>(path: string, body?: unknown): Promise<T> {
  if (!navigator.onLine) throw new AiError('offline');
  try {
    return await api<T>(path, body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body) });
  } catch (e) {
    const raw = (e as Error).message;
    if (!navigator.onLine || raw === 'Failed to fetch') throw new AiError('offline');
    const code = raw === 'HTTP 503' ? 'ai_unavailable' : raw === 'HTTP 403' ? 'forbidden' : raw === 'HTTP 429' ? 'ai_quota_exhausted' : raw;
    throw new AiError(code);
  }
}

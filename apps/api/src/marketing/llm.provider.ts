import { ServiceUnavailableException } from '@nestjs/common';

export interface LlmResult { text: string; tokensIn: number; tokensOut: number; model: string }

/** Swap implementations via AI_PROVIDER. The rest of the app only knows this interface. */
export interface LlmProvider {
  /** `model` comes from the gateway (C23: small vs large); providers fall back to AI_MODEL. */
  complete(opts: { system: string; user: string; maxTokens?: number; temperature?: number; model?: string }): Promise<LlmResult>;
}

export class AnthropicProvider implements LlmProvider {
  async complete({ system, user, maxTokens = 800, temperature = 0.7, model: wanted }: Parameters<LlmProvider['complete']>[0]): Promise<LlmResult> {
    const model = wanted ?? process.env.AI_MODEL ?? 'claude-sonnet-5-5';
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY ?? '',
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model, max_tokens: maxTokens, temperature, system, messages: [{ role: 'user', content: user }] }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`llm_http_${res.status}`);
    const j: any = await res.json();
    return {
      text: (j.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join(''),
      tokensIn: j.usage?.input_tokens ?? 0,
      tokensOut: j.usage?.output_tokens ?? 0,
      model,
    };
  }
}

/**
 * AI_PROVIDER=none. The app boots and every other feature works; only AI calls fail, and they fail
 * with a reason a user can read. CI runs this way, so no pipeline needs a real API key.
 */
export class DisabledProvider implements LlmProvider {
  async complete(): Promise<LlmResult> {
    throw new ServiceUnavailableException({ error: 'ai_disabled', message: 'AI is switched off for this deployment (AI_PROVIDER=none).' });
  }
}

export function makeProvider(): LlmProvider {
  const name = process.env.AI_PROVIDER ?? 'anthropic';
  switch (name) {
    case 'anthropic': return new AnthropicProvider();
    case 'none': return new DisabledProvider();
    default: throw new Error(`unsupported AI_PROVIDER "${name}" (expected: anthropic, none)`);
  }
}

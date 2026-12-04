import type { AppConfig } from '../config';
import type { LLMClient } from './LLMClient';
import { MockLLMClient } from './MockLLMClient';
import { OpenAIClient } from './OpenAIClient';

export function createLLMClient(config: AppConfig): LLMClient {
  const useOpenAI = config.provider === 'openai' || (config.provider === 'auto' && !!config.openaiApiKey);

  if (!useOpenAI) return new MockLLMClient();

  if (!config.openaiApiKey) {
    throw new Error('LLM_PROVIDER=openai exige OPENAI_API_KEY no .env (ou use LLM_PROVIDER=mock).');
  }

  // Safety net: automated tests must never reach the paid API through this unguarded path, even if a
  // developer's .env.local holds a real key (node --test sets NODE_TEST_CONTEXT in test processes).
  if (process.env.NODE_TEST_CONTEXT) {
    throw new Error('Cliente OpenAI sem guarda de custo não pode ser criado durante testes automatizados.');
  }

  return new OpenAIClient({
    apiKey: config.openaiApiKey,
    model: config.openaiModel,
    reasoningEffort: config.reasoningEffort,
    maxAttempts: config.llmMaxAttempts,
    maxOutputTokens: config.maxOutputTokens,
    timeoutMs: config.llmTimeoutMs,
    // Interactive use only: the retry library itself never logs.
    onRetry: ({ attempt, maxAttempts, delayMs }) =>
      console.warn(`Falha transitória da OpenAI (tentativa ${attempt}/${maxAttempts}). Nova tentativa em ${Math.round(delayMs)}ms...`),
  });
}

export * from './LLMClient';
export { withRetry } from './withRetry';
export { MockLLMClient } from './MockLLMClient';
export { OpenAIClient } from './OpenAIClient';

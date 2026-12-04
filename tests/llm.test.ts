import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import OpenAI from 'openai';
import { LLMError, StreamInterruptedError } from '../src/llm/LLMClient';
import { OpenAIClient, type OpenAIClientOptions } from '../src/llm/OpenAIClient';
import { isRetryable, retryAfterMs, withRetry } from '../src/llm/withRetry';
import type { ChatMessage } from '../src/types';

const SECRET_KEY = 'sk-test-SECRET-1234567890abcdef';
const MESSAGES: ChatMessage[] = [{ role: 'user', content: 'oi' }];

type Responder = (call: number, init?: RequestInit) => Response | Promise<Response>;

function fakeFetch(responder: Responder) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetch = async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) });
    return responder(calls.length, init);
  };
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const errorBody = (message: string, code?: string) => ({ error: { message, type: 'x', code: code ?? null } });

const completion = (content: string, usage = { prompt_tokens: 11, completion_tokens: 7 }) => ({
  id: 'c1',
  object: 'chat.completion',
  created: 1,
  model: 'm',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
  usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens },
});

const chunk = (content: string | null, usage?: { prompt_tokens: number; completion_tokens: number }) =>
  `data: ${JSON.stringify({
    id: 'c1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'm',
    choices: usage ? [] : [{ index: 0, finish_reason: null, delta: { content } }],
    ...(usage ? { usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens } } : {}),
  })}\n\n`;

/** Last content chunk of a finished answer (finish_reason set, no text). */
const finish = (reason: string = 'stop') =>
  `data: ${JSON.stringify({
    id: 'c1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'm',
    choices: [{ index: 0, finish_reason: reason, delta: {} }],
  })}\n\n`;

/** SSE response that delivers the events and then stalls forever (headers already sent). */
function sseHang(events: string[]) {
  const encoder = new TextEncoder();
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < events.length) {
        controller.enqueue(encoder.encode(events[index++]));
        return;
      }
      return new Promise<void>(() => {}); // never resolves
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** SSE response; with `failWith`, the stream errors after emitting the given events. */
function sse(events: string[], opts: { failWith?: Error; done?: boolean } = {}) {
  const encoder = new TextEncoder();
  // controller.error() discards chunks still queued, so events are delivered through pull()
  // and the failure happens on a later pull, after the consumer has read them.
  const parts = [...events, ...(opts.failWith || opts.done === false ? [] : ['data: [DONE]\n\n'])];
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < parts.length) controller.enqueue(encoder.encode(parts[index++]));
      else if (opts.failWith) controller.error(opts.failWith);
      else controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function makeClient(responder: Responder, extra: Partial<OpenAIClientOptions> = {}) {
  const { fetch, calls } = fakeFetch(responder);
  const sleeps: number[] = [];
  const client = new OpenAIClient({
    apiKey: SECRET_KEY,
    model: 'm',
    maxAttempts: 3,
    clientOptions: { fetch, baseURL: 'http://fake.invalid/v1' },
    retry: { sleep: async (ms) => void sleeps.push(ms), random: () => 0.5 },
    ...extra,
  });
  return { client, calls, sleeps };
}

const apiError = (status: number, code?: string, headers: Record<string, string> = {}) =>
  OpenAI.APIError.generate(status, errorBody('boom', code), 'boom', new Headers(headers));

describe('OpenAIClient (fetch falso, sem rede)', () => {
  it('chat sem streaming devolve conteúdo e usage', async () => {
    const { client, calls } = makeClient(() => json(completion('olá!')));
    const result = await client.chat(MESSAGES);
    assert.deepEqual(result, { content: 'olá!', usage: { promptTokens: 11, completionTokens: 7 } });
    assert.equal(calls.length, 1);
  });

  it('streaming: conteúdo é a concatenação dos deltas e usage vem do chunk final', async () => {
    const { client, calls } = makeClient(() =>
      sse([chunk('Olá'), chunk(', '), chunk('mundo'), finish(), chunk(null, { prompt_tokens: 20, completion_tokens: 5 })]),
    );
    const deltas: string[] = [];
    const result = await client.chat(MESSAGES, (d) => deltas.push(d));
    assert.deepEqual(deltas, ['Olá', ', ', 'mundo']);
    assert.equal(result.content, deltas.join(''));
    assert.deepEqual(result.usage, { promptTokens: 20, completionTokens: 5 });
    assert.equal(result.truncated, undefined);
    assert.equal(calls.length, 1);
  });

  it('summarize usa chamada sem streaming, trima o texto e não falha com resumo vazio', async () => {
    const { client } = makeClient(() => json(completion('  - fato  \n')));
    assert.deepEqual(await client.summarize(null, MESSAGES, 400), {
      summary: '- fato',
      usage: { promptTokens: 11, completionTokens: 7 },
    });
    const empty = makeClient(() => json(completion('   ')));
    assert.equal((await empty.client.summarize(null, MESSAGES, 400)).summary, '');
  });

  it('500 e depois sucesso: exatamente 2 requisições', async () => {
    const { client, calls, sleeps } = makeClient((n) => (n === 1 ? json(errorBody('falha'), 500) : json(completion('ok'))));
    assert.equal((await client.chat(MESSAGES)).content, 'ok');
    assert.equal(calls.length, 2);
    assert.equal(sleeps.length, 1);
  });

  it('500 persistente: exatamente maxAttempts (3) requisições, nunca 9', async () => {
    const { client, calls, sleeps } = makeClient(() => json(errorBody('falha'), 500));
    await assert.rejects(client.chat(MESSAGES), LLMError);
    assert.equal(calls.length, 3);
    assert.equal(sleeps.length, 2);
  });

  it('o mesmo limite vale para streaming (3 requisições)', async () => {
    const { client, calls } = makeClient(() => json(errorBody('falha'), 503));
    await assert.rejects(client.chat(MESSAGES, () => {}), LLMError);
    assert.equal(calls.length, 3);
  });

  it('401: uma requisição e mensagem amigável sem a chave', async () => {
    const { client, calls } = makeClient(() => json(errorBody(`Incorrect API key provided: ${SECRET_KEY}`), 401));
    await assert.rejects(client.chat(MESSAGES), (error: unknown) => {
      assert.ok(error instanceof LLMError);
      assert.match(error.message, /401/);
      assert.ok(!error.message.includes(SECRET_KEY));
      assert.ok(!error.message.includes('SECRET'));
      return true;
    });
    assert.equal(calls.length, 1);
  });

  it('erro de servidor que ecoa a chave não vaza na mensagem', async () => {
    const { client } = makeClient(() => json(errorBody(`falha com ${SECRET_KEY}`), 400));
    await assert.rejects(client.chat(MESSAGES), (error: unknown) => {
      assert.ok(error instanceof LLMError);
      assert.ok(!error.message.includes('SECRET'));
      return true;
    });
  });

  for (const status of [400, 403, 404, 422]) {
    it(`${status} é permanente: uma requisição`, async () => {
      const { client, calls } = makeClient(() => json(errorBody('x'), status));
      await assert.rejects(client.chat(MESSAGES), LLMError);
      assert.equal(calls.length, 1);
    });
  }

  it('429 insufficient_quota é permanente: uma requisição e mensagem de cota', async () => {
    const { client, calls } = makeClient(() => json(errorBody('You exceeded your current quota', 'insufficient_quota'), 429));
    await assert.rejects(client.chat(MESSAGES), (error: unknown) => {
      assert.ok(error instanceof LLMError);
      assert.match(error.message, /insufficient_quota/);
      assert.match(error.message, /esgotados/);
      return true;
    });
    assert.equal(calls.length, 1);
  });

  it('429 de rate limit com retry-after é retentado e o atraso respeita o header', async () => {
    const { client, calls, sleeps } = makeClient((n) =>
      n === 1 ? json(errorBody('slow down', 'rate_limit_exceeded'), 429, { 'retry-after': '2' }) : json(completion('ok')),
    );
    assert.equal((await client.chat(MESSAGES)).content, 'ok');
    assert.equal(calls.length, 2);
    assert.deepEqual(sleeps, [2000]);
  });

  it('408, 409 e erro de conexão são retentados', async () => {
    for (const status of [408, 409]) {
      const { client, calls } = makeClient((n) => (n === 1 ? json(errorBody('x'), status) : json(completion('ok'))));
      assert.equal((await client.chat(MESSAGES)).content, 'ok');
      assert.equal(calls.length, 2);
    }
    const net = makeClient((n) => {
      if (n === 1) throw new TypeError('fetch failed');
      return json(completion('ok'));
    });
    assert.equal((await net.client.chat(MESSAGES)).content, 'ok');
    assert.equal(net.calls.length, 2);
  });

  it('streaming: falha ANTES de qualquer delta é retentada', async () => {
    const { client, calls } = makeClient((n) =>
      n === 1 ? sse([], { failWith: new TypeError('terminated') }) : sse([chunk('ok'), finish(), chunk(null, { prompt_tokens: 1, completion_tokens: 1 })]),
    );
    const deltas: string[] = [];
    const result = await client.chat(MESSAGES, (d) => deltas.push(d));
    assert.equal(calls.length, 2);
    assert.deepEqual(deltas, ['ok']);
    assert.equal(result.content, 'ok');
  });

  it('streaming: falha DEPOIS de deltas gera StreamInterruptedError com texto parcial exato e 1 requisição', async () => {
    const { client, calls, sleeps } = makeClient(() => sse([chunk('Olá'), chunk(' mun')], { failWith: new TypeError('terminated') }));
    const deltas: string[] = [];
    await assert.rejects(
      client.chat(MESSAGES, (d) => deltas.push(d)),
      (error: unknown) => {
        assert.ok(error instanceof StreamInterruptedError);
        assert.equal(error.partialContent, 'Olá mun');
        assert.equal(error.partialContent, deltas.join(''));
        assert.ok(!error.message.includes('SECRET'));
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.equal(sleeps.length, 0);
  });

  it('OpenAIClient repassa onRetry com tentativa e total', async () => {
    const infos: { attempt: number; maxAttempts: number; delayMs: number }[] = [];
    const { client } = makeClient(() => json(errorBody('x'), 500), { onRetry: (i) => infos.push(i) });
    await assert.rejects(client.chat(MESSAGES));
    assert.deepEqual(
      infos.map(({ attempt, maxAttempts }) => [attempt, maxAttempts]),
      [
        [1, 3],
        [2, 3],
      ],
    );
  });
});

describe('OpenAIClient: inatividade, cancelamento e truncamento', () => {
  const IDLE = { idleTimeoutMs: 30, timeoutMs: 5000 };
  const stopped = [chunk('Olá'), chunk(' mun')];

  it('stream que trava ANTES de qualquer delta é abortado por inatividade e retentado até maxAttempts', async () => {
    const { client, calls, sleeps } = makeClient(() => sseHang([]), IDLE);
    await assert.rejects(
      client.chat(MESSAGES, () => {}),
      (error: unknown) => {
        assert.ok(error instanceof LLMError && !(error instanceof StreamInterruptedError));
        assert.match(error.message, /parou de enviar dados/);
        return true;
      },
    );
    assert.equal(calls.length, 3);
    assert.equal(sleeps.length, 2);
  });

  it('stream que trava antes de qualquer delta e depois funciona: 2 requisições', async () => {
    const { client, calls } = makeClient((n) => (n === 1 ? sseHang([]) : sse([chunk('ok'), finish()])), IDLE);
    const deltas: string[] = [];
    const result = await client.chat(MESSAGES, (d) => deltas.push(d));
    assert.equal(result.content, 'ok');
    assert.deepEqual(deltas, ['ok']);
    assert.equal(calls.length, 2);
  });

  it('stream que trava DEPOIS de deltas: StreamInterruptedError com parcial exato e 1 requisição', async () => {
    const { client, calls, sleeps } = makeClient(() => sseHang(stopped), IDLE);
    const deltas: string[] = [];
    await assert.rejects(
      client.chat(MESSAGES, (d) => deltas.push(d)),
      (error: unknown) => {
        assert.ok(error instanceof StreamInterruptedError);
        assert.equal(error.partialContent, 'Olá mun');
        assert.equal(error.partialContent, deltas.join(''));
        assert.match(error.message, /inatividade/);
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.equal(sleeps.length, 0);
  });

  it('cancelamento ANTES da chamada: erro claro e nenhuma requisição', async () => {
    const { client, calls } = makeClient(() => json(completion('x')), IDLE);
    const controller = new AbortController();
    controller.abort();
    for (const onDelta of [undefined, () => {}]) {
      await assert.rejects(client.chat(MESSAGES, onDelta, { signal: controller.signal }), (error: unknown) => {
        assert.ok(error instanceof LLMError);
        assert.equal(error.message, 'Requisição cancelada.');
        return true;
      });
    }
    assert.equal(calls.length, 0);
  });

  it('cancelamento DURANTE o stream antes de qualquer delta: LLMError, sem retry', async () => {
    const { client, calls, sleeps } = makeClient(() => sseHang([]), { idleTimeoutMs: 5000, timeoutMs: 5000 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 15);
    await assert.rejects(client.chat(MESSAGES, () => {}, { signal: controller.signal }), (error: unknown) => {
      assert.ok(error instanceof LLMError && !(error instanceof StreamInterruptedError));
      assert.equal(error.message, 'Requisição cancelada.');
      return true;
    });
    assert.equal(calls.length, 1);
    assert.equal(sleeps.length, 0);
  });

  it('cancelamento DEPOIS de deltas: StreamInterruptedError de cancelamento com parcial exato, sem retry', async () => {
    const { client, calls, sleeps } = makeClient(() => sseHang(stopped), { idleTimeoutMs: 5000, timeoutMs: 5000 });
    const controller = new AbortController();
    const deltas: string[] = [];
    await assert.rejects(
      client.chat(
        MESSAGES,
        (d) => {
          deltas.push(d);
          if (deltas.length === 2) setTimeout(() => controller.abort(), 5);
        },
        { signal: controller.signal },
      ),
      (error: unknown) => {
        assert.ok(error instanceof StreamInterruptedError);
        assert.equal(error.partialContent, 'Olá mun');
        assert.match(error.message, /cancelada/);
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.equal(sleeps.length, 0);
  });

  it('cancelamento sem streaming: o signal chega ao fetch, vira LLMError e não é retentado', async () => {
    const controller = new AbortController();
    const { client, calls, sleeps } = makeClient(
      (_n, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          setTimeout(() => controller.abort(), 10);
        }),
    );
    await assert.rejects(client.chat(MESSAGES, undefined, { signal: controller.signal }), (error: unknown) => {
      assert.ok(error instanceof LLMError);
      assert.equal(error.message, 'Requisição cancelada.');
      return true;
    });
    assert.equal(calls.length, 1);
    assert.equal(sleeps.length, 0);
  });

  it('sem streaming: finish_reason length ou content_filter => truncated: true; stop => sem a marca', async () => {
    for (const reason of ['length', 'content_filter']) {
      const body = completion('corta');
      body.choices[0].finish_reason = reason;
      const { client } = makeClient(() => json(body));
      assert.deepEqual(await client.chat(MESSAGES), {
        content: 'corta',
        usage: { promptTokens: 11, completionTokens: 7 },
        truncated: true,
      });
    }
    const ok = makeClient(() => json(completion('inteira')));
    assert.equal((await ok.client.chat(MESSAGES)).truncated, undefined);
  });

  it('streaming: finish_reason length => truncated: true e conteúdo = deltas exatos', async () => {
    const { client } = makeClient(() => sse([chunk('Olá'), chunk(' mun'), finish('length')]));
    const deltas: string[] = [];
    const result = await client.chat(MESSAGES, (d) => deltas.push(d));
    assert.equal(result.truncated, true);
    assert.equal(result.content, 'Olá mun');
    assert.equal(result.content, deltas.join(''));
  });

  it('streaming: stream que termina sem nenhum finish_reason => truncated: true', async () => {
    const { client, calls } = makeClient(() => sse([chunk('Olá'), chunk(' mun')], { done: false }));
    const result = await client.chat(MESSAGES, () => {});
    assert.equal(result.truncated, true);
    assert.equal(result.content, 'Olá mun');
    assert.equal(calls.length, 1);
  });

  it('summarize truncado (length) lança LLMError para o núcleo usar o fallback', async () => {
    const body = completion('resumo pela metad');
    body.choices[0].finish_reason = 'length';
    const { client } = makeClient(() => json(body));
    await assert.rejects(client.summarize(null, MESSAGES, 400), (error: unknown) => {
      assert.ok(error instanceof LLMError);
      assert.equal(error.message, 'Resumo incompleto (cortado pelo provedor).');
      return true;
    });
  });

  it('429 com Retry-After acima do teto: 1 requisição e a mensagem traz o atraso pedido', async () => {
    const { client, calls, sleeps } = makeClient(
      () => json(errorBody('slow down', 'rate_limit_exceeded'), 429, { 'retry-after': '600' }),
      { retry: { maxDelayMs: 8000, sleep: async () => {}, random: () => 0.5 } },
    );
    await assert.rejects(client.chat(MESSAGES), (error: unknown) => {
      assert.ok(error instanceof LLMError);
      assert.match(error.message, /429/);
      assert.match(error.message, /600 s/);
      return true;
    });
    assert.equal(calls.length, 1);
    assert.equal(sleeps.length, 0);
  });

  it('erro de programação durante a leitura do stream não é retentado', async () => {
    for (const bug of [
      new TypeError("Cannot read properties of undefined (reading 'x')"),
      new RangeError('Invalid array length'),
      new Error('bug qualquer'),
    ]) {
      const { client, calls } = makeClient(() => sse([], { failWith: bug }));
      await assert.rejects(client.chat(MESSAGES, () => {}), LLMError);
      assert.equal(calls.length, 1, bug.message);
    }
  });

  it('falha de transporte real (código de rede, mesmo em cause) antes do primeiro delta é retentada', async () => {
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const wrapped = new TypeError('stream broke', { cause: Object.assign(new Error('x'), { code: 'UND_ERR_SOCKET' }) });
    for (const failWith of [reset, wrapped]) {
      const { client, calls } = makeClient((n) => (n === 1 ? sse([], { failWith }) : sse([chunk('ok'), finish()])));
      assert.equal((await client.chat(MESSAGES, () => {})).content, 'ok');
      assert.equal(calls.length, 2);
    }
  });

  it('max_completion_tokens só é enviado quando maxOutputTokens está definido', async () => {
    const without = makeClient(() => json(completion('ok')));
    await without.client.chat(MESSAGES);
    assert.ok(!('max_completion_tokens' in without.calls[0].body));

    const withCap = makeClient(() => json(completion('ok')), { maxOutputTokens: 321 });
    await withCap.client.chat(MESSAGES);
    assert.equal(withCap.calls[0].body.max_completion_tokens, 321);

    const streaming = makeClient(() => sse([chunk('ok'), finish()]), { maxOutputTokens: 77 });
    await streaming.client.chat(MESSAGES, () => {});
    assert.equal(streaming.calls[0].body.max_completion_tokens, 77);
  });
});

describe('withRetry', () => {
  let warn: ReturnType<typeof mock.method>;
  beforeEach(() => {
    warn = mock.method(console, 'warn', () => {});
  });
  afterEach(() => mock.restoreAll());

  const noSleep = async () => {};

  it('tenta novamente erros transitórios e devolve o resultado', async () => {
    let attempts = 0;
    const result = await withRetry(
      async () => {
        if (++attempts < 3) throw new Error('instável');
        return 'ok';
      },
      { maxAttempts: 3, sleep: noSleep, shouldRetry: () => true },
    );
    assert.equal(result, 'ok');
    assert.equal(attempts, 3);
  });

  it('respeita o limite de tentativas totais', async () => {
    let attempts = 0;
    await assert.rejects(
      withRetry(
        async () => {
          attempts++;
          throw new Error('sempre');
        },
        { maxAttempts: 4, sleep: noSleep, shouldRetry: () => true },
      ),
      /sempre/,
    );
    assert.equal(attempts, 4);
  });

  it('não repete erros permanentes (isRetryable padrão)', async () => {
    for (const error of [
      apiError(401),
      apiError(400),
      apiError(403),
      apiError(404),
      apiError(422),
      apiError(429, 'insufficient_quota'),
      new Error('bug'),
    ]) {
      let attempts = 0;
      await assert.rejects(
        withRetry(
          async () => {
            attempts++;
            throw error;
          },
          { maxAttempts: 5, sleep: noSleep },
        ),
      );
      assert.equal(attempts, 1);
    }
  });

  it('classifica erros transitórios como retentáveis', () => {
    for (const error of [
      apiError(408),
      apiError(409),
      apiError(429, 'rate_limit_exceeded'),
      apiError(500),
      apiError(503),
      new OpenAI.APIConnectionError({ message: 'x' }),
      new OpenAI.APIConnectionTimeoutError(),
    ]) {
      assert.equal(isRetryable(error), true, String(error));
    }
    assert.equal(isRetryable(new OpenAI.APIUserAbortError()), false);
  });

  it('backoff exponencial com jitter fica dentro dos limites e respeita maxDelayMs', async () => {
    for (const random of [() => 0, () => 0.999999]) {
      const delays: number[] = [];
      await assert.rejects(
        withRetry(
          async () => {
            throw new Error('x');
          },
          {
            maxAttempts: 6,
            baseDelayMs: 500,
            maxDelayMs: 3000,
            shouldRetry: () => true,
            random,
            sleep: async (ms) => void delays.push(ms),
          },
        ),
      );
      assert.equal(delays.length, 5);
      delays.forEach((delay, i) => {
        const ceiling = Math.min(3000, 500 * 2 ** i);
        assert.ok(delay >= ceiling / 2 && delay <= ceiling, `delay ${delay} fora de [${ceiling / 2}, ${ceiling}]`);
      });
    }
  });

  it('Retry-After manda sobre o backoff; acima de maxDelayMs o erro é lançado sem retry', async () => {
    const waits: number[] = [];
    const run = (headers: Record<string, string>) => {
      let n = 0;
      return withRetry(
        async () => {
          if (++n === 1) throw apiError(429, 'rate_limit_exceeded', headers);
          return 'ok';
        },
        { maxAttempts: 2, maxDelayMs: 8000, sleep: async (ms) => void waits.push(ms) },
      );
    };
    await run({ 'retry-after-ms': '1234' });
    await run({ 'retry-after': '3' });
    assert.deepEqual(waits, [1234, 3000]);
    // A request above the cap is not retried early: the error is thrown without waiting.
    await assert.rejects(run({ 'retry-after': '600' }), OpenAI.APIError);
    assert.deepEqual(waits, [1234, 3000]);
    assert.equal(retryAfterMs(apiError(500)), undefined);
    assert.equal(retryAfterMs(apiError(429, undefined, { 'retry-after': 'lixo' })), undefined);
    const future = new Date(Date.now() + 5000).toUTCString();
    const fromDate = retryAfterMs(apiError(429, undefined, { 'retry-after': future }));
    assert.ok(fromDate !== undefined && fromDate > 0 && fromDate <= 5000);
  });

  it('chama onRetry a cada espera e nunca usa console.warn', async () => {
    const infos: { attempt: number; maxAttempts: number; error: unknown }[] = [];
    await assert.rejects(
      withRetry(
        async () => {
          throw apiError(500);
        },
        { maxAttempts: 3, sleep: noSleep, onRetry: (i) => infos.push(i) },
      ),
    );
    assert.deepEqual(
      infos.map((i) => [i.attempt, i.maxAttempts]),
      [
        [1, 3],
        [2, 3],
      ],
    );
    assert.equal(warn.mock.callCount(), 0);
  });

  it('rejeita maxAttempts inválido', async () => {
    await assert.rejects(withRetry(async () => 1, { maxAttempts: 0 }), RangeError);
  });
});

describe('trava de segurança: testes nunca usam a API real pelo caminho sem guarda', () => {
  it('createLLMClient recusa criar o cliente OpenAI dentro do test runner', async () => {
    const { createLLMClient } = await import('../src/llm/createLLMClient');
    const { testConfig } = await import('./helpers');
    assert.ok(process.env.NODE_TEST_CONTEXT);
    assert.throws(() => createLLMClient({ ...testConfig(), provider: 'openai', openaiApiKey: 'sk-fake-not-used' }), /durante testes/);
    assert.equal(createLLMClient({ ...testConfig(), provider: 'mock' }).name, 'mock:offline');
  });
});

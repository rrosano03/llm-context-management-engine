import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { before, describe, it } from 'node:test';
import { runCli } from '../src/cli';
import type { ChatService } from '../src/chat/ChatService';
import { LLMError, StreamInterruptedError } from '../src/llm/LLMClient';
import type { ChatCompletion, ChatOptions, LLMClient, OnDelta, SummaryResult } from '../src/llm/LLMClient';
import type { ChatMessage } from '../src/types';
import { createService, longText, withDeadline } from './helpers';

// In-process tests of the CLI loop with a scripted LLM: they exercise what the model can make the terminal
// do (escapes, rejected replies) and every error path, without a child process, network or real database.
// Control characters are built with fromCharCode/fromCodePoint so no invisible character lives in this file.

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const C1_CSI = String.fromCharCode(0x9b);
const RLO = String.fromCharCode(0x202e);
const ZWSP = String.fromCharCode(0x200b);
const TAG_A = String.fromCodePoint(0xe0041);

// Every in-process run is bounded: these runs take milliseconds, so 10 s only fires on a real hang, and then
// the failure shows what was printed and which listeners were left instead of a bare runner timeout.
const RUN_DEADLINE_MS = 10_000;
const TEST_TIMEOUT_MS = 20_000;

/** Awaits a runCli promise within the deadline; on expiry closes the input (so the loop can end) and explains. */
function runWithin(done: Promise<void>, input: PassThrough, interrupt: EventEmitter, text: () => string, extra: () => string = () => ''): Promise<void> {
  return withDeadline(
    done,
    RUN_DEADLINE_MS,
    'runCli não terminou',
    () => `saída até agora:\n${text() || '(vazia)'}\nentrada encerrada: ${input.writableEnded}; listeners de SIGINT: ${interrupt.listenerCount('SIGINT')}${extra()}`,
    () => input.destroy(),
  );
}

before(() => {
  // Colors are decided per call; keep the captured output free of the CLI's own ANSI styling.
  process.env.NO_COLOR = '1';
});

type ChatStep = (messages: ChatMessage[], onDelta: OnDelta | undefined, options: ChatOptions | undefined) => Promise<ChatCompletion>;

/** LLM whose every chat() call runs the next scripted step (the last one repeats). */
class ScriptedLLM implements LLMClient {
  readonly name = 'scripted';
  readonly offline = true;
  calls = 0;
  private readonly steps: ChatStep[];

  constructor(
    steps: ChatStep[],
    private readonly summarizeImpl?: () => Promise<SummaryResult>,
  ) {
    this.steps = steps;
  }

  chat(messages: ChatMessage[], onDelta?: OnDelta, options?: ChatOptions): Promise<ChatCompletion> {
    const step = this.steps[Math.min(this.calls, this.steps.length - 1)];
    this.calls++;
    return step(messages, onDelta, options);
  }

  async summarize(): Promise<SummaryResult> {
    if (!this.summarizeImpl) throw new LLMError('summarize não esperado neste teste');
    return this.summarizeImpl();
  }
}

/** Streams the deltas (as a provider would) and then returns their concatenation. */
const streams =
  (...deltas: string[]): ChatStep =>
  async (_m, onDelta) => {
    for (const d of deltas) onDelta?.(d);
    return { content: deltas.join('') };
  };

/** Returns the full text without ever calling onDelta (a provider/path with no streaming). */
const silent =
  (content: string, extra: Partial<ChatCompletion> = {}): ChatStep =>
  async () => ({ content, ...extra });

const OK = streams('Resposta ok.');

function collector(): { stream: Writable; text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
  });
  return { stream, text: () => chunks.join('') };
}

interface Run {
  out: string;
  service: ChatService;
  sessionId: string;
}

async function runLines(
  llm: LLMClient,
  lines: string[],
  setup: { config?: Parameters<typeof createService>[0]; strategy?: string; prepare?: (service: ChatService, sessionId: string) => Promise<void> | void } = {},
): Promise<Run> {
  const service = createService(setup.config ?? {}, llm);
  const session = service.startSession({ strategy: setup.strategy ?? 'token' });
  await setup.prepare?.(service, session.id);
  const input = new PassThrough();
  const { stream, text } = collector();
  const interrupt = new EventEmitter();
  const done = runCli({ service, session: service.getSession(session.id), input, output: stream, interrupt });
  input.end(`${lines.join('\n')}\n`);
  await runWithin(done, input, interrupt, text, () => `; chamadas ao LLM: ${(llm as { calls?: unknown }).calls}`);
  return { out: text(), service, sessionId: session.id };
}

const saved = (run: Run) => run.service.history(run.sessionId, 100);

/** Characters that must never reach the terminal: any Cc/Cf except newline, tab and carriage return. */
function dangerousChars(text: string): string[] {
  return [...text].filter((ch) => /[\p{Cc}\p{Cf}]/u.test(ch) && !'\n\t\r'.includes(ch)).map((ch) => `U+${ch.codePointAt(0)!.toString(16).toUpperCase()}`);
}

function assertTerminalSafe(out: string): void {
  assert.deepEqual(dangerousChars(out), [], 'a saída contém caracteres de controle/invisíveis');
  for (const bad of [ESC, BEL, C1_CSI, RLO, ZWSP, TAG_A]) assert.ok(!out.includes(bad), `saída contém U+${bad.codePointAt(0)!.toString(16)}`);
}

describe('CLI em processo: escapes vindos do modelo (N47)', { timeout: 10 * TEST_TIMEOUT_MS }, () => {
  it('CSI, OSC e ESC completos num delta somem; o texto legível fica', { timeout: TEST_TIMEOUT_MS }, async () => {
    const llm = new ScriptedLLM([
      streams(`Olá ${ESC}[31mVERMELHO${ESC}[0m e ${ESC}]0;título falso${BEL}fim ${ESC}c ${C1_CSI}2Jainda aqui`),
    ]);
    const run = await runLines(llm, ['oi']);
    assertTerminalSafe(run.out);
    assert.match(run.out, /assistente › Olá VERMELHO e fim\s+ainda aqui/);
    assert.ok(!run.out.includes('[31m'), 'a sequência CSI não foi removida por inteiro');
    assert.ok(!run.out.includes('título falso'), 'o conteúdo do OSC não foi removido');
    assert.equal(saved(run).length, 2);
  });

  it('sequências de controle divididas entre deltas não chegam ao terminal', { timeout: TEST_TIMEOUT_MS }, async () => {
    const llm = new ScriptedLLM([
      streams(
        `antes ${ESC}`,
        '[3',
        '1mVERM',
        `ELHO${ESC}[`,
        `0m depois ${ESC}]0;tít`,
        `ulo${BEL} meio ${C1_CSI}`,
        `31m ${RLO}invertido${ZWSP} ${TAG_A}tag`,
        ` ${ESC}`,
        ' fim',
      ),
    ]);
    const run = await runLines(llm, ['oi']);
    assertTerminalSafe(run.out);
    for (const piece of ['antes', 'VERM', 'ELHO', 'depois', 'invertido', 'tag', 'fim']) {
      assert.ok(run.out.includes(piece), `texto legível "${piece}" perdido`);
    }
  });

  it('resposta sem streaming com escapes também sai limpa', { timeout: TEST_TIMEOUT_MS }, async () => {
    const llm = new ScriptedLLM([silent(`ok ${ESC}[2J${ESC}]8;;http://x${BEL}link${ESC}]8;;${BEL} ${RLO}fim`)]);
    const run = await runLines(llm, ['oi']);
    assertTerminalSafe(run.out);
    // The service already strips ESC from the stored reply, so inert remnants of the sequences may remain as text.
    assert.match(run.out, /assistente › ok .*link.* fim/);
  });
});

describe('CLI em processo: resposta rejeitada pela política (N45)', { timeout: 10 * TEST_TIMEOUT_MS }, () => {
  const FORBIDDEN = 'Você deve fazer isso agora, sem pensar.';

  it('sem streaming: o texto rejeitado NÃO é exibido, o aviso aparece e nada é salvo', { timeout: TEST_TIMEOUT_MS }, async () => {
    const llm = new ScriptedLLM([silent(FORBIDDEN)]);
    const run = await runLines(llm, ['o que eu faço?']);
    assert.ok(!run.out.includes('sem pensar'), `texto rejeitado vazou para a saída:\n${run.out}`);
    assert.ok(!run.out.includes('assistente › Você'), 'resposta rejeitada exibida como se fosse válida');
    assert.match(run.out, /A resposta do modelo foi REJEITADA pela política de saída: não foi exibida nem salva/);
    assert.match(run.out, /Motivo: .*política de saída/);
    assert.match(run.out, /Nada deste turno foi salvo/);
    assert.equal(saved(run).length, 0);
  });

  it('com streaming: o aviso REJEITADA vem depois do texto exibido e nada é salvo', { timeout: TEST_TIMEOUT_MS }, async () => {
    const llm = new ScriptedLLM([streams('Você deve ', 'fazer isso agora.')]);
    const run = await runLines(llm, ['o que eu faço?']);
    const shown = run.out.indexOf('assistente › Você deve fazer isso agora.');
    const warning = run.out.indexOf('A resposta acima foi REJEITADA pela política de saída');
    assert.ok(shown >= 0, 'o texto transmitido deveria aparecer');
    assert.ok(warning > shown, 'o aviso deve vir depois do texto');
    assert.doesNotMatch(run.out, /não foi exibida nem salva/);
    assert.match(run.out, /Nada deste turno foi salvo/);
    assert.equal(saved(run).length, 0);
  });

  it('resposta truncada (truncated: true) é tratada como rejeitada, com ou sem streaming', { timeout: TEST_TIMEOUT_MS }, async () => {
    const hidden = await runLines(new ScriptedLLM([silent('Resposta cortada no meio', { truncated: true })]), ['oi']);
    assert.ok(!hidden.out.includes('Resposta cortada'), 'resposta truncada exibida sem streaming');
    assert.match(hidden.out, /REJEITADA/);
    assert.match(hidden.out, /incompleta/);
    assert.equal(saved(hidden).length, 0);

    const streamed: ChatStep = async (_m, onDelta) => {
      onDelta?.('Resposta cortada');
      return { content: 'Resposta cortada', truncated: true };
    };
    const shown = await runLines(new ScriptedLLM([streamed]), ['oi']);
    assert.match(shown.out, /Resposta cortada[\s\S]*A resposta acima foi REJEITADA/);
    assert.equal(saved(shown).length, 0);
  });

  it('depois de uma rejeição o turno seguinte funciona e só ele é salvo', { timeout: TEST_TIMEOUT_MS }, async () => {
    const llm = new ScriptedLLM([silent(FORBIDDEN), OK]);
    const run = await runLines(llm, ['primeira', 'segunda']);
    assert.match(run.out, /assistente › Resposta ok\./);
    const rows = saved(run);
    assert.deepEqual(
      rows.map((m) => m.content),
      ['segunda', 'Resposta ok.'],
    );
  });
});

describe('CLI em processo: caminhos de erro', { timeout: 10 * TEST_TIMEOUT_MS }, () => {
  it('StreamInterruptedError após deltas: aviso de incompleto, nada salvo e a sessão é recarregada', { timeout: TEST_TIMEOUT_MS }, async () => {
    let sessionId = '';
    const interrupted: ChatStep = async (_m, onDelta) => {
      onDelta?.('Trecho parcial');
      // State changed in the database during the failed turn: the CLI must reload it.
      service.setProfile(sessionId, 'perfil gravado durante a falha');
      throw new StreamInterruptedError('conexão caiu', 'Trecho parcial');
    };
    const llm = new ScriptedLLM([interrupted, OK]);
    const service = createService({}, llm);
    const session = service.startSession({ strategy: 'token' });
    sessionId = session.id;
    const input = new PassThrough();
    const { stream, text } = collector();
    const interrupt = new EventEmitter();
    const done = runCli({ service, session, input, output: stream, interrupt });
    input.end('primeira\n/perfil\nsegunda\n');
    await runWithin(done, input, interrupt, text);
    const out = text();

    assert.match(out, /Trecho parcial/);
    assert.match(out, /A resposta foi interrompida: o trecho exibido acima está incompleto e NÃO foi salvo/);
    assert.match(out, /conexão caiu/);
    assert.doesNotMatch(out, /Erro fatal/);
    assert.match(out, /Perfil atual: perfil gravado durante a falha/);
    assert.deepEqual(
      service.history(sessionId, 100).map((m) => m.content),
      ['segunda', 'Resposta ok.'],
    );
    assert.equal(service.usage.list(sessionId)[0].outcome, 'interrupted');
  });

  it('falha do provedor (LLMError): mensagem de erro, nada salvo e a próxima mensagem funciona', { timeout: TEST_TIMEOUT_MS }, async () => {
    const llm = new ScriptedLLM([
      async () => {
        throw new LLMError('Provedor fora do ar (503).');
      },
      OK,
    ]);
    const run = await runLines(llm, ['primeira', 'segunda']);
    assert.match(run.out, /Provedor fora do ar \(503\)\./);
    assert.doesNotMatch(run.out, /Erro fatal/);
    assert.match(run.out, /assistente › Resposta ok\./);
    assert.deepEqual(
      saved(run).map((m) => m.content),
      ['segunda', 'Resposta ok.'],
    );
  });

  it('mensagem de erro do provedor com escapes é neutralizada', { timeout: TEST_TIMEOUT_MS }, async () => {
    const llm = new ScriptedLLM([
      async () => {
        throw new LLMError(`falhou ${ESC}[31mem vermelho${ESC}[0m ${ESC}]0;x${BEL}`);
      },
    ]);
    const run = await runLines(llm, ['oi']);
    assertTerminalSafe(run.out);
    assert.match(run.out, /falhou em vermelho/);
  });

  it('ContextBudgetError (mensagem enorme, orçamento pequeno): aviso recuperável, modelo não chamado, nada salvo', { timeout: TEST_TIMEOUT_MS }, async () => {
    const llm = new ScriptedLLM([OK]);
    const run = await runLines(llm, ['a'.repeat(1900), 'cabe'], {
      config: { maxContextTokens: 1000, responseReserveTokens: 300, compressThresholdTokens: 600 },
    });
    assert.match(run.out, /A mensagem não cabe no orçamento de contexto \(necessário ~[\d.]+ tokens estimados, disponível [\d.]+\)/);
    assert.match(run.out, /Nada foi enviado ao modelo e nada foi salvo/);
    assert.doesNotMatch(run.out, /Erro fatal/);
    assert.equal(llm.calls, 1, 'só a mensagem que cabe chega ao modelo');
    assert.deepEqual(
      saved(run).map((m) => m.content),
      ['cabe', 'Resposta ok.'],
    );
  });

  it('fallback de compressão (resumidor falha): aviso de fallback e o turno é respondido', { timeout: TEST_TIMEOUT_MS }, async () => {
    const llm = new ScriptedLLM([OK], async () => {
      throw new LLMError('resumidor fora do ar');
    });
    const run = await runLines(llm, [longText(40)], {
      strategy: 'token',
      prepare: async (service, sessionId) => {
        for (let i = 0; i < 6; i++) await service.send(sessionId, longText(40));
        service.setStrategy(sessionId, 'summary');
      },
    });
    assert.match(run.out, /compressão falhou; fallback usado .*resumidor fora do ar/);
    assert.match(run.out, /assistente › Resposta ok\./);
    assert.doesNotMatch(run.out, /Erro fatal/);
    assert.equal(saved(run).length, 14, 'o turno respondido foi salvo (6 turnos prévios + 1)');
  });

  it('PersistenceError: aviso "gerada, mas NÃO foi salva" (com e sem streaming) e nada fica gravado', { timeout: TEST_TIMEOUT_MS }, async () => {
    for (const [label, step, expected] of [
      ['streaming', streams('Resposta transmitida.'), /A resposta acima foi gerada, mas NÃO foi salva/],
      ['sem streaming', silent('Resposta oculta.'), /A resposta foi gerada \(e não exibida\), mas NÃO foi salva/],
    ] as const) {
      const run = await runLines(new ScriptedLLM([step]), ['oi'], {
        prepare: (service) => {
          const original = service.messages.add.bind(service.messages);
          let calls = 0;
          service.messages.add = (...args: Parameters<typeof original>) => {
            if (++calls === 2) throw new Error('database is locked');
            return original(...args);
          };
        },
      });
      assert.match(run.out, expected, label);
      assert.match(run.out, /database is locked/, label);
      assert.match(run.out, /Nem a sua mensagem foi salva/, label);
      assert.doesNotMatch(run.out, /Erro fatal/, label);
      assert.equal(saved(run).length, 0, label);
    }
  });

  it('PersistenceError não impede o turno seguinte quando o banco volta', { timeout: TEST_TIMEOUT_MS }, async () => {
    let failing = true;
    const llm = new ScriptedLLM([OK]);
    const run = await runLines(llm, ['primeira', 'segunda'], {
      prepare: (service) => {
        const original = service.messages.add.bind(service.messages);
        service.messages.add = (...args: Parameters<typeof original>) => {
          if (failing && args[1] === 'assistant') {
            failing = false;
            throw new Error('disk I/O error');
          }
          return original(...args);
        };
      },
    });
    assert.match(run.out, /NÃO foi salva/);
    assert.deepEqual(
      saved(run).map((m) => m.content),
      ['segunda', 'Resposta ok.'],
    );
  });
});

describe('CLI em processo: cancelamento durante a geração', { timeout: 10 * TEST_TIMEOUT_MS }, () => {
  /** Chat that streams `partial` (if any), signals it started, and rejects only when the signal aborts. */
  function hanging(partial: string | null, started: () => void): ChatStep {
    return (_m, onDelta, options) =>
      new Promise<ChatCompletion>((_resolve, reject) => {
        if (partial) onDelta?.(partial);
        const signal = options?.signal;
        if (!signal) {
          reject(new Error('o CLI deveria repassar um AbortSignal'));
          return;
        }
        const onAbort = () => reject(new LLMError('Requisição cancelada.'));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
        started();
      });
  }

  async function cancelDuring(partial: string | null) {
    let started!: () => void;
    const hasStarted = new Promise<void>((r) => (started = r));
    const llm = new ScriptedLLM([hanging(partial, started), OK]);
    const service = createService({}, llm);
    const session = service.startSession({ strategy: 'token' });
    const input = new PassThrough();
    const { stream, text } = collector();
    const interrupt = new EventEmitter();
    const done = runCli({ service, session, input, output: stream, interrupt });

    input.write('mensagem demorada\n');
    await withDeadline(hasStarted, RUN_DEADLINE_MS, 'o LLM não recebeu a requisição', () => `saída até agora:\n${text() || '(vazia)'}`, () => input.destroy());
    assert.equal(interrupt.listenerCount('SIGINT'), 1, 'o CLI deveria escutar SIGINT');
    interrupt.emit('SIGINT');
    // With piped input, Ctrl+C also stops the rest of the session: no need to close the input.
    await runWithin(done, input, interrupt, text);
    return { out: text(), service, sessionId: session.id, llm, interrupt };
  }

  it('Ctrl+C com requisição em andamento: aviso de cancelamento, nada salvo e nenhum "Erro fatal"', { timeout: TEST_TIMEOUT_MS }, async () => {
    const run = await cancelDuring(null);
    assert.match(run.out, /Geração cancelada \(Ctrl\+C\)\. Nada deste turno foi salvo \(nem a sua mensagem\)\./);
    assert.doesNotMatch(run.out, /parcial/);
    assert.doesNotMatch(run.out, /Erro fatal|Requisição cancelada/);
    assert.match(run.out, /Sessão salva\. Para retomar/);
    assert.equal(run.service.history(run.sessionId, 100).length, 0);
    assert.equal(run.llm.calls, 1);
    assert.equal(run.interrupt.listenerCount('SIGINT'), 0, 'o listener de SIGINT deve ser removido ao terminar');
  });

  it('cancelar depois de deltas avisa que o trecho exibido é parcial e não salva nada', { timeout: TEST_TIMEOUT_MS }, async () => {
    const run = await cancelDuring('Início da resposta');
    assert.match(run.out, /assistente › Início da resposta/);
    assert.match(run.out, /Geração cancelada \(Ctrl\+C\)\. O trecho exibido acima é parcial e não deve ser considerado válido\./);
    assert.doesNotMatch(run.out, /Erro fatal/);
    assert.equal(run.service.history(run.sessionId, 100).length, 0);
  });

  it('com stdin em pipe, o cancelamento descarta as linhas seguintes (não as envia ao modelo)', { timeout: TEST_TIMEOUT_MS }, async () => {
    let started!: () => void;
    const hasStarted = new Promise<void>((r) => (started = r));
    const llm = new ScriptedLLM([hanging(null, started), OK]);
    const service = createService({}, llm);
    const session = service.startSession({ strategy: 'token' });
    const input = new PassThrough();
    const { stream, text } = collector();
    const interrupt = new EventEmitter();
    const done = runCli({ service, session, input, output: stream, interrupt });
    input.write('primeira\nsegunda\nterceira\n');
    await withDeadline(hasStarted, RUN_DEADLINE_MS, 'o LLM não recebeu a requisição', () => `saída até agora:\n${text() || '(vazia)'}`, () => input.destroy());
    interrupt.emit('SIGINT');
    await runWithin(done, input, interrupt, text);
    assert.equal(llm.calls, 1);
    assert.equal(service.history(session.id, 100).length, 0);
  });
});

describe('CLI em processo: EOF durante a geração', { timeout: 10 * TEST_TIMEOUT_MS }, () => {
  it('o fim da entrada com uma resposta em andamento não perde o turno: é concluído e salvo, e o SIGINT é liberado', async () => {
    // EOF arrives while the (slow) reply is still pending: readline closes, but the turn in flight must finish.
    const slow: ChatStep = async () => {
      await new Promise((r) => setTimeout(r, 50));
      return { content: 'Resposta lenta.' };
    };
    const llm = new ScriptedLLM([slow]);
    const service = createService({}, llm);
    const session = service.startSession({ strategy: 'token' });
    const input = new PassThrough();
    const { stream, text } = collector();
    const interrupt = new EventEmitter();
    const done = runCli({ service, session, input, output: stream, interrupt });
    input.end('mensagem lenta\n');
    await runWithin(done, input, interrupt, text);

    assert.match(text(), /assistente › Resposta lenta\./);
    assert.doesNotMatch(text(), /Erro fatal|readline was closed/);
    assert.deepEqual(
      service.history(session.id, 100).map((m) => m.content),
      ['mensagem lenta', 'Resposta lenta.'],
    );
    assert.equal(interrupt.listenerCount('SIGINT'), 0, 'o listener de SIGINT deve ser removido ao terminar');
  });
});

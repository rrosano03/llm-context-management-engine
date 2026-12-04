import type { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import { stdin, stdout } from 'node:process';
import { createInterface, type Interface } from 'node:readline/promises';
import type { Readable, Writable } from 'node:stream';
import type { WriteStream } from 'node:tty';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { type ContextBuild, ChatService, ContextBudgetError, SessionNotFoundError, type TurnResult } from './chat/ChatService';
import { inputBudget, loadConfig } from './config';
import { AmbiguousSessionError } from './db/SessionRepository';
import type { UsageTotals } from './db/UsageRepository';
import { LLMError, StreamInterruptedError } from './llm/LLMClient';
import { STRATEGIES, type Session, type Strategy } from './types';
import { color, fmt, oneLine, shortId, table, toTerminalSafe } from './ui/terminal';
import { ValidationError } from './validation/validators';

const HELP = `
${color.bold('Uso')}
  npm start                                  inicia uma nova sessão
  npm start -- --session <id>                retoma uma sessão (aceita o prefixo do id)
  npm start -- --strategy <nome>             full | sliding | token | summary
  npm start -- --profile "texto"             define um perfil fixo para o usuário
  npm start -- --system "prompt"             substitui o prompt de sistema nesta execução
  npm start -- --list                        lista as sessões salvas

${color.bold('Comandos dentro do chat')}
  /ajuda                 mostra esta ajuda
  /id                    mostra o identificador da sessão
  /stats                 tokens (estimados × informados pelo provedor), chamadas e compressões
  /resumo                mostra o resumo acumulado
  /historico [n]         mostra as últimas n mensagens persistidas (n inteiro positivo; padrão 10)
  /contexto              prévia estimada do contexto montado agora (sem a próxima mensagem)
  /comprimir             força a compressão do histórico agora
  /estrategia <nome>     troca a estratégia (${STRATEGIES.join(', ')})
  /perfil                mostra o perfil atual
  /perfil <texto>        define o perfil do usuário
  /perfil --limpar       remove o perfil
  /sessoes               lista as sessões salvas
  /nova                  inicia uma nova sessão (mantém estratégia e perfil)
  /apagar                explica o que seria apagado; /apagar confirmar apaga a sessão atual
                         (mensagens, compressões e registros de uso) e inicia uma nova
  /sair (ou sair)        encerra (a sessão continua salva)

Tokens marcados com ~ ou "estimado" são estimativas locais; os valores "do provedor" só existem com a OpenAI.
`;

type Log = (text?: string) => void;

const line = (text: string, size?: number) => oneLine(toTerminalSafe(text), size);

const REJECTED_STREAMED =
  '⚠ A resposta acima foi REJEITADA pela política de saída: não foi salva e não deve ser considerada válida.';
const REJECTED_HIDDEN = '⚠ A resposta do modelo foi REJEITADA pela política de saída: não foi exibida nem salva.';

const CANCELLED_NOTICE = 'Nada deste turno foi salvo (nem a sua mensagem).';

class Cli {
  private session: Session;
  /** Lines read but not yet processed: they are handled one at a time, in order (also when stdin is a pipe). */
  private readonly queue: string[] = [];
  private waiter: ((line: string | null) => void) | null = null;
  /** The input stream ended (EOF or rl.close()). Lines already queued are still processed. */
  private closed = false;
  /** Ctrl+C or /sair outside a generation: stop now, discarding anything still queued. */
  private stopped = false;
  /** Controller of the generation in progress; Ctrl+C aborts it instead of leaving the program. */
  private generation: AbortController | null = null;

  constructor(
    private readonly service: ChatService,
    session: Session,
    private readonly rl: Interface,
    private readonly output: Writable,
    private readonly inputIsTTY: boolean,
  ) {
    this.session = session;
    // Listeners are attached before any await so that no line (or the EOF) is lost.
    rl.on('line', (text) => {
      if (this.waiter) this.deliver(text);
      else this.queue.push(text);
    });
    rl.on('close', () => {
      this.closed = true;
      this.deliver(null);
    });
    rl.on('SIGINT', this.onInterrupt);
  }

  private readonly write = (text: string): void => {
    this.output.write(text);
  };

  private readonly log = (text = ''): void => {
    this.output.write(`${text}\n`);
  };

  /** Ctrl+C: cancels the generation in progress; anywhere else it ends the session cleanly. */
  readonly onInterrupt = (): void => {
    if (this.generation) {
      if (!this.generation.signal.aborted) this.generation.abort();
      return;
    }
    this.stop();
  };

  private deliver(line: string | null): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.(line);
  }

  private stop(): void {
    this.stopped = true;
    this.queue.length = 0;
    this.deliver(null);
    if (!this.closed) this.rl.close();
  }

  /** Next input line, or null once there is nothing left to process (EOF with an empty queue, or stopped). */
  private nextLine(): Promise<string | null> {
    if (this.stopped) return Promise.resolve(null);
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolvePromise) => {
      this.waiter = resolvePromise;
    });
  }

  async run(resumed: boolean): Promise<void> {
    this.printBanner(resumed);
    if (resumed) this.printResumeContext();

    this.rl.setPrompt(color.cyan('você › '));

    for (;;) {
      if (!this.closed && !this.stopped) this.rl.prompt();
      const input = await this.nextLine();
      if (input === null) break;
      if (!this.inputIsTTY) this.log(toTerminalSafe(input));
      const trimmed = input.trim();

      if (trimmed.toLowerCase() === 'sair') break;

      if (trimmed.startsWith('/')) {
        const keepGoing = await this.handleCommand(trimmed);
        if (!keepGoing) break;
      } else if (trimmed) {
        const cancelled = await this.handleMessage(input);
        // With piped input, Ctrl+C means "stop everything": do not feed the remaining lines to the model.
        if (cancelled && !this.inputIsTTY) this.stop();
      }
    }

    this.printGoodbye();
  }

  /** Reloads the session from the database: a compression may have been stored before a later failure. */
  private reloadSession(): void {
    try {
      this.session = this.service.getSession(this.session.id);
    } catch {
      // Keep the last known state; the error that follows (if any) explains what happened.
    }
  }

  /** Runs one turn. Returns true when the user cancelled the generation with Ctrl+C. */
  private async handleMessage(input: string): Promise<boolean> {
    const controller = new AbortController();
    this.generation = controller;
    this.write(color.dim('  pensando... (Ctrl+C cancela)'));
    let streaming = false;
    let cancelled = false;
    const onDelta = (delta: string) => {
      if (!streaming) {
        this.clearLine();
        this.write(`${color.magenta('assistente ›')} `);
        streaming = true;
      }
      // Removing ESC per delta also defuses escape sequences split across deltas.
      this.write(toTerminalSafe(delta));
    };

    try {
      const result = await this.service.send(this.session.id, input, onDelta, { signal: controller.signal });
      if (streaming) this.write('\n');
      else this.clearLine();

      if (result.outputValid) {
        if (!streaming) this.log(`${color.magenta('assistente ›')} ${toTerminalSafe(result.reply)}`);
      } else {
        this.log(color.yellow(`  ${streaming ? REJECTED_STREAMED : REJECTED_HIDDEN}`));
        this.log(color.yellow(`  Motivo: ${toTerminalSafe(result.outputErrors.join(' '))}`));
        this.log(color.yellow('  Nada deste turno foi salvo (nem a sua mensagem). Reformule a pergunta, se quiser.'));
      }
      this.printTurnMeta(result);
    } catch (error) {
      if (streaming) this.write('\n');
      else this.clearLine();
      if (isPersistenceError(error)) {
        // Checked before the abort flag: if the write failed, the user must know the reply was not stored.
        const where = streaming ? 'A resposta acima foi gerada' : 'A resposta foi gerada (e não exibida)';
        this.log(color.yellow(`  ⚠ ${where}, mas NÃO foi salva (erro ao gravar no banco). Nem a sua mensagem foi salva.`));
        this.log(color.yellow(`  ${toTerminalSafe(error.message)} Envie a mensagem novamente quando o problema for resolvido.`));
      } else if (controller.signal.aborted) {
        cancelled = true;
        const partial = streaming ? ' O trecho exibido acima é parcial e não deve ser considerado válido.' : '';
        this.log(color.yellow(`  ⚠ Geração cancelada (Ctrl+C).${partial} ${CANCELLED_NOTICE}`));
      } else if (error instanceof StreamInterruptedError) {
        const where = streaming ? 'o trecho exibido acima está incompleto' : 'nenhum trecho chegou a ser exibido';
        this.log(color.yellow(`  ⚠ A resposta foi interrompida: ${where} e NÃO foi salvo. Nada deste turno foi salvo.`));
        this.log(color.yellow(`  ${toTerminalSafe(error.message)} Envie a mensagem novamente.`));
      } else {
        this.printError(error);
      }
    } finally {
      this.generation = null;
      this.reloadSession();
    }
    return cancelled;
  }

  private async handleCommand(raw: string): Promise<boolean> {
    const [command, ...rest] = raw.split(/\s+/);
    const arg = rest.join(' ').trim();

    try {
      switch (command.toLowerCase()) {
        case '/ajuda':
        case '/help':
          this.log(HELP);
          return true;
        case '/id':
          this.log(`Sessão: ${color.bold(this.session.id)}`);
          return true;
        case '/stats':
          await this.printStats();
          return true;
        case '/resumo':
          this.log(
            this.session.summary ? toTerminalSafe(this.session.summary) : color.dim('Ainda não há resumo nesta sessão.'),
          );
          return true;
        case '/historico': {
          const limit = parseHistoryLimit(arg);
          if (limit === null) {
            this.log(color.yellow('Uso: /historico [n] — n deve ser um inteiro positivo (padrão 10).'));
            return true;
          }
          this.printHistory(limit);
          return true;
        }
        case '/contexto':
          await this.printContext();
          return true;
        case '/comprimir':
          await this.compressNow();
          return true;
        case '/estrategia': {
          const previous = this.session.strategy;
          this.session = this.service.setStrategy(this.session.id, arg);
          this.log(color.green(`Estratégia alterada para "${this.session.strategy}".`));
          printStrategySwitchNotice(previous, this.session, this.log);
          return true;
        }
        case '/perfil':
          this.handleProfile(arg);
          return true;
        case '/sessoes':
          printSessions(this.service, this.log);
          return true;
        case '/nova':
          this.session = this.service.startSession({ strategy: this.session.strategy, profile: this.session.profile });
          this.printBanner(false);
          return true;
        case '/apagar':
          this.handleDelete(arg);
          return true;
        case '/sair':
        case '/exit':
          return false;
        default:
          this.log(color.yellow(`Comando desconhecido: ${toTerminalSafe(command)}. Digite /ajuda.`));
          return true;
      }
    } catch (error) {
      this.printError(error);
      return true;
    } finally {
      this.reloadSession();
    }
  }

  private handleProfile(arg: string): void {
    if (!arg) {
      this.log(
        this.session.profile
          ? `Perfil atual: ${toTerminalSafe(this.session.profile)}`
          : color.dim('Nenhum perfil definido. Use /perfil <texto> para definir.'),
      );
      return;
    }
    if (arg === '--limpar') {
      this.session = this.service.setProfile(this.session.id, null);
      this.log(color.green('Perfil removido.'));
      return;
    }
    if (arg.toLowerCase() === 'limpar') {
      this.log(color.yellow('Para remover o perfil use /perfil --limpar. Nada foi alterado.'));
      return;
    }
    this.session = this.service.setProfile(this.session.id, arg);
    this.log(color.green('Perfil atualizado.'));
  }

  private handleDelete(arg: string): void {
    const id = this.session.id;
    const count = this.service.messages.count(id);
    if (arg.toLowerCase() !== 'confirmar') {
      this.log(
        color.yellow(
          `Isto apaga a sessão ${shortId(id)} do banco: ${fmt(count)} mensagens, resumo, compressões e registros de uso ` +
            '(o conteúdo é sobrescrito no arquivo do banco; cópias de backup do disco não são afetadas). ' +
            'Uma nova sessão é iniciada em seguida.',
        ),
      );
      this.log(color.yellow('Para confirmar, digite: /apagar confirmar'));
      return;
    }
    const strategy = this.session.strategy;
    this.service.deleteSession(id);
    this.log(color.green(`Sessão ${shortId(id)} apagada (${fmt(count)} mensagens, compressões e registros de uso).`));
    // The profile belonged to the deleted session, so it is not carried over.
    this.session = this.service.startSession({ strategy });
    this.printBanner(false);
  }

  private printBanner(resumed: boolean): void {
    const llm = this.service.llm;
    this.log('');
    this.log(color.bold('Chatbot com persistência e compressão de contexto'));
    this.log(`Sessão:     ${color.bold(this.session.id)} ${color.dim(resumed ? '(retomada)' : '(nova)')}`);
    this.log(`Estratégia: ${color.bold(this.session.strategy)}`);
    this.log(`Modelo:     ${color.bold(llm.name)}`);
    if (llm.offline) {
      this.log(color.yellow('Modo offline: respostas simuladas. Defina OPENAI_API_KEY no .env para usar a OpenAI.'));
    }
    if (this.session.profile) this.log(`Perfil:     ${line(this.session.profile)}`);
    this.log(color.dim('Digite /ajuda para ver os comandos.\n'));
  }

  private printResumeContext(): void {
    const total = this.service.messages.count(this.session.id);
    const last = this.service.history(this.session.id, 4);
    this.log(color.dim(`${fmt(total)} mensagens salvas${this.session.summary ? ', com resumo das antigas' : ''}.`));
    for (const m of last) {
      const who = m.role === 'user' ? color.cyan('você') : color.magenta('assistente');
      this.log(color.dim(`  ${who} › ${line(m.content, 100)}`));
    }
    this.log('');
  }

  /** Warnings about what the context builder had to do to fit the budget (shared by turns and /contexto). */
  private printContextWarnings(context: ContextWarnings, indent = '  '): void {
    const warn = (text: string) => this.log(color.yellow(`${indent}${text}`));
    if (context.compressionError) {
      warn(`⚠ compressão falhou; fallback usado (resumo anterior e histórico ativo mantidos): ${toTerminalSafe(context.compressionError)}`);
    }
    if (context.compression?.summaryClipped) {
      warn('⚠ o resumo gerado excedeu SUMMARY_MAX_TOKENS e foi truncado (parte do conteúdo resumido pode ter se perdido)');
    }
    if (context.memoryClipped) {
      warn('✂ a memória (resumo e/ou perfil) foi cortada para caber no orçamento de entrada');
    }
    if (context.droppedHistoryMessages > 0) {
      warn(
        `✂ ${fmt(context.droppedHistoryMessages)} mensagens antigas ficaram fora do contexto por orçamento; continuam salvas`,
      );
    }
    if (!context.withinBudget) {
      warn(
        `⚠ o contexto estimado (~${fmt(context.estimatedTokens)}) excede o orçamento de entrada (${fmt(context.inputBudget)}) estimado`,
      );
    }
  }

  private printTurnMeta(result: TurnResult): void {
    const { context } = result;
    if (context.compression) {
      const c = context.compression;
      this.log(
        color.yellow(
          `  ⟳ compressão: ${c.messagesCompressed} mensagens resumidas (~${fmt(c.tokensBefore)} → ~${fmt(c.tokensAfter)} tokens estimados)`,
        ),
      );
    }
    this.printContextWarnings(context);

    const parts = [
      context.strategy,
      `contexto ~${fmt(context.estimatedTokens)} tokens estimados (orçamento de entrada ${fmt(context.inputBudget)})`,
      `${context.historyMessages} de ${context.storedMessages + 1} mensagens${context.summaryUsed ? ' + resumo' : ''}`,
      result.usage
        ? `provedor: ${fmt(result.usage.promptTokens)} entrada / ${fmt(result.usage.completionTokens)} saída`
        : 'provedor: n/d',
    ];
    this.log(color.dim(`  ↳ ${parts.join(' · ')}\n`));
  }

  private providerCell(value: number | null, totals: UsageTotals): string {
    if (value === null) return this.service.llm.offline ? 'n/d (offline)' : 'n/d';
    return totals.providerReportedCalls < totals.calls
      ? `${fmt(value)} (parcial: ${totals.providerReportedCalls}/${totals.calls} chamadas)`
      : fmt(value);
  }

  private async printStats(): Promise<void> {
    const s = await this.service.stats(this.session.id);
    const cfg = this.service.config;
    const rows = [
      ['Sessão', s.session.id],
      ['Estratégia', s.session.strategy],
      ['Mensagens salvas', fmt(s.storedMessages)],
      ['Tokens salvos (estimado)', `~${fmt(s.storedTokens)}`],
      ['Mensagens fora do resumo', fmt(s.activeMessages)],
      ['Tokens do resumo (estimado)', `~${fmt(s.summaryTokens)}`],
      ['Compressões realizadas', fmt(s.compressions.length)],
      ['Próximo contexto (estimado)', `~${fmt(s.nextContextTokens)} tokens`],
      ['Compressão pendente', s.compressionPending ? 'sim (a próxima mensagem dispara a compressão)' : 'não'],
      ['Histórico completo (estimado)', `~${fmt(s.fullContextTokens)} tokens`],
      ['Limite de contexto', `${fmt(cfg.maxContextTokens)} tokens`],
      ['Reserva de resposta', `${fmt(cfg.responseReserveTokens)} tokens`],
      ['Orçamento de entrada', `${fmt(inputBudget(cfg))} tokens (estimados)`],
      ['Gatilho de compressão', `${fmt(cfg.compressThresholdTokens)} tokens`],
      ['Alvo após compressão', `${fmt(cfg.compressTargetTokens)} tokens`],
    ];
    if (s.lastUsage) {
      rows.push([
        'Último uso informado pelo provedor',
        `${fmt(s.lastUsage.promptTokens)} entrada / ${fmt(s.lastUsage.completionTokens)} saída`,
      ]);
    }
    this.log(table(['Métrica', 'Valor'], rows));

    const { chat, summary } = s.usage;
    const sum = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));
    const total: UsageTotals = {
      calls: chat.calls + summary.calls,
      estimatedInputTokens: chat.estimatedInputTokens + summary.estimatedInputTokens,
      estimatedOutputTokens: chat.estimatedOutputTokens + summary.estimatedOutputTokens,
      providerInputTokens: sum(chat.providerInputTokens, summary.providerInputTokens),
      providerOutputTokens: sum(chat.providerOutputTokens, summary.providerOutputTokens),
      providerReportedCalls: chat.providerReportedCalls + summary.providerReportedCalls,
      providerCachedTokens: sum(chat.providerCachedTokens, summary.providerCachedTokens),
      providerReasoningTokens: sum(chat.providerReasoningTokens, summary.providerReasoningTokens),
      latencyMs: chat.latencyMs + summary.latencyMs,
    };
    const usageRow = (label: string, t: UsageTotals) => [
      label,
      fmt(t.calls),
      `~${fmt(t.estimatedInputTokens)}`,
      `~${fmt(t.estimatedOutputTokens)}`,
      this.providerCell(t.providerInputTokens, t),
      this.providerCell(t.providerOutputTokens, t),
    ];
    this.log(`\n${color.bold('Uso de tokens por chamada ao modelo (inclui chamadas rejeitadas, interrompidas e com falha)')}`);
    this.log(
      table(
        ['Tipo', 'Chamadas', 'Entrada (estim.)', 'Saída (estim.)', 'Entrada (provedor)', 'Saída (provedor)'],
        [usageRow('chat', chat), usageRow('sumarização', summary), usageRow('total', total)],
      ),
    );
    this.log(color.dim('~ = estimativa local; "provedor" = valor informado pela API (n/d quando não informado).'));

    if (s.storedMessages > 0) {
      const saving = 1 - s.nextContextTokens / Math.max(1, s.fullContextTokens);
      this.log(color.dim(`\nEconomia estimada frente a enviar o histórico completo: ${(saving * 100).toFixed(1)}%`));
    }
    if (s.compressions.length) {
      this.log(`\n${color.bold('Compressões')}`);
      this.log(
        table(
          ['#', 'Mensagens', 'Antes (~)', 'Depois (~)', 'Quando'],
          s.compressions.map((c, i) => [
            String(i + 1),
            String(c.messagesCompressed),
            fmt(c.tokensBefore),
            fmt(c.tokensAfter),
            new Date(c.createdAt).toLocaleString('pt-BR'),
          ]),
        ),
      );
    }
    this.log('');
  }

  private printHistory(limit: number): void {
    const messages = this.service.history(this.session.id, limit);
    if (!messages.length) {
      this.log(color.dim('Nenhuma mensagem salva ainda.'));
      return;
    }
    for (const m of messages) {
      const who = m.role === 'user' ? color.cyan('você') : color.magenta('assistente');
      const summarized = m.id <= this.session.summarizedUntilId ? color.dim(' [resumida]') : '';
      this.log(`${color.dim(`#${m.id}`)} ${who}${summarized} › ${line(m.content, 120)}`);
    }
  }

  private async printContext(): Promise<void> {
    const context = await this.service.buildContext(this.session, null, { dryRun: true });
    const cfg = this.service.config;
    this.log(color.bold(`Prévia do contexto (${context.strategy}, ~${fmt(context.estimatedTokens)} tokens estimados):`));
    this.log(
      color.dim(
        `Orçamento de entrada: ${fmt(context.inputBudget)} tokens (limite ${fmt(cfg.maxContextTokens)} − reserva de resposta ${fmt(cfg.responseReserveTokens)}). ` +
          'Estimativa local, sem a próxima mensagem do usuário.',
      ),
    );
    if (context.compressionPending) {
      this.log(
        color.yellow(
          'A próxima mensagem dispara uma compressão do histórico; esta prévia mostra o contexto ANTES dela, então o contexto realmente enviado será diferente.',
        ),
      );
    }
    this.printContextWarnings(context, '');
    for (const m of context.messages) {
      this.log(`${color.dim(`[${m.role}]`)} ${line(m.content, 140)}`);
    }
    this.log('');
  }

  private async compressNow(): Promise<void> {
    this.write(color.dim('  comprimindo...'));
    let outcome;
    try {
      outcome = await this.service.compressNow(this.session.id);
    } finally {
      this.clearLine();
      this.reloadSession();
    }
    const { compression: event, error } = outcome;
    if (error) {
      this.log(color.yellow(`⚠ Falha na compressão; resumo anterior mantido (nada foi perdido): ${toTerminalSafe(error)}`));
    }
    if (!event) {
      if (!error) {
        this.log(color.dim(`Nada para comprimir: há no máximo ${this.service.config.keepRecentMessages} mensagens fora do resumo.`));
      }
      return;
    }
    this.log(
      color.green(
        `${event.messagesCompressed} mensagens resumidas (~${fmt(event.tokensBefore)} → ~${fmt(event.tokensAfter)} tokens estimados).`,
      ),
    );
    if (event.summaryClipped) {
      this.log(color.yellow('⚠ O resumo gerado excedeu SUMMARY_MAX_TOKENS e foi truncado.'));
    }
    if (this.session.strategy !== 'summary') {
      this.log(color.yellow('Atenção: o resumo só entra no contexto com a estratégia "summary".'));
    }
  }

  private printError(error: unknown): void {
    if (error instanceof ContextBudgetError) {
      this.log(
        color.yellow(
          `  A mensagem não cabe no orçamento de contexto (necessário ~${fmt(error.requiredTokens)} tokens estimados, disponível ${fmt(error.availableTokens)}). ` +
            'Nada foi enviado ao modelo e nada foi salvo: encurte a mensagem e tente de novo.',
        ),
      );
    } else if (error instanceof ValidationError) {
      this.log(color.yellow(`  Entrada inválida: ${toTerminalSafe(error.errors.join(' '))}`));
    } else if (error instanceof LLMError) this.log(color.red(`  ${toTerminalSafe(error.message)}`));
    else if (error instanceof Error) this.log(color.red(`  Erro: ${toTerminalSafe(error.message)}`));
    else this.log(color.red('  Erro desconhecido.'));
  }

  private printGoodbye(): void {
    this.log(`\nSessão salva. Para retomar: ${color.bold(`npm start -- --session ${shortId(this.session.id)}`)}`);
  }

  private clearLine(): void {
    const tty = this.output as Partial<WriteStream>;
    if (tty.isTTY && tty.clearLine && tty.cursorTo) {
      tty.clearLine(0);
      tty.cursorTo(0);
    } else {
      this.write('\n');
    }
  }
}

type ContextWarnings = Pick<
  ContextBuild,
  | 'compressionError'
  | 'compression'
  | 'memoryClipped'
  | 'droppedHistoryMessages'
  | 'withinBudget'
  | 'estimatedTokens'
  | 'inputBudget'
>;

/** `/historico` argument: empty means the default; anything but a positive integer is a usage error (null). */
function parseHistoryLimit(arg: string): number | null {
  if (!arg) return 10;
  if (!/^\d+$/.test(arg)) return null;
  const n = Number(arg);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** C-40: a stored summary is only sent to the model under the "summary" strategy. */
function printStrategySwitchNotice(previous: Strategy, session: Session, log: Log): void {
  if (previous === 'summary' && session.strategy !== 'summary' && session.summary) {
    log(
      color.yellow(
        `Atenção: esta sessão tem um resumo salvo, que continua guardado mas NÃO será enviado ao modelo enquanto a estratégia não for "summary" (atual: "${session.strategy}").`,
      ),
    );
  }
}

function isPersistenceError(error: unknown): error is Error {
  return error instanceof Error && error.name === 'PersistenceError';
}

function printSessions(service: ChatService, log: Log): void {
  const sessions = service.listSessions();
  if (!sessions.length) {
    log(color.dim('Nenhuma sessão salva ainda.'));
    return;
  }
  log(
    table(
      ['ID', 'Estratégia', 'Msgs', 'Resumo', 'Atualizada', 'Título'],
      sessions.map((s) => [
        shortId(s.id),
        s.strategy,
        String(s.messageCount),
        s.summary ? 'sim' : 'não',
        new Date(s.updatedAt).toLocaleString('pt-BR'),
        line(s.title ?? '-', 40),
      ]),
    ),
  );
}

export interface RunCliOptions {
  service: ChatService;
  session: Session;
  /** Show the "resumed session" banner and the last messages. */
  resumed?: boolean;
  input: Readable;
  output: Writable;
  /** Emitter whose 'SIGINT' event means Ctrl+C (main passes `process`; tests pass their own EventEmitter). */
  interrupt?: EventEmitter;
}

/** Runs the chat loop on the given streams. The caller owns (and closes) the service. */
export async function runCli(options: RunCliOptions): Promise<void> {
  const { service, session, input, output, interrupt } = options;
  const rl = createInterface({ input, output });
  const cli = new Cli(service, session, rl, output, !!(input as { isTTY?: boolean }).isTTY);
  // Without a TTY (pipes, kill -INT) readline never emits 'SIGINT', so the process signal is handled too.
  interrupt?.on('SIGINT', cli.onInterrupt);
  try {
    await cli.run(!!options.resumed);
  } finally {
    interrupt?.off('SIGINT', cli.onInterrupt);
    rl.close();
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      session: { type: 'string', short: 's' },
      strategy: { type: 'string' },
      profile: { type: 'string' },
      system: { type: 'string' },
      list: { type: 'boolean', short: 'l' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help) {
    console.log(HELP);
    return;
  }

  const config = loadConfig();
  const service = ChatService.create(config, undefined, values.system);

  try {
    if (values.list) {
      printSessions(service, console.log);
      return;
    }

    let session: Session;
    const resumed = !!values.session;
    if (values.session) {
      session = service.resumeSession(values.session);
      if (values.strategy) {
        const previous = session.strategy;
        session = service.setStrategy(session.id, values.strategy);
        printStrategySwitchNotice(previous, session, console.log);
      }
    } else {
      session = service.startSession({ strategy: values.strategy });
    }
    if (values.profile !== undefined) session = service.setProfile(session.id, values.profile);

    await runCli({ service, session, resumed, input: stdin, output: stdout, interrupt: process });
  } finally {
    service.close();
  }
}

/** True only when this file is the entry point (so tests can import runCli without starting the CLI). */
function isEntryPoint(): boolean {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((error: unknown) => {
    const known = error instanceof SessionNotFoundError || error instanceof AmbiguousSessionError || error instanceof ValidationError;
    console.error(color.red(known ? error.message : `Erro fatal: ${error instanceof Error ? error.message : String(error)}`));
    process.exit(1);
  });
}

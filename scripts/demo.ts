import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { checkDemoPaidArgs } from '../eval/m3/demoGuard';
import { loadProtocol } from '../eval/m3/protocol';
import { fmtInt, mdTable } from '../eval/markdown';
import { formatAssistantReply } from '../eval/turnFormat';
import { ChatService, type TurnResult } from '../src/chat/ChatService';
import { type AppConfig, loadConfig } from '../src/config';
import type { UsageTotals } from '../src/db/UsageRepository';
import type { LLMClient } from '../src/llm/createLLMClient';
import { CLOSING_QUESTIONS, VerboseMockLLM, scriptedTurns } from './scenario';

const DB_PATH = './data/demo.db';
const TURNS = 14;
const MOCK_OUTPUT = 'docs/DEMO.md';
const SESSION_MASK = '<session-id>';

const { values } = parseArgs({
  options: { openai: { type: 'boolean' }, 'confirm-paid': { type: 'boolean' }, ledger: { type: 'string' }, stage: { type: 'string' } },
});

// The paid demo is disabled. Arguments are still validated first (same messages as before), then --openai is
// always refused, before any client, ledger or key access: a fresh ledger would mean a fresh budget and no
// manifest check, and protocol v1 is closed (a new paid run needs protocol v2 with the four cost-guard hardenings).
if (values.openai) {
  const check = checkDemoPaidArgs(values, loadProtocol(process.cwd()));
  if (!check.ok) {
    console.error(
      `A demonstração com a OpenAI faz chamadas pagas (${TURNS + CLOSING_QUESTIONS.length} chamadas de chat e as de sumarização que forem necessárias).\n${check.message}`,
    );
    process.exit(2);
  }
  console.error(
    'A demonstração paga está desativada: o protocolo v1 está encerrado e uma nova execução paga exige o protocolo v2 com os quatro endurecimentos do guarda de custo (docs/security.md).',
  );
  process.exit(2);
} else if (values['confirm-paid'] || values.ledger || values.stage) {
  console.error('--confirm-paid, --ledger e --stage só se aplicam a --openai.');
  process.exit(2);
}

const lines: string[] = [];
let sessionId = '';

const mask = (text: string) => (sessionId ? text.split(sessionId).join(SESSION_MASK).split(sessionId.slice(0, 8)).join(SESSION_MASK) : text);

function log(text = '', md = text): void {
  console.log(mask(text));
  lines.push(mask(md));
}

const oneLine = (text: string, size: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > size ? `${flat.slice(0, size - 3)}...` : flat;
};

function logTurn(user: string, result: TurnResult): void {
  const context = result.context;
  const meta = [
    `contexto ~${fmtInt(context.estimatedTokens)} tokens estimados`,
    `${context.historyMessages} de ${context.storedMessages + 1} mensagens${context.summaryUsed ? ' + resumo' : ''}`,
    ...(result.usage ? [`provedor: ${fmtInt(result.usage.promptTokens)} de entrada`] : []),
  ].join(' · ');

  if (context.compression) {
    const c = context.compression;
    const clipped = c.summaryClipped ? '; resumo recortado em SUMMARY_MAX_TOKENS' : '';
    const text = `⟳ compressão: ${c.messagesCompressed} mensagens resumidas (${fmtInt(c.tokensBefore)} → ${fmtInt(c.tokensAfter)} tokens estimados${clipped})`;
    log(text, `> **${text}**`);
  }
  if (context.compressionError) log(`⚠ ${context.compressionError}`, `> ⚠ ${context.compressionError}`);
  log(`você › ${oneLine(user, 160)}`, `**você ›** ${oneLine(user, 160)}  `);
  const reply = formatAssistantReply(result, 220);
  log(reply.text, reply.md);
  log(`  ↳ ${meta}`, `<sub>${meta}</sub>\n`);
}

/** Fixed numeric configuration (application defaults); the model comes from the protocol stage, never from the environment. */
function demoConfig(): AppConfig {
  return loadConfig({}, { provider: 'mock', dbPath: DB_PATH });
}

const provider = (t: UsageTotals, side: 'in' | 'out') => {
  const value = side === 'in' ? t.providerInputTokens : t.providerOutputTokens;
  return value === null ? 'não informado (offline)' : `${fmtInt(value)} (${t.providerReportedCalls} de ${t.calls} chamadas)`;
};

async function main(): Promise<void> {
  mkdirSync(dirname(DB_PATH), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${DB_PATH}${suffix}`, { force: true });

  const config = demoConfig();
  const llm: LLMClient = new VerboseMockLLM();

  log('# Demonstração: persistência, compressão e retomada de sessão');
  log();
  log(
    `Modelo: ${llm.name} · estratégia: summary · gatilho de compressão: ${fmtInt(config.compressThresholdTokens)} tokens · janela: ${fmtInt(config.maxContextTokens)} tokens (estimados)`,
  );
  log();
  log(
    '> Modo offline: as respostas e os resumos vêm do mock determinístico (expressões regulares para algumas frases fixas). Esta demonstração mostra o fluxo (persistência, compressão, retomada e contabilização); ela **não** é evidência de qualidade de memória. Ver [`AVALIACAO.md`](AVALIACAO.md).',
  );
  log();

  const first = ChatService.create(config, llm);
  const session = first.startSession({ strategy: 'summary' });
  sessionId = session.id;
  log(`Parte 1: nova sessão ${session.id}`, `## Parte 1: nova sessão \`${session.id}\``);
  log();

  for (const turn of scriptedTurns(TURNS)) {
    logTurn(turn, await first.send(session.id, turn));
  }

  const saved = first.getSession(session.id);
  first.close();

  log('## Parte 2: aplicação encerrada e reaberta');
  log();
  log(`Processo encerrado. Uma nova instância abre o mesmo banco e retoma com \`--session ${session.id.slice(0, 8)}\`.`);
  log();
  log('**Resumo persistido no SQLite:**');
  log();
  log(saved.summary ?? '(sem resumo)', ['```', saved.summary ?? '(sem resumo)', '```'].join('\n'));
  log();

  const second = ChatService.create(config, llm);
  const resumed = second.resumeSession(session.id.slice(0, 8));
  for (const q of CLOSING_QUESTIONS) {
    logTurn(q, await second.send(resumed.id, q));
  }

  const stats = await second.stats(resumed.id);
  second.close();
  const saving = (1 - stats.nextContextTokens / Math.max(1, stats.fullContextTokens)) * 100;

  log('## Parte 3: métricas da sessão');
  log();
  for (const [k, v] of [
    ['Mensagens salvas', fmtInt(stats.storedMessages)],
    ['Compressões realizadas', fmtInt(stats.compressions.length)],
    ['Resumos recortados', fmtInt(stats.compressions.filter((c) => c.summaryClipped).length)],
    ['Próximo contexto (estimado)', `${fmtInt(stats.nextContextTokens)} tokens`],
    ['Histórico completo (estimado)', `${fmtInt(stats.fullContextTokens)} tokens`],
    ['Redução do próximo contexto', `${saving.toFixed(1).replace('.', ',')}%`],
  ]) {
    log(`- **${k}:** ${v}`);
  }
  log();

  log('## Parte 4: contabilização das chamadas');
  log();
  const { chat, summary } = stats.usage;
  log(
    mdTable(
      ['Tipo', 'Chamadas', 'Entrada (estimada)', 'Saída (estimada)', 'Entrada (provedor)', 'Saída (provedor)'],
      [
        ['chat', fmtInt(chat.calls), fmtInt(chat.estimatedInputTokens), fmtInt(chat.estimatedOutputTokens), provider(chat, 'in'), provider(chat, 'out')],
        [
          'sumarização',
          fmtInt(summary.calls),
          fmtInt(summary.estimatedInputTokens),
          fmtInt(summary.estimatedOutputTokens),
          provider(summary, 'in'),
          provider(summary, 'out'),
        ],
      ],
    ),
  );
  log();
  log(
    '- Estimado: 3 caracteres por token + 4 por mensagem (local). Provedor: contagem informada pela API, só disponível com um modelo real.',
  );
  log('- A sumarização é uma chamada de LLM à parte e entra na conta; reduzir tokens não reduz o custo na mesma proporção (entrada e saída têm preços diferentes).');

  writeFileSync(MOCK_OUTPUT, `${lines.join('\n')}\n`);
  console.log(`\nTranscrição salva em ${MOCK_OUTPUT}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

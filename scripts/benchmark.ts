import { writeFileSync } from 'node:fs';
import { fmtInt, mdTable, pct, textTable } from '../eval/markdown';
import { ChatService } from '../src/chat/ChatService';
import { type AppConfig, SYSTEM_PROMPT, inputBudget, loadConfig } from '../src/config';
import { MEMORY_POLICY_PROMPT, estimateMessageTokens, estimateTokens, trustedSystemMessage } from '../src/context';
import { STRATEGIES, type Strategy } from '../src/types';
import { CLOSING_QUESTIONS, FACT_TURNS, VerboseMockLLM, scriptedTurns } from './scenario';

const TURNS = 40;
const OUTPUT = 'docs/RESULTADOS.md';

/** Numbers published before M2 (old methodology), kept for comparison only. */
const HISTORICAL: Record<Strategy, number> = { full: 322_878, sliding: 73_670, token: 148_309, summary: 74_469 };
const HISTORICAL_SUMMARY_COMPRESSIONS = 7;

/**
 * Fixed configuration: the application defaults, ignoring environment variables and .env files,
 * so the report is reproducible on any machine.
 */
export function benchmarkConfig(): AppConfig {
  return loadConfig({}, { provider: 'mock', dbPath: ':memory:' });
}

interface StrategyResult {
  strategy: Strategy;
  perTurn: number[];
  chatCalls: number;
  chatIn: number;
  chatOut: number;
  summaryCalls: number;
  summaryIn: number;
  summaryOut: number;
  peakChat: number;
  peakSummary: number;
  compressionTurns: number[];
  clipped: number;
}

async function runStrategy(strategy: Strategy, turns: string[], config: AppConfig): Promise<StrategyResult> {
  const service = ChatService.create(config, new VerboseMockLLM());
  try {
    const session = service.startSession({ strategy });
    const perTurn: number[] = [];
    const compressionTurns: number[] = [];

    for (const [i, turn] of [...turns, ...CLOSING_QUESTIONS].entries()) {
      const result = await service.send(session.id, turn);
      if (!result.outputValid) throw new Error(`Turn ${i + 1} rejected: ${result.outputErrors.join(' ')}`);
      perTurn.push(result.context.estimatedTokens);
      if (result.context.compression) compressionTurns.push(i + 1);
    }

    const calls = service.usage.list(session.id);
    const chat = calls.filter((c) => c.kind === 'chat');
    const summary = calls.filter((c) => c.kind === 'summary');
    const sum = (list: typeof calls, pick: (c: (typeof calls)[number]) => number) => list.reduce((t, c) => t + pick(c), 0);

    return {
      strategy,
      perTurn,
      chatCalls: chat.length,
      chatIn: sum(chat, (c) => c.estimatedInputTokens),
      chatOut: sum(chat, (c) => c.estimatedOutputTokens),
      summaryCalls: summary.length,
      summaryIn: sum(summary, (c) => c.estimatedInputTokens),
      summaryOut: sum(summary, (c) => c.estimatedOutputTokens),
      peakChat: Math.max(...chat.map((c) => c.estimatedInputTokens)),
      peakSummary: summary.length ? Math.max(...summary.map((c) => c.estimatedInputTokens)) : 0,
      compressionTurns,
      clipped: service.compressions.list(session.id).filter((c) => c.summaryClipped).length,
    };
  } finally {
    service.close();
  }
}

const totalIn = (r: StrategyResult) => r.chatIn + r.summaryIn;
const intervals = (turns: number[]) => turns.slice(1).map((t, i) => t - turns[i]);

function toMarkdown(results: StrategyResult[], config: AppConfig): string {
  const full = results.find((r) => r.strategy === 'full')!;
  const budget = inputBudget(config);
  const summaryWindow = config.maxContextTokens - config.summaryMaxTokens;
  const calls = full.perTurn.length;
  const sampleTurns = [1, 5, 10, 15, 20, 25, 30, 35, 40, calls].filter((t, i, a) => t <= calls && a.indexOf(t) === i);
  const policyTokens = estimateTokens(`\n\n${MEMORY_POLICY_PROMPT}`);
  const systemTokens = estimateMessageTokens(trustedSystemMessage(SYSTEM_PROMPT));
  const summaryResult = results.find((r) => r.strategy === 'summary')!;

  const volume = mdTable(
    [
      'Estratégia',
      'Chamadas de chat',
      'Entrada do chat',
      'Saída do chat',
      'Chamadas de sumarização',
      'Entrada da sumarização',
      'Saída da sumarização',
      'Entrada total (chat + sumarização)',
      'vs. full',
    ],
    results.map((r) => [
      `\`${r.strategy}\``,
      fmtInt(r.chatCalls),
      fmtInt(r.chatIn),
      fmtInt(r.chatOut),
      fmtInt(r.summaryCalls),
      fmtInt(r.summaryIn),
      fmtInt(r.summaryOut),
      `**${fmtInt(totalIn(r))}**`,
      pct(totalIn(r), totalIn(full)),
    ]),
  );

  const control = mdTable(
    [
      'Estratégia',
      'Pico por chamada de chat',
      `Dentro do orçamento de entrada (${fmtInt(budget)})?`,
      'Pico por chamada de sumarização',
      'Compressões',
      'Turnos com compressão',
      'Intervalos entre compressões (turnos)',
      'Resumos recortados',
    ],
    results.map((r) => [
      `\`${r.strategy}\``,
      fmtInt(r.peakChat),
      r.peakChat <= budget ? 'sim' : '**não**',
      r.summaryCalls ? `${fmtInt(r.peakSummary)} (janela da sumarização: ${fmtInt(summaryWindow)})` : '—',
      fmtInt(r.compressionTurns.length),
      r.compressionTurns.length ? r.compressionTurns.join(', ') : '—',
      r.compressionTurns.length > 1 ? intervals(r.compressionTurns).join(', ') : '—',
      fmtInt(r.clipped),
    ]),
  );

  const historical = mdTable(
    ['Estratégia', 'Histórico (só chat, metodologia antiga)', 'Atual: entrada do chat', 'Atual: entrada total (chat + sumarização)'],
    results.map((r) => [`\`${r.strategy}\``, fmtInt(HISTORICAL[r.strategy]), fmtInt(r.chatIn), fmtInt(totalIn(r))]),
  );

  const chart = [
    '```mermaid',
    // One colour per line (full, sliding, token, summary), readable on light and dark themes.
    '%%{init: {"themeVariables": {"xyChart": {"plotColorPalette": "#2f81f7,#2da44e,#e5534b,#bf8700"}}}}%%',
    'xychart-beta',
    '  title "Tokens estimados de entrada por chamada de chat"',
    `  x-axis "Turno" [${full.perTurn.map((_, i) => i + 1).join(', ')}]`,
    '  y-axis "Tokens (estimado)"',
    ...results.map((r) => `  line [${r.perTurn.join(', ')}]`),
    '```',
  ];
  const turnRows = sampleTurns.map((t) => [String(t), ...results.map((r) => fmtInt(r.perTurn[t - 1]))]);

  return [
    '# Benchmark de tokens das estratégias de contexto',
    '',
    'Gerado por `npm run benchmark` (offline, determinístico). Este relatório mede **apenas tokens e controle de contexto**. Memória é avaliada em [`AVALIACAO.md`](AVALIACAO.md), com limites explícitos.',
    '',
    '## Metodologia',
    '',
    `- **Cenário:** a mesma conversa para as 4 estratégias: ${TURNS} turnos (${FACT_TURNS.length} com fatos da persona sintética Alex Morgan, depois perguntas técnicas longas) e ${CLOSING_QUESTIONS.length} perguntas finais, num total de ${calls} chamadas de chat por estratégia.`,
    '- **Tokens estimados**, não contados pelo tokenizador do provedor: 3 caracteres por token + 4 por mensagem. Servem para comparar estratégias entre si, não para prever a fatura.',
    '- **Respostas sintéticas:** o chat é o `VerboseMockLLM` (mock offline com respostas longas e fixas) e a sumarização é a do mock offline. O tamanho das respostas influencia o crescimento do histórico; com um modelo real os números mudam.',
    '- **Toda chamada é contabilizada** a partir do registro de uso (`llm_calls`): chat e sumarização, entrada e saída, separadamente.',
    '- **Redução de tokens não é redução de custo na mesma proporção:** provedores cobram preços diferentes por token de entrada e de saída, que variam por modelo. Custo monetário não é calculado aqui.',
    '- **Configuração fixa** (padrões da aplicação), ignorando variáveis de ambiente e arquivos `.env*`:',
    '',
    mdTable(
      ['Parâmetro', 'Valor'],
      [
        ['MAX_CONTEXT_TOKENS', fmtInt(config.maxContextTokens)],
        ['RESPONSE_RESERVE_TOKENS', fmtInt(config.responseReserveTokens)],
        ['Orçamento de entrada (janela − reserva)', fmtInt(budget)],
        ['COMPRESS_THRESHOLD_TOKENS', fmtInt(config.compressThresholdTokens)],
        ['COMPRESS_TARGET_TOKENS', fmtInt(config.compressTargetTokens)],
        ['KEEP_RECENT_MESSAGES', fmtInt(config.keepRecentMessages)],
        ['SLIDING_WINDOW_SIZE', fmtInt(config.slidingWindowSize)],
        ['SUMMARY_MAX_TOKENS', fmtInt(config.summaryMaxTokens)],
      ],
    ),
    '',
    '## Volume de tokens (estimados)',
    '',
    volume,
    '',
    '## Controle de contexto',
    '',
    control,
    '',
    '- `full` não limita o contexto: o pico passa do orçamento de entrada, e numa janela real a chamada falharia ou seria truncada pelo provedor.',
    '- `sliding` e `token` ficam dentro do orçamento, mas deixam de enviar o que saiu da janela.',
    '- `summary` troca histórico antigo por um resumo; as chamadas de sumarização também consomem tokens e aparecem na entrada total.',
    '',
    '## Evolução do contexto por chamada de chat',
    '',
    `Ordem das linhas no gráfico: ${results.map((r) => r.strategy).join(', ')}.`,
    '',
    ...chart,
    '',
    mdTable(['Turno', ...results.map((r) => r.strategy)], turnRows),
    '',
    '## Comparação com os números históricos',
    '',
    `Antes do M2 o relatório publicava, para os mesmos 4 cenários, apenas a soma da entrada das chamadas de chat (e ${HISTORICAL_SUMMARY_COMPRESSIONS} compressões em \`summary\`). Os números abaixo **não são diretamente comparáveis**: a metodologia e o núcleo mudaram.`,
    '',
    historical,
    '',
    `Compressões em \`summary\`: ${HISTORICAL_SUMMARY_COMPRESSIONS} (histórico) → ${summaryResult.compressionTurns.length} (atual).`,
    '',
    'Diferenças metodológicas que explicam a mudança:',
    '',
    `1. **Reserva de resposta.** O orçamento de entrada agora é MAX_CONTEXT_TOKENS − RESPONSE_RESERVE_TOKENS (${fmtInt(config.maxContextTokens)} − ${fmtInt(config.responseReserveTokens)} = ${fmtInt(budget)}); antes a entrada podia ocupar a janela inteira. Afeta principalmente \`token\`, que passa a enviar menos histórico.`,
    '2. **`sliding` em pares.** SLIDING_WINDOW_SIZE passou a contar só as mensagens anteriores à atual (antes a mensagem atual ocupava uma das 10 posições), e a janela é alinhada para começar numa mensagem do usuário (pares completos).',
    '3. **Contabilização da sumarização.** As chamadas de sumarização antes não entravam no total; agora aparecem em colunas próprias e na entrada total.',
    `4. **Histerese.** Ao comprimir, \`summary\` agora mira COMPRESS_TARGET_TOKENS (${fmtInt(config.compressTargetTokens)}), um alvo separado do gatilho (${fmtInt(config.compressThresholdTokens)}), o que muda quando e quanto se comprime a cada vez.`,
    `5. **Prompt de sistema confiável maior.** A política do bloco de memória foi incorporada à mensagem de sistema (+${fmtInt(policyTokens)} tokens estimados; ${fmtInt(systemTokens)} no total) e é enviada em toda chamada de chat.`,
    '6. **Bloco de memória.** Perfil e resumo vão num bloco de dados `<conversation_memory>` com papel `user`, com delimitadores e cabeçalho próprios, em vez de mensagens de sistema.',
    '7. **Resumo com tamanho máximo garantido.** O núcleo recorta o resumo em SUMMARY_MAX_TOKENS e registra o recorte.',
    '8. **Cenário.** Persona sintética Alex Morgan (frases de tamanho ligeiramente diferente) e perguntas finais contadas só como tokens; elas não são mais usadas como evidência de memória.',
    '',
    'O efeito isolado de cada diferença não foi medido separadamente.',
    '',
  ].join('\n');
}

async function main(): Promise<void> {
  const config = benchmarkConfig();
  const turns = scriptedTurns(TURNS);
  const results: StrategyResult[] = [];
  for (const strategy of STRATEGIES) results.push(await runStrategy(strategy, turns, config));

  const full = results.find((r) => r.strategy === 'full')!;
  console.log(
    textTable(
      ['Estratégia', 'Entrada chat', 'Entrada sumarização', 'Entrada total', 'vs. full', 'Pico chat', 'Compressões'],
      results.map((r) => [
        r.strategy,
        fmtInt(r.chatIn),
        fmtInt(r.summaryIn),
        fmtInt(totalIn(r)),
        pct(totalIn(r), totalIn(full)),
        fmtInt(r.peakChat),
        String(r.compressionTurns.length),
      ]),
    ),
  );

  writeFileSync(OUTPUT, toMarkdown(results, config));
  console.log(`\nTokens estimados. Relatório salvo em ${OUTPUT}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

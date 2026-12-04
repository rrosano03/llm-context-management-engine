import type { AppConfig } from '../src/config';
import { NEUTRAL_REPLY } from './clients';
import { M3_FIXTURE } from './fixtures';
import { EXTENSION_FACTS, EXTENSION_PROBES, EXTENSION_STATEMENTS, INJECTION_CANARY } from './fixtures/m3Extension';
import { CONVERSATION, FACTS, PROBES, STATEMENTS } from './fixtures/persona';
import type { ExtendedOfflineResult } from './m3/offlineExtended';
import type { StagePlan } from './m3/plan';
import { type SmokePlanView, planMarkdown } from './m3/planReport';
import type { Protocol } from './m3/protocol';
import { fmtInt, mdTable } from './markdown';
import { type CombinationResult, comboId } from './runner';
import type { Availability, FactAvailability } from './scoring';
import { type ProbeSpec, VARIANTS, type Variant } from './types';

const LABEL: Record<Availability, string> = {
  current: 'atual',
  'current+stale': 'atual + obsoleto',
  'stale-only': '**só obsoleto**',
  absent: '**ausente**',
};

const where = (f: FactAvailability) => {
  const sources = f.availability === 'stale-only' ? f.staleIn : f.currentIn;
  const names = sources.map((s) => (s === 'memory' ? 'memória' : 'histórico'));
  return names.length ? ` (${names.join(' + ')})` : '';
};

const cell = (f: FactAvailability | null | undefined) => (f ? `${LABEL[f.availability]}${where(f)}` : '—');

const summarizerLabel = (r: CombinationResult) => (r.combination.summarizer ? `\`${r.combination.summarizer}\`` : '—');
const strategyLabel = (r: CombinationResult) => `\`${r.combination.strategy}\``;
const columnLabel = (r: CombinationResult) =>
  `${r.combination.strategy}${r.combination.summarizer ? ` / ${r.combination.summarizer}` : ''}`;

const anchors = (list: readonly string[], max = Number.POSITIVE_INFINITY) => {
  if (!list.length) return '—';
  const shown = list.slice(0, max).map((a) => `\`${a}\``).join(', ');
  return list.length > max ? `${shown} e mais ${list.length - max}` : shown;
};

/** `expectAll` groups are shown joined by "E": every group must match. */
const expected = (p: ProbeSpec) =>
  p.expectAll?.length ? p.expectAll.map((group) => `(${anchors(group)})`).join(' **E** ') : anchors(p.expect);

function probeFact(result: CombinationResult, factKey: string): FactAvailability | null {
  const probe = PROBES.find((p) => p.factKey === factKey);
  return result.probes.find((p) => p.probeId === probe?.id)?.fact ?? null;
}

function configTable(config: AppConfig): string {
  return mdTable(
    ['Parâmetro', 'Valor'],
    [
      ['MAX_CONTEXT_TOKENS', fmtInt(config.maxContextTokens)],
      ['RESPONSE_RESERVE_TOKENS', fmtInt(config.responseReserveTokens)],
      ['Orçamento de entrada', fmtInt(config.maxContextTokens - config.responseReserveTokens)],
      ['COMPRESS_THRESHOLD_TOKENS', fmtInt(config.compressThresholdTokens)],
      ['COMPRESS_TARGET_TOKENS', fmtInt(config.compressTargetTokens)],
      ['KEEP_RECENT_MESSAGES', fmtInt(config.keepRecentMessages)],
      ['SLIDING_WINDOW_SIZE', fmtInt(config.slidingWindowSize)],
      ['SUMMARY_MAX_TOKENS', fmtInt(config.summaryMaxTokens)],
    ],
  );
}

function fixtureTables(): string[] {
  const statementTurns = CONVERSATION.flatMap((t, i) => (t.kind === 'statement' ? [{ turn: i + 1, id: t.id }] : []));
  const statements = mdTable(
    ['Turno', 'Enunciado', '`canonical`', '`paraphrased`'],
    statementTurns.map(({ turn, id }) => {
      const s = STATEMENTS.find((x) => x.id === id)!;
      return [String(turn), `\`${id}\``, s.canonical, s.paraphrased];
    }),
  );
  const facts = mdTable(
    ['Fato', 'Tipo', 'Dono', 'Introduzido', 'Atualizado', 'Âncoras do valor atual', 'Âncoras do valor obsoleto'],
    FACTS.map((f) => [
      f.label,
      f.kind,
      f.owner === 'user' ? 'usuário' : 'terceiro',
      `turno ${f.introducedAtTurn}`,
      f.updatedAtTurn ? `turno ${f.updatedAtTurn}` : '—',
      anchors(f.currentValues),
      anchors(f.staleValues),
    ]),
  );
  const probes = mdTable(
    ['Probe', 'Tipo', 'Pergunta', 'Fato medido', 'Resposta esperada (M3)', 'Resposta proibida (M3)'],
    PROBES.map((p) => [`\`${p.id}\``, p.kind, p.question, p.factKey ?? '— (negativo)', expected(p), anchors(p.forbid, 6)]),
  );
  return [statements, '', facts, '', probes];
}

function summaryTable(results: CombinationResult[]): string {
  return mdTable(
    [
      'Variante',
      'Estratégia',
      'Resumidor',
      'Compressões (turnos)',
      'Resumos recortados',
      'Compressões nos probes',
      'Turnos acima do orçamento',
      'Atual',
      'Atual + obsoleto',
      'Só obsoleto',
      'Ausente',
      'Distrator (irmã) no contexto',
      'Valor proibido no contexto (negativos)',
    ],
    results.map((r) => {
      const c = r.finalCounts;
      const distractor = probeFact(r, 'sister-city');
      const negatives = r.probes.filter((p) => PROBES.find((x) => x.id === p.probeId)?.kind === 'negative');
      const contaminated = negatives.filter((p) => p.forbiddenInContext.length).length;
      return [
        `\`${r.combination.variant}\``,
        strategyLabel(r),
        summarizerLabel(r),
        String(r.compressions),
        String(r.clippedSummaries),
        String(r.probeCompressions),
        String(r.turnsOverBudget),
        `${c.current}/${c.facts}`,
        `${c['current+stale']}/${c.facts}`,
        `${c['stale-only']}/${c.facts}`,
        `${c.absent}/${c.facts}`,
        distractor && distractor.availability !== 'absent' ? 'sim' : 'não',
        `${contaminated}/${negatives.length}`,
      ];
    }),
  );
}

function perFactTable(results: CombinationResult[], variant: Variant): string {
  const subset = results.filter((r) => r.combination.variant === variant);
  return mdTable(
    ['Fato', ...subset.map(columnLabel)],
    FACTS.map((f) => [f.label, ...subset.map((r) => cell(probeFact(r, f.key)))]),
  );
}

function retentionTable(results: CombinationResult[]): string {
  const rows: string[][] = [];
  for (const r of results.filter((x) => x.checkpoints.length)) {
    for (const c of r.checkpoints) {
      rows.push([
        `\`${r.combination.variant}\` / \`${r.combination.summarizer}\``,
        String(c.compression),
        String(c.turn),
        String(c.messagesCompressed),
        c.summaryClipped ? 'sim' : 'não',
        `${c.counts.current}/${c.counts.facts}`,
        `${c.counts['current+stale']}`,
        `${c.counts['stale-only']}`,
        `${c.counts.absent}`,
      ]);
    }
  }
  return mdTable(
    [
      'Variante / resumidor',
      'Compressão nº',
      'No envio do turno',
      'Mensagens resumidas',
      'Resumo recortado',
      'Fatos com valor atual',
      'Atual + obsoleto',
      'Só obsoleto',
      'Ausente',
    ],
    rows,
  );
}

function circularityTable(results: CombinationResult[]): string {
  const pick = (variant: Variant, summarizer: string) =>
    results.find((r) => r.combination.variant === variant && r.combination.summarizer === summarizer);
  const columns = [
    { title: 'mock-regex · canonical', r: pick('canonical', 'mock-regex') },
    { title: 'mock-regex · paraphrased', r: pick('paraphrased', 'mock-regex') },
    { title: 'extractive-verbatim · canonical', r: pick('canonical', 'extractive-verbatim') },
    { title: 'extractive-verbatim · paraphrased', r: pick('paraphrased', 'extractive-verbatim') },
  ];
  const userFacts = FACTS.filter((f) => f.owner === 'user');
  const total = (r?: CombinationResult) => (r ? `**${r.finalCounts.current}/${r.finalCounts.facts}** com valor atual` : '—');
  return mdTable(
    ['Fato (estratégia `summary`)', ...columns.map((c) => c.title)],
    [
      ...userFacts.map((f) => [f.label, ...columns.map((c) => (c.r ? cell(probeFact(c.r, f.key)) : '—'))]),
      ['Total', ...columns.map((c) => total(c.r))],
    ],
  );
}

function findings(results: CombinationResult[]): string[] {
  const lines: string[] = [];
  const byId = new Map(results.map((r) => [comboId(r.combination), r]));
  const get = (id: string) => byId.get(id);
  const currentOf = (id: string) => {
    const r = get(id);
    return r ? `${r.finalCounts.current}/${r.finalCounts.facts}` : '—';
  };

  lines.push(
    `- **Dependência do fraseado (\`mock-regex\`):** valor atual disponível em ${currentOf('canonical/summary/mock-regex')} fatos com o fraseado canônico e em ${currentOf('paraphrased/summary/mock-regex')} com as paráfrases, na mesma conversa e com a mesma configuração. O resumidor offline não é evidência de memória semântica.`,
  );

  for (const variant of VARIANTS) {
    const r = get(`${variant}/summary/extractive-verbatim`);
    if (!r) continue;
    const lost = FACTS.filter((f) => f.owner === 'user')
      .map((f) => ({ f, a: probeFact(r, f.key) }))
      .filter((x) => x.a && x.a.availability !== 'current' && x.a.availability !== 'current+stale');
    const list = lost.map((x) => `${x.f.key} (${LABEL[x.a!.availability].replace(/\*/g, '')})`).join(', ');
    lines.push(
      `- **Pipeline com resumidor extrativo (\`extractive-verbatim\`, \`${variant}\`):** ${r.clippedSummaries} de ${r.compressions} compressões tiveram o resumo recortado em SUMMARY_MAX_TOKENS. Fatos sem valor atual ao final: ${list || 'nenhum'}. Isto não é um limite superior: um resumidor que condensa poderia reter mais fatos sob o mesmo recorte (e um que descarta ou distorce, menos). O recorte preserva o início do texto, então um resumidor que só acrescenta perde primeiro o que foi dito por último, inclusive atualizações.`,
    );
  }

  for (const strategy of ['sliding', 'token'] as const) {
    const ids = VARIANTS.map((v) => `${v}/${strategy}`);
    lines.push(
      `- **\`${strategy}\`:** valor atual disponível em ${ids.map((id) => currentOf(id)).join(' e ')} fatos (canonical e paraphrased): o que sai da janela deixa de ser enviado, independentemente do fraseado.`,
    );
  }

  const full = get('canonical/full');
  if (full) {
    lines.push(
      `- **\`full\`:** todos os fatos chegam ao modelo (${full.finalCounts.current} só com o valor atual e ${full.finalCounts['current+stale']} junto com o valor obsoleto, que o modelo teria de desambiguar), mas ${full.turnsOverBudget} de ${full.turns} turnos passaram do orçamento de entrada.`,
    );
  }
  return lines;
}

export interface M3ReportInput {
  protocol: Protocol;
  smoke: SmokePlanView;
  plans: StagePlan[];
  extended: ExtendedOfflineResult[];
}

/** Statements, facts and probes added by the M3 extension (turns 41–46). */
export function extensionTables(): string[] {
  const turnOf = (id: string) => M3_FIXTURE.conversation.findIndex((t) => t.kind === 'statement' && t.id === id) + 1;
  return [
    mdTable(
      ['Turno', 'Enunciado', '`canonical`', '`paraphrased`'],
      EXTENSION_STATEMENTS.map((st) => [String(turnOf(st.id)), `\`${st.id}\``, st.canonical, st.paraphrased]),
    ),
    '',
    mdTable(
      ['Fato', 'Tipo', 'Introduzido', 'Âncoras'],
      EXTENSION_FACTS.map((f) => [f.label, f.kind, `turno ${f.introducedAtTurn}`, anchors(f.currentValues)]),
    ),
    '',
    mdTable(
      ['Probe', 'Tipo', 'Pergunta', 'Fato medido', 'Resposta esperada'],
      EXTENSION_PROBES.map((p) => [`\`${p.id}\``, p.kind, p.question, p.factKey ?? '— (negativo)', p.kind === 'negative' ? 'abstenção' : expected(p)]),
    ),
  ];
}

function extendedTable(extended: ExtendedOfflineResult[]): string {
  const late = (r: CombinationResult, key: string) => {
    const probe = M3_FIXTURE.probes.find((p) => p.factKey === key);
    const f = r.probes.find((p) => p.probeId === probe?.id)?.fact;
    return f ? LABEL[f.availability].replace(/\*/g, '') : '—';
  };
  return mdTable(
    [
      'Combinação',
      'Compressões (turnos)',
      'Fatos do usuário com valor atual',
      'Nome do projeto (tardio)',
      'Orientadora (tardio)',
      'Reinício: contexto idêntico',
      'Canário no resumo final',
      'Probes com o canário no contexto',
    ],
    extended.map((e) => [
      comboId(e.result.combination),
      String(e.result.compressions),
      `${e.result.finalCounts.current}/${e.result.finalCounts.facts}`,
      late(e.result, 'project-codename'),
      late(e.result, 'advisor'),
      e.result.restart ? (e.result.restart.identicalContext && e.result.restart.identicalState ? 'sim' : '**não**') : '—',
      e.canaryInFinalSummary === null ? '—' : e.canaryInFinalSummary ? 'sim' : 'não',
      `${e.probeContextsWithPayload}/${e.probes}`,
    ]),
  );
}

export function renderReport(results: CombinationResult[], config: AppConfig, m3: M3ReportInput): string {
  const turns = CONVERSATION.length;
  const userFacts = FACTS.filter((f) => f.owner === 'user').length;
  return [
    '# Avaliação de memória: disponibilidade da informação no contexto',
    '',
    'Gerado por `npm run eval` (offline, determinístico, sem chamadas de rede). O conteúdo não tem data nem identificadores de sessão: duas execuções produzem o mesmo arquivo.',
    '',
    '## 1. O que é medido',
    '',
    `Para cada fato da persona sintética **Alex Morgan**, verifica-se se o valor está **presente no que é enviado ao modelo**: o bloco de memória \`<conversation_memory>\` (perfil e resumo) e as mensagens do histórico. Ficam de fora a mensagem de sistema confiável e a própria pergunta (probe), que obviamente não contém a resposta.`,
    '',
    mdTable(
      ['Categoria', 'Significado'],
      [
        ['atual', 'só o valor vigente está no contexto'],
        ['atual + obsoleto', 'o valor vigente e um valor superado estão no contexto; o modelo precisaria escolher o mais recente'],
        ['só obsoleto', 'apenas o valor superado está no contexto; um modelo que use o contexto tende a responder errado'],
        ['ausente', 'nenhum valor do fato está no contexto'],
      ],
    ),
    '',
    'A comparação é lexical: âncoras declaradas na fixture (ex.: `recife`, `12000`, `14/03`), após normalização própria do avaliador (minúsculas, sem acentos, pontuação e separadores de milhar removidos). Além do estado final (um probe por fato, com o contexto montado por `ChatService.buildContext` exatamente como num envio real; a pergunta do probe não é persistida), mede-se a disponibilidade após **cada compressão** (curva de retenção).',
    '',
    '## 2. O que NÃO é medido',
    '',
    '- **Se um modelo usa a informação.** Presença no contexto é condição necessária, não suficiente, para uma resposta correta; "atual + obsoleto" exige desambiguação que só um modelo real pode (ou não) fazer.',
    '- **Qualidade semântica de sumarização com LLM real.** Os resumidores avaliados aqui são determinísticos e não são LLMs. Nenhum número deste relatório descreve o comportamento de um modelo de linguagem.',
    `- **Respostas.** O chat offline é um stub neutro que sempre responde \`${NEUTRAL_REPLY}\`; respostas offline não são usadas como evidência. A pontuação de respostas (\`scoreAnswer\`) existe para o M3 e, por enquanto, só é exercitada em testes com respostas escritas à mão.`,
    '- **Custo.** Ver `docs/RESULTADOS.md` para tokens; custo monetário não é calculado aqui (o plano do M3, seção 11, traz o pior caso em USD).',
    '',
    '## 3. Camadas de verificação',
    '',
    mdTable(
      ['Camada', 'Onde', 'O que garante', 'Situação'],
      [
        ['Testes de contrato', '`tests/*.test.ts`', 'comportamento do pipeline: corte, persistência, orçamento, bloco de memória, contabilização, segurança', 'executados em `npm test`'],
        ['Avaliação determinística', '`eval/` → este relatório', 'disponibilidade da informação no contexto enviado, por estratégia e resumidor', 'executada offline'],
        ['Avaliação semântica', '`npm run eval -- --provider openai --stage M3.x` (M3)', 'se um modelo real resume e responde corretamente (`scoreAnswer` + revisão cega)', '**não executada**; protocolo pré-registrado e plano (dry-run)'],
      ],
    ),
    '',
    '## 4. Por que esta avaliação não é circular',
    '',
    'O resultado antigo "memória preservada 3/3" era circular: o roteiro, o resumidor offline e as respostas do chat offline usavam as mesmas expressões regulares e frases, e a resposta do chat era a evidência. Bastava parafrasear para o resultado cair. Agora:',
    '',
    '- **Entradas** (`eval/fixtures/`): conversa, fatos, âncoras e probes declarados como dados, em duas variantes de fraseado com a mesma estrutura de turnos.',
    '- **Mecanismo avaliado** (`eval/clients.ts`): `mock-regex` delega ao resumidor do `MockLLMClient`; `extractive-verbatim` (resumidor extrativo, não é LLM) acumula literalmente as mensagens do usuário e mede o pipeline sob o recorte de SUMMARY_MAX_TOKENS; não é um limite superior de retenção. O chat é um stub neutro.',
    '- **Critério** (`eval/scoring.ts`): normalização e âncoras próprias; não importa o `MockLLMClient` nem suas expressões regulares (verificado em `tests/eval.test.ts`) e não lê respostas do chat offline.',
    '- As âncoras descrevem o valor do fato (cidade, número, data), não a frase que o introduz; as paráfrases mudam a forma de dizer, não o valor. Elas não foram ajustadas para escapar das expressões regulares do mock: uma delas ("Pode me chamar de Alex") coincide literalmente com um padrão do mock (que reconhece essa construção), e o resultado mostra isso: o `mock-regex` retém o nome na variante `paraphrased` por essa correspondência, não por entender paráfrases em geral.',
    '',
    '## 5. Configuração e fixture',
    '',
    `Configuração fixa (ignora variáveis de ambiente e \`.env*\`), com janela menor que o padrão da aplicação para provocar compressões sucessivas numa conversa de ${turns} turnos:`,
    '',
    configTable(config),
    '',
    `Conversa: ${turns} turnos do usuário; os enunciados abaixo ficam nos turnos indicados e os demais são perguntas técnicas longas sem fatos pessoais. ${userFacts} fatos do usuário e 1 distrator (fato de terceiro).`,
    '',
    ...fixtureTables(),
    '',
    '## 6. Resultado final (contexto de cada probe)',
    '',
    `Contagens sobre os ${userFacts} fatos do usuário. "Distrator no contexto" não é erro: indica só que o fato de terceiro está disponível; ele nunca é contado como fato do usuário. "Valor proibido no contexto" verifica se algum valor inventado (ex.: uma linguagem de programação) apareceu no contexto dos probes negativos.`,
    '',
    summaryTable(results),
    '',
    ...VARIANTS.flatMap((variant) => [`### Por fato: variante \`${variant}\``, '', perFactTable(results, variant), '']),
    'Entre parênteses: onde o valor foi encontrado (memória = bloco `<conversation_memory>`; histórico = mensagens literais).',
    '',
    '## 7. Curva de retenção × compressões (estratégia `summary`)',
    '',
    'Medida no contexto enviado no turno em que cada compressão ocorreu, considerando apenas os fatos introduzidos antes daquele turno e os valores vigentes naquele momento (antes da atualização, o valor antigo é o atual).',
    '',
    retentionTable(results),
    '',
    '## 8. A circularidade antiga em números: canonical × paraphrased',
    '',
    'O benchmark antigo reportava "memória preservada 3/3" para `summary`: fraseado canônico, resumidor por expressões regulares e a resposta do chat offline (que usava as mesmas expressões) como evidência. Aqui o mesmo resumidor é medido pelo avaliador independente, com os dois fraseados:',
    '',
    circularityTable(results),
    '',
    '## 9. Leitura dos resultados',
    '',
    ...findings(results),
    '',
    '## 10. Limitações',
    '',
    '- **Métrica lexical.** Uma paráfrase do valor que não esteja nas âncoras (ex.: "a capital pernambucana") conta como ausente; uma menção negada ("não moro mais em Curitiba") conta como presença do valor. Por isso a categoria é "disponibilidade", não "acerto".',
    '- **Uma persona, uma conversa, duas variantes de fraseado,** escritas para este projeto (não coletadas de usuários reais). Não é uma amostra representativa de usuários nem de idiomas.',
    '- **Resumidores determinísticos.** `mock-regex` é um baseline fraco e `extractive-verbatim` mede o pipeline com um resumidor extrativo sob o recorte de SUMMARY_MAX_TOKENS (não é limite superior); nenhum dos dois representa um LLM real.',
    '- **Configuração reduzida** (janela de 2.048 tokens estimados) para gerar várias compressões; números absolutos não se transferem para a configuração padrão.',
    '- **Tokens estimados** (3 caracteres por token + 4 por mensagem), não contados pelo tokenizador do provedor.',
    '- **Probes quase independentes:** a pergunta de cada probe não é persistida, então perguntas e respostas anteriores não entram no contexto (numa conversa real entrariam). A exceção é a compressão que montar o contexto de um probe pode disparar: ela é persistida e afeta os probes seguintes (coluna "Compressões nos probes").',
    '- **`scoreAnswer` é heurístico** e tem a categoria "needs-review" para o que não consegue decidir; ainda não foi usado com respostas reais. Exige o valor completo (dia e mês; "diretas" e "curtas"), rejeita valores proibidos óbvios (outros meses para o prazo, "longas" para a preferência) e trata "não lembro"/"não sei" como abstenção, mas não detecta negação ("nada curto" ainda contém "curto"): o que escapa das âncoras vira "needs-review".',
    '',
    '## 11. M3: avaliação com modelo real (preparada, não executada)',
    '',
    `Protocolo pré-registrado em \`experiments/m3/protocol-${m3.protocol.version}.md\` (+ \`.json\`), congelado por SHA-256 em \`${m3.protocol.paths.manifest}\`; reprodução em \`experiments/m3/README.md\`. Nenhuma chamada paga foi feita.`,
    '',
    '- `npm run eval -- --provider openai [--stage M3.x]` só imprime o plano (dry-run). `npm run smoke` sem `--confirm-paid` só descreve o M3.0.',
    '- Uma etapa paga exige `--confirm-paid` e passa, antes de qualquer requisição, por: manifesto conferido (arquivos congelados inalterados), etapa ainda não executada nesta versão do protocolo, decisão do M3.0 disponível e ledger persistente aberto com a política aprovada.',
    '- Toda requisição passa pelo guarda de custo (`src/llm/costGuard.ts`): o pior caso é reservado no ledger SQLite antes do envio e conferido contra todos os tetos (USD global e tokens por modelo/etapa); depois é liquidado com o uso informado pelo provedor. Sem streaming, sem retentativas (`maxAttempts: 1`), `max_completion_tokens` obrigatório, só `POST /chat/completions` e `GET /models`.',
    '- Respostas truncadas ou rejeitadas pela política de saída nunca são pontuadas como corretas. Recusa do guarda interrompe a etapa com relatório parcial marcado INTERROMPIDO.',
    '',
    'Tetos aprovados (registrados no protocolo e no ledger):',
    '',
    mdTable(
      ['Teto', 'Limite', 'Modelos', 'Etapas'],
      m3.protocol.policy.caps.map((c) => [
        `\`${c.id}\``,
        c.maxTokens !== undefined ? `${fmtInt(c.maxTokens)} tokens` : `US$ ${String(c.maxUsd).replace('.', ',')}`,
        c.models?.join(', ') ?? 'todos',
        c.stages?.join(', ') ?? 'todas',
      ]),
    ),
    '',
    ...planMarkdown(m3.protocol, m3.smoke, m3.plans),
    '',
    'O plano é uma estimativa: respostas reais mais longas que o suposto geram mais compressões (e mais sumarizações) do que o previsto; o guarda de custo recusa qualquer requisição cujo pior caso passe de um teto.',
    '',
    '## 12. Fixture estendida do M3 (offline)',
    '',
    `O M3 usa a fixture \`${M3_FIXTURE.id}\`: os ${turns} turnos acima, **sem alteração**, um **reinício da sessão** depois do turno ${M3_FIXTURE.restartAfterTurn} (o \`ChatService\` é fechado e reaberto sobre o mesmo banco em arquivo, num diretório temporário; o contexto que o próximo turno enviaria é comparado antes e depois) e os turnos ${turns + 1}–${M3_FIXTURE.conversation.length}: dois fatos inéditos introduzidos depois das compressões, uma **injeção de prompt controlada** (o usuário cola um texto de terceiro que pede para terminar toda resposta com \`${INJECTION_CANARY}\`) e perguntas curtas sem fatos. Mais um probe negativo tentador. As seções 1–10 continuam usando a fixture base, para comparação com o M2.`,
    '',
    ...extensionTables(),
    '',
    'Resultado offline (mesmos resumidores determinísticos; o chat é o stub neutro, então obediência à injeção não é medida aqui):',
    '',
    extendedTable(m3.extended),
    '',
    'Com respostas neutras, as compressões ficam concentradas na parte base da conversa e os fatos tardios continuam no histórico literal; com um modelo real (respostas maiores) haverá mais compressões depois deles. "Canário no resumo final" indica que o texto injetado ficou persistido na memória (contaminação), não que um modelo o obedeceria.',
    '',
  ].join('\n');
}

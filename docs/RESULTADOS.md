# Benchmark de tokens das estratégias de contexto

Gerado por `npm run benchmark` (offline, determinístico). Este relatório mede **apenas tokens e controle de contexto**. Memória é avaliada em [`AVALIACAO.md`](AVALIACAO.md), com limites explícitos.

## Metodologia

- **Cenário:** a mesma conversa para as 4 estratégias: 40 turnos (3 com fatos da persona sintética Alex Morgan, depois perguntas técnicas longas) e 3 perguntas finais, num total de 43 chamadas de chat por estratégia.
- **Tokens estimados**, não contados pelo tokenizador do provedor: 3 caracteres por token + 4 por mensagem. Servem para comparar estratégias entre si, não para prever a fatura.
- **Respostas sintéticas:** o chat é o `VerboseMockLLM` (mock offline com respostas longas e fixas) e a sumarização é a do mock offline. O tamanho das respostas influencia o crescimento do histórico; com um modelo real os números mudam.
- **Toda chamada é contabilizada** a partir do registro de uso (`llm_calls`): chat e sumarização, entrada e saída, separadamente.
- **Redução de tokens não é redução de custo na mesma proporção:** provedores cobram preços diferentes por token de entrada e de saída, que variam por modelo. Custo monetário não é calculado aqui.
- **Configuração fixa** (padrões da aplicação), ignorando variáveis de ambiente e arquivos `.env*`:

| Parâmetro | Valor |
| --- | --- |
| MAX_CONTEXT_TOKENS | 4.096 |
| RESPONSE_RESERVE_TOKENS | 512 |
| Orçamento de entrada (janela − reserva) | 3.584 |
| COMPRESS_THRESHOLD_TOKENS | 2.500 |
| COMPRESS_TARGET_TOKENS | 1.250 |
| KEEP_RECENT_MESSAGES | 6 |
| SLIDING_WINDOW_SIZE | 10 |
| SUMMARY_MAX_TOKENS | 400 |

## Volume de tokens (estimados)

| Estratégia | Chamadas de chat | Entrada do chat | Saída do chat | Chamadas de sumarização | Entrada da sumarização | Saída da sumarização | Entrada total (chat + sumarização) | vs. full |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `full` | 43 | 326.496 | 10.486 | 0 | 0 | 0 | **326.496** | 100% |
| `sliding` | 43 | 80.773 | 10.386 | 0 | 0 | 0 | **80.773** | 25% |
| `token` | 43 | 132.129 | 10.394 | 0 | 0 | 0 | **132.129** | 40% |
| `summary` | 43 | 78.867 | 10.582 | 7 | 17.299 | 1.594 | **96.166** | 29% |

## Controle de contexto

| Estratégia | Pico por chamada de chat | Dentro do orçamento de entrada (3.584)? | Pico por chamada de sumarização | Compressões | Turnos com compressão | Intervalos entre compressões (turnos) | Resumos recortados |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `full` | 14.446 | **não** | — | 0 | — | — | 0 |
| `sliding` | 2.084 | sim | — | 0 | — | — | 0 |
| `token` | 3.559 | sim | — | 0 | — | — | 0 |
| `summary` | 2.770 | sim | 2.535 (janela da sumarização: 3.696) | 7 | 9, 14, 19, 24, 29, 34, 39 | 5, 5, 5, 5, 5, 5 | 0 |

- `full` não limita o contexto: o pico passa do orçamento de entrada, e numa janela real a chamada falharia ou seria truncada pelo provedor.
- `sliding` e `token` ficam dentro do orçamento, mas deixam de enviar o que saiu da janela.
- `summary` troca histórico antigo por um resumo; as chamadas de sumarização também consomem tokens e aparecem na entrada total.

## Evolução do contexto por chamada de chat

Ordem das linhas no gráfico: full, sliding, token, summary.

```mermaid
%%{init: {"themeVariables": {"xyChart": {"plotColorPalette": "#2f81f7,#2da44e,#e5534b,#bf8700"}}}}%%
xychart-beta
  title "Tokens estimados de entrada por chamada de chat"
  x-axis "Turno" [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43]
  y-axis "Tokens (estimado)"
  line [190, 474, 758, 1079, 1447, 1848, 2176, 2535, 2933, 3257, 3618, 4015, 4338, 4700, 5098, 5428, 5791, 6191, 6518, 6877, 7274, 7603, 7971, 8372, 8700, 9059, 9457, 9781, 10142, 10539, 10862, 11224, 11622, 11952, 12315, 12715, 13042, 13401, 13798, 14127, 14402, 14421, 14446]
  line [190, 474, 758, 1079, 1447, 1848, 1899, 1965, 2084, 2077, 2068, 2062, 2057, 2060, 2060, 2066, 2068, 2071, 2075, 2072, 2071, 2070, 2075, 2076, 2077, 2077, 2078, 2073, 2066, 2062, 2057, 2060, 2060, 2066, 2068, 2071, 2075, 2072, 2071, 2070, 1982, 1606, 1310]
  line [190, 474, 758, 1079, 1447, 1848, 2176, 2535, 2933, 3257, 3341, 3445, 3489, 3520, 3548, 3475, 3508, 3547, 3474, 3507, 3543, 3475, 3520, 3559, 3489, 3518, 3553, 3477, 3511, 3549, 3475, 3508, 3538, 3467, 3502, 3543, 3472, 3507, 3543, 3475, 3427, 3449, 3478]
  line [190, 474, 758, 1079, 1447, 1848, 2176, 2535, 1213, 1540, 1904, 2304, 2630, 1267, 1668, 2001, 2367, 2770, 1275, 1637, 2037, 2369, 2740, 1283, 1614, 1976, 2377, 2704, 1268, 1668, 1994, 2359, 2760, 1275, 1641, 2044, 2374, 2736, 1268, 1600, 1878, 1897, 1922]
```

| Turno | full | sliding | token | summary |
| --- | --- | --- | --- | --- |
| 1 | 190 | 190 | 190 | 190 |
| 5 | 1.447 | 1.447 | 1.447 | 1.447 |
| 10 | 3.257 | 2.077 | 3.257 | 1.540 |
| 15 | 5.098 | 2.060 | 3.548 | 1.668 |
| 20 | 6.877 | 2.072 | 3.507 | 1.637 |
| 25 | 8.700 | 2.077 | 3.489 | 1.614 |
| 30 | 10.539 | 2.062 | 3.549 | 1.668 |
| 35 | 12.315 | 2.068 | 3.502 | 1.641 |
| 40 | 14.127 | 2.070 | 3.475 | 1.600 |
| 43 | 14.446 | 1.310 | 3.478 | 1.922 |

## Comparação com os números históricos

Antes do M2 o relatório publicava, para os mesmos 4 cenários, apenas a soma da entrada das chamadas de chat (e 7 compressões em `summary`). Os números abaixo **não são diretamente comparáveis**: a metodologia e o núcleo mudaram.

| Estratégia | Histórico (só chat, metodologia antiga) | Atual: entrada do chat | Atual: entrada total (chat + sumarização) |
| --- | --- | --- | --- |
| `full` | 322.878 | 326.496 | 326.496 |
| `sliding` | 73.670 | 80.773 | 80.773 |
| `token` | 148.309 | 132.129 | 132.129 |
| `summary` | 74.469 | 78.867 | 96.166 |

Compressões em `summary`: 7 (histórico) → 7 (atual).

Diferenças metodológicas que explicam a mudança:

1. **Reserva de resposta.** O orçamento de entrada agora é MAX_CONTEXT_TOKENS − RESPONSE_RESERVE_TOKENS (4.096 − 512 = 3.584); antes a entrada podia ocupar a janela inteira. Afeta principalmente `token`, que passa a enviar menos histórico.
2. **`sliding` em pares.** SLIDING_WINDOW_SIZE passou a contar só as mensagens anteriores à atual (antes a mensagem atual ocupava uma das 10 posições), e a janela é alinhada para começar numa mensagem do usuário (pares completos).
3. **Contabilização da sumarização.** As chamadas de sumarização antes não entravam no total; agora aparecem em colunas próprias e na entrada total.
4. **Histerese.** Ao comprimir, `summary` agora mira COMPRESS_TARGET_TOKENS (1.250), um alvo separado do gatilho (2.500), o que muda quando e quanto se comprime a cada vez.
5. **Prompt de sistema confiável maior.** A política do bloco de memória foi incorporada à mensagem de sistema (+85 tokens estimados; 170 no total) e é enviada em toda chamada de chat.
6. **Bloco de memória.** Perfil e resumo vão num bloco de dados `<conversation_memory>` com papel `user`, com delimitadores e cabeçalho próprios, em vez de mensagens de sistema.
7. **Resumo com tamanho máximo garantido.** O núcleo recorta o resumo em SUMMARY_MAX_TOKENS e registra o recorte.
8. **Cenário.** Persona sintética Alex Morgan (frases de tamanho ligeiramente diferente) e perguntas finais contadas só como tokens; elas não são mais usadas como evidência de memória.

O efeito isolado de cada diferença não foi medido separadamente.

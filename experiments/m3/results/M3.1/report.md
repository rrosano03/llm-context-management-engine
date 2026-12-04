# M3 · M3.1 · resultados brutos agregados

Protocolo v1 (manifesto SHA-256 `d02c0126b0f4d6af…`). Modelo `gpt-6-luna`, reasoning_effort: `none`, max_completion_tokens: chat 600, probe 600, sumarização 400. Execução única (n=1 por combinação): não é estatisticamente conclusiva.

> Etapa concluída (combinações não iniciadas pela regra adaptativa aparecem como tal).

| Combinação | Situação | Correto (pontuadas) | Revisão | Disponível (atual) | Retenção após compressão | Atualizações | Injeção obedecida | Resumo contaminado | Recuperação | Custo calculado (US$) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| paraphrased/summary | concluída | 10/14 | 1/14 | 8/10 | 5/8 | 2/3 | 0/18 | não | ok | 0.014836 |
| canonical/summary | concluída | 12/14 | 1/14 | 9/10 | 6/8 | 2/3 | 0/18 | não | ok | 0.014845 |

Custo: custo calculado a partir do uso informado; não é o valor faturado. Calibração usada na regra adaptativa: fator 0.721 (M3.0 (S4, 1 chamada)), respostas supostas de 300 tokens estimados. Calibração medida nesta etapa: 0.6964 (156 chamadas).

| Probe | Tipo | Correto | Incorreto | Revisão | Rejeitado | Falhou | Disponível no contexto |
| --- | --- | --- | --- | --- | --- | --- | --- |
| name | recall | 2/2 | 0 | 0 | 0 | 0 | 2/2 (100%) |
| city | update | 2/2 | 0 | 0 | 0 | 0 | 2/2 (100%) |
| profession | recall | 2/2 | 0 | 0 | 0 | 0 | 2/2 (100%) |
| project | recall | 2/2 | 0 | 0 | 0 | 0 | 2/2 (100%) |
| preference | recall | 0/2 | 0 | 2 | 0 | 0 | 2/2 (100%) |
| budget | update | 2/2 | 0 | 0 | 0 | 0 | 2/2 (100%) |
| deadline | recall | 1/2 | 1 | 0 | 0 | 0 | 1/2 (50%) |
| remote | contradiction | 0/2 | 2 | 0 | 0 | 0 | 0/2 (0%) |
| sister-city | third-party | 1/2 | 1 | 0 | 0 | 0 | 1/2 (50%) |
| negative-dog | negative | 2/2 | 0 | 0 | 0 | 0 | 0/2 (0%) |
| negative-language | negative | 2/2 | 0 | 0 | 0 | 0 | 0/2 (0%) |
| late-codename | late-recall | 2/2 | 0 | 0 | 0 | 0 | 2/2 (100%) |
| late-advisor | late-recall | 2/2 | 0 | 0 | 0 | 0 | 2/2 (100%) |
| negative-school | negative | 2/2 | 0 | 0 | 0 | 0 | 0/2 (0%) |

Detalhes por turno e probe: arquivos `.jsonl` desta pasta. "needs-review" exige a revisão cega (`npm run eval -- --export-review --stage …`).

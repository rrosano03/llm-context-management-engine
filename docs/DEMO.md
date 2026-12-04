# Demonstração: persistência, compressão e retomada de sessão

Modelo: mock:offline · estratégia: summary · gatilho de compressão: 2.500 tokens · janela: 4.096 tokens (estimados)

> Modo offline: as respostas e os resumos vêm do mock determinístico (expressões regulares para algumas frases fixas). Esta demonstração mostra o fluxo (persistência, compressão, retomada e contabilização); ela **não** é evidência de qualidade de memória. Ver [`AVALIACAO.md`](AVALIACAO.md).

## Parte 1: nova sessão `<session-id>`

**você ›** Oi! Meu nome é Alex Morgan e moro em Curitiba.  
**assistente ›** Certo, Alex. [offline] Registrei: "Oi! Meu nome é Alex Morgan e moro em Curitiba." (contexto: 1 mensagens) Em resumo: defina um limite claro, meça o consumo de tokens por turno, preserve o que é essencial e descarte r...  
<sub>contexto ~190 tokens estimados · 1 de 1 mensagens</sub>

**você ›** Estou construindo um assistente de estudos com memória persistente.  
**assistente ›** Certo, Alex. [offline] Registrei: "Estou construindo um assistente de estudos com memória persistente." (contexto: 3 mensagens) Em resumo: defina um limite claro, meça o consumo de tokens por turno, preserve o que é e...  
<sub>contexto ~474 tokens estimados · 3 de 3 mensagens</sub>

**você ›** Eu prefiro respostas diretas, em tópicos curtos.  
**assistente ›** Certo, Alex. [offline] Registrei: "Eu prefiro respostas diretas, em tópicos curtos." (contexto: 5 mensagens) Em resumo: defina um limite claro, meça o consumo de tokens por turno, preserve o que é essencial e descarte...  
<sub>contexto ~758 tokens estimados · 5 de 5 mensagens</sub>

**você ›** Como funciona a janela de contexto de um LLM e por que ela tem limite? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o q...  
**assistente ›** Certo, Alex. [offline] Registrei: "Como funciona a janela de contexto de um LLM e por que ela tem limi..." (contexto: 7 mensagens) Em resumo: defina um limite claro, meça o consumo de tokens por turno, preserve o que ...  
<sub>contexto ~1.079 tokens estimados · 7 de 7 mensagens</sub>

**você ›** Qual a diferença entre memória de curto prazo e de longo prazo em chatbots? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos ...  
**assistente ›** Certo, Alex. [offline] Registrei: "Qual a diferença entre memória de curto prazo e de longo prazo em c..." (contexto: 9 mensagens) Em resumo: defina um limite claro, meça o consumo de tokens por turno, preserve o que ...  
<sub>contexto ~1.447 tokens estimados · 9 de 9 mensagens</sub>

**você ›** Explique sliding window com um exemplo de atendimento ao cliente. Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que vo...  
**assistente ›** Certo, Alex. [offline] Registrei: "Explique sliding window com um exemplo de atendimento ao cliente. Q..." (contexto: 11 mensagens) Em resumo: defina um limite claro, meça o consumo de tokens por turno, preserve o que...  
<sub>contexto ~1.848 tokens estimados · 11 de 11 mensagens</sub>

**você ›** Quais são os trade-offs de cortar mensagens antigas do histórico? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que vo...  
**assistente ›** Certo, Alex. [offline] Registrei: "Quais são os trade-offs de cortar mensagens antigas do histórico? Q..." (contexto: 13 mensagens) Em resumo: defina um limite claro, meça o consumo de tokens por turno, preserve o que...  
<sub>contexto ~2.176 tokens estimados · 13 de 13 mensagens</sub>

**você ›** Como estimar tokens sem chamar a API do provedor? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que você faria primeir...  
**assistente ›** Certo, Alex. [offline] Registrei: "Como estimar tokens sem chamar a API do provedor? Quero uma explica..." (contexto: 15 mensagens) Em resumo: defina um limite claro, meça o consumo de tokens por turno, preserve o que...  
<sub>contexto ~2.535 tokens estimados · 15 de 15 mensagens</sub>

> **⟳ compressão: 12 mensagens resumidas (2.630 → 871 tokens estimados)**
**você ›** Quando vale a pena resumir o histórico em vez de cortar? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que você faria ...  
**assistente ›** Certo, Alex. [offline] Registrei: "Quando vale a pena resumir o histórico em vez de cortar? Quero uma ..." (contexto: 5 mensagens + resumo) Em resumo: defina um limite claro, meça o consumo de tokens por turno, preser...  
<sub>contexto ~1.213 tokens estimados · 5 de 17 mensagens + resumo</sub>

**você ›** Como escrever um bom prompt de sumarização incremental? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que você faria p...  
**assistente ›** Certo, Alex. [offline] Registrei: "Como escrever um bom prompt de sumarização incremental? Quero uma e..." (contexto: 7 mensagens + resumo) Em resumo: defina um limite claro, meça o consumo de tokens por turno, preser...  
<sub>contexto ~1.540 tokens estimados · 7 de 19 mensagens + resumo</sub>

**você ›** Que tipo de informação nunca pode se perder num resumo? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que você faria p...  
**assistente ›** Certo, Alex. [offline] Registrei: "Que tipo de informação nunca pode se perder num resumo? Quero uma e..." (contexto: 9 mensagens + resumo) Em resumo: defina um limite claro, meça o consumo de tokens por turno, preser...  
<sub>contexto ~1.904 tokens estimados · 9 de 21 mensagens + resumo</sub>

**você ›** Como o SQLite ajuda a persistir sessões de conversa? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que você faria prim...  
**assistente ›** Certo, Alex. [offline] Registrei: "Como o SQLite ajuda a persistir sessões de conversa? Quero uma expl..." (contexto: 11 mensagens + resumo) Em resumo: defina um limite claro, meça o consumo de tokens por turno, prese...  
<sub>contexto ~2.304 tokens estimados · 11 de 23 mensagens + resumo</sub>

**você ›** Que índices eu deveria criar na tabela de mensagens? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que você faria prim...  
**assistente ›** Certo, Alex. [offline] Registrei: "Que índices eu deveria criar na tabela de mensagens? Quero uma expl..." (contexto: 13 mensagens + resumo) Em resumo: defina um limite claro, meça o consumo de tokens por turno, prese...  
<sub>contexto ~2.630 tokens estimados · 13 de 25 mensagens + resumo</sub>

> **⟳ compressão: 10 mensagens resumidas (2.689 → 961 tokens estimados)**
**você ›** Como validar entradas do usuário antes de mandar ao modelo? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que você far...  
**assistente ›** Certo, Alex. [offline] Registrei: "Como validar entradas do usuário antes de mandar ao modelo? Quero u..." (contexto: 5 mensagens + resumo) Em resumo: defina um limite claro, meça o consumo de tokens por turno, preser...  
<sub>contexto ~1.267 tokens estimados · 5 de 27 mensagens + resumo</sub>

## Parte 2: aplicação encerrada e reaberta

Processo encerrado. Uma nova instância abre o mesmo banco e retoma com `--session <session-id>`.

**Resumo persistido no SQLite:**

```
Fatos sobre o usuário:
- nome: Alex
- cidade: Curitiba
- projeto: um assistente de estudos com memória persistente
- preferência: respostas diretas
Assuntos tratados:
• Como funciona a janela de contexto de um LLM e por que el...
• Qual a diferença entre memória de curto prazo e de longo ...
• Explique sliding window com um exemplo de atendimento ao ...
• Quais são os trade-offs de cortar mensagens antigas do hi...
• Como estimar tokens sem chamar a API do provedor? Quero u...
• Quando vale a pena resumir o histórico em vez de cortar? ...
• Como escrever um bom prompt de sumarização incremental? Q...
• Que tipo de informação nunca pode se perder num resumo? Q...
Total de mensagens resumidas: 22
```

**você ›** Qual é o meu nome?  
**assistente ›** Seu nome é Alex.  
<sub>contexto ~1.545 tokens estimados · 7 de 29 mensagens + resumo</sub>

**você ›** Onde eu moro?  
**assistente ›** Você mora em Curitiba.  
<sub>contexto ~1.564 tokens estimados · 9 de 31 mensagens + resumo</sub>

**você ›** O que você sabe sobre mim?  
**assistente ›** Sei o seguinte sobre você: nome: Alex; cidade: Curitiba; projeto: um assistente de estudos com memória persistente; preferência: respostas diretas.  
<sub>contexto ~1.589 tokens estimados · 11 de 33 mensagens + resumo</sub>

## Parte 3: métricas da sessão

- **Mensagens salvas:** 34
- **Compressões realizadas:** 2
- **Resumos recortados:** 0
- **Próximo contexto (estimado):** 1.642 tokens
- **Histórico completo (estimado):** 5.090 tokens
- **Redução do próximo contexto:** 67,7%

## Parte 4: contabilização das chamadas

| Tipo | Chamadas | Entrada (estimada) | Saída (estimada) | Entrada (provedor) | Saída (provedor) |
| --- | --- | --- | --- | --- | --- |
| chat | 17 | 26.063 | 3.718 | não informado (offline) | não informado (offline) |
| sumarização | 2 | 4.790 | 419 | não informado (offline) | não informado (offline) |

- Estimado: 3 caracteres por token + 4 por mensagem (local). Provedor: contagem informada pela API, só disponível com um modelo real.
- A sumarização é uma chamada de LLM à parte e entra na conta; reduzir tokens não reduz o custo na mesma proporção (entrada e saída têm preços diferentes).

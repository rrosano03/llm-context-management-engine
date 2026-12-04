# Demonstração: persistência, compressão e retomada de sessão

> **Evidência histórica anonimizada.** Transcrição de uma única execução real com a API da OpenAI (n=1), feita durante o projeto acadêmico. Para publicação, o nome e a cidade do usuário foram substituídos pela persona sintética "Alex Morgan" / "Curitiba", e o identificador da sessão foi substituído por um placeholder. Nenhum número foi alterado: as contagens de tokens (estimadas e informadas pela API) correspondem ao texto original, cujo tamanho difere ligeiramente do texto anonimizado. Esta execução não é reproduzível sem uma nova chamada paga e não mede a qualidade da sumarização de forma sistemática. O original está preservado fora do repositório.

Modelo: openai:gpt-6-luna · estratégia: summary · gatilho de compressão: 2.500 tokens · limite: 4.096 tokens

## Parte 1: nova sessão `00000000-0000-4000-8000-000000000000`

**você ›** Oi! Meu nome é Alex e moro em Curitiba.  
**assistente ›** Oi, Alex! Prazer em conhecer você. Curitiba é uma cidade incrível! 😊  
<sub>contexto ~103 tokens · 1 de 1 mensagens · real: 78 entrada</sub>

**você ›** Estou construindo um chatbot com memória persistente para o capstone da pós.  
**assistente ›** Que legal, Alex! Posso ajudar com a arquitetura, o desenho da memória, a escolha das tecnologias ou a avaliação do chatbot. Em que etapa do projeto você está?  
<sub>contexto ~161 tokens · 3 de 3 mensagens · real: 122 entrada</sub>

**você ›** Eu prefiro respostas diretas, em tópicos curtos.  
**assistente ›** - Combinado, Alex. Vou responder de forma direta e em tópicos curtos.  
<sub>contexto ~238 tokens · 5 de 5 mensagens · real: 181 entrada</sub>

**você ›** Como funciona a janela de contexto de um LLM e por que ela tem limite? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o q...  
**assistente ›** - **Janela de contexto** é o limite de texto que o modelo consegue considerar de uma vez. Ela é medida em *tokens* — pedaços de palavras, pontuação e números. - Nesse espaço entram a pergunta, as instruções, o históri...  
<sub>contexto ~330 tokens · 7 de 7 mensagens · real: 250 entrada</sub>

**você ›** Qual a diferença entre memória de curto prazo e de longo prazo em chatbots? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos ...  
**assistente ›** - **Curto prazo:** contexto da conversa atual, como mensagens recentes e o assunto em andamento. Geralmente fica na janela de contexto e pode desaparecer quando a conversa termina ou fica longa. - **Longo prazo:** inf...  
<sub>contexto ~933 tokens · 9 de 9 mensagens · real: 634 entrada</sub>

**você ›** Explique sliding window com um exemplo de atendimento ao cliente. Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que vo...  
**assistente ›** - **Sliding window** (“janela deslizante”) é uma forma de limitar o histórico enviado ao LLM: o sistema mantém as mensagens mais recentes e deixa as mais antigas de fora quando o limite de contexto se aproxima. - A ja...  
<sub>contexto ~1.562 tokens · 11 de 11 mensagens · real: 1.039 entrada</sub>

**você ›** Quais são os trade-offs de cortar mensagens antigas do histórico? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que vo...  
**assistente ›** - **Vantagens de cortar mensagens antigas:** reduz custo e latência, evita ultrapassar a janela de contexto e diminui a chance de detalhes irrelevantes atrapalharem. - **Desvantagens:** o bot pode perder informações ú...  
<sub>contexto ~2.071 tokens · 13 de 13 mensagens · real: 1.366 entrada</sub>

**você ›** Como estimar tokens sem chamar a API do provedor? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que você faria primeir...  
**assistente ›** - **Estimativa rápida:** conte os tokens com o tokenizador compatível com o modelo. Muitos provedores disponibilizam bibliotecas locais ou ferramentas de contagem que funcionam sem enviar o texto à API. - **Sem tokeni...  
<sub>contexto ~2.612 tokens · 15 de 15 mensagens · real: 1.713 entrada</sub>

> **⟳ maybeCompress: 14 mensagens resumidas (3.078 → 1.017 tokens)**
**você ›** Quando vale a pena resumir o histórico em vez de cortar? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que você faria ...  
**assistente ›** Vale a pena **resumir o histórico** quando mensagens antigas ainda contêm informações necessárias para responder bem, mas manter a conversa inteira ficou caro ou excede a janela de contexto. **Cortar** é melhor quando...  
<sub>contexto ~1.250 tokens · 3 de 17 mensagens + resumo · real: 810 entrada</sub>

**você ›** Como escrever um bom prompt de sumarização incremental? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que você faria p...  
**assistente ›** Um bom prompt de **sumarização incremental** atualiza o resumo existente com as mensagens novas, preservando o que ainda é útil — sem inventar, apagar ressalvas ou transformar possibilidades em decisões. ### Exemplo: ...  
<sub>contexto ~2.116 tokens · 5 de 19 mensagens + resumo · real: 1.373 entrada</sub>

> **⟳ maybeCompress: 4 mensagens resumidas (2.878 → 1.256 tokens)**
**você ›** Que tipo de informação nunca pode se perder num resumo? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que você faria p...  
**assistente ›** Não existe uma lista universal: depende do que o chatbot precisa fazer. Mas, para atendimento e operação, **nunca deixe o resumo apagar informações que mudem a próxima ação da empresa**. ### O que preservar - **Identi...  
<sub>contexto ~1.452 tokens · 3 de 21 mensagens + resumo · real: 955 entrada</sub>

**você ›** Como o SQLite ajuda a persistir sessões de conversa? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que você faria prim...  
**assistente ›** O SQLite permite salvar sessões de conversa em um arquivo local, em vez de manter tudo apenas na memória do programa. Se o chatbot reiniciar, ele pode recuperar o histórico e o resumo pelo identificador da sessão. ###...  
<sub>contexto ~2.394 tokens · 5 de 23 mensagens + resumo · real: 1.569 entrada</sub>

> **⟳ maybeCompress: 4 mensagens resumidas (3.311 → 1.533 tokens)**
**você ›** Que índices eu deveria criar na tabela de mensagens? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que você faria prim...  
**assistente ›** Para o caso mais comum — carregar as mensagens de uma sessão em ordem — eu começaria com **um índice composto**: ```sql CREATE INDEX idx_messages_session_created ON messages (session_id, created_at, id); ``` Ele ajuda...  
<sub>contexto ~1.691 tokens · 3 de 25 mensagens + resumo · real: 1.116 entrada</sub>

**você ›** Como validar entradas do usuário antes de mandar ao modelo? Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que você far...  
**assistente ›** Validar antes de enviar ao modelo é conferir se a entrada está no formato esperado, tem tamanho aceitável e não contém conteúdo que sua aplicação não deve processar. Isso melhora a segurança e reduz custo, mas **não t...  
<sub>contexto ~2.537 tokens · 5 de 27 mensagens + resumo · real: 1.680 entrada</sub>

## Parte 2: aplicação encerrada e reaberta

Processo encerrado. Nova instância abre o mesmo banco e retoma com `--session 00000000`.

**Resumo persistido no SQLite:**

```
- **Usuário:** Alex, mora em Curitiba e desenvolve um chatbot com memória persistente para o capstone da pós-graduação.
- **Preferência:** respostas diretas, em tópicos curtos, com explicações práticas, exemplos de pequenas empresas, riscos e primeiros passos.
- **Contexto técnico:** a janela de contexto inclui instruções, histórico, documentos recuperados e espaço para resposta; limites envolvem custo, memória e processamento. *Sliding window* pode descartar informações importantes.
- **Memória e tokens:** combinar mensagens recentes, resumo e fatos estruturados; recuperar o que for relevante. Preferir tokenizador local compatível, contar o prompt completo, reservar espaço para resposta e margem de segurança.
- **Sumarização incremental:** atualizar o resumo anterior com mensagens novas; preservar fatos relevantes, correções, decisões, compromissos, pendências e incertezas. Não inventar nem tratar intenções como confirmações; sinalizar contradições não resolvidas.
- **Informações essenciais:** tudo que possa mudar a próxima ação — problema, status, prazo, responsável, restrições e próxima etapa. Evitar dados pessoais desnecessários.
```

> **⟳ maybeCompress: 4 mensagens resumidas (3.552 → 1.608 tokens)**
**você ›** Qual é o meu nome?  
**assistente ›** Seu nome é Alex.  
<sub>contexto ~1.718 tokens · 3 de 29 mensagens + resumo · real: 1.147 entrada</sub>

**você ›** Onde eu moro?  
**assistente ›** Você mora em Curitiba.  
<sub>contexto ~1.737 tokens · 5 de 31 mensagens + resumo · real: 1.167 entrada</sub>

**você ›** O que você sabe sobre mim?  
**assistente ›** Sei, pelo contexto desta conversa, que: - Você prefere ser chamado de **Alex**. - Mora em **Curitiba**. - Está desenvolvendo um chatbot com memória persistente para o capstone da sua pós-graduação. - Prefere resposta...  
<sub>contexto ~1.762 tokens · 7 de 33 mensagens + resumo · real: 1.189 entrada</sub>

## Parte 3: métricas da sessão

- **Mensagens salvas:** 34
- **Compressões realizadas:** 4
- **Próximo contexto (estimado):** 1.909 tokens
- **Histórico completo (estimado):** 9.299 tokens
- **Economia:** 79.5%

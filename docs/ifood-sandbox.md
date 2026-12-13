# Conectar o sandbox do iFood e caminho da homologação

## Situação

- Conta no Portal do Desenvolvedor criada como **Profissional**, com o CNPJ
  do MEI vinculado e objetivo de empresa de software declarado.
- CNAE registrado no portal: **6190-6/99** (outras atividades de
  telecomunicações), aceito no cadastro. Isso libera o sandbox; a
  homologação continua sendo etapa posterior, com o aplicativo completo.
- Categoria do aplicativo: **Logística**. Módulos: **Autenticação, Ordem,
  Eventos e Comerciante**.

## Dois modos de autenticação

- **Distribuído (modelo de produção multi-loja):** cada loja autoriza o
  aplicativo no Portal do Parceiro e o RotaCerta guarda o refresh token
  daquela loja (cifrado). É o caminho do botão **Conectar loja ao iFood**
  nas Configurações. Credencial de aplicativo Distribuído **não** autentica
  sozinha (`client_credentials` é recusado) — por isso o "Testar conexão"
  direto falhava com o app de teste Distribuído.
- **Centralizado:** o sistema usa só a credencial do aplicativo
  (`client_credentials`). Serve para operação própria e para o teste rápido
  de conexão/listagem de lojas autorizadas, que continua funcionando.

## Como conectar uma loja (Distribuído) e testar no sandbox

1. No Portal do Desenvolvedor, abrir **Meus Apps**, entrar no aplicativo de
   teste **Distribuído** e copiar `client_id` e `client_secret`. (Uma vez
   só: é a credencial do RotaCerta, vale para todas as lojas.)
2. Colar as credenciais só no servidor — nunca por chat, print ou commit.
   No ambiente hospedado: **Render → serviço `rotacerta-teste` →
   Environment**, variáveis `IFOOD_CLIENT_ID` e `IFOOD_CLIENT_SECRET`.
   Salvar; o Render reinicia o serviço. (`GET /api/saude` passa a mostrar
   `ifoodLigado: true`.) Localmente, elas vivem só no `.env` ignorado pelo git.
3. No painel da loja, abrir **Configurações → Integração iFood** e tocar em
   **Conectar loja ao iFood**. O servidor pede um código de vínculo
   (`POST /authentication/v1.0/oauth/userCode`, só com o `clientId`) e a tela
   mostra o `userCode` (ex.: `ABCD-EFGH`), o link do Portal do Parceiro
   (`verificationUrlComplete`) e o prazo (documentação: 600s = 10 minutos).
   O `authorizationCodeVerifier` fica só no servidor, cifrado e com a mesma
   expiração.
4. Abrir o link **logado como a loja** no Portal do Parceiro, conferir o
   código e tocar em **Autorizar**. O portal mostra um
   `authorizationCode`: copiar, voltar ao RotaCerta, colar no campo e tocar
   em **Já autorizei**. O servidor troca o código
   (`POST /authentication/v1.0/oauth/token`,
   `grantType=authorization_code` + `authorizationCodeVerifier`) por
   access token (documentação: 6h) + refresh token daquela loja.
5. O refresh token é guardado **cifrado** (AES-256-GCM,
   `DATA_ENCRYPTION_KEY`); o access token vive só em cache de memória e é
   renovado com `grantType=refresh_token` antes de vencer. Com o token da
   loja, o servidor lista `GET /merchant/v1.0/merchants`: se a autorização
   cobre **uma** loja, o `merchantId` é vinculado automaticamente; se cobre
   **várias**, o administrador escolhe na tela qual delas é esta loja do
   RotaCerta (só entra loja que está na autorização; o mesmo `merchantId`
   em duas lojas do RotaCerta é recusado).
6. Chamadas da loja (eventos/polling, detalhes, `readyToPickup`,
   `dispatch`, `verifyDeliveryCode`) usam o token **daquela loja**; loja
   sem autorização distribuída segue no modo centralizado atual.
   Pronto/despacho avisam o iFood em melhor
   esforço quando o pedido tem `ifoodOrderId`, **em segundo plano**: a
   resposta ao painel sai assim que a operação local grava, sem esperar
   a latência do iFood (era a lentidão percebida ao despachar; a tela
   mostra "Despachando…" e depois "avisando o iFood…"). Falha fica na
   auditoria/diagnóstico e não desfaz a operação local.
   A **ingestão de pedidos** está ligada (`src/ifood/ingestao.ts`): com as
   credenciais no servidor, o polling consulta eventos a cada **30s**
   (mínimo oficial, nunca mais rápido) para cada loja conectada
   (Distribuído) e/ou para as lojas com `merchantId` vinculado no modo
   centralizado (filtro `x-polling-merchants`). O webhook passa pelo
   **mesmo caminho idempotente**: repetição de evento não duplica pedido
   (chave: `ifoodOrderId`) e o acknowledgment só é enviado dos eventos
   processados e persistidos — se os detalhes ainda não estiverem
   disponíveis (404 logo após o `PLACED`, por exemplo) ou a API falhar, o
   evento volta no próximo polling. Erro/429 entra em backoff exponencial
   (respeitando `Retry-After`), sem martelar a API nem travar o servidor.
   - `PLACED`/`PLC`: busca os detalhes (`GET /order/v1.0/orders/{id}`) e
     cria o pedido como **Aguardando confirmação** no painel, com código
     de exibição (`displayId`), cliente, endereço + coordenadas, itens,
     pagamento (online × cobrar na entrega, troco quando houver),
     observações e bebida sugerida. A confirmação continua como a loja
     já faz (Gestor/PDV) — o RotaCerta não confirma em duplicidade.
   - `CONFIRMED`/`CFM`: libera o pedido para despacho. `READY_TO_PICKUP`/
     `RTP`: marca pronto. `CANCELLED`/`CAN`: cancela; se já despachado,
     vira devolução pendente com a decisão de pagamento da rota
     (integral/metade/nenhum) já existente.
   - `CONCLUDED`/`CON` (e o equivalente terminal `DELIVERED`): **encerra o
     pedido interno** — sai da fila ativa e vai para o histórico como
     entregue/concluído. Se estava despachado com motoboy, a taxa da rota
     é lançada **uma vez** no faturamento dele (entrega confirmada fora
     do app ou por timeout do iFood); se já tinha sido entregue pelo
     motoboy, nada é lançado de novo. Se concluiu **sem despacho local**
     (aguardando/confirmado/pronto, ou despachado fora do RotaCerta sem
     motoboy), encerra sem taxa — ninguém fez rota aqui — e fica marcado
     `conclusaoIfood.semDespacho`. Sobre pedido já cancelado/devolução
     pendente/devolvido, a conclusão só é registrada: **não regride** o
     status nem apaga a decisão de pagamento pendente. Repetição do
     evento é idempotente (sem duplicar pedido nem lançamento).
     **Status dos detalhes manda:** se a consulta aos detalhes já mostra
     o pedido concluído/cancelado (ex.: evento antigo `PLACED` com
     `orderStatus: CONCLUDED`), ele nasce/fica encerrado e **não aparece
     na fila de logística**. E a cada ciclo o polling **reconcilia** os
     pedidos ainda ativos aqui (detalhes no máximo 1x a cada 2 min por
     pedido): quem concluiu no Gestor sem o evento terminal chegar é
     encerrado na sincronização e sai da fila — **independente do estágio
     local** (aguardando, confirmado, pronto ou despachado/em rota) e das
     duas telas ativas (painel de logística e tela do motoboy), inclusive
     pedidos já presos nesse estado. Se o motoboy digitar o código de um
     pedido que o iFood já concluiu, a recusa do iFood **não** conta como
     código errado: o sistema confere os detalhes, reconcilia na hora,
     remove da tela dele e avisa "já estava concluído no iFood". Código
     correto aceito também remove o pedido da tela do motoboy na mesma
     resposta, sem esperar refresh.
     **Limite real dos detalhes:** a lista oficial de campos dos
     detalhes do pedido não inclui status — a resposta pode vir sem
     `orderStatus`/`status`. Nesse caso a reconciliação registra
     diagnóstico sanitizado (`ifood.reconciliacao_sem_remocao`, só nomes
     de campos) e quem destrava é: recusa de inelegibilidade do
     `verifyDeliveryCode` (404/409/412 ou mensagem de já
     concluído/verificado), que reconcilia e remove sem contar código
     errado; ou a **saída manual de emergência** da loja — botão
     "Remover da fila (pedido preso)" no card despachado, com
     confirmação, auditoria, taxa uma vez e sem chamar o iFood. Usar
     só quando o pedido já foi concluído/cancelado fora do app (ex.:
     código digitado no Portal do Parceiro). Motoboy não pode usar.
   - Demais eventos oficiais tratados/registrados: `DISPATCHED`/`DSP`
     feito fora do RotaCerta tira o pedido da fila de despacho (sem
     inventar motoboy/valor); `DELIVERY_RETURNED_TO_ORIGIN`/`DRDO` baixa
     a devolução preservando a decisão pendente; rastreamento e
     informativos (`ASSIGN_DRIVER`, `GOING_TO_ORIGIN`,
     `ARRIVED_AT_ORIGIN`, `COLLECTED`, `ARRIVED_AT_DESTINATION`,
     `DELIVERY_RETURNING_TO_ORIGIN`, `DELIVERY_RETURN_CODE_REQUESTED`,
     `RECOMMENDED_PREPARATION_START`, `DELIVERY_GROUP_ASSOCIATED`) são
     registrados no pedido e auditados uma vez por código, sem mudar
     status. `HANDSHAKE_DISPUTE`/`HANDSHAKE_SETTLEMENT` e
     `CANCELLATION_REQUESTED`/`_FAILED` também são registrados após a
     entrega (negociação pós-entrega). `ORDER_PATCHED`/
     `DELIVERY_ADDRESS_CHANGE_REQUESTED` atualizam os dados e os itens
     estruturados do pedido.
   - **Cancelamento de pedido do iFood** (botão Cancelar no card, inclusive
     em Aguardando confirmação): o painel busca os motivos válidos daquele
     pedido (`GET /order/v1.0/orders/{id}/cancellationReasons`), mostra em
     linguagem clara e envia a escolha com o token certo da loja
     (`POST .../requestCancellation` com `{reason: "<código>"}`). **202 =
     solicitação aceita, não cancelado**: o card mostra "cancelamento
     solicitado" e só o evento `CANCELLED` cancela de verdade (após o
     despacho, devolução pendente + decisão de pagamento da rota, como
     antes). `CANCELLATION_REQUEST_FAILED` marca recusado com o motivo e
     permite tentar de novo; `HANDSHAKE_DISPUTE`/`HANDSHAKE_SETTLEMENT`
     (negociação aberta pelo cliente) aparece como aguardando negociação,
     com prazo — a resposta é dada no Gestor/Portal do Parceiro. Erro da
     API (prazo excedido, já em andamento, sem política de cancelamento)
     vira mensagem específica na tela e registro sanitizado no log de
     diagnóstico, nunca erro genérico. Pedido manual/local continua
     cancelando só no RotaCerta, como antes.
     **Seleção de itens:** motivo que exige indicar os itens (503 item
     indisponível, flag da API quando presente, ou 400 do iFood pedindo
     itens) mostra no modal a lista de itens do pedido com checkbox —
     todos marcados por padrão, desmarcar gera cancelamento parcial.
     Os itens estruturados vêm dos detalhes oficiais (`items[]` com
     `id`/`uniqueId`/`externalCode`/`quantity`/`index`, guardados na
     ingestão; pedido antigo busca os detalhes ao abrir o modal) e são
     validados no servidor (pertencem ao pedido, sem duplicidade,
     quantidade ≤ a do pedido) antes de enviar
     `{reason, items: [{id, uniqueId, externalCode, quantity, index}]}`
     no `requestCancellation`. Motivo que não exige itens não força a
     seleção nem envia `items`. Sem nenhum item marcado, o envio é
     bloqueado na tela e no servidor (400 local, sem chamar o iFood).
     **Só a loja cancela:** administrador/despachante solicitam;
     motoboy recebe **403** no servidor em `cancelar`,
     `motivos-cancelamento` e `decidir-pagamento-cancelamento` (iFood e
     manual/local, web e API local do APK) e a visão do motoboy não tem
     botão de cancelar.
   - **Botão "Atualizar pedidos"** (aba Pedidos): força uma verificação
     imediata da loja no iFood, além do polling automático de 30s,
     respeitando o intervalo oficial de 30s entre consultas e o backoff
     de falhas/429 (clique dentro da janela só avisa quanto aguardar).
     A tela mostra "Atualizando…/Atualizado às HH:MM" e o refresh
     preserva seleção, rolagem, texto digitado e modal aberto.
   - O **simulador de pedido de teste saiu da interface** e fica desligado
     no hospedado (`PERMITIR_SIMULADOR=0` no `render.yaml`; em produção o
     endpoint responde 403 mesmo se a variável for ligada). Só existe
     para desenvolvimento local, sem botão no painel.
   - Loja desativada pela plataforma: evento só auditado e confirmado
     (ack), nenhum pedido criado. `merchantId` desconhecido: auditado e
     ignorado com segurança.
   - Em **Configurações → Integração iFood** aparece a sincronização da
     loja: última verificação, último pedido recebido e erro recente em
     linguagem simples (sem segredos), com a causa provável quando
     conhecida (ex.: refresh recusado 401 → reconectar; 403 no polling →
     token sem permissão para o merchantId; 429 → aguardar; 5xx → iFood
     instável).
   - **Diagnóstico da integração** (só administrador, mesma página): log
     das falhas recentes — autenticação/refresh, polling, detalhes, ack,
     pronto/despacho/confirmação de entrega e webhook — com data/hora,
     operação, endpoint, status HTTP e código/mensagem **sanitizados**
     que o iFood devolveu, tentativa e repetições. Botão **Copiar
     diagnóstico** gera texto pronto para mandar ao suporte, sem senhas,
     tokens, códigos de autorização ou dados do cliente (a sanitização
     remove qualquer um deles mesmo se a API ecoar no erro). Retenção:
     últimos **200 erros por loja**; erro idêntico repetido em até
     10 minutos só incrementa o contador de repetições. O painel da
     plataforma mostra, por loja, um indicador do erro mais recente.
   - Com a loja conectada (Distribuído), o botão **Testar conexão** vira
     **Verificar sincronização**: confere token da loja + merchantId
     entre as autorizadas, sem o erro confuso do teste centralizado.
7. **Desconectar** (Configurações) apaga os tokens e qualquer vínculo
   pendente. O `merchantId` é **mantido** de propósito, para rotear
   webhooks e reconectar sem redescobrir o ID. Revogar de verdade também
   pode ser feito pelo dono no Portal do Parceiro (documentação: só quem
   autorizou revoga); se o refresh for recusado, a tela passa a pedir
   reconexão.
8. Se o portal pedir URL de webhook, cadastrar
   `https://<serviço>/api/ifood/webhook` (a página de Configurações mostra
   a URL completa com botão de copiar) e criar `IFOOD_WEBHOOK_SECRET` no
   Render com o mesmo segredo cadastrado no portal.
9. Gerar um **pedido de teste**: no **Portal do Desenvolvedor**, abrir
   **Testes → Gerar pedido de teste**, selecionar a loja de teste (a mesma
   que está online/conectada) e confirmar. Em até **~30s** (próxima
   verificação do polling) o pedido aparece na aba **Pedidos** do painel
   como **Aguardando confirmação**; confirme do jeito que a loja já faz
   (Gestor/PDV/app da loja) e ele libera para despacho. Alternativa
   manual: pedir pelo aplicativo do iFood com o **usuário de teste**,
   usando o endereço de teste **Ramal Bujari, 100** (endereço que a
   documentação oficial indica para pedidos de teste), com a loja de
   teste online.
10. Validar o fluxo: pedido aparece no painel → confirmar na loja →
    pronto → despacho (avisa o iFood) → motoboy confirma com o código do
    cliente. Se não aparecer, olhar **Configurações → Integração iFood**:
    última verificação, último pedido recebido e erro recente dizem onde
    parou (loja não conectada, credencial recusada, merchantId de outra
    loja etc.).

### Fontes (documentação pública oficial, consultadas em 12/12/2026)

- Fluxo para aplicativos distribuídos (userCode, verifier, URLs,
  `expiresIn` 600, token `authorization_code`/`refresh_token`, access
  token de 6h, revogação só por quem autorizou):
  https://developer.ifood.com.br/pt-BR/docs/guides/modules/authentication/distributed.md
- Solicitar acessos (distribuído: gerar `userCode`, fornecer
  `verificationUrlComplete`, dono autoriza e recebe `authorizationCode`,
  copiar para o sistema e autenticar em `/oauth/token`; centralizado:
  solicitação pela aba Permissões):
  https://developer.ifood.com.br/pt-BR/docs/getting-started/first-steps/request-access
- Eventos de pedido (estrutura `id/code/fullCode/orderId/merchantId`,
  `PLC=PLACED`, `CFM=CONFIRMED`, `RTP=READY_TO_PICKUP`, `CAN=CANCELLED`):
  https://developer.ifood.com.br/pt-BR/docs/guides/modules/order/events.md
  Catálogo completo consultado em 12/12/2026 na mesma página:
  `DSP=DISPATCHED`, `CON=CONCLUDED` (arquivar pedido), `CAR/CARF`,
  `ADR=ASSIGN_DRIVER`, `GTO=GOING_TO_ORIGIN`, `AAO=ARRIVED_AT_ORIGIN`,
  `CLT=COLLECTED`, `AAD=ARRIVED_AT_DESTINATION`,
  `DRGO=DELIVERY_RETURNING_TO_ORIGIN`, `DRDO=DELIVERY_RETURNED_TO_ORIGIN`,
  `DRCR=DELIVERY_RETURN_CODE_REQUESTED`, `HSD/HSS`, `OPA=ORDER_PATCHED`,
  `DAR=DELIVERY_ADDRESS_CHANGE_REQUESTED`,
  `RPS=RECOMMENDED_PREPARATION_START`, `DGAC=DELIVERY_GROUP_ASSOCIATED`,
  `PRS/SPS/SPE`. `DELIVERED` aparece como estado terminal no guia de
  implementação (FOOD_SELF_SERVICE):
  https://developer.ifood.com.br/pt-BR/docs/guides/modules/order/workflow
- Cancelamento (motivos por pedido, códigos 501–512, `requestCancellation`
  com `{reason}`, 202 ≠ cancelado, erros 400 `InvalidParameter`/
  `OrderExceededCancellationDeadline`/`OrderHasACancellationInProgress`,
  404 `OrderNotFound`, 204 sem política; cancelamento parcial gera
  `ORDER_PATCHED`):
  https://developer.ifood.com.br/en-US/docs/food/guides/modules/order/cancellation
  e endpoints: https://developer.ifood.com.br/en-US/docs/food/guides/modules/order/endpoints
  **A documentação pública não documenta campo de itens no
  `requestCancellation`** — só `{reason}`. O formato de item enviado
  (`items[]` com `id`, `uniqueId`, `externalCode`, `quantity`, `index`)
  segue o `Item` documentado para cancelamento parcial na plataforma de
  negociação (https://developer.ifood.com.br/pt-BR/docs/guides/modules/order/handshake-platform)
  e os campos de `items[]` dos detalhes do pedido
  (https://developer.ifood.com.br/pt-BR/docs/guides/modules/order/details/?category=FOOD).
  Validar no sandbox real se o 503 aceita esse corpo; se o iFood
  responder 400, a tela mostra a mensagem específica, revela a seleção
  de itens para reenviar e o diagnóstico guarda código/mensagem
  sanitizados para ajustar o formato com evidência.
- Guia de implementação do módulo Order (polling a cada 30s, ack só do
  que foi processado, detalhes podem dar 404 logo após o `PLACED` e
  pedem nova tentativa):
  https://developer.ifood.com.br/pt-BR/docs/guides/modules/order/workflow
- Polling de eventos (módulo Events): endpoint oficial
  `GET https://merchant-api.ifood.com.br/events/v1.0/events:polling`
  (200 lista / 204 vazio, 30s, header `x-polling-merchants` opcional até
  500 merchants no token e máx. 100 IDs por header, **403** quando o
  token não tem permissão para algum merchant do header, com
  `unauthorizedMerchants` na resposta) e acknowledgment
  `POST /events/v1.0/events/acknowledgment` com array `[{id}]`:
  https://developer.ifood.com.br/pt-BR/docs/guides/modules/events/polling-overview.md
  A página de endpoints do módulo Order ainda documenta os caminhos
  legados `/order/v1.0/orders:polling` e
  `/order/v1.0/orders:acknowledgment` (`{acknowledgedEventIds}`):
  https://developer.ifood.com.br/en-US/docs/food/guides/modules/order/endpoints
  O código usa o endpoint oficial de Events e só tenta o legado se o
  oficial responder 404/405, registrando os dois status no diagnóstico
  se ambos falharem.
- Refresh do Distribuído confirmado na documentação:
  `POST /authentication/v1.0/oauth/token` form-urlencoded com
  `grantType=refresh_token`, `clientId`, `clientSecret` e `refreshToken`
  (mesma fonte do fluxo distribuído acima).
- Detalhes do pedido (`displayId`, cliente, `phone.localizer`, itens e
  opções, `payments.prepaid/pending/methods/cash.changeFor`,
  `delivery.observations`, `deliveryAddress` + coordenadas):
  https://developer.ifood.com.br/pt-BR/docs/guides/modules/order/details/?category=FOOD

### Incertezas a confirmar com credenciais reais no sandbox

- A documentação diz que a resposta do token traz um refresh token, mas a
  tabela de campos dela não lista o nome do campo. O código aceita
  `refreshToken` e, como reserva, `refresh_token`; se nenhum vier, a
  conexão falha com mensagem clara em vez de fingir que conectou.
- Não está documentado se o refresh token **gira** a cada renovação nem
  qual é a validade dele. O código guarda o novo se vier um, mantém o
  atual se não vier, e marca "precisa reconectar" se a renovação for
  recusada.
- O formato/status exato do erro de `authorizationCode` errado ou vencido
  não está documentado; qualquer 4xx vira orientação para conferir o
  código e gerar um novo.
- A ingestão (polling + webhook → pedido interno) está implementada e
  testada com mock; falta a validação com o pedido de teste real do
  sandbox (formato exato da resposta de polling e dos detalhes na conta
  do Daniel). O código aceita polling como lista direta ou
  `{ events: [...] }` e 204 sem eventos. Em 12/12/2026 a loja de teste
  conectou (merchantId vinculado), mas a sincronização registrou erro
  genérico sem detalhe — foi o que motivou o log de diagnóstico: na
  próxima falha, operação/endpoint/status/código/mensagem do iFood
  ficam gravados e visíveis em Configurações. Causas prováveis
  tratadas nessa rodada: caminho de polling/ack divergente entre as
  páginas oficiais (Events × Order — agora oficial com fallback legado
  só em 404/405) e `Content-Type` enviado em GET sem corpo (removido). Os detalhes não trazem um
  código de confirmação do cliente separado — só o localizador do 0800
  (`customer.phone.localizer`), guardado cifrado e nunca exibido; nada é
  inventado.

## Confirmação de entrega (verifyDeliveryCode)

Quem valida o código é o iFood. O motoboy digita o código que o cliente
informa na entrega e o servidor envia **exatamente esse código**:

`POST /order/v1.0/orders/{id}/verifyDeliveryCode` com `{ "code": "..." }`
e o token da loja (distribuído) ou do aplicativo (centralizado).

- Código certo: `200 { "valid": true }`, o iFood conclui o pedido e só
  então marcamos entregue e lançamos a taxa da rota (uma vez).
- Código errado: erro do iFood (400/422 — confirmado em teste real no
  Portal do Parceiro em 12/12/2026: só o código correto, no teste 9999,
  é aceito). O pedido continua em rota, o motoboy vê "código recusado
  pelo iFood, confira com o cliente", a tentativa fica persistida no
  pedido e após 5 erros há bloqueio temporário de 15 min com orientação
  de falar com a loja. A recusa entra no log de diagnóstico sanitizado,
  **sem** gravar o código digitado.
- API fora/token/estado inválido (404/409/412/5xx): não entrega e não
  conta como código errado. Se os detalhes mostrarem o pedido já
  `CONCLUDED` por outro caminho, reconciliamos sem duplicar a taxa.
- O localizador (`customer.phone.localizer`) é só referência/0800:
  guardado cifrado, nunca exibido e **nunca** enviado como código de
  entrega.
- Pedido manual/local: a loja pode cadastrar um código do cliente no
  lançamento; a conferência é local, com o mesmo erro/limite. Sem código
  cadastrado, o digitado fica como prova interna.

Fontes oficiais consultadas em 12/12/2026:
- https://developer.ifood.com.br/en-US/docs/food/guides/modules/order/workflow
  (seção "Confirm delivery": `verifyDeliveryCode` com `{code}`, resposta
  `200 {valid:true}`, conclusão automática após validar; localizador é
  referência para imprimir na nota)
- https://developer.ifood.com.br/pt-BR/docs/guides/modules/logistics/best-practices-troubleshooting.md
  (código inválido 400 / não confere 422; pedir o código de novo ao cliente)
- https://developer.ifood.com.br/en-US/docs/guides/modules/logistics/introduction
  (tabela de erros: 409 estado inválido, 412 pedido inelegível, 422
  código incorreto)

## Regras que não quebramos

- Só API oficial. Nada de automatizar o site de confirmação de entrega
  nem raspar o Gestor de Pedidos.
- A confirmação do pedido no iFood continua como a loja já faz hoje;
  nosso sistema é só de logística, sem confirmar em duplicidade.
- Dados do cliente só para a entrega (LGPD); detalhes do pedido ficam
  disponíveis na API por 7 dias.
- Cancelamentos tratados corretamente (excessos penalizam a loja);
  leitura de eventos sempre confirmada; polling no intervalo recomendado
  (30s) ou webhook HTTPS com validação de assinatura.

## Homologação (produção)

1. Aplicativo completo e funcional (painel + motoboy + API).
2. Conta Profissional com CNPJ e CNAE de tecnologia aceito.
3. Submeter à homologação do iFood (checklist inclui verificação de
   código de entrega, tratamento de cancelamentos e tempos de resposta).
4. Aprovado: criar app de produção e cada loja real autoriza o acesso
   aos pedidos dela individualmente.
5. API e homologação são gratuitas; custos são só de operação
   (servidor, domínio, Play Store se publicar o APK).

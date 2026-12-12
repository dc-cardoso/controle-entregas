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
   Pronto/despacho/confirmação de entrega já avisam o iFood em melhor
   esforço quando o pedido tem `ifoodOrderId` (falha fica na auditoria e
   não desfaz a operação local).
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
9. Gerar um **pedido de teste** para essa mesma loja de teste no
   **simulador/sandbox do Portal do Desenvolvedor** — dentro do aplicativo
   de teste, na área de testes/simulador de pedidos. Os nomes exatos dos
   menus podem mudar no portal; confira na tela. O pedido deve aparecer na
   aba Pedidos do painel.
10. Validar o fluxo: evento de pedido → detalhes (endereço + coordenadas,
    pagamento, localizador) → pronto → despacho → confirmação de entrega.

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
- Falta ligar o laço de polling/webhook ao domínio (mapear eventos para
  pedidos internos) quando o sandbox estiver ativo — as chamadas por loja
  já existem em `src/ifood/conexao.ts`.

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

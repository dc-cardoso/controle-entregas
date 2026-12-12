# Conectar o sandbox do iFood e caminho da homologação

## Situação

- Conta no Portal do Desenvolvedor criada como **Profissional**, com o CNPJ
  do MEI vinculado e objetivo de empresa de software declarado.
- CNAE registrado no portal: **6190-6/99** (outras atividades de
  telecomunicações), aceito no cadastro. Isso libera o sandbox; a
  homologação continua sendo etapa posterior, com o aplicativo completo.
- Categoria do aplicativo: **Logística**. Módulos: **Autenticação, Ordem,
  Eventos e Comerciante**.

## Como ligar o sandbox e testar o merchantId direto na loja

1. No Portal do Desenvolvedor, abrir **Meus Apps**, entrar no aplicativo de
   teste **Distribuído** (é o modelo em que cada loja autoriza o aplicativo;
   o Centralizado é para operação própria) e copiar `client_id` e
   `client_secret`.
2. Colar as credenciais só no servidor — nunca por chat, print ou commit.
   No ambiente hospedado: **Render → serviço `rotacerta-teste` →
   Environment**, variáveis `IFOOD_CLIENT_ID` e `IFOOD_CLIENT_SECRET`.
   Salvar; o Render reinicia o serviço. (`GET /api/saude` passa a mostrar
   `ifoodLigado: true`.) Localmente, elas vivem só no `.env` ignorado pelo git.
3. No painel da loja, abrir **Configurações → Integração iFood** e tocar em
   **Testar conexão com o iFood**. O servidor autentica e consulta
   `GET /merchant/v1.0/merchants`, listando as **lojas autorizadas** para o
   aplicativo (só nome + ID; token e segredos nunca chegam à tela).
4. Na loja de teste certa, tocar em **Usar este ID** — o campo `merchantId`
   é preenchido — e depois em **Salvar**. A loja já vinculada aparece com o
   selo **vinculado**. Não é preciso caçar o ID no portal.
   - Lista vazia = nenhuma loja autorizou o aplicativo ainda: autorizar a
     loja de teste para o aplicativo Distribuído no Portal do
     Desenvolvedor e testar de novo.
   - Credencial recusada = conferir se `client_id`/`client_secret` do app
     Distribuído foram colados corretamente no Render.
5. Se o portal pedir URL de webhook, cadastrar
   `https://<serviço>/api/ifood/webhook` (a página de Configurações mostra
   a URL completa com botão de copiar) e criar `IFOOD_WEBHOOK_SECRET` no
   Render com o mesmo segredo cadastrado no portal.
6. Gerar um **pedido de teste** para essa mesma loja de teste no
   **simulador/sandbox do Portal do Desenvolvedor** — dentro do aplicativo
   de teste, na área de testes/simulador de pedidos. Os nomes exatos dos
   menus podem mudar no portal; confira na tela. O pedido deve aparecer na
   aba Pedidos do painel.
7. Validar o fluxo: evento de pedido → detalhes (endereço + coordenadas,
   pagamento, localizador) → pronto → despacho → confirmação de entrega.

A camada `src/ifood/cliente.ts` já implementa, contra a documentação
oficial: OAuth `client_credentials` com renovação antecipada, listagem de
lojas autorizadas (`/merchant/v1.0/merchants`), polling de eventos +
acknowledgment, detalhes do pedido, `readyToPickup`, `dispatch` (entrega
própria) e `verifyDeliveryCode` (código = localizador).
Falta ligar o laço de polling/webhook ao domínio quando o sandbox estiver
ativo, mapeando eventos para pedidos internos (confirmado/cancelado etc.).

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

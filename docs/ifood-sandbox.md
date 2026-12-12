# Conectar o sandbox do iFood e caminho da homologação

## Situação

- Conta no Portal do Desenvolvedor criada como **Profissional**, com o CNPJ
  do MEI vinculado e objetivo de empresa de software declarado.
- CNAE registrado no portal: **6190-6/99** (outras atividades de
  telecomunicações), aceito no cadastro. Isso libera o sandbox; a
  homologação continua sendo etapa posterior, com o aplicativo completo.
- Categoria do aplicativo: **Logística**. Módulos: **Autenticação, Ordem,
  Eventos e Comerciante**.

## Como ligar o sandbox (quando houver credenciais)

1. No Portal do Desenvolvedor, abrir **Meus Apps** e pegar `client_id` e
   `client_secret` do **app de teste**.
2. Passar as credenciais pelo **cofre seguro** — nunca por chat, print ou
   commit. No servidor, elas vivem só no `.env` (ignorado pelo git):

   ```
   IFOOD_CLIENT_ID=...
   IFOOD_CLIENT_SECRET=...
   ```

   No ambiente hospedado, essas variáveis vão no **Render → serviço →
   Environment** (nunca no app, nunca por chat). O `merchantId` da loja de
   teste **não** é variável de ambiente: ele é por loja e fica no painel,
   em **Configurações → Integração iFood** (com status, botão **Testar
   conexão** e a URL do webhook `https://<serviço>/api/ifood/webhook` para
   cadastrar no portal, junto do `IFOOD_WEBHOOK_SECRET`).

3. Reiniciar a API: `GET /api/saude` passa a mostrar `ifoodLigado: true`.
4. No portal, menu **Testes → Gerar pedido de teste** na loja de teste.
5. Validar o fluxo: evento de pedido → detalhes (endereço + coordenadas,
   pagamento, localizador) → pronto → despacho → confirmação de entrega.

A camada `src/ifood/cliente.ts` já implementa, contra a documentação
oficial: OAuth `client_credentials` com renovação antecipada, polling de
eventos + acknowledgment, detalhes do pedido, `readyToPickup`, `dispatch`
(entrega própria) e `verifyDeliveryCode` (código = localizador).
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

# Checklist de segurança e dados — homologação iFood

Para a homologação da categoria **Logística** (módulos Autenticação, Ordem,
Eventos e Comerciante). Base: `docs/seguranca.md` e `docs/ifood-sandbox.md`.

## Conta e aplicação

- [x] Conta de desenvolvedor **Profissional** com CNPJ vinculado e CNAE
      6190-6/99 aceito no cadastro do portal (11/12/2026).
- [ ] Aplicativo completo e funcional no sandbox (fluxo abaixo) antes de
      pedir homologação.
- [ ] Cada loja real autoriza o acesso aos próprios pedidos após a
      homologação; `merchantId` guardado por loja.

## Credenciais e segredos

- [x] `client_id`/`client_secret` só em variáveis de ambiente do servidor;
      nunca no código, repositório, painel ou APK.
- [x] Token OAuth obtido e mantido só no servidor, renovado antes de vencer.
- [x] Segredos de sessão e chave de criptografia fora do banco e do repo;
      produção recusa subir sem eles.
- [ ] Rotacionar credenciais se qualquer pessoa com acesso sair do projeto.

## Dados do cliente (LGPD)

- [x] Uso restrito à entrega: nome, endereço, coordenadas, itens,
      observações e forma de pagamento.
- [x] Localizador cifrado em repouso, usado só pelo servidor, nunca
      exibido ao motoboy ou no painel.
- [x] Código do cliente registrado como prova interna, cifrado, nunca
      exibido nem logado.
- [x] Retenção: anonimização de pedidos encerrados após 90 dias; chat
      apagado após 180 dias; expurgo automático e sob demanda.
- [x] Isolamento multi-loja testado (loja não acessa dados de outra nem
      forçando IDs); autorização por perfil em todas as rotas.
- [x] Política de privacidade pública e termos antes de lojas reais (v1.28: /termos e /privacidade versionados, aceite obrigatório registrado; preencher controlador/encarregado e revisão por advogado continuam pendentes — docs/privacidade-e-termos.md)
      (texto a aprovar com orientação jurídica).
- [ ] Canal para pedidos do titular (acesso/exclusão) definido.

## Segurança da aplicação

- [x] Senhas scrypt + política + bloqueio de login + rate limiting.
- [x] Sessões opacas com hash no banco, cookie httpOnly/SameSite/Secure,
      renovação silenciosa (30 dias de inatividade com "manter conectado",
      padrão; 12h sem), rotação diária do token com graça de 24h sem
      recascata e detecção de reuso após a graça, sessão do serviço de
      eventos separada, revogação imediata (logout, sair de todos,
      troca de senha, desativação/bloqueio); proteção CSRF.
- [x] HTTPS + HSTS, headers de segurança, CORS por lista de origens.
- [x] Consultas SQL parametrizadas; validação de entrada; limite de
      payload; escape anti-XSS nas telas.
- [x] Webhook com assinatura HMAC obrigatória (desligado sem segredo).
- [x] Auditoria de ações sensíveis sem dados sensíveis; logs limpos.
- [x] Runtime só `pg` (+ `esbuild` no build), lockfile, Node 24 LTS.
- [x] CI no GitHub publicado (`.github/workflows/ci.yml`, criado
      pelo dono pela interface em 24/12/2026) com OSV-Scanner,
      Gitleaks, typecheck, testes e PostgreSQL real a cada push.
      Falta só o deploy depender do CI verde (proteção de branch /
      auto-deploy no painel, passo do dono).
- [ ] 2FA nas contas Render/Neon/GitHub do responsável (operação).
- [ ] Backup testado: restaurar um backup do Neon/exportação em ambiente
      separado ao menos uma vez.

## Fluxo funcional para demonstrar no sandbox

1. Loja conecta pelo fluxo distribuído (Conectar loja ao iFood: código de
   vínculo, autorização no Portal do Parceiro, código colado no painel,
   merchantId vinculado) e o pedido de teste gerado no portal cai no
   painel da loja certa, com o token daquela loja.
2. Despacho na nossa aplicação avisa o iFood (pronto + dispatch oficiais,
   com o token da loja autorizada).
3. Motoboy confirma com o código que o cliente informa na entrega;
   servidor chama `verifyDeliveryCode` com **exatamente esse código**
   (quem valida é o iFood; o localizador nunca é o código). Código
   errado não entrega nem lança taxa, conta tentativa e bloqueia após
   5 erros; código certo conclui e lança a taxa uma vez.
4. Cancelamento chega por evento/webhook, vira devolução com código e
   decisão de pagamento da loja (integral/parcial/nenhum).
5. Faturamento do motoboy confere com as rotas (diária + taxas).

## O que NÃO fazemos (conformidade)

- Não automatizamos o site de confirmação de entrega própria.
- Não raspamos o Gestor de Pedidos nem usamos credenciais de terceiros.
- Não confirmamos o pedido no iFood (a loja confirma como já faz hoje);
  a aplicação é só de logística, do despacho em diante.
- A marca do sistema (RotaCerta) não se apresenta como produto do iFood.

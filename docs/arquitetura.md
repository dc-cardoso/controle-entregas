# Arquitetura

```
┌──────────────┐   ┌──────────────────────────────┐   ┌────────────────┐
│ Painel web   │──▶│           NOSSA API          │◀──│ Visão motoboy  │
│ da loja      │   │  Node.js + TypeScript        │   │ (base do APK)  │
│ /painel      │   │  regras em src/dominio.ts    │   │ /motoboy       │
└──────────────┘   │                              │   └────────────────┘
                   │  src/ifood/cliente.ts        │
                   │  (desligado sem credenciais) │
                   │  PostgreSQL multi-loja       │
                   │  (src/db.ts, transações)     │
                   └──────────────┬───────────────┘
                                  │ API oficial (sandbox/produção)
                                  ▼
                          ┌───────────────┐
                          │     iFood     │  eventos, detalhes,
                          │ Merchant API  │  pronto, despacho,
                          └───────────────┘  verifyDeliveryCode
```

Princípios:
- Painel e motoboy falam **só** com a nossa API. Só ela fala com o iFood.
- A confirmação do pedido no iFood continua como a loja já faz hoje; o
  sistema é só de logística. A ingestão (`src/ifood/ingestao.ts`) recebe
  os eventos por polling de 30s e/ou webhook pelo mesmo caminho
  idempotente: `PLACED` entra como aguardando confirmação, `CONFIRMED`
  libera para despacho, `READY_TO_PICKUP` marca pronto, `CONCLUDED`
  encerra o pedido (taxa da rota uma vez se despachado com motoboy; sem
  taxa se concluiu sem despacho local; sem regressão sobre
  cancelado/devolução) e `CANCELLED` segue a regra de
  devolução/decisão de pagamento. Ack só após persistir.
- Regras de negócio isoladas em `src/dominio.ts`, testáveis sem servidor.
- **PostgreSQL multi-loja** (`src/repos/` por domínio, `src/db.ts`
  barrel reexportando tudo): toda tabela tem `loja_id`, toda
  consulta filtra pela loja do usuário logado, operações críticas em
  transação com trava por loja. Migrations versionadas no código.
- Organização pós-refatoração v1.45: `src/server.ts` monta o gate
  (sessão/CSRF/corpo/aceite/pausa, nesta ordem) e encadeia os
  domínios de `src/rotas/` (publico, auth, plataforma, sessao, loja,
  pedidos, motoboy, chat-financeiro); infra HTTP e visões seguras em
  `src/http/`; telas em `web/*.html` + `web/comum/` + `web/<tela>/`
  (CSS/JS externos, lista fechada de arquivos servidos).
- Segurança em `src/seguranca.ts` + `src/server.ts` (ver `docs/seguranca.md`):
  scrypt, sessões longas com renovação silenciosa e rotação de token,
  autorização por perfil em toda rota, validação,
  rate limiting, campos sensíveis cifrados, auditoria e retenção LGPD.

## Endpoints da nossa API

Autenticação: `POST /api/login` cria sessão longa ("manter conectado" é o
padrão: expira só após 30 dias sem uso; sem manter, 12h sem uso), com
renovação silenciosa a cada uso e rotação diária do token (cookie httpOnly
na web; token Bearer no APK, renovado via header `X-RotaCerta-Novo-Token`).
O token anterior é aceito por **24h de graça** e, dentro da graça,
autentica sem girar de novo (sem cascata); reuso depois da graça
derruba a família inteira da sessão. O serviço Android de eventos
tem sessão própria (escopo só long-poll, `POST /api/sessao/servico-eventos`),
separada da sessão da tela; logout revoga também o serviço, e
bloquear o motoboy na plataforma revoga as sessões dele na hora.
`POST /api/logout`
e `/api/logout/todos` revogam no servidor na hora. Ver `docs/seguranca.md`.
Cadastro de loja nova: `POST /api/lojas/cadastro` (loja + administrador).
Em produção é **fechado por padrão** e só abre com
`CADASTRO_PUBLICO_LOJAS=sempre` (o `render.yaml` declara `nunca`);
fora de produção, `auto` abre até existir o superadministrador.
`GET /api/config-publica` informa se está aberto. Painel da plataforma (`/plataforma`, login em
`POST /api/plataforma/login`, cookie próprio): `GET /api/plataforma/estado`
(lojas + administradores, sem operação interna),
`POST /api/plataforma/lojas` (provisiona com senha temporária),
`POST /api/plataforma/lojas/:id/desativar|reativar` (desativar exige
confirmação + senha e revoga as sessões da loja),
`GET|POST /api/plataforma/lojas/:id/administradores` e
`POST .../administradores/:usuarioId/redefinir-senha|desativar|reativar`,
`POST /api/plataforma/minha-senha|logout|logout/todos`. Senha temporária
bloqueia o uso até a troca (`trocarSenhaObrigatoria`).

| Método e rota | Perfil | O que faz |
|---|---|---|
| `GET /api/saude` | público | liveness rápida sem tocar no banco (`?detalhe=1` também testa o banco) |
| `POST /api/login` | público | login (administrador por e-mail, motoboy por telefone, conta global) |
| `GET /api/estado` | loja | painel do administrador (tudo) |
| `POST /api/loja/aberta` | admin | abrir/fechar a loja (trava da tabela de valores) |
| `POST /api/tabela` | admin | nova versão da tabela (só com loja fechada) |
| `POST /api/motoboys` | admin | cadastrar motoboy (+ login dele) |
| `POST /api/motoboys/:id/ativo` | loja | escala do dia (diária é por turno, na 1ª rota concluída) |
| `POST /api/loja/turnos` | admin | turnos manhã/tarde/noite (horários e valor opcional) |
| `POST /api/pedidos` | loja | lançamento manual de pedido confirmado |
| `POST /api/ifood/atualizar-pedidos` | admin | botão Atualizar pedidos: polling imediato da loja (respeita 30s/backoff) |
| `POST /api/despachar` | loja | despacha pedidos selecionados para um motoboy |
| `POST /api/pedidos/:id/pronto` | loja | marca pronto |
| `POST /api/pedidos/:id/editar` | loja | observação/bebida (só antes do despacho) |
| `POST /api/pedidos/:id/retornar` | loja | desfaz o despacho local (troca de motoboy), sem comunicar o iFood |
| `POST /api/pedidos/:id/solicitar-codigo-devolucao` | motoboy | pede o código de devolução à loja (cai no chat + auditoria) |
| `POST /api/saldos-a-devolver/:id/confirmar` | loja | confirma recebimento do dinheiro/notinha, com nome de quem confirmou (idempotente) |
| `POST /api/pedidos/:id/nao-devolvido` | admin | encerra não devolvido: nenhum/metade/total de desconto (cancela o prazo de 24h) |
| `POST /api/pedidos/:id/gerar-codigo-devolucao` | loja | gera código de devolução (só a loja vê) |
| `POST /api/pedidos/:id/decidir-pagamento-cancelamento` | administrador | decide integral/parcial/nenhum da rota cancelada; só então entra no extrato |
| `POST /api/pedidos/:id/aprovar-localizacao` | admin | aprova/recusa localização corrigida (+ ajuste) |
| `POST /api/pedidos/:id/confirmar-entrega` | motoboy | código do cliente + GPS + valor recebido |
| `POST /api/pedidos/:id/confirmar-devolucao` | motoboy | baixa da devolução com o código da loja |
| `POST /api/pedidos/:id/localizacao-errada` | motoboy | relata e captura localização correta |
| `GET /api/meu` | motoboy | entregas, tabela, extrato, saldo, solicitações e chat dele |
| `POST /api/meu/reordenar` | motoboy | ordem de entrega escolhida por ele |
| `POST /api/meu/localizacao` | motoboy | ping de GPS (só durante o turno) |
| `POST /api/chat` | loja/motoboy | mensagem na conversa loja ↔ motoboy |
| `POST /api/chat/marcar-lido` | loja/motoboy | marca a conversa como lida (bolinha some) |
| `POST /api/financeiro/solicitar` | admin | pedido de pagamento ou vale |
| `POST /api/financeiro/:id/resolver` | motoboy | confirma pagamento / aceita vale (ou recusa) |
| `POST /api/lojas/cadastro` | público* | cria loja + administrador (*rate-limited; desligável) |
| `POST /api/logout` | logado | invalida a sessão no servidor |
| `POST /api/logout/todos` | logado | sair de todos os aparelhos (revoga todas as sessões) |
| `POST /api/minha-senha` | logado | troca a própria senha, derruba outras sessões e gira a atual |
| `POST /api/usuarios` | admin | cria administrador com senha temporária digitada (troca no 1º login) |
| `POST /api/usuarios/:id/redefinir-senha` | admin | reseta p/ nova temporária digitada; sessões caem |
| `POST /api/motoboys` | admin | cadastra motoboy com senha temporária digitada (troca no 1º login) |
| `POST /api/motoboys/:id/redefinir-senha` | admin | reseta p/ nova temporária digitada; sessões caem |
| `GET /api/usuarios` | admin | usuários da loja + sessões ativas (sem tokens) |
| `POST /api/usuarios/:id/sessoes/encerrar` | admin | encerra as sessões do usuário |
| `POST /api/usuarios/:id/desativar` / `reativar` | admin | desativa (confirma senha; bloqueia login e revoga) / reativa |
| `POST /api/motoboys/:id/sessoes/encerrar` | admin | encerra as sessões do motoboy |
| `POST /api/motoboys/:id/desativar` / `reativar` | admin | desativa (confirma senha; fora da escala) / reativa |
| `POST /api/motoboys/:id/diaria` | admin | edita a diária do motoboy |
| `POST /api/admin/exportar` | admin | exporta os dados da própria loja (confirma senha; sem segredos) |
| `POST /api/admin/expurgo` | admin | retenção LGPD sob demanda |
| `POST /api/ifood/webhook` | iFood | eventos com assinatura HMAC obrigatória, processados pelo mesmo caminho idempotente do polling de 30s |
| `POST /api/ifood/testar-conexao` | admin | teste centralizado (credencial do aplicativo) + lojas autorizadas |
| `POST /api/ifood/verificar-sincronizacao` | admin | loja conectada (Distribuído): confere token da loja + merchantId autorizado |
| `POST /api/ifood/conectar/iniciar` · `concluir` · `escolher-loja` · `desconectar` | admin | autorização distribuída por loja (userCode → authorizationCode) |

## Regras resumidas

- Valor da rota: região desenhada que contém o ponto; senão faixa por raio
  (distância loja → coordenadas do cliente). Congelado no despacho com a
  versão da tabela.
- Extrato imutável: diária por turno, taxa, taxa de cancelada, ajuste,
  vale e pagamento são lançamentos. Saldo a receber = lançamentos menos
  valores recebidos pelo motoboy ainda não devolvidos à loja.
- Cancelamento só no painel do iFood (o RotaCerta não solicita): sem
  despacho some; despachado vira devolução com código da loja.
- Observação do logista e marcação de bebida travam no despacho.
- Devolução pendente não bloqueia novas rotas.
- Código de devolução só vai para a loja; localizador e código do cliente
  não vão para tela nenhuma; CPF sempre mascarado e cifrado no banco.
- Pagamento de rota cancelada só entra no extrato após decisão da loja
  (integral/parcial/nenhum).

## Performance (medido em `scripts/bench-performance.ts`, `npm run bench`)

Cenário local fictício (280 pedidos, 800 lançamentos, 400 mensagens,
latência de banco simulada de 10ms/consulta para representar o PostgreSQL
remoto): o gargalo era a gravação — cada operação, inclusive o refresh de
8s do painel/motoboy, apagava e reinseria **todas** as linhas da loja, uma
consulta por linha, segurando a trava da loja (~1.627 consultas e ~19,6s
por refresh; um ciclo de polling com 5 pedidos novos levava ~100s).

Correções aplicadas, sem mudar comportamento de produto nem segurança:

- **Gravação por diferença**: `comLoja` fotografa o estado carregado e
  `salvarLoja` grava só linhas novas/alteradas (upsert em lote) e apaga só
  o que sumiu. Refresh sem mudança = zero escritas.
- **Carregamento em 2 consultas** (loja com trava + coleções agregadas com
  `json_agg`) em vez de 9 sequenciais na mesma conexão.
- **Leitura sem trava** (v1.26): `/api/estado`, `/api/meu`, extrato
  geral, exportação e lista de usuários leem direto do pool, sem
  transação nem `FOR UPDATE` — refresh não enfileira atrás de
  despacho/CHEGUEI/cancelamento (escrita continua em `comLoja`, com
  trava e estado inteiro). Devolução vencida fecha sob trava antes
  da leitura, só quando existe vencida; o job de prazos idem, só nas
  lojas com devolução pendente vencida.
- **Estado v2 enxuto** (header `X-RotaCerta-Estado: 2`, usado pelas telas
  web e pela visão do motoboy do APK): o banco já devolve só pedidos
  ativos + janela de 7 dias e coleções de 30 dias; extrato
  (30/motoboy no painel, 100 no motoboy) e chat (100/motoboy) recentes,
  totais de saldo/rotas/caixa por `SUM` no banco sobre o histórico
  inteiro (idênticos aos de antes). Sem o header (APK antigo), o
  payload completo continua igual, também sem trava. Exportação segue
  completa. Extrato do motoboy paginado por período em
  `GET /api/motoboy/faturamento/:vinculoId?inicio&fim&limite&deslocamento`
  (sem parâmetros = completo; a página traz total do período e o
  saldo do histórico inteiro continua no vínculo).
- **GPS e chat com SQL direto**: localização, enviar mensagem e
  marcar-lido não carregam nem travam a loja; pendência financeira do
  chat é conferida por `SUM`/`COUNT`.
- **gzip** em JSON e HTML; HTML em cache de memória com ETag/304.
- **scrypt assíncrono** N=32768 (medido ~121ms/32MB; ver seguranca.md): login não trava
  mais o event loop nem as outras requisições. Consultas independentes do
  login/estado em paralelo; sessão válida sem rotação devida = 1 consulta
  de leitura, sem transação.
- **iFood**: existência de pedido por consulta pontual com índice (não
  carrega a loja), eventos de pedidos diferentes em paralelo (mesmo pedido
  em ordem), registro de sincronização coalescido por ciclo, token sem
  renovação duplicada, motivos de cancelamento em cache de 60s por
  loja+pedido e despacho avisando em paralelo. Polling continua ≥30s com
  o mesmo backoff/429.
- **Índices** aditivos: migração 9 (merchantId, `ifood_order_id`,
  `(loja_id, criado_em)`, sessões) e migração 22 (leitura enxuta/
  extrato por período: pedidos por status, lançamentos/mensagens por
  motoboy, solicitações por status).
- Refresh de 8s pausa com a aba oculta e retoma ao voltar.

Limitação que **não** é resolvida aqui: no Render free o serviço dorme após
inatividade (cold start de dezenas de segundos no primeiro acesso) e o Neon
free também suspende o compute; o primeiro login após a pausa paga essa
acordada. Mitigação no código: health check sem banco, login sem chamadas
externas e conexões do pool mantidas por 5 min com keep-alive. Eliminar o
cold start exige plano pago (Render/Neon) ou um ping externo periódico —
decisão de custo, não de código.

## Motoboy separado da loja

Separação lógica no mesmo backend, com fronteira por ator:
`/api/loja/*` (administrador), `/api/motoboy/*` (conta global do motoboy)
e `/api/plataforma/*`. Rotas antigas seguem como aliases para o APK já
instalado, sempre com o ator conferido no servidor. O contexto da loja
ativa é resolvido no servidor a partir da conta — o aplicativo nunca
informa a loja como fonte de verdade.

- `contas_motoboy`: conta única (telefone = login, CPF único validado,
  nascimento, endereço e placa — sem CNH, só CPF identifica; dados
  sensíveis cifrados, CPF e
  código também como HMAC para busca/unicidade sem texto claro).
- `motoboys`: vira o **vínculo** conta↔loja (mesmo `id` de antes, então
  pedidos, lançamentos, chat, saldos e diárias não mudam de chave).
  Status: `pendente` (convite), `ativo`, `recusado`, `suspenso`,
  `desligado`. Um vínculo vivo por par loja/conta.
- Código identificador `RC-XXXX-XXXX`: não é login nem concede acesso;
  serve só para a loja convidar (fica só em Ajustes/Configurações no app).
  Prévia mínima antes do convite, erro genérico e limites de convites
  pendentes — **sem cooldown/quarentena de reconvite**: recusou ou
  desligou, a loja pode reconvidar na hora, reusando vínculo, saldo e
  histórico.
- Loja ativa única por conta; selecionar entra na escala (D1); diária do
  mesmo turno em duas lojas é paga por cada loja (D2), pois
  `diarias_lancadas` é chaveada por loja+vínculo.
- Desvinculo automático após 15 dias sem atividade no vínculo, com aviso
  a ~3 dias e renovação pela loja; nunca com pedido em rota/devolução.
  Histórico, extrato e saldo final permanecem em "Lojas onde trabalhei";
  chat de acerto aberto só com pendência financeira (D5).
- Plataforma: lista/busca de motoboys por nome, telefone ou CPF (CPF só
  via HMAC), ficha mascarada sem valores das lojas, identificação
  completa com senha + motivo + auditoria, reset de senha pelo suporte,
  troca de telefone, desativar/reativar e anonimização LGPD.
- Migração 15 é aditiva: motoboy antigo vira conta+vínculo com a mesma
  senha e a mesma sessão (sem relogin), nasce com identificação pendente
  (completa no app antes de novo vínculo/troca de loja) e despachantes
  são desativados com sessões revogadas, histórico intacto. Antes de
  aplicar no banco hospedado: backup + ensaio em cópia.

## Limites e compatibilidade

- **1 instância só** (decisão D7): barramento de eventos, rate
  limiting e timers vivem na memória do processo. Duas instâncias
  exigiriam LISTEN/NOTIFY, lock distribuído e limitador
  compartilhado — só projetar com loja pagante exigindo.
- **Offline é requisito futuro** (decisão D1): login, despacho,
  CHEGUEI, código, chat, GPS, extrato e notificações são online-only
  hoje; nenhuma ação fica em fila no aparelho.
- **Push**: serviço Android em primeiro plano aguardando eventos por
  long-poll; FCM não está ativo (depende de projeto Firebase do dono).
- **APK mínimo e aliases**: ver `docs/rastreabilidade.md` (mínimo
  v1.23; aliases não removem antes de 2027-06-24 e só com aviso).
- **CI ativo no GitHub** (`.github/workflows/ci.yml`, criado pelo
  dono pela interface em 24/12/2026; a integração de publicação não
  tem permissão `workflows` e não toca no arquivo): typecheck, testes
  com trava de cancelados, interface, build, scanners OSV/Gitleaks e
  PostgreSQL real em container a cada push na `main`. A auditoria
  completa segue rodando localmente antes de publicar; o deploy do
  Render ainda não depende do CI verde (proteção de branch é passo
  do dono).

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
  libera para despacho, `READY_TO_PICKUP` marca pronto e `CANCELLED`
  segue a regra de devolução/decisão de pagamento. Ack só após persistir.
- Regras de negócio isoladas em `src/dominio.ts`, testáveis sem servidor.
- **PostgreSQL multi-loja** (`src/db.ts`): toda tabela tem `loja_id`, toda
  consulta filtra pela loja do usuário logado, operações críticas em
  transação com trava por loja. Migrations versionadas no código.
- Segurança em `src/seguranca.ts` + `src/server.ts` (ver `docs/seguranca.md`):
  scrypt, sessões longas com renovação silenciosa e rotação de token,
  autorização por perfil em toda rota, validação,
  rate limiting, campos sensíveis cifrados, auditoria e retenção LGPD.

## Endpoints da nossa API

Autenticação: `POST /api/login` cria sessão longa ("manter conectado" é o
padrão: expira só após 30 dias sem uso; sem manter, 12h sem uso), com
renovação silenciosa a cada uso e rotação diária do token (cookie httpOnly
na web; token Bearer no APK, renovado via header `X-RotaCerta-Novo-Token`).
Reuso de token antigo após 60s de graça derruba a sessão. `POST /api/logout`
e `/api/logout/todos` revogam no servidor na hora. Ver `docs/seguranca.md`.
Cadastro de loja nova: `POST /api/lojas/cadastro` (loja + administrador),
aberto só até existir o superadministrador da plataforma
(`CADASTRO_PUBLICO_LOJAS=auto|sempre|nunca`); `GET /api/config-publica`
informa se está aberto. Painel da plataforma (`/plataforma`, login em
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
| `GET /api/saude` | público | estado da API e se a integração iFood está ligada |
| `POST /api/login` | público | login (admin/despachante por e-mail, motoboy por telefone) |
| `GET /api/estado` | loja | tudo para o painel (loja, motoboys, pedidos, tabela, extrato, chat) |
| `POST /api/loja/aberta` | admin | abrir/fechar a loja (trava da tabela de valores) |
| `POST /api/tabela` | admin | nova versão da tabela (só com loja fechada) |
| `POST /api/motoboys` | admin | cadastrar motoboy (+ login dele) |
| `POST /api/motoboys/:id/ativo` | loja | escala do dia (lança a diária 1x/dia) |
| `POST /api/pedidos` | loja | lançamento manual de pedido confirmado |
| `POST /api/pedidos/simulado` | loja | simulador só p/ desenvolvimento local (403 em produção; sem botão no painel) |
| `POST /api/ifood/atualizar-pedidos` | loja | botão Atualizar pedidos: polling imediato da loja (respeita 30s/backoff) |
| `POST /api/despachar` | loja | despacha pedidos selecionados para um motoboy |
| `POST /api/pedidos/:id/pronto` | loja | marca pronto |
| `POST /api/pedidos/:id/editar` | loja | observação/bebida (só antes do despacho) |
| `POST /api/pedidos/:id/motivos-cancelamento` | loja | motivos oficiais válidos do pedido no iFood |
| `POST /api/pedidos/:id/cancelar` | loja | manual: cancela local; iFood: solicita com motivo (202=solicitado, só CANCELLED cancela; depois do despacho vira devolução) |
| `POST /api/pedidos/:id/gerar-codigo-devolucao` | loja | gera código de devolução (só a loja vê) |
| `POST /api/pedidos/:id/decidir-pagamento-cancelamento` | administrador | decide integral/parcial/nenhum da rota cancelada; só então entra no extrato |
| `POST /api/pedidos/:id/aprovar-localizacao` | loja | aprova/recusa localização corrigida (+ ajuste) |
| `POST /api/pedidos/:id/confirmar-entrega` | motoboy | código do cliente + GPS + valor recebido |
| `POST /api/pedidos/:id/confirmar-devolucao` | motoboy | baixa da devolução com o código da loja |
| `POST /api/pedidos/:id/localizacao-errada` | motoboy | relata e captura localização correta |
| `GET /api/meu` | motoboy | entregas, tabela, extrato, saldo, solicitações e chat dele |
| `POST /api/meu/reordenar` | motoboy | ordem de entrega escolhida por ele |
| `POST /api/meu/localizacao` | motoboy | ping de GPS (só durante o turno) |
| `POST /api/chat` | loja/motoboy | mensagem na conversa loja ↔ motoboy |
| `POST /api/financeiro/solicitar` | admin | pedido de pagamento ou vale |
| `POST /api/financeiro/:id/resolver` | motoboy | confirma pagamento / aceita vale (ou recusa) |
| `POST /api/lojas/cadastro` | público* | cria loja + administrador (*rate-limited; desligável) |
| `POST /api/logout` | logado | invalida a sessão no servidor |
| `POST /api/logout/todos` | logado | sair de todos os aparelhos (revoga todas as sessões) |
| `POST /api/minha-senha` | logado | troca a própria senha, derruba outras sessões e gira a atual |
| `POST /api/usuarios` | admin | cria despachante/administrador com senha temporária digitada (troca no 1º login) |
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
| `POST /api/reiniciar` | admin demo | volta ao seed (só `SEED_DEMO=1`) |

## Regras resumidas

- Valor da rota: região desenhada que contém o ponto; senão faixa por raio
  (distância loja → coordenadas do cliente). Congelado no despacho com a
  versão da tabela.
- Extrato imutável: diária, taxa, taxa de cancelada, ajuste, vale e
  pagamento são lançamentos; saldo é a soma. Vale pode negativar.
- Observação do logista e marcação de bebida travam no despacho.
- Devolução pendente não bloqueia novas rotas.
- Código de devolução só vai para a loja; localizador e código do cliente
  não vão para tela nenhuma; CPF sempre mascarado e cifrado no banco.
- Pagamento de rota cancelada só entra no extrato após decisão da loja
  (integral/parcial/nenhum).

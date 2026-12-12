# Arquitetura

```
┌──────────────┐   ┌──────────────────────────────┐   ┌────────────────┐
│ Painel web   │──▶│           NOSSA API          │◀──│ Visão motoboy  │
│ da loja      │   │  Node.js + TypeScript        │   │ (base do APK)  │
│ /painel      │   │  regras em src/dominio.ts    │   │ /motoboy       │
└──────────────┘   │                              │   └────────────────┘
                   │  src/ifood/cliente.ts        │
                   │  (desligado sem credenciais) │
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
  sistema é só de logística (do pedido confirmado em diante).
- Regras de negócio isoladas em `src/dominio.ts`, testáveis sem servidor.
- Banco do protótipo em JSON (`data/banco.json`); produção troca por
  PostgreSQL/SQLite sem mudar as regras.

## Endpoints da nossa API

Autenticação: `POST /api/login` devolve token; enviar
`Authorization: Bearer <token>` nas demais rotas.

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
| `POST /api/pedidos/simulado` | loja | gera pedido fictício do simulador |
| `POST /api/despachar` | loja | despacha pedidos selecionados para um motoboy |
| `POST /api/pedidos/:id/pronto` | loja | marca pronto |
| `POST /api/pedidos/:id/editar` | loja | observação/bebida (só antes do despacho) |
| `POST /api/pedidos/:id/cancelar` | loja | cancela (depois do despacho vira devolução) |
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
| `POST /api/reiniciar` | admin | volta ao seed de demonstração |

## Regras resumidas

- Valor da rota: região desenhada que contém o ponto; senão faixa por raio
  (distância loja → coordenadas do cliente). Congelado no despacho com a
  versão da tabela.
- Extrato imutável: diária, taxa, taxa de cancelada, ajuste, vale e
  pagamento são lançamentos; saldo é a soma. Vale pode negativar.
- Observação do logista e marcação de bebida travam no despacho.
- Devolução pendente não bloqueia novas rotas.
- Código de devolução e localizador do iFood nunca vão para o motoboy;
  CPF sempre mascarado nas telas.

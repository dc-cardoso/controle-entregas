# Refatoração completa — registro por etapa (local, publicação única v1.45)

Decisão Daniel 29/12/2026: concluir v1.32–v1.45 localmente, etapa por
etapa, testando a cada etapa, publicar uma vez ao final. Especialistas:
Rafael/Otávio backend, Marina/Lívia frontend, Caio/Renata
integração/segurança, Igor APK (pareceres antes das etapas).

Baseline v1.31: backend 291/291, UI 477/477, APK 93/93+trava 96/96.
Backup pré-refatoração em ~/workspace/backups/.

## Etapas 1–3 · CSS comum + limpeza (v1.32–v1.34 locais)
- 163 blocos CSS idênticos nas 3 telas → web/comum/tokens.css (37),
  base.css (14), componentes.css (225). Específico → web/<tela>/<tela>.css
  (painel 447, motoboy 321, plataforma 193) + ajustes.css (cascata).
- Ordem de carga tela→tokens→base→componentes→ajustes preserva a
  cascata original (remendos comuns venciam a tela). Prova automática:
  declaração final por seletor/propriedade idêntica nas 3 telas (0 diffs).
- !important: removidos os substituíveis por especificidade
  (focus, button.perigo no escuro, input.invalido); restam só
  [hidden] e prefers-reduced-motion no base.css (legítimos, declarados).
- Servidor: listas fechadas ARQUIVOS_COMUM/ARQUIVOS_TELAS; sincronizador
  APK espelha comum/ e pastas das telas com deleção.
- Testes UI leem tela = HTML + CSS/JS externos embutidos na ordem.
  UI 477/477.

## Etapas 4–5 · JS comum + JS por tela (v1.35–v1.36 locais)
- 11 funções idênticas nas 3 telas + $, esc, escJs → web/comum/util.js
  (79) e modal.js (22). Divergentes (api, carregar, entrar, modal do
  motoboy mais simples, brl) ficam na tela, sem forçar parâmetro.
- JS de cada tela → web/<tela>/<tela>.js (painel 2244, motoboy 1174,
  plataforma 1009); HTMLs caem para 473/264/225 linhas.
- Tema pré-pintura vira web/comum/tema-inicial.js (externo, síncrono
  no head, antes do CSS). Ordem: tema → leaflet → api-hospedada (APK)
  → util → modal → acoes → tela. UI 477/477.

## Etapa 6 · Handlers inline zerados (v1.37 local)
- 197 onclick + demais on*= → data-acao/data-args/data-evento,
  distribuidor em web/comum/acoes.js sem eval (só literais, this,
  event, this.<prop>); sobe ancestrais até ação do tipo do evento;
  cancel do dialog em captura. Casos especiais viraram funções
  nomeadas. UI 477/477 (disparos sintéticos de change com bubbles,
  como o navegador real).

## Etapa 7 · style= zerado (v1.38 local)
- 184 atributos, 78 valores únicos → classes utilitárias u1–u78 em
  componentes.css (especificidade dobrada). Leituras de
  el.style.display inicial passaram a getComputedStyle (3 pontos).
  UI 477/477.

## Etapa 8 · CSP sem 'unsafe-inline' (v1.39 local)
- script-src 'self'; style-src 'self'. Sem <style>/<script> inline,
  sem style=, sem handlers inline nas telas. Testes de CSP
  atualizados. Report-Only substituído por prova local (contagens
  zeradas + suítes); celular do Daniel confirma no final.

## Etapas 9-10 · Infra HTTP + rotas por domínio (v1.40-v1.42 locais)
- `src/http/infra.ts` (headers/CSP, responder, estáticos por lista
  fechada, corpo) e `src/http/visoes.ts` (visões seguras, cookie,
  chave de falha de login). `responder` retorna true p/ cadeia.
- `src/rotas/`: contexto tipado (base/autenticado), apoio, publico,
  auth, plataforma, sessao, loja, pedidos, motoboy, chat-financeiro.
  Gate (sessão→cota→eventos→CSRF→senha temporária→corpo→fronteira→
  aliases→aceite→pausa→sem-loja→desvínculo) fica no server.ts, na
  ordem original; cadeia sequencial booleana, sem tabela de rotas
  (403×404 preservado). server.ts 4.896 → 752 linhas.
- Achados dos testes: cadeia pós-gate perdida numa extração e
  `return true` fora do `if` no cadastro com merchantId (travava a
  requisição) — ambos reproduzidos, corrigidos e cobertos pela suíte.
- Inventário de rotas passou a varrer server+rotas+http (mesma lista).

## Etapa 11 · Repositórios db.ts (v1.43-v1.44 locais)
- `src/repos/`: nucleo (pool/migrações/transação), estado-loja
  (carregar/salvar/comLoja — SQL e ordem intactos), ifood, sessoes,
  login-auditoria, lojas, plataforma. `src/db.ts` barrel de 11
  linhas reexportando tudo; nenhum import existente mudou.
- Ciclo declarado nucleo↔estado-loja só via declarações de função
  (migrarIndicesHmacV2 chamada na subida, após carga dos módulos).

## Etapa 12 · Fechamento (v1.45)
- Versão 1.45.0 (package.json, fonte única), CHANGELOG, README,
  arquitetura, segurança e rastreabilidade atualizados ao novo
  desenho; dívida CSP/`unsafe-inline` encerrada nos docs.

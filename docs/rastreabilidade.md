# Matriz de rastreabilidade (requisito → módulo → teste)

Versão vigente: a do `package.json` / `GET /api/saude`. Esta matriz é
leve de propósito: aponta onde cada garantia mora e qual teste a
protege. Teste rápido = `npm test` (pg-mem); interface =
`npm run test:ui`; banco real = `npm run test:postgres` (com banco de teste local;
CI no GitHub **ativo** desde 24/12/2026, `.github/workflows/ci.yml`
criado pelo dono pela interface).

| Requisito / garantia | Módulo principal | Teste |
|---|---|---|
| Sessão longa sem relogar; rotação diária; graça de 24h sem recascata; reuso após a graça revoga a família | `src/db.ts` (sessões), `src/server.ts` | `tests/sessoes.test.ts`, `tests/v123-bloqueio-sessao.test.ts` |
| Serviço Android de eventos com sessão própria (escopo só long-poll); logout derruba o serviço | `src/server.ts`, `src/eventos.ts`, APK | `tests/v123-bloqueio-sessao.test.ts`, `tests/v115-backend.test.ts` |
| Bloqueio de motoboy: sem operação/despacho novo, extrato/saldo/histórico preservados, mensagem ao suporte | `src/server.ts`, `src/db.ts` | `tests/v123-bloqueio-sessao.test.ts` |
| Extrato/saldo/valores a devolver nunca somem (desligado, convite pendente/recusado, pausado, bloqueado) | `src/db.ts`, `src/dominio.ts`, telas | `tests/acerto-desligado.test.ts`, `tests/v114-reconvite.test.ts`, `tests/v120-pausa-relatorios.test.ts` |
| Sem cooldown de reconvite; reconvite reusa vínculo/saldo/histórico; aceite nos formatos do APK | `src/motoboys.ts`, `src/server.ts` | `tests/v114-reconvite.test.ts` |
| Cadastro do motoboy só com CPF (sem CNH), CEP primeiro, código identificador só em Ajustes (Configurações) | `src/motoboys.ts`, `web/motoboy.html` | `tests/motoboy-separado.test.ts`, `tests/ui.test.mjs` |
| Isolamento multi-loja (ID de outra loja não vaza) | `src/db.ts` (`comLoja`/`carregarLoja`) | `tests/seguranca.test.ts`, `tests-integracao/postgres-real.test.ts` |
| Loja pausada não opera nem burla (API direta, alias, token antigo, login novo); pausa falha fechado; rota pré-pausa conclui/acerta | `src/assinatura.ts`, `src/server.ts` | `tests/v119-assinatura-exportacao.test.ts`, `tests/v120-pausa-relatorios.test.ts`, `tests/v124-fase1.test.ts` |
| Assinatura pré-paga: confirmar renova +1 mês empilhando, idempotente no clique duplo | `src/assinatura.ts`, índice único | `tests/v119-assinatura-exportacao.test.ts`, `tests-integracao/postgres-real.test.ts` |
| CSRF: POST por cookie exige `X-RotaCerta`; Bearer do APK não é afetado | `src/server.ts` | `tests/v125-fases2-6.test.ts` |
| Auditoria sem segredo (sanitização no ponto de escrita) | `src/db.ts` (`auditar`) | `tests/v125-fases2-6.test.ts`, `tests/seguranca.test.ts` |
| Campos sensíveis cifrados (AES-256-GCM), CPF mascarado, localizador/código nunca na tela | `src/seguranca.ts`, `src/server.ts` | `tests/seguranca.test.ts`, `tests/v115-backend.test.ts` |
| Bloqueio de login por chave normalizada (formato do telefone não fura) | `src/server.ts`, `src/db.ts` | `tests/v124-fase1.test.ts` |
| Cadastro público de loja fechado em produção por padrão | `src/server.ts`, `render.yaml` | `tests/v124-fase1.test.ts` |
| URL inválida responde 400 sem derrubar o processo; pool com ouvinte de erro | `src/server.ts`, `src/db.ts` | `tests/v124-fase1.test.ts` |
| Coordenada de loja/pedido manual só marcada (sem valor pré-preenchido) | `web/painel.html`, `web/plataforma.html` | `tests/ui.test.mjs`, `tests/v124-fase1.test.ts` |
| iFood: ingestão idempotente (polling/webhook), ack após persistir, isolamento por merchantId | `src/ifood/ingestao.ts` | `tests/ifood-ingestao.test.ts`, `tests/ifood-distribuido.test.ts` |
| iFood: código de entrega validado pelo iFood (errado recusa, 5 erros bloqueiam, certo lança taxa uma vez) | `src/ifood/cliente.ts`, `src/server.ts` | `tests/ifood-confirmacao-entrega.test.ts`, `tests/v118-verify-logistica.test.ts` |
| iFood Logistics: sequência automatizada sem duplicar passo, CHEGUEI idempotente | `src/ifood/logistica.ts`, `web/motoboy.html` | `tests/v117-logistica.test.ts` |
| Cancelado despachado: devolução com código, decisão de pagamento, prazo de 24h | `src/dominio.ts`, `src/server.ts` | `tests/ifood-cancelamento.test.ts`, `tests/fluxo.test.ts` |
| Diária por turno uma vez, na primeira rota recebida no turno | `src/dominio.ts` | `tests/rodada-turnos-chat.test.ts`, `tests/fluxo.test.ts` |
| Eventos em tempo real isolados por loja/motoboy; long-poll sem acordar alheio | `src/eventos.ts` | `tests/v113.test.ts`, `tests/v115-backend.test.ts`, `tests/v125-fases2-6.test.ts` |
| Retenção LGPD (anonimização 90d, chat 180d, sessões) e exportação sem segredos | `src/db.ts`, `src/server.ts` | `tests/auditoria.test.ts`, `tests/seguranca.test.ts` |
| Anti-burla só-sinal (GPS impossível/distância no CHEGUEI sinalizam, nunca bloqueiam código) | `src/server.ts`, `src/dominio.ts` | `tests/v121-antiburla.test.ts` |
| Migrations do zero, constraints e concorrência no PostgreSQL real | `src/db.ts` (`MIGRACOES`) | `tests-integracao/postgres-real.test.ts` |
| Nenhum teste fora da lista; nenhum teste cancelado passa | `scripts/verificar-lista-testes.mjs`, `scripts/testes-ci.mjs` | `tests/v125-fases2-6.test.ts` |
| Leitura sem trava; estado enxuto ativos+janela com totais SUM idênticos; extrato paginado por período sem perder histórico | `src/db.ts` (`lerLoja`/`totaisLoja`), `src/motoboys.ts` (`extratoVinculo`), `src/server.ts` | `tests/v126-fases3-5.test.ts`, `tests/performance.test.ts` |
| GPS/chat/marcar-lido com SQL direto; job de prazos só lojas com devolução vencida | `src/server.ts`, `src/db.ts` (`lojasComDevolucaoVencida`) | `tests/v126-fases3-5.test.ts` |
| Corrida despacho×CHEGUEI sem duplicar (trava da loja) | `src/db.ts` (`comLoja`), `src/dominio.ts` | `tests-integracao/postgres-real.test.ts`, `tests/v126-fases3-5.test.ts` |
| Atraso progressivo por conta sem lockout permanente; limite por sessão/login; webhook com cota própria | `src/db.ts` (`login_atraso_conta`), `src/server.ts` | `tests/v126-fases3-5.test.ts` |
| Cadastro duplicado genérico indistinguível | `src/server.ts` | `tests/v126-fases3-5.test.ts` |
| scrypt N=32768 medido, hash antigo entra e regrava, teto anti-DoS | `src/seguranca.ts`, `src/server.ts` | `tests/v126-fases3-5.test.ts`, `tests/performance.test.ts` |
| HKDF v2 cifrar≠indexar, leitura dual v1, migração de índices HMAC, falha fechado sem NODE_ENV explícito | `src/seguranca.ts`, `src/db.ts` (`migrarIndicesHmacV2`) | `tests/v126-fases3-5.test.ts` |
| Leaflet local e CSP sem domínio externo de script/style (`unsafe-inline` = dívida P2-1 longo) | `web/vendor/`, `src/server.ts` | `tests/v126-fases3-5.test.ts`, `tests/ui.test.mjs` |
| Layout Fase 5: cabeçalho compacto, abas curtas em 390px, chat sem cobrir despacho, ≥44px, rótulos, contraste | `web/*.html` | `tests/ui.test.mjs`, `tests/v126-fases3-5.test.ts` |
| Versão única (package.json = /api/saude) | `src/server.ts` | `tests/v125-fases2-6.test.ts` |

## Compatibilidade e limites documentados

- **APK mínimo e aliases**: rotas antigas e aliases
  (`/api/loja/*`, `/api/motoboy/*` e os caminhos pré-separação) ficam
  enquanto houver APK instalado dependendo deles. APK mínimo
  suportado hoje: **v1.23** (versionCode 24) — é a primeira com sessão
  do serviço separada; APK anterior degrada sem derrubar a sessão da
  tela, mas pode pedir login após rotação. Prazo de remoção dos
  aliases: **não remover antes de 2027-06-24** e, mesmo depois, só com
  APK mínimo novo publicado, aviso às lojas e teste de que nenhum
  aparelho ativo usa o caminho antigo. `/despachante` responde 404 de
  propósito (perfil eliminado) e segue assim. Nada foi removido nesta
  versão.
- **1 instância só** (decisão D7): eventos em tempo real, rate
  limiting e timers vivem na memória do processo. Escalar para 2+
  instâncias exige LISTEN/NOTIFY + lock distribuído + limitador
  compartilhado — só projetar quando houver loja pagante exigindo.
- **Offline é requisito futuro** (decisão D1): hoje tudo é online-only
  (lista na especificação e no README). Fila offline é produto novo
  (idempotência, conflito, expiração), não correção.
- **Push**: notificação imediata é o serviço Android em primeiro
  plano aguardando eventos por long-poll (aviso fixo discreto). FCM
  não está ativo — depende de projeto Firebase do dono. Se o Android
  matar o app ou houver parada forçada, nada chega até reabrir.
| Campo cifrado ilegível preservado (nunca sobrescrito com vazio), marcador "ilegível", busca por CPF avisa sem índice | `src/seguranca.ts` (`decifrarResultado`), `src/db.ts`, `src/motoboys.ts`, `src/exportacao-motoboys.ts`, telas | `tests/v127-enxuta.test.ts` |
| Migração HMAC v1→v2 condicional (concorrência não sobrescrita), idempotente, busca dual | `src/db.ts` (`migrarIndicesHmacV2`) | `tests/v127-enxuta.test.ts`, `tests/v126-fases3-5.test.ts` |
| Guardas da suíte PostgreSQL real (confirmação explícita, destino sem credencial, regex estrita, sem fallback) | `tests-integracao/guarda-banco-teste.ts` | `tests/v127-enxuta.test.ts` |
| Exportação de motoboys sem `SELECT *`, relatório idêntico, ilegível marcado | `src/exportacao-motoboys.ts` | `tests/v127-enxuta.test.ts`, `tests/v119-assinatura-exportacao.test.ts` |
| CI no GitHub a cada push (qualidade + PostgreSQL real + scanners) | `.github/workflows/ci.yml` (dono, pela interface) | workflow no GitHub; mesmos comandos locais |
| Senha da plataforma mascarada em modal próprio; abas da plataforma com selo de suporte; nenhum controle sem label/aria | `web/plataforma.html`, `web/motoboy.html` | `tests/ui.test.mjs`, `tests/v128-modal-abas.test.ts` |
| Typecheck valida também a suíte PostgreSQL; build de produção sem testes | `tsconfig.json`, `tsconfig.build.json`, `scripts/build.mjs` | `tests/v128-modal-abas.test.ts`, CI |
| Termos/Privacidade públicos versionados + aceite obrigatório antes de operar (extrato visível sem aceite, rota despachada conclui, APK antigo recusado com caminho) | `src/documentos-legais.ts`, `src/server.ts` (gate + `/termos` + `/privacidade`), `src/db.ts` (migração 23 `aceites_documentos`), `web/painel.html`, `web/motoboy.html` | `tests/v128-lgpd-termos.test.ts`, `tests/ui.test.mjs` |
| Login-telefone com letras não burla bloqueio/atraso; tentativa reservada atomicamente antes de verificar | `src/server.ts` (`chaveFalhaLogin`, `loginTelefoneComLetras`), `src/db.ts` (`reservarTentativaContaLogin`) | `tests/v129-auditorias.test.ts` |
| Limite geral: teto por IP sempre ativo, sessão só após validar token, Map limitado | `src/server.ts`, `src/seguranca.ts` (`Limitador`) | `tests/v129-auditorias.test.ts` |
| `nao_devolvido` estado final único; evento tardio não reabre nem mexe em lançamento | `src/dominio.ts` (`STATUS_FINAIS_PEDIDO`), `src/ifood/ingestao.ts` | `tests/v129-auditorias.test.ts` |
| Aceite legal por versão+hash; aviso de identificação pendente na plataforma | `src/db.ts` (migração 24), `src/documentos-legais.ts`, `web/plataforma.html` | `tests/v129-auditorias.test.ts`, `tests/ui.test.mjs` |
| Valor a devolver = valor a cobrar; declarado à parte; divergência sinalizada | `src/dominio.ts`, `src/db.ts` (migração 24), `web/painel.html`, `web/motoboy.html` | `tests/v129-auditorias.test.ts`, `tests/ui.test.mjs` |
| Extrato America/Sao_Paulo; assinatura decimal; IP do aceite HMAC; lacuna de turnos; `/api/usuarios` enxuto | `src/motoboys.ts`, `src/assinatura.ts`, `src/server.ts`, `web/painel.html` | `tests/v129-auditorias.test.ts`, `tests/ui.test.mjs` |
| Zero diálogo nativo (modal próprio nas 3 telas); checkbox login 22px; cabeçalho/barra de despacho celular; sem infra no painel; CSP connect-src fechado; encerramento gracioso SIGTERM | `web/*.html`, `src/server.ts`, `src/documentos-legais.ts` | `tests/v130-auditoria.test.ts`, `tests/ui.test.mjs` |

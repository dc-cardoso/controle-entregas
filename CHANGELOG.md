# RotaCerta — histórico de versões

O README descreve só o estado atual; o histórico mora aqui. A versão
vigente é a do `package.json` (fonte única — `/api/saude` lê dela).

## v1.46 (29/12/2026) — mapa moderno gratuito (MapLibre + OpenFreeMap)

O mapa web abria "403 access blocked": `Referrer-Policy: no-referrer`
+ tiles raster do `tile.openstreetmap.org`, que recusa requisição sem
referrer. Troca por MapLibre GL 4.7.1 servido localmente
(`web/vendor/`, build CSP com worker próprio, hashes em
`web/vendor/README.md`) + tiles vetoriais do OpenFreeMap (sem chave,
sem custo, sem exigir referrer; estilo claro "liberty" e escuro
"fiord" acompanhando o tema). Comportamento idêntico: seletor de
localização com pin central arrastável/toque/GPS/lat-lng editáveis
(agora compartilhado em `web/comum/mapa.js`, sem duplicação
painel/plataforma), mapa de raios/regiões com rótulos, regiões
clicáveis e centro arrastável, marcadores de pedidos/motoboys,
fallback manual sem conexão. CSP sem `unsafe-inline` mantido:
`connect-src`/`img-src` ganham só `tiles.openfreemap.org`,
`worker-src 'self'`. Privacidade atualizada (operador do mapa =
OpenFreeMap, dados © OpenStreetMap): documentos `2026-12-29-v4`,
novo aceite pedido a loja/motoboy. APK antigo não quebra (API igual),
mas o mapa dele só se conserta com o APK novo.

## v1.45 (29/12/2026) — refatoração completa (etapas 1–12 de uma vez)

O dono confirmou os APKs v1.31 corrigidos no aparelho e ordenou
concluir toda a refatoração localmente, etapa por etapa com testes,
publicando uma vez só no fim. Comportamento e regras idênticos;
nenhuma funcionalidade nova, nenhuma migração nova, nenhuma consulta
SQL alterada. Registro detalhado em `docs/refatoracao-etapas.md`.

- Telas: CSS comum (`web/comum/tokens|base|componentes.css`, prova
  de cascata 0 diferenças contra as telas originais) + CSS por tela
  com ajustes finais; JS comum (`util/modal/acoes/tema-inicial`) e
  JS por tela em `web/<tela>/<tela>.js`; HTMLs de 3.524/2.117/1.780
  para 473/264/225 linhas.
- Zero handler inline (197 `onclick=` → distribuidor `data-acao`,
  sem eval), zero `style=` (184 → classes utilitárias), `!important`
  só nos dois usos legítimos (`[hidden]`, reduced-motion).
- CSP fechado: `script-src 'self'; style-src 'self'`, sem
  `unsafe-inline` — dívida P2-1 encerrada.
- Servidor: `src/http/` (infra + visões), `src/rotas/` por domínio
  com cadeia sequencial na mesma ordem (gate de sessão/CSRF/corpo/
  aceite/pausa intacto no `server.ts`, 4.896 → ~750 linhas).
- Banco: `src/repos/` por domínio, `src/db.ts` barrel (3.887 → 11
  linhas); `comLoja` moveu sem tocar SQL nem ordem upsert/delete.
- APK: sincronização espelha `comum/` + pastas das telas com
  exclusão; reempacotador inclui as pastas, exclui README e trava
  duplicados/referências/flavor (lição da v1.31).

## v1.31 (25/12/2026) — refatoração etapa 0: rede de segurança e encanamento

Plano de refatoração aprovado pelo dono em 25/12/2026 (13 versões,
uma etapa por versão, comportamento idêntico). Esta etapa **não
move código de tela nem muda regra** — só prepara a prova de
equivalência das próximas:

- **Travas de contagem que só descem** (tetos medidos na v1.30):
  `onclick=` 197, `on*=` 243, `style=` 184, `!important` 21,
  linhas de CSS idênticas nas três telas 281, funções JS nas três
  telas 26. Se qualquer uma subir, o teste falha.
- **Inventário fechado de rotas** como teste: 64 pares
  método+caminho + rotas compostas e 16 dinâmicas (regex). Etapa
  futura que perder ou renomear rota falha no teste.
- **`web/comum/` servido por lista fechada** (mesmo padrão do
  `web/vendor`, cache `no-cache` + ETag + gzip; fora da lista e
  `../` são 404). Por ora só o README — CSS/JS comuns chegam nas
  etapas 1–4. Nenhuma tela referencia `comum/` ainda (trava).
- **Sincronizador do APK generalizado**: copia `web/comum/`
  inteiro para `www/comum/` e injeta o `api-hospedada.js` antes
  do script principal — hoje o inline, amanhã o primeiro
  `comum/*.js`/`<tela>/*.js` — com ordem explícita e testada
  (tema -> Leaflet -> api-hospedada -> comum -> tela). Saída das
  três telas byte-idêntica à v1.30.
- **Travas estruturais de UI** (jsdom não mede layout): checkbox
  do login <= 30px, `!important` sem subir, tema antes do CSS,
  cabeçalho com `flex-wrap`. Playwright no CI continua passo do
  dono (workflow dele), sem bloquear a refatoração.

## v1.30 (25/12/2026) — auditoria do Claude sobre a v1.29 (itens seguros)

- **S2 zero diálogo nativo**: `prompt(`/`confirm(`/`alert(` zerados
  nas três telas (trava em teste). Painel ganhou o modal próprio;
  senhas sempre mascaradas, motivos/valores/telefone/escolha e
  confirmações no modal, cancelar/Esc sem efeito.
- **U1/U2/U3 interface**: checkbox "Manter conectado" 22px nas
  três telas; cabeçalho do painel quebra no celular sem cobrir a
  marca; barra de despacho só com seleção, uma linha no celular
  e reserva no fim da fila.
- **U4 sem infra para o lojista**: passo a passo Render/variáveis
  removido do painel (fica em docs/ifood-sandbox.md); lojista vê
  Conectar ao iFood + estado; mensagens do servidor sem infra.
- **Termos/Privacidade legíveis**: renderização com títulos,
  listas e largura de leitura, sem mudar texto, versão nem hash.
- **S3 CSP**: `connect-src 'self' https://viacep.com.br` (ViaCEP
  é chamado do cliente; tiles OSM seguem em img-src exato).
  `unsafe-inline` continua dívida da versão própria.
- **O2 encerramento gracioso**: SIGTERM/SIGINT param intervalos e
  polling, fecham servidor e pool com teto de 10s; segundo sinal
  força; rejection loga sanitizado e segue, exceção não tratada
  encerra gracioso com exit 1.
- Fora, declarado: repositório público (S1, passo do dono no
  GitHub), plano pago/backup (O1, gasto do dono), Actions por
  hash (S4, arquivo pronto p/ o dono colar), Playwright no CI
  (T1, exige workflow do dono), refatoração gigante (E1).

## v1.29 (24/12/2026) — todas as correções das duas auditorias do Claude (v1.26 N1–N15 + v1.28 A–M)

- **B/N4 login com letras**: `chaveFalhaLogin` normaliza telefone
  com prefixo/sufixo de letras para o mesmo contador; login-telefone
  com letras é recusado (nem a senha certa entra por esse caminho),
  sem quebrar e-mail nem formatos legítimos (+55, parênteses,
  hífen, espaços) do APK antigo.
- **A/N5 limite geral**: teto por IP sempre ativo (1.500/min —
  polling de 8s ≈ 8 req/min por usuário; dezenas de motoboys atrás
  do mesmo NAT de operadora cabem; webhook iFood mantém cota
  própria de 600/min fora dele); cota de sessão (300/min) só após
  validar o token, chaveada por conta/usuário — token falso
  rotativo recebe 429 pelo teto de IP. `Limitador` com teto de
  chaves (10 mil) e varredura barata (≤512 entradas) + despejo da
  mais antiga, sem varrer o Map inteiro a cada chamada.
- **C/N1 `nao_devolvido` final**: constante única
  `STATUS_FINAIS_PEDIDO`/`STATUS_SEM_RETORNO_PEDIDO` em
  `src/dominio.ts`, usada em domínio e ingestão iFood. Evento
  tardio (CONCLUDED/cancelamento) não muda o status nem cria,
  apaga ou duplica lançamento; lançamento gravado intocado.
- **N6 tentativas paralelas**: tentativa reservada atomicamente
  (`reservarTentativaContaLogin`, incremento no banco) antes de
  verificar a senha — 10 paralelas recebem 1..10, o atraso
  progressivo (teto 30s) não é pulado, sucesso limpa o contador,
  sem lockout permanente.
- **E aceite por versão+hash**: migração 24 troca o índice único
  de `aceites_documentos` para (quem, versão, hash); preencher as
  variáveis `ROTACERTA_*` muda o hash e re-consulta automaticamente
  quem aceitou com o marcador, sem apagar o registro antigo.
  Plataforma mostra aviso enquanto a identificação estiver
  pendente; aceite/operação não são bloqueados pelo marcador.
- **D/N2 valor a devolver**: devido = valor a cobrar quando
  existe; declarado pelo motoboy registrado à parte
  (`valor_esperado`/`valor_declarado`/`divergencia`, migração 24
  aditiva) e divergência sinalizada na tela da loja e no extrato
  do motoboy. Declarado maior que o esperado não vira dívida
  maior nem some. Sem valor a cobrar, vale o declarado.
  Prospectivo apenas: lançamentos/saldos gravados não mudam.
- **H/I/G interface**: checkbox do aceite (e cadAceite/compAceite)
  sem `width:100%` fora do login; reserva de 92px da barra de
  despacho dentro do shorthand (a cascata não anula mais);
  respiro inferior para o FAB do chat não cobrir o fim do
  conteúdo; cabeçalhos com nowrap/ellipsis (320/360/390 sem
  sobreposição por regra CSS — layout real segue para o teste no
  celular).
- **N3** extrato por data America/Sao_Paulo (UTC-3 fixo);
  **K** assinatura aceita "149.90" como 149,90 (e "1.234,56",
  número da tela intacto); **L** IP do aceite com HMAC
  (`hashSensivel`, linhas antigas intactas); **N13** aviso de
  lacuna de turnos na configuração (padrão noite mantido;
  23:59–06:00 sem diária fica visível antes de salvar);
  **N10** `/api/usuarios` com consulta específica, mesma resposta;
  **N11** nota de rollback no README (não voltar abaixo da v1.26;
  banco+código do mesmo ponto, backup antes).
- Fora, declarado: CSP `unsafe-inline` (versão própria com
  Report-Only), refatoração gigante, `comLoja` com janela,
  verificação de contato P2-4.

## v1.28 (24/12/2026) — modal próprio, abas da plataforma, pathToFileURL, tsconfig, any baratos, trava de label + LGPD/Termos com aceite obrigatório

- **UI-01 (parcial, escopo recomendado)**: componente `<dialog>`
  próprio (`confirmarModal`/`pedirSenhaModal`, duplicado nas telas
  plataforma e motoboy — extração de assets é o FE-01 futuro).
  Plataforma: os 14 `prompt()` de senha do superadmin migrados —
  senha mascarada (`type=password`, `autocomplete=current-password`),
  foco no campo, Esc/Cancelar sem efeito, Enter confirma, campo
  apagado ao fechar, senha nunca em log nem persistida. Motoboy: os
  4 diálogos nativos migrados (compartilhar arquivo, sair de todos,
  sair da loja — destrutivas com foco em Cancelar — e senha do novo
  código identificador); motoboy fica sem nenhum diálogo nativo.
  Fluxos e ordem das ações idênticos; painel e demais diálogos da
  plataforma (confirmações, motivo, telefone, alertas) ficam para a
  migração por tela junto do FE-01/FE-02 — sem big-bang dos 66.
- **UI-02**: abas na plataforma no padrão `data-aba` das outras
  telas — Lojas, Pagamentos, Rotas, Suporte (selo de não lidas),
  Motoboys e Ajustes (Minha senha + Aparência + Sessão), cobrindo
  as 8 seções. Grade 6 colunas no desktop e 3×2 no celular (nenhuma
  aba cortada), botões ≥50px, temas claro/escuro/automático,
  ações primárias no topo de cada seção como já estavam. Botão
  "Minha senha" do topo abre Ajustes com foco no campo; ficha aberta
  a partir do Suporte troca para a aba Motoboys.
- **ARQ-04**: entrada principal do servidor com `pathToFileURL`
  (caminho com espaço/acento não quebra a detecção).
- **ARQ-07 (metade)**: `tests-integracao` incluído no `tsconfig.json`
  — o typecheck do CI agora valida a suíte PostgreSQL (revelou e foi
  corrigido um `tipo: "ajuste"` inválido no teste de concorrência,
  virou `"taxa_entrega"`). Build de produção intacto
  (`tsconfig.build.json` só `src`, esbuild do Render idêntico,
  provado em cópia limpa). Lista manual de testes mantida (trava
  DOC-04; discovery automático continua fora).
- **ARQ-06 (baratos)**: `somaPor`/`contaPor` genéricos tipados,
  `linhasAgregadas` devolve linhas `Record<string, unknown>` com
  cast único por coleção na fronteira, `cifradosOriginaisPedido` e
  `mapearErroIntegracao` tipados. `any` em `src/`: 10 → 3
  ocorrências (restam `Consultavel.query` e `loja`/`agg` de
  `carregarLoja`, dívida declarada).
- **UI-04**: trava no teste de interface — todo controle estático
  (input/select/textarea/button) das 3 telas precisa de label
  associado/envolvente, `aria-label`/`aria-labelledby` ou texto de
  botão; hoje 0 órfãos.
- **LGPD/Termos (ampliação do dono na mesma versão)**: textos
  públicos versionados em `/termos` e `/privacidade`
  (`src/documentos-legais.ts`, versão `2026-12-24-v3`, hash SHA-256
  dos textos), escritos a partir do que o sistema realmente faz —
  papéis controlador/operador, dados por perfil, bases legais
  (contrato principal; consentimento só no opcional), compartilhamento
  iFood/Render/Neon/OpenStreetMap/ViaCEP, retenção real 90/180/30
  dias, direitos do titular pelo que já existe (exportação, correção,
  anonimização; autoexclusão é pedido pelo canal + execução da
  plataforma, declarado), regras de uso sem cláusula abusiva.
  Controlador/encarregado/e-mail são marcadores por variável de
  ambiente (sem CNPJ/e-mail inventado). **Aceite obrigatório**:
  loja e motoboy só operam após aceitar a versão vigente (banner com
  links, checkbox não pré-marcado); registro auditável
  quem/quando/versão/hash em `aceites_documentos` (migração aditiva
  23, IP só como hash). Sem aceite: extrato/saldo/histórico visíveis,
  rota despachada conclui, acerto continua; operação nova recusada no
  servidor (APK antigo não fura nem fica em beco). Nova versão exige
  novo aceite. Cadastro novo com a versão vigente já nasce aceito.
  Resumo operacional e dívida (advogado, preencher marcadores,
  autoexclusão) em `docs/privacidade-e-termos.md`.
- Migração só aditiva (23), APK antigo e sessões intactos. Nota do
  README sobre o CI (run #7 verde, seções do APK puladas e contadas
  no CI) publicada junto.

## v1.27 (24/12/2026) — enxuta: campo ilegível preservado, HMAC condicional, guardas do teste Postgres, exportação sem SELECT *, CI ativo

- **DATA-01**: `decifrarResultado()` explícito (vazio ≠ ilegível);
  campo cifrado ilegível nunca é regravado como vazio — pedidos
  (localizador/códigos) e vínculo novo (CPF) preservam o cifrado
  original no `salvarLoja`, completar identificação pede o CPF em vez
  de apagar (coluna legada `cnh_cifrada` não é mais tocada), editar
  conta preserva nascimento/endereço ilegíveis sem bloquear o resto.
  Marcador **"ilegível"** no painel da loja, lista/ficha da
  plataforma, código identificador do motoboy, localizador do pedido
  e exportação (mascarado e completo); busca por CPF avisa conta
  ilegível/sem índice. Log só com o motivo, sem conteúdo. Sem trocar
  os 22 chamadores de `decifrar()`, formato/chave intactos, leitura
  v1+v2 preservada.
- **DATA-02**: migração de índices HMAC v1→v2 com UPDATE condicional
  (só grava se os hashes lidos continuarem os mesmos; alteração
  concorrente não é sobrescrita). Sem lotes/`SKIP LOCKED`;
  idempotência e busca dual preservadas.
- **TEST-01**: suíte PostgreSQL real exige
  `CONFIRMO_RESET_BANCO_TESTE=1`, imprime o destino sem credenciais
  antes do DROP e usa regex estrita de host local/nome do banco
  (`tests-integracao/guarda-banco-teste.ts`). Sem schema isolado, sem
  fallback para `DATABASE_URL`.
- **PERF-01 (higiene)**: exportação de motoboys busca só as colunas
  do relatório (sem `SELECT *`, sem `senha_hash`/cifrados à toa);
  PDF/XLSX, mascaramento, senha, auditoria e `no-store` idênticos,
  sem limite truncando.
- **CI ativo**: `.github/workflows/ci.yml` criado pelo dono pela
  interface do GitHub em 24/12/2026 (conteúdo idêntico ao auditado
  localmente, incluindo `CONFIRMO_RESET_BANCO_TESTE=1` no job
  PostgreSQL). A publicação por snapshot não inclui nem sobrescreve
  esse arquivo (integração sem permissão `workflows`).

## v1.26 (24/12/2026) — Fases 3+4+5 das auditorias: performance, segurança média e layout

- **Fase 3 (P1-3a/b/c)**: leituras sem `FOR UPDATE` (`/api/estado`,
  `/api/meu`, extrato geral, exportação, usuários); estado enxuto só
  com pedidos ativos + janela recente e totais por `SUM` no banco
  (equivalência provada com histórico de 2.000 lançamentos);
  extrato do motoboy paginado por período sem perder histórico
  (sem parâmetros, completo como antes); GPS e chat/marcar-lido com
  SQL direto sem travar a loja; `verificarPrazos` só nas lojas com
  devolução pendente vencida. Índices aditivos (migração 22).
- **Fase 4**: atraso progressivo por conta no login (P1-2, contador
  persistido `login_atraso_conta`, sem lockout permanente); limite
  por sessão/usuário, login por (IP+login) e cota própria do webhook
  iFood fora do limite geral (P2-5); cadastro duplicado com resposta
  genérica indistinguível e caminho de login/recuperação (P2-4);
  scrypt N=16384 → **32768** medido (~121ms/32MB; 65536 seria
  ~249ms/64MB e arriscaria os 512MB com o threadpool), `maxmem`
  explícito, hash antigo entra e é regravado no login (P2-2);
  subchaves **HKDF v2** cifrar ≠ indexar com leitura dual v1 e
  migração dos índices HMAC na subida, sem chave e sem
  `NODE_ENV=development/test` explícito falha fechado (P2-3);
  Leaflet 1.9.4 **local** em `web/vendor/` e CSP sem domínio externo
  de script/style (P2-1 curto). **Dívida declarada**: P2-1 longo
  (JS externo + remover `unsafe-inline`) adiado — 177 `onclick=` e
  scripts inline das 3 telas; migrar sem testar os fluxos principais
  no aparelho arriscaria quebrar tela em uso.
- **Fase 5**: cabeçalhos compactos (Sair em Ajustes/Sessão, status em
  1 linha; motoboy nome/loja/status em duas linhas), abas curtas
  (Ajustes, Em rota, Valores, Extrato) com as 7 abas cabendo em
  390px, chat flutuante sem cobrir "Despachar para", Aparência no
  fim da plataforma, placeholder de busca "Buscar…", todos os
  botões ≥44px e rótulos visíveis nos formulários principais.
- Migração 22 (aditiva): índices de leitura/extrato +
  `login_atraso_conta`. `DATA_ENCRYPTION_KEY` não muda; rotas,
  payloads e aliases do APK instalado intactos; extrato/saldo nunca
  somem em nenhum estado.
- **CI continua pendente de permissão** (403 `workflows` no GitHub):
  nenhum `.github/workflows/ci.yml` foi publicado nesta versão; a
  auditoria completa rodou localmente.

## v1.25 (24/12/2026) — Fases 2+6 das auditorias: qualidade e documentação

- **CI no GitHub (planejado, não publicado)**: Node 24, `npm ci`,
  trava anti-esquecimento de teste, typecheck, suíte backend com
  reprovação se houver teste cancelado, testes de interface (jsdom
  agora é devDependency declarada), build de produção e scanners
  OSV/Gitleaks. Job separado roda a suíte de integração contra
  **PostgreSQL real** em container (migrations do zero, constraints,
  isolamento multi-loja, concorrência, idempotência); pg-mem continua
  na suíte rápida. **Pendente de publicação:** a integração do GitHub recusou criar o workflow (403, falta permissão `workflows`); o arquivo está pronto e os mesmos comandos rodam localmente antes de publicar. Assim que a permissão for concedida (ou o arquivo criado pela interface do GitHub), ele entra sem mudança.
- **Node 20 → 24** (LTS suportada) em `render.yaml`, `engines` e
  target do build.
- **Long-poll sem verde falso**: o timer de `aguardarEventos` só usa
  `unref` quando quem chama pede (servidor HTTP); no teste o loop fica
  vivo e nenhum teste é cancelado em silêncio.
- **CSRF com teste direto** (cookie sem `X-RotaCerta` recusa, com
  header passa, APK Bearer intacto — loja e plataforma) e
  **sanitização em `auditar()`**: segredo de chamador descuidado sai
  redigido no banco, garantia do ponto de escrita.
- **Versão fonte única** (`package.json`) e conferência de ambiente
  usando a mesma validação de chave da cifragem
  (`erroDataEncryptionKey()`).
- **Documentação consistente**: README só com estado atual, política
  de sessão real nos docs (graça de 24h sem recascata, sessão do
  serviço separada, revogação em logout/troca/bloqueio), offline como
  requisito futuro com lista online-only, divergências corrigidas
  (CNH, push/FCM, dependências), matriz requisito→módulo→teste
  (`docs/rastreabilidade.md`), APK mínimo/prazo dos aliases e limite
  de 1 instância documentados. Comentários de código só com o porquê.
- Sem migração nova; rotas, payloads do APK instalado e aliases
  intactos.

## v1.24 (24/12/2026) — Fase 1 das auditorias: estabilidade e segurança

- **URL inválida não derruba mais o servidor** (P0-1): handler inteiro
  dentro do try; `GET //[` responde 400 e o processo segue.
- **Pool do banco com ouvinte de erro** (P0-2): erro em conexão ociosa
  loga sanitizado e não encerra o processo.
- **Bloqueio de login por formato** (P1-1): contador de falhas usa a
  chave normalizada (telefone só dígitos sem 55; e-mail minúsculo) no
  login do motoboy, da loja e da plataforma.
- **Cadastro público fechado em produção** (P1-4/D2): abre só com
  `CADASTRO_PUBLICO_LOJAS=sempre`; `render.yaml` declara `nunca`.
- **Pausa falha fechado** (P2-8): erro ao aplicar pausa automática ou
  ler a assinatura recusa operação nova, com log sanitizado;
  extrato/saldo e rota já despachada continuam visíveis/concluíveis.
- **Coordenada sem valor pré-preenchido** (P2-11/D4): latitude/longitude
  nascem vazias; salvar sem marcar no mapa/digitar é recusado.
- **Selo com 0 some** (P3-2): `[hidden]{display:none!important}` nas
  3 telas.
- Sem migração nova; APK antigo, rotas e payloads intactos.

## v1.23 (23/12/2026) — sessão do serviço, bloqueio de motoboy

- **Login repetido corrigido**: tela e serviço Android de eventos
  guardavam o mesmo token; a rotação diária de um revogava a família
  inteira por "reuso". O serviço ganhou sessão própria
  (`POST /api/sessao/servico-eventos`, escopo `eventos`, só long-poll)
  e token anterior dentro da graça de 24h autentica sem girar de novo
  (sem cascata). Logout derruba também o serviço.
- **Bloquear motoboy** (plataforma, senha + auditoria): sessões caem,
  login correto mostra "conta bloqueada" e libera mensagem ao suporte;
  extrato/saldo/histórico preservados.
- **Sem botão manual de localização**; GPS automático do CHEGUEI e da
  confirmação atualiza a posição.
- Migração 21 (aditiva): `sessoes.escopo`, campos de bloqueio/token de
  suporte, tabela `mensagens_suporte`.

## v1.12 (17/12/2026) — acerto pós-desligamento e cadastro sem CNH

- **Acerto pós-desligamento**: extrato, valores a devolver e saldo
  continuam visíveis depois do desligamento, até zerar; quitação dos
  dois lados auditada e idempotente.
- **Cadastro sem CNH**: só CPF identifica; endereço começa pelo CEP;
  código identificador só em **Configurações**.
- **Extrato geral da loja** na tela com filtros e PDF.
- **Redesign v2** das telas e APKs.

## Antes da v1.12

Resumo no repositório de memória do projeto; marcos: motoboy separado
da loja com conta única e vínculo por convite, painel da plataforma,
assinatura mensal pré-paga com pausa no servidor, eventos em tempo
real com serviço Android de notificações (sem FCM), fluxo Logistics do
iFood com botão CHEGUEI, anti-burla só-sinal e auditorias com scanners
(OSV/Semgrep/Gitleaks).

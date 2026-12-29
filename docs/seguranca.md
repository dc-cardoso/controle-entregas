# Segurança do RotaCerta — como os dados são protegidos

Documento em linguagem clara: serve para o Daniel, para as lojas clientes e
para a homologação do iFood. Descreve o que está implementado no código
(`src/seguranca.ts`, `src/db.ts`, `src/server.ts`) e o que depende da
operação (contas Render/Neon, segredos, backups).

## Princípios

1. **Mínimo de dados**: só guardamos o necessário para a logística. Dados do
   cliente do iFood são usados só para a entrega e anonimizados após o prazo
   de retenção (LGPD).
2. **Segredo nunca no código**: senhas, chaves e credenciais do iFood vivem
   só em variáveis de ambiente do servidor. O repositório não contém nenhum
   segredo (o `.env` é ignorado pelo git).
3. **Falhar fechado**: em produção o servidor se recusa a subir sem banco
   ou sem segredos fortes. Não há modo de demonstração.
4. **Uma loja nunca vê outra**: isolamento multi-loja em todas as tabelas e
   consultas, com teste automatizado forçando IDs de outra loja.

## Contas e senhas

- Senhas guardadas com **scrypt N=32768, r=8, p=1** e salt aleatório
  por senha (v1.26; medido ~121ms e 32MB por verificação — N=65536
  seria ~249ms/64MB e, com o threadpool de 4 nos 512MB do Render,
  arriscaria o processo; por isso 32768 é o teto seguro aqui, nunca
  2^17 literal). Teto de parâmetros validado antes de derivar
  (registro adulterado não vira DoS) e `maxmem` explícito (o padrão
  do Node rejeita N=32768). Hash antigo (N=16384) continua entrando
  e é **regravado** no custo novo no login com senha certa. Nem o
  administrador consegue ver a senha de ninguém — nem no banco.
- Política de senha: mínimo de 10 caracteres, letras e números.
- **Bloqueio de login**: 5 falhas bloqueiam aquele login+IP por 15 minutos
  (contador por chave normalizada: variar o formato do telefone ou a
  caixa do e-mail soma no mesmo contador). Além disso, **atraso
  progressivo por conta** (v1.26): falhas de qualquer IP somam na
  conta (contador persistido no banco, deploy não zera) e a próxima
  tentativa espera um atraso crescente com teto de 30s — sem lockout
  permanente: o dono com a senha certa entra após o atraso. Limites:
  20 tentativas/15min por (IP+login) — motoboys no mesmo IP/NAT não
  dividem cota — mais teto largo por IP; requisição autenticada conta
  por sessão/usuário, não por IP; webhook iFood tem cota própria,
  fora do limite geral. A resposta não revela se o login existe e
  o tempo de verificação é constante.
- **Cadastro duplicado genérico** (v1.26): e-mail/telefone/CPF/
  merchantId já cadastrado devolve a mesma mensagem indistinguível
  ("não foi possível concluir… se você já tem conta, faça login ou
  use a recuperação"), sem confirmar qual dado existe.
- Troca de senha exige a senha atual e **derruba as outras sessões**.
- **Senha temporária digitada por quem cadastra**: ao cadastrar motoboy ou
  administrador da loja, quem cadastra digita a senha
  temporária no formulário (10–128 caracteres, letras e números) e repassa;
  no primeiro login a pessoa é **obrigada a trocar** pela senha dela antes de
  qualquer uso. **Resetar senha** no painel digita uma nova temporária,
  derruba as sessões e obriga a troca no próximo login. Nada de senha
  gerada automaticamente para motoboy/usuário, e a temporária nunca vai para
  log nem auditoria. (Administrador de loja criado pela plataforma segue o
  padrão próprio: temporária gerada, mostrada uma única vez.)

## Sessões — ninguém reloga no uso normal

A preocupação era justa: sessão expirando toda hora atrapalha a loja e o
motoboy. A política é **sessão longa com renovação silenciosa**:

- **"Manter conectado" é o padrão** (no APK do motoboy e já marcado no
  painel da loja): a sessão só expira após **30 dias SEM uso**. Quem usa
  todo dia — ou toda semana — **nunca reloga**: cada uso empurra a
  expiração para 30 dias à frente, automaticamente e sem pedir senha.
  Só pede login de novo quem ficar um mês inteiro sem abrir o sistema
  (férias longas, troca de aparelho, celular perdido).
- Desmarcando "manter conectado" (computador compartilhado, por exemplo):
  expira após **12 horas sem uso** e o cookie morre ao fechar o navegador.
- Ao abrir/recarregar, o painel (e a visão web do motoboy) tenta restaurar
  a sessão **pelo cookie**, sempre — sem depender de flag em
  `localStorage`. Criar a primeira loja já emite a sessão "manter
  conectado" e entra direto.
- Por que 30 dias? É o equilíbrio entre não atrapalhar quem trabalha e
  não deixar uma sessão esquecida viva para sempre: um aparelho perdido
  sem uso perde o acesso sozinho em um mês — e dá para derrubar na hora
  (abaixo) sem esperar o prazo.

O que continua protegendo, mesmo sem relogar:

- Token opaco aleatório de 32 bytes; no banco fica só o **hash** dele —
  vazar o banco não entrega sessões válidas.
- **Rotação silenciosa**: o token gira sozinho **1 vez por dia** (cookie
  novo na web; header `X-RotaCerta-Novo-Token` no APK, que guarda sem o
  motoboy perceber). O token anterior é aceito por **24h de graça** e,
  dentro da graça, autentica **sem girar de novo** (sem cascata: tela e
  serviço com cópias em ritmos diferentes não derrubam um ao outro —
  era a causa do login pedido a toda hora). Reuso depois da graça é
  tratado como possível roubo e **derruba a família inteira da sessão
  na hora**. O preço da graça longa é declarado: token anterior vazado
  vale por até 24h; revogação (abaixo) corta na hora.
- **Sessão do serviço separada**: o serviço Android de eventos tem
  sessão própria (escopo só long-poll) — token dele vazado não opera,
  não lê extrato, não despacha; e a rotação dele não derruba a tela.
- Web: cookie `HttpOnly` (JavaScript não lê — proteção contra XSS),
  `SameSite=Strict`, `Secure` em HTTPS. APK: token Bearer guardado no
  aparelho confiável, junto do identificador do aparelho (com hash).
- **Revogação imediata no servidor**: sair (logout — derruba também a
  sessão do serviço de eventos), **"sair de todos os aparelhos"**,
  trocar a senha (derruba as outras sessões e gira a atual sem obrigar
  a relogar), o administrador **encerrar as sessões** de um
  usuário/motoboy, **desativar** a conta dele ou a plataforma
  **bloquear o motoboy** (sessões caem na hora, login correto mostra
  "conta bloqueada" com mensagem ao suporte, extrato/saldo/histórico
  preservados; desbloquear devolve o acesso).
- **Confirmação de senha pontual** só em ação rara e sensível: desativar
  uma conta e exportar os dados da loja pedem a senha do administrador de
  novo. O fluxo diário (despachar, decidir pagamento de rota cancelada,
  alterar tabela/diária) **não** pede senha — já exige perfil de
  administrador no servidor e fica registrado na auditoria; pedir senha
  toda hora só criaria fricção e senha anotada em papel.
- CSRF: requisição que altera dados autenticada por cookie exige header
  próprio (`X-RotaCerta`), que site malicioso não consegue enviar.

## Autorização (quem pode o quê — conferido no servidor, em toda rota)

| Ação | Administrador da loja | Motoboy (conta global) | Plataforma |
|---|---|---|---|
| Painel/estado da loja | ✔ (a dele) | ✖ | ✖ (sem operação/valores das lojas) |
| Despachar, chat, devolução | ✔ | só os dele, na loja ativa | ✖ |
| Tabela de valores, diária do vínculo, abrir/fechar loja | ✔ | ✖ | ✖ |
| Pagamento/vale (solicitar), decisão rota cancelada | ✔ | confirmar/aceitar o dele | ✖ |
| Convidar motoboy pelo código / suspender / desligar vínculo | ✔ | aceitar/recusar/sair | ✖ |
| Identificação completa do motoboy | ✔ vínculo ativo/suspenso, com senha+motivo+auditoria | a própria | ✔ com senha+motivo+auditoria |
| Reset de senha / troca de telefone do motoboy | ✖ | ✖ | ✔ suporte, auditado |
| Criar administradores | ✔ | ✖ | ✔ (provisionar loja) |
| Encerrar sessões / desativar usuário da loja | ✔ | ✖ | ✖ |
| Exportar dados (com confirmação de senha), expurgo LGPD | ✔ | exportar os próprios | anonimizar conta |

O motoboy só enxerga os próprios pedidos, extrato e conversas — sempre
filtrado no servidor, nunca confiando na tela.

### Superadministrador da plataforma (`/plataforma`)

Papel separado, acima das lojas, em tabelas próprias
(`plataforma_admins`/`plataforma_sessoes`) e cookie próprio
(`rotacerta_plataforma`) — isolamento total nos dois sentidos, provado em
teste: token/cookie de loja não abre a plataforma, e o superadmin não usa
endpoint de operação de loja nenhuma. Ele gere apenas as lojas (listar,
ativar/desativar, administradores, provisionar); **não** enxerga pedidos,
faturamento ou conversas das lojas.

- **Bootstrap sem senha no código**: `PLATAFORMA_ADMIN_USUARIO` e
  `PLATAFORMA_ADMIN_SENHA` no ambiente (Render). Sem as variáveis, nenhum
  superadmin é criado e `/plataforma` fica indisponível. A senha é
  guardada só como hash scrypt; o ambiente não sobrescreve depois de
  criada (recuperação só com `PLATAFORMA_ADMIN_REDEFINIR=1` — também
  aceita `true`/`sim` —, removido após o uso, derrubando as sessões;
  passo a passo em `docs/plataforma-admin.md`). Espaços/quebras e
  aspas envolventes colados nas variáveis são limpos na subida
  (v1.18) e, se a senha da variável diferir da gravada, o log avisa
  sem registrar a senha. Login com o mesmo rate limit e bloqueio
  por falhas das lojas; mesma política de sessão longa (30 dias de
  inatividade, rotação diária, detecção de reuso, revogação imediata).
- **Loja desativada**: ninguém da loja loga (resposta clara só após a
  senha correta), sessões existentes são revogadas na hora, eventos do
  iFood são apenas registrados/auditados sem processamento e os dados
  ficam preservados. Desativar exige confirmação + senha do superadmin.
- **Senha temporária**: administrador de loja criado/redefinido pela
  plataforma recebe senha forte gerada, mostrada **uma única vez** (nunca
  vai para auditoria/log). No primeiro login, o servidor bloqueia tudo
  exceto trocar a senha e sair — troca obrigatória de verdade, não só na
  tela.
- **Cadastro público de lojas**: em produção, **fechado por padrão**
  e só abre com `CADASTRO_PUBLICO_LOJAS=sempre` (o `render.yaml`
  declara `nunca`); loja nova nasce pelo provisionamento na
  plataforma. Fora de produção, `auto` abre até o superadmin existir.

## Banco de dados (PostgreSQL)

- Todas as consultas **parametrizadas** (sem concatenar texto do usuário em
  SQL) — proteção contra SQL injection, com teste automatizado.
- **Transações** com trava por loja em despacho, confirmação e faturamento:
  duas operações simultâneas não se atropelam nem duplicam lançamento.
- Migrations versionadas; índices por loja/status/motoboy.
- Conexão com TLS e verificação de certificado (Neon/Render).
- **Criptografia em repouso** (AES-256-GCM) de CPF, localizador do iFood,
  código do cliente e código de devolução. Desde a v1.26, **subchaves
  HKDF v2** derivadas da mesma `DATA_ENCRYPTION_KEY` (que não muda):
  uma para cifrar, outra para o índice HMAC de busca (CPF/código) —
  escrita nova é `v2`, leitura aceita o `v1` antigo (chave-mestra
  direta) e os índices HMAC antigos são migrados para `v2:` na
  subida, com busca dual no caminho. Sem `DATA_ENCRYPTION_KEY` e sem
  `NODE_ENV=development/test` explícito, cifrar **falha fechado**
  (banco real com ambiente errado não cifra com chave derivada). A
  chave fica em variável de ambiente, fora do banco: vazar só o
  banco não revela esses campos.
- CPF exibido sempre mascarado; localizador e código do cliente **nunca**
  vão para painel nem para o app do motoboy.

## Rede e navegador

- HTTPS no hospedado (Render) + HSTS; headers de segurança (CSP,
  anti-clickjacking, nosniff, referrer e permissions policy). O
  MapLibre GL é **local** (`web/vendor/`, v1.46, build CSP com worker
  próprio): a CSP não libera nenhum domínio externo em
  `script-src`/`style-src`; tiles vetoriais/estilo do OpenFreeMap
  (sem chave e sem exigir referrer — o tile raster do OSM respondia
  403 com `Referrer-Policy: no-referrer`, mantida) entram só no
  domínio exato em `connect-src`/`img-src`, ao lado do ViaCEP exato
  (busca de CEP do cliente, v1.30).
  Desde a v1.45 (refatoração completa) não há JS/CSS inline nas
  telas: `script-src 'self'; style-src 'self'`, sem `unsafe-inline`
  (handlers via `data-acao`, `style=` zerado). Sem internet, o cadastro e
  a edição da localização continuam pelos campos de
  latitude/longitude. Alterar a
  localização da loja é só do administrador e fica na auditoria
  (`loja.localizacao_alterada`).
- **CORS por lista de origens** (APK e painel) — nada de `*`.
- Limite de tamanho de requisição (64 KB), validação de toda entrada
  (tipos, faixas, tamanhos, listas fechadas de opções), rate limiting geral.
- Escape de texto nas telas (XSS) mantido do protótipo.

## Integração iFood

- `client_id`/`client_secret` da aplicação **só no servidor** (variáveis de
  ambiente); o token OAuth é obtido e guardado só no servidor. Painel e APK
  nunca veem credencial do iFood.
- Cada loja guarda apenas o seu `merchantId` (editável só pelo
  administrador em **Ajustes → Integração iFood**, único por loja —
  é ele que roteia eventos/pedidos para a loja certa). A página mostra só
  status e presença das credenciais, nunca valores; o botão **Testar
  conexão** (modo centralizado) autentica no servidor sem expor segredo.
- **Autorização distribuída por loja**: o `authorizationCodeVerifier` do
  código de vínculo fica cifrado (AES-256-GCM) com expiração curta
  (10 minutos, um vínculo pendente por loja) e nunca chega à tela. O
  **refresh token de cada loja** é guardado cifrado com
  `DATA_ENCRYPTION_KEY` em tabela separada do estado da loja; o access
  token vive só em cache de memória do servidor, renovado via
  `refresh_token`. Tokens/verifier nunca aparecem em resposta, log ou
  auditoria. Iniciar/concluir/escolher/desconectar são só do administrador
  da loja, com rate limit e auditoria sem segredos; uma loja não conclui
  vínculo nem usa token de outra (isolamento provado em teste).
  Desconectar apaga os tokens e mantém o `merchantId`; refresh recusado
  marca a conexão como "precisa reconectar" sem apagar dados.
- Webhook exige **assinatura HMAC-SHA256** válida; sem segredo configurado,
  o endpoint fica desligado.
- **Log de diagnóstico da integração** (`ifood_erros_integracao`, últimos
  200 erros por loja): operação, endpoint, status HTTP e código/mensagem
  do iFood **sanitizados na captura** — só campos conhecidos de erro são
  lidos do corpo, e qualquer token/segredo/código/e-mail/CPF/telefone que
  a API ecoe é removido antes de gravar. Visível só ao administrador da
  loja (Ajustes → Diagnóstico, com copiar para o suporte) e como
  indicador resumido no painel da plataforma
  técnico.
- O localizador (`phone.localizer`, referência/0800) é cifrado no banco
  e nunca exposto — e **nunca** é usado como código de entrega. Quem
  valida a entrega é o iFood: enviamos ao `verifyDeliveryCode` exatamente
  o código que o cliente informou ao motoboy; só entregamos/lançamos a
  taxa se o iFood aceitar. Código recusado conta tentativa persistida no
  pedido (transação própria, sem perder no rollback), bloqueia por
  15 min após 5 erros e entra no diagnóstico sanitizado **sem** o código
  digitado. Pedido manual com código cadastrado pela loja confere
  localmente (código esperado cifrado, nunca vai para a tela), com o
  mesmo limite.
- Nada de automação do site de confirmação nem raspagem do Gestor de
  Pedidos: só API oficial.

## Auditoria e logs

- Trilha de auditoria de ações sensíveis (login, despacho, cancelamento,
  decisão de pagamento, vale/pagamento, tabela, diária, cadastro, expurgo),
  com autor e horário — **sem** senha, token, CPF, localizador ou código do
  cliente no registro. Isso é garantia do ponto de escrita
  (`auditar()` sanitiza chave e texto antes de gravar), não convenção
  de cada chamador; código do pedido continua registrado.
- Logs de erro sem corpo da requisição nem headers.

## LGPD: retenção e exclusão

- Pedidos encerrados há mais de **90 dias**: dados do cliente anonimizados
  (nome, endereço, observações, código e localizador removidos).
- Mensagens de chat há mais de **180 dias**: apagadas. Sessões expiradas
  apagadas; sessões revogadas ficam **30 dias** (auditoria e detecção de
  reuso de token) e depois são apagadas, junto dos registros antigos de
  falha de login.
- O expurgo roda na subida, diariamente e sob demanda do administrador.
- Exportação dos dados da própria loja pelo administrador (sem senhas,
  sem CPF completo, sem localizador).

## Dependências

- Runtime: `pg` (driver oficial do PostgreSQL); build: `esbuild`.
  Todo o resto é Node puro — superfície de ataque e de supply-chain
  mínima. Desenvolvimento: TypeScript, tsx, pg-mem, jsdom.
- Lockfile versionado; **Node 24** (LTS suportada) em produção e
  `engines`.
- **CI ativo no GitHub** (`.github/workflows/ci.yml`, criado pelo
  dono pela interface em 24/12/2026): OSV-Scanner, Gitleaks,
  typecheck, testes (0 cancelados), interface, build e PostgreSQL
  real a cada push; Semgrep e a auditoria completa rodam localmente
  antes de publicar.
- **Campo cifrado ilegível nunca vira vazio (DATA-01, v1.27)**: se um
  campo cifrado guardado não abre (chave trocada/corrupção), o texto
  cifrado original é preservado em qualquer escrita, telas
  administrativas e exportação mostram "ilegível", a busca por CPF
  avisa conta sem índice e o log registra só o motivo (nunca o
  conteúdo). Restaurar a chave certa volta a ler o dado.

## O que depende da operação (Daniel)

- Contas Render e Neon com **senha forte + verificação em duas etapas**.
- Segredos gerados com aleatoriedade real (comandos no README) e colados
  direto no painel do Render — nunca em chat, e-mail ou repositório.
- Backup: o Neon mantém histórico/restauração no plano; além disso,
  exportação periódica pelo painel e/ou `pg_dump` agendado (README).
- Revisar quem tem acesso ao repositório privado e às contas de hospedagem.
- Ao desligar um funcionário/motoboy: no painel, aba Motoboys →
  **Desativar acesso** (confirma a senha do administrador, bloqueia o
  login e derruba as sessões na hora). Celular perdido: **Sair de todos
  os aparelhos** na própria conta, ou o administrador encerra as sessões
  da pessoa na mesma aba.

## Limites honestos desta versão de teste

- Rate limiting, eventos e timers em memória: correto em **1
  instância** (decisão documentada); escalar exige limitador
  compartilhado e barramento entre processos.
- Sem 2FA dentro do RotaCerta ainda (planejado antes de produção ampla).
- Sem recuperação de senha por e-mail ainda: o administrador redefine
  criando nova senha para o usuário (fluxo a formalizar).
- Notificação imediata existe via serviço Android em primeiro plano
  aguardando eventos por long-poll (aviso fixo discreto); **FCM/push
  de verdade não está ativo** (depende de projeto Firebase do dono) e
  não há GPS em segundo plano. Se o Android matar o app ou houver
  parada forçada, nada chega até reabrir. O token do APK fica no
  armazenamento do app (padrão Capacitor) — migrar para armazenamento
  seguro do Android antes da loja de aplicativos.
- **Offline não existe** (requisito futuro): sem internet, nenhuma
  ação fica em fila no aparelho.

## Robustez (garantias atuais)

- **XSS em `onclick`**: nome/login interpolados em atributo com `esc()`
  sozinho eram decodificados pelo navegador antes do JavaScript rodar
  (nome com aspas quebrava a string). Todas as telas usam `escJs`
  (`JSON.stringify` + escape HTML) nesses pontos.
- **Expurgo LGPD por loja**: o botão do administrador expurgava a
  plataforma inteira; agora é escopado à loja dele (a rotina global é só
  a do servidor, na subida/1× ao dia) e a anonimização também limpa
  itens, bairro, coordenadas e códigos do pedido antigo.
- **Exportação auditada** (`lgpd.exportacao`) e sem código de devolução.
- **IP atrás de proxy**: usa-se o último endereço do `X-Forwarded-For`
  (o que o proxy confiável acrescentou); o primeiro é forjável e furava
  rate limit/bloqueio de login.
- **Senha temporária** não pode ser "trocada" por ela mesma; confirmação
  de senha e código de devolução (4 dígitos) têm limite de tentativas.
- **iFood**: evento/detalhes de merchant de outra loja nunca entram na
  loja conectada; URL de verificação só `https` de domínio iFood;
  "testar conexão" não lista merchants já vinculados a outra loja.
- **Robustez**: parâmetros scrypt lidos do banco são validados (registro
  adulterado não vira DoS), campo cifrado corrompido não derruba a loja,
  cookie malformado responde 401, rate limiter poda chaves vencidas,
  timeouts de requisição/conexão e incremento atômico de falhas de login.
- **Dia civil** da diária é o de `America/Sao_Paulo`, não UTC.
- **APK**: `allowBackup=false`, sem permissão de câmera (não usada) e
  URL da API hospedada só `https` (localhost de teste é a exceção).


## Identificação do motoboy (LGPD)

Finalidade declarada no cadastro e aceite registrado (versão dos termos):
criar a conta, vincular às lojas que convidarem, registrar entregas e
valores e permitir que a loja vinculada identifique o motoboy em caso de
problema, inclusive judicialmente. CPF, nascimento, endereço e placa
(sem CNH — só CPF identifica) são
guardados cifrados (AES-256-GCM); CPF e código identificador também como
HMAC para unicidade/busca sem texto claro. Exibição padrão mascarada.
Visualização completa: o próprio motoboy; a loja vinculada
(ativo/suspenso) e a plataforma, sempre com senha de confirmação, motivo
e registro de auditoria sem os dados sensíveis no detalhe. CPF e telefone
não são editáveis pelo motoboy (suporte da plataforma, auditado).
Exportação dos próprios dados e anonimização preservando lançamentos
pseudonimizados estão disponíveis.

## Documentos legais e aceite (v1.28)

Termos de Uso e Aviso de Privacidade públicos e versionados em
`/termos` e `/privacidade` (fonte `src/documentos-legais.ts`, versão +
hash SHA-256). Loja e motoboy só operam após aceitar a versão vigente;
o aceite fica registrado em `aceites_documentos` (quem, quando,
versão, hash dos textos, IP só como hash). Sem aceite, leitura
(extrato/saldo), chat de acerto e conclusão de rota despachada
continuam; operação nova é recusada no servidor. Papéis, inventário,
retenção, marcadores de controlador/encarregado e dívida em
`docs/privacidade-e-termos.md`.

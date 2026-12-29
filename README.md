# RotaCerta — controle de entregas próprias (multi-loja)

Aplicação para lojas que vendem pelo iFood com **motoboys próprios**: despacho,
rota, confirmação de entrega por código + localização, devolução de pedido
cancelado já despachado com decisão de pagamento da rota, e faturamento dos
motoboys (diária por turno + taxas, pagamento, vale e valores recebidos a
devolver). A confirmação **e o cancelamento** do pedido no iFood continuam
como a loja já faz hoje, direto no painel do iFood — o RotaCerta é **só
logística**, do despacho em diante, e não solicita cancelamento.

- Especificação: [`docs/especificacao-v1.md`](docs/especificacao-v1.md)
- Arquitetura e endpoints: [`docs/arquitetura.md`](docs/arquitetura.md)
- Segurança (linguagem clara): [`docs/seguranca.md`](docs/seguranca.md)
- Checklist de homologação iFood: [`docs/homologacao-ifood.md`](docs/homologacao-ifood.md)
- Sandbox do iFood: [`docs/ifood-sandbox.md`](docs/ifood-sandbox.md)
- Matriz requisito → módulo → teste: [`docs/rastreabilidade.md`](docs/rastreabilidade.md)
- Histórico de versões: [`CHANGELOG.md`](CHANGELOG.md)

## Estado atual (v1.45 — 29/12/2026)

Versão vigente é a do `package.json` (fonte única; `GET /api/saude`
lê dela). Histórico em [`CHANGELOG.md`](CHANGELOG.md).

- **Refatoração completa (v1.32–v1.45, publicada de uma vez na
  v1.45)**: plano aprovado pelo dono em 25/12/2026, executado etapa
  por etapa localmente em 29/12/2026 com os especialistas seniores,
  sem mudar comportamento nem regra de negócio. Telas: CSS comum
  (`web/comum/tokens|base|componentes.css`) + CSS/JS por tela
  (`web/painel|motoboy|plataforma/`), JS comum (`util/modal/acoes`),
  zero handler inline (distribuidor `data-acao`), zero `style=`,
  CSP sem `unsafe-inline` em script/style. Servidor: infra HTTP e
  visões em `src/http/`, rotas por domínio em `src/rotas/` (gate de
  sessão/CSRF/aceite/pausa continua no `src/server.ts`, na mesma
  ordem), repositórios em `src/repos/` com `src/db.ts` como barrel
  (nenhuma consulta SQL mudou). Registro etapa por etapa em
  `docs/refatoracao-etapas.md`.

- **Banco PostgreSQL real** com migrations versionadas (só aditivas),
  transações e isolamento **multi-loja** (cada loja só vê os próprios
  dados; teste forçando IDs de outra loja + suíte contra PostgreSQL
  real em container, quando houver banco de teste).
- **Segurança reforçada**: senhas scrypt + política + bloqueio de
  login por chave normalizada, sessões longas com renovação
  silenciosa (ver abaixo), autorização por perfil em todas as rotas,
  headers de segurança, CORS por lista de origens, validação de
  entrada, rate limiting, CSRF, campos sensíveis cifrados
  (AES-256-GCM), auditoria sanitizada no ponto de escrita e
  retenção/exclusão LGPD. Detalhes em `docs/seguranca.md`.
- **Barreira de qualidade**: **CI ativo no GitHub**
  (`.github/workflows/ci.yml`, criado pelo dono pela interface em
  24/12/2026 — a integração de publicação não tem permissão
  `workflows` e não toca nesse arquivo): a cada push na `main`,
  Node 24 + `npm ci`, trava anti-esquecimento de teste, typecheck,
  suíte backend com reprovação se houver teste cancelado, interface
  (jsdom; no CI, sem o repo irmão do APK, as seções das telas do APK
  são puladas e contadas — rodam na auditoria local), build de
  produção, scanners OSV/Gitleaks e suíte contra
  **PostgreSQL real** em container. Primeiro verde inteiro:
  run #7, 24/12/2026. A auditoria completa continua
  rodando localmente antes de publicar; o deploy do Render ainda não
  depende do CI verde (proteção de branch/auto-deploy é passo do
  dono no painel). O build do Render
  continua enxuto (esbuild, sem tsc — memória do plano free); tipos
  são validados localmente antes de publicar.
- **Correções das auditorias do Claude (v1.29)**: login-telefone com
  letras não burla mais bloqueio/atraso (variações somam no mesmo
  contador e não entram nem com a senha certa); limite geral tem
  teto por IP sempre ativo (1.500/min, calibrado para NAT de
  operadora + polling de 8s) e cota de sessão só após validar o
  token, com Map do limitador limitado; `nao_devolvido` é estado
  final único (evento tardio não reabre nem mexe em lançamento);
  tentativa de login é reservada atomicamente antes de verificar
  (paralelas não pulam o atraso); aceite legal conferido por
  **versão+hash** (preencher a identificação re-consulta quem
  aceitou com marcador, com aviso na plataforma enquanto pendente);
  valor a devolver: o devido é o **valor a cobrar** quando existe,
  o declarado fica registrado à parte e a divergência é sinalizada
  à loja e ao motoboy (prospectivo; gravado não muda); checkbox do
  aceite em tamanho normal, reserva do chat corrigida na cascata,
  cabeçalhos sem sobreposição, aviso de lacuna de turnos
  (23:59–06:00 sem diária), extrato por data de
  America/Sao_Paulo, assinatura "149.90" sem virar 14990, IP do
  aceite com HMAC e `/api/usuarios` sem carregar a loja inteira.
- **Rollback**: não voltar o código abaixo da **v1.26** sobre um
  banco já migrado (senhas recifradas em scrypt N=32768, índices
  HMAC v2 e campos cifrados v2 não são lidos por versões antigas;
  abaixo da v1.27, campo ilegível ainda podia ser sobrescrito com
  vazio). Rollback seguro = **banco e código do mesmo ponto**, com
  backup do banco antes de qualquer volta.
- **Modal próprio e abas da plataforma (v1.28)**: a senha do
  superadmin não é mais digitada em `prompt()` visível — os 14 pedidos
  de senha da plataforma e os 4 diálogos do motoboy usam modal
  `<dialog>` próprio (senha mascarada `type=password`, foco no campo
  ou em Cancelar nas destrutivas, Esc/Cancelar sem efeito, Enter
  confirma, senha apagada ao fechar e nunca em log). A plataforma
  ganhou abas (Lojas, Pagamentos, Rotas, Suporte com selo de não
  lidas, Motoboys, Ajustes reunindo Minha senha/Aparência/Sessão):
  as 8 seções a um toque, sem rolagem longa e sem aba cortada no
  celular. Na mesma versão: `pathToFileURL` na entrada do servidor
  (ARQ-04), `tests-integracao` dentro do typecheck do CI sem entrar
  no build de produção (ARQ-07), `any` baratos tipados (restam 3
  declarados) e trava de label/aria no teste de interface (UI-04).
  Na v1.30 os diálogos nativos restantes também migraram: zero
  `prompt(`/`confirm(`/`alert(` nas três telas (trava em teste),
  CSP `connect-src` fechado para `'self'` + ViaCEP exato e
  encerramento gracioso no SIGTERM. Na v1.45 o CSP fechou:
  `script-src 'self'; style-src 'self'` sem `unsafe-inline`.
- **LGPD e Termos de Uso (v1.28)**: Termos e Aviso de Privacidade
  públicos e versionados em `/termos` e `/privacidade` (sem login,
  legíveis no celular, versão + hash dos textos). Loja e motoboy só
  operam após aceitar a versão vigente (banner com links, checkbox não
  pré-marcado, registro auditável com quem/quando/versão/hash na
  tabela `aceites_documentos`, migração aditiva 23); sem aceite,
  extrato/saldo/histórico continuam visíveis, rota já despachada
  conclui e operação nova é recusada no servidor — APK antigo não fura
  a regra nem fica em beco. Papéis controlador/operador, dados por
  perfil, bases legais, compartilhamento (iFood/Render/Neon/OSM/
  ViaCEP), retenção real (90/180/30 dias) e direitos do titular estão
  nos textos e resumidos em `docs/privacidade-e-termos.md`.
  Controlador/encarregado/e-mail são marcadores configuráveis por
  variável de ambiente (preencher só no painel do Render); revisão por
  advogado antes de loja pagante continua pendente.
- **Campo cifrado ilegível (v1.27, DATA-01)**: se um campo cifrado
  guardado não abre (chave trocada/corrupção), ele **nunca é
  sobrescrito com vazio** — o texto cifrado original é preservado em
  qualquer escrita (estado da loja, completar/editar identificação),
  telas administrativas e exportação mostram **"ilegível"** em vez de
  vazio, e a busca por CPF avisa quando há conta ilegível/sem índice
  em vez de afirmar inexistência. Formato e chave intactos, leitura
  v1+v2. Na mesma versão: migração de índices HMAC com UPDATE
  condicional (DATA-02), guardas extras da suíte PostgreSQL
  (`CONFIRMO_RESET_BANCO_TESTE=1`, destino impresso sem credenciais,
  regex estrita — TEST-01) e exportação de motoboys sem `SELECT *`
  (PERF-01, relatório idêntico).
- **Performance (Fase 3)**: leitura sem trava (`/api/estado`,
  `/api/meu`, extrato geral) — refresh não enfileira atrás de
  despacho; estado enxuto carrega pedidos ativos + janela recente
  (7/30 dias) com totais por `SUM` no banco (saldo idêntico ao do
  histórico inteiro); extrato do motoboy paginado por período
  (`inicio`/`fim`/`limite`/`deslocamento`, sem parâmetros continua
  completo p/ APK antigo); GPS e chat com SQL direto; job de prazos
  só entra nas lojas com devolução vencida. Escrita continua com
  trava + estado inteiro. Bench antes/depois no relatório da v1.26.
- **Segurança média (Fase 4)**: atraso progressivo por conta no
  login (sem lockout permanente; contador persistido no banco),
  limite por sessão/usuário (motoboys no mesmo IP não dividem cota)
  e cota própria do webhook iFood, cadastro duplicado com resposta
  genérica que não confirma existência, scrypt N=32768 medido p/
  512MB (hash antigo entra e é regravado), subchaves HKDF v2
  (cifrar ≠ indexar, leitura dual v1, índices HMAC migrados na
  subida) e MapLibre **local** (`web/vendor/`, mapa OpenFreeMap sem chave;
  CSP sem domínio externo de script/style; `unsafe-inline`
  removido na v1.45).
- **Layout (Fase 5)**: cabeçalhos compactos (Sair em
  Ajustes/Configurações, status em 1 linha; motoboy nome/loja/status
  legível), abas curtas (Ajustes, Em rota, Valores, Extrato) cabendo
  em 390px, chat flutuante sem cobrir "Despachar para", Aparência no
  fim da plataforma, busca com placeholder curto, botões ≥44px e
  rótulos visíveis nos formulários principais.
- **Motoboy separado da loja**: conta única do motoboy (só CPF
  identifica, **sem CNH**; endereço começa pelo CEP; código
  identificador só em **Ajustes (Configurações)**), vínculo por convite +
  aceite, ativo em uma loja por vez. Extrato, saldo e valores a
  devolver **nunca somem** — desligado, convite pendente/recusado,
  loja pausada ou conta bloqueada — até o acerto zerar. **Sem
  cooldown de reconvite.**
- **Assinatura mensal pré-paga da loja** com pausa aplicada no
  servidor (loja pausada não opera nem burla; rota despachada antes
  da pausa conclui e acerta; extrato continua visível). Cadastro
  público de lojas **fechado em produção** por padrão.
- **Painel da plataforma** (`/plataforma`): acesso do dono, separado
  das lojas — provisiona loja, ativa/desativa/pausa, confirma
  pagamento e renova o mês, bloqueia motoboy, exporta relatórios.
  Não enxerga pedidos nem faturamento das lojas.
- **Eventos em tempo real** por long-poll (chat, despacho, pedido
  novo, financeiro, assinatura) + serviço Android em primeiro plano
  notificando com o app minimizado. **FCM/push de verdade não está
  ativo** (depende de projeto Firebase do dono); se o Android matar
  o app ou houver parada forçada, nada chega até reabrir.
- **iFood só logística**: ingestão por polling de 30s e/ou webhook
  pelo mesmo caminho idempotente, fluxo Logistics automatizado
  (origem silenciosa, CHEGUEI grande, código validado pelo iFood).
  Confirmação e cancelamento continuam no painel do iFood.
  Homologação ainda pendente — ver `docs/homologacao-ifood.md`.
- APKs (projeto irmão `controle-entregas-apk`): **RotaCerta Loja**,
  **RotaCerta Motoboy** e **RotaCerta Admin**, já apontando para a
  API hospedada, login digitado. APK mínimo suportado e prazo dos
  aliases antigos: `docs/rastreabilidade.md`.
- **Online-only hoje** (offline é requisito futuro, decisão D1):
  login, despacho, CHEGUEI, código do cliente, chat, GPS, extrato e
  notificações exigem internet; sem sinal, nada fica em fila para
  sincronizar depois.
- **1 instância só** (decisão D7): eventos, rate limiting e timers
  vivem na memória do processo; escalar exige projeto próprio quando
  houver loja pagante.
- Dependências: runtime `pg`; build `esbuild`; desenvolvimento
  TypeScript/tsx/pg-mem/jsdom (lockfile versionado, Node 24).

### Sessões: ninguém reloga no uso normal

"Manter conectado" é o padrão no APK e já vem marcado no painel: a
sessão só expira após **30 dias sem uso** (desmarcado: 12h sem uso) e
cada uso renova o prazo em silêncio. O token opaco (só o hash fica no
banco) gira 1x/dia sem pedir senha. O token anterior é aceito por
**24h de graça** e, dentro da graça, autentica **sem girar de novo**
(sem cascata — era a causa do login pedido a toda hora quando tela e
serviço guardavam cópias do mesmo token); reuso depois da graça
derruba a família inteira da sessão. O **serviço Android de eventos
tem sessão própria** (escopo só long-poll), separada da sessão da
tela. Revogação imediata ao sair, sair de todos os aparelhos, trocar
a senha, o administrador encerrar sessões/desativar a conta e ao
**bloquear o motoboy** na plataforma (logout também derruba o
serviço). Detalhes em [`docs/seguranca.md`](docs/seguranca.md).

## Rodar local (desenvolvimento)

Requer Node.js 24 e PostgreSQL local (docker-compose incluído):

```bash
docker compose up -d
cp .env.example .env   # ajuste DATABASE_URL se precisar
npm install
npm run dev
```

- Painel da loja: http://localhost:3333/painel
- Visão do motoboy: http://localhost:3333/motoboy
- Saúde da API: http://localhost:3333/api/saude

Sem Docker, os testes rodam com PostgreSQL em memória (pg-mem), sem nuvem:

```bash
npm run verificar-testes  # trava: nenhum teste fora da lista do script
npm test          # domínio + segurança/multi-loja (pg-mem, HTTP real)
npm run test:ci   # idem, reprovando se houver teste cancelado
npm run test:ui   # interface (jsdom)
npm run test:postgres  # PostgreSQL real (DATABASE_URL_TESTE local)
npm run bench     # benchmark local de performance (fictício, sem rede)
npm run typecheck
npm run build     # emite dist/server.js via esbuild (start: npm start)
                  # build não checa tipos: rode typecheck antes de publicar
```

## Hospedar para teste (Render + Neon) — passo a passo

Alvo: **Render** (web service, plano free) + **Neon** (PostgreSQL gratuito).
Alternativas equivalentes: Railway/Fly.io para a API; Supabase ou o próprio
Postgres do Render para o banco — o que importa é `DATABASE_URL` válida.

### 1. Criar o banco no Neon

1. Conta em neon.tech (login com GitHub/Google) + verificação em duas etapas.
2. **New Project** (nome: `rotacerta`), região mais perto do Brasil
   (ex.: AWS sa-east-1, se disponível).
3. Copie a **connection string** (começa com `postgres://` e tem
   `sslmode=require`). Ela é um segredo: vai direto para o Render, nunca
   para chat, e-mail ou repositório.

### 2. Segredos do servidor (automáticos)

Não precisa gerar nada: o `render.yaml` usa `generateValue: true`, então o
próprio Render gera `SESSION_SECRET` e `DATA_ENCRYPTION_KEY` (base64,
256 bits) na criação do serviço. Isso permite hospedar só pelo celular,
sem terminal.

Depois do primeiro deploy, abra **Environment** no Render, copie os dois
valores para um gerenciador de senhas (backup) e não os altere. Perder ou
trocar a `DATA_ENCRYPTION_KEY` torna os campos cifrados (CPF, localizador,
códigos) ilegíveis — não troque depois que houver dados reais sem plano
de migração.

### 3. Criar o serviço no Render

1. Conta em render.com com o **GitHub** (a mesma conta do repositório
   privado) + verificação em duas etapas.
2. **New → Blueprint**, conecte o repositório privado
   `dc-cardoso/controle-entregas` e aplique o `render.yaml`.
3. Em **Environment**, preencha (colando direto no painel do Render):
   - `DATABASE_URL` — connection string do Neon;
   - `SESSION_SECRET` e `DATA_ENCRYPTION_KEY` — já vêm gerados pelo
     Render (passo 2), não digite nada neles;
   - `IFOOD_CLIENT_ID` / `IFOOD_CLIENT_SECRET` — do app de teste no Portal
     do Desenvolvedor do iFood (**Meus Apps**), para ligar o sandbox;
   - `IFOOD_WEBHOOK_SECRET` — opcional por enquanto (webhook).
4. Aguarde o deploy e abra `https://<seu-servico>.onrender.com/api/saude` —
   deve responder `{"ok":true,...}`. O plano free dorme após inatividade:
   a primeira chamada pode demorar alguns segundos.

### 4. Primeiro acesso e primeira loja

Em produção o **cadastro público de lojas é fechado por padrão**
(`CADASTRO_PUBLICO_LOJAS=nunca` no `render.yaml`): loja nova nasce
pelo painel da plataforma (passo 5), em **+ Nova loja** — nome,
localização marcada no mapa (sem coordenada pré-preenchida),
administrador inicial e merchantId opcional — com **senha temporária**
mostrada uma única vez para repassar; no primeiro login a loja é
obrigada a trocar. Só abra o cadastro público de propósito, trocando
a variável para `sempre`.

Administradores novos da loja você cadastra digitando uma **senha
temporária** (10+ caracteres, letras e números) e repassa — no
primeiro login a pessoa troca pela própria senha. **Motoboy não é
cadastrado pela loja**: ele cria a conta única dele no aplicativo
(identificação completa, só CPF), informa o **código identificador**
(que fica em Ajustes no app dele) e você convida pelo painel;
ele aceita no app. Ajuste a tabela de valores com a loja fechada e
abra a loja. Nos APKs não há o que configurar: eles já nascem
apontando para a API hospedada, com login digitado.

### 5. Seu acesso de administrador da plataforma (`/plataforma`)

É o seu painel de dono: todas as lojas, ativar/desativar, administradores
de cada loja e criação de loja nova quando vender. As lojas continuam
entrando pelo painel delas (`/painel`); você não usa o login de loja nenhuma.

1. No Render: serviço **rotacerta-teste** → **Environment** → preencha
   `PLATAFORMA_ADMIN_USUARIO` (um e-mail/usuário só seu, diferente dos
   logins das lojas) e `PLATAFORMA_ADMIN_SENHA` (senha forte, 10+
   caracteres com letras e números). **Só lá** — nunca no chat, nunca no
   repositório. Salve; o Render reinicia o serviço.
2. Na subida, o sistema cria o seu acesso (a senha fica guardada só como
   hash forte). Abra `https://<seu-servico>.onrender.com/plataforma` e
   entre. "Manter conectado" funciona igual ao painel: 30 dias sem uso.
3. Loja nova nasce no seu painel, em **+ Nova loja** (passo 4). O
   cadastro público continua fechado em produção salvo abertura
   deliberada por variável.
4. **Desativar uma loja** (inadimplência, pausa): botão na loja, com
   confirmação e a sua senha. Ninguém da loja entra (sessões caem na
   hora), nenhum despacho/evento é processado para ela e os dados ficam
   preservados. **Reativar** restaura tudo.
5. Trocar a sua senha: **Minha senha** no topo do painel da plataforma
   (derruba suas outras sessões). O ambiente **não** sobrescreve a senha
   depois de criada — trocar a variável sozinha não muda a senha de
   entrada (o log da subida avisa se ela diferir da gravada). Se
   esquecer: no Render, ajuste `PLATAFORMA_ADMIN_SENHA` (sem aspas nem
   espaços nas pontas) e adicione `PLATAFORMA_ADMIN_REDEFINIR=1`,
   salve, entre com a nova e **remova** a variável de redefinição em
   seguida. Passo a passo completo: `docs/plataforma-admin.md`.

### 6. Sandbox do iFood

Na aba **Ajustes** (Configurações) do painel ficam os dados da loja, o mapa de
localização e a **Integração iFood**. O modelo de produção é o aplicativo
**Distribuído**: cada loja toca em **Conectar loja ao iFood**, autoriza o
RotaCerta no **Portal do Parceiro** com o código de vínculo mostrado na
tela, cola de volta o código de autorização e o `merchantId` é vinculado
automaticamente (se a autorização cobrir várias lojas, o administrador
escolhe qual é esta). O refresh token de cada loja fica cifrado no banco;
o access token só em memória do servidor. O botão **Testar conexão** cobre
o modo **Centralizado** (só a credencial do aplicativo) e lista as lojas
autorizadas para preencher o merchantId manualmente. A página mostra
status, a URL do webhook
(`https://<seu-servico>.onrender.com/api/ifood/webhook`) e o passo a passo
de onde colar as credenciais do aplicativo (Render → serviço →
**Environment** → `IFOOD_CLIENT_ID`/`IFOOD_CLIENT_SECRET`). Segredo nunca
fica no app nem vai por chat. Com a loja conectada, a ingestão de pedidos
fica ligada: polling de eventos a cada 30s (e webhook pelo mesmo caminho
idempotente, sem duplicar) faz o pedido aparecer no painel como
**Aguardando confirmação**; a loja confirma como já faz e ele libera para
despacho. Os Ajustes mostram a última verificação, o último pedido
recebido e o erro recente da sincronização. Para testar: Portal do
Desenvolvedor → **Testes → Gerar pedido de teste** → selecionar a loja →
pedido no painel em até ~30s → despacho avisa o iFood → motoboy confirma
com o código do cliente → confirmação oficial. Detalhes, fontes e
incertezas em `docs/ifood-sandbox.md`.

## Regras da operação (resumo)

- **Cancelamento**: só no painel do iFood. Cancelado sem despacho some
  das telas; já despachado permanece na aba Em rota e na tela do
  motoboy como "cancelado — retornar à loja": ele volta com o pedido,
  solicita o código de devolução à loja (pode pedir pelo
  chat) e a devolução só conclui com o código. A loja decide o pagamento
  da rota: integral, metade ou nenhum.
- **Diária por turno**: a loja configura manhã/tarde/noite (ativos,
  horários — turno pode cruzar a meia-noite — e valor opcional por turno;
  sem valor do turno, vale a diária individual do motoboy). A diária é
  contabilizada na conclusão da primeira rota **recebida** (despachada)
  dentro do horário do turno; rota recebida antes do turno e concluída
  depois não gera a diária do novo turno. Registro auditável com turno,
  data de início do turno e pedido que gerou.
- **Retornar pedido despachado**: a loja desfaz o despacho
  local (volta à fila como pronto, com auditoria) sem comunicar o iFood,
  para trocar o motoboy. Não gera taxa nem diária.
- **Motoboy separado da loja**: conta única do motoboy, com
  identificação completa (nome, CPF validado, nascimento, endereço,
  telefone e placa — sem CNH; dados sensíveis cifrados, mascarados no dia a dia, visualização
  completa só pela loja vinculada ou pela plataforma, com motivo, senha e
  auditoria). Vínculo por convite da loja + aceite dele; ativo em **uma
  loja por vez** (selecionar já entra na escala; troca bloqueada em rota ou
  devolução pendente; pedidos/chat de operação só da loja ativa).
  Faturamento com botões por loja e **Lojas onde trabalhei** com extrato e
  saldo final mesmo após desligamento; chat de acerto aberto só até a
  pendência zerar. Sem atividade por mais de **15 dias**, o vínculo é
  desfeito automaticamente, com aviso prévio e renovação pela loja.
  Recuperação de senha do motoboy é pelo suporte (plataforma). O perfil de
  despachante foi eliminado: o administrador faz tudo, inclusive receber
  valores com o nome dele. A plataforma (`/plataforma`) lista e pesquisa
  todos os motoboys (nome, telefone ou CPF) com ficha e auditoria.
- **Chat**: botão flutuante no canto inferior direito em todas as telas,
  com bolinha vermelha de não-lidas. A loja escolhe o motoboy
  vinculado; o motoboy abre direto a conversa com a loja ativa.
- **Valores recebidos**: dinheiro/notinha da maquininha recebidos na
  entrega viram **saldo a devolver** do motoboy (pedido, valor, forma e
  horário), descontando do saldo a receber dele até a loja confirmar o
  recebimento na aba **Valores**
  (seleciona o motoboy e toca no valor); depois, o motoboy vê quem
  confirmou (nome) e o horário no histórico.
- **Pedido não devolvido**: cancelado já despachado tem **24h do
  cancelamento** para devolver (prazo restante na tela da loja). Antes
  disso, a loja pode encerrar pelo botão **Pedido não devolvido**
  escolhendo não descontar, descontar metade ou o valor total do pedido
  (só administrador; a decisão cancela o prazo automático). Vencidas as
  24h sem devolução nem decisão, encerra automático **sem desconto**
  (verificação no servidor a cada 5 min e ao carregar as telas). Depois
  do encerramento o pedido some das telas e fica só no extrato de rotas,
  com número do pedido e o desfecho/desconto.

## Backup e exportação

- **Neon**: histórico e restauração pelo painel do Neon (branches/PITR
  conforme o plano). Teste restaurar ao menos uma vez.
- **Exportação da loja**: administrador pode baixar os dados da própria
  loja em `GET /api/admin/exportar` (sem senhas/CPF completo/localizador).
- **Dump completo** (operador, com a `DATABASE_URL` em mãos):
  `pg_dump "$DATABASE_URL" > rotacerta-backup.sql` — guarde fora do servidor.

## Variáveis de ambiente

Ver `.env.example`. Obrigatórias em produção (`NODE_ENV=production`, o
servidor recusa subir sem): `DATABASE_URL`, `SESSION_SECRET` (32+
caracteres), `DATA_ENCRYPTION_KEY`.
`PLATAFORMA_ADMIN_USUARIO`/`PLATAFORMA_ADMIN_SENHA` criam o acesso do dono
em `/plataforma` (sem elas, o painel da plataforma fica indisponível).
`CADASTRO_PUBLICO_LOJAS=sempre|nunca` controla o cadastro público de lojas:
em produção ele é **fechado por padrão** e só abre com
`sempre`; o `render.yaml` declara `nunca`. Fora de produção o padrão
`auto` continua (aberto até o superadmin existir, p/ desenvolvimento).

Histórico de versões: [`CHANGELOG.md`](CHANGELOG.md).

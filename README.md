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

## Mudanças v1.12 (17/12/2026, aguardando publicação)

- **Acerto pós-desligamento**: extrato, valores a devolver e saldo continuam
  visíveis para motoboy e loja depois do desligamento, até zerar. Tela
  **Lojas** do motoboy lista todas as lojas (ativas e desligadas) com status
  e saldo final; tocar abre o detalhe do período. Quitação dos dois lados
  (loja solicita pagamento, motoboy confirma; loja confirma devolução),
  auditada e idempotente.
- **Cadastro sem CNH**: só CPF identifica; endereço começa pelo CEP com
  preenchimento automático (ViaCEP, fallback manual). Código identificador
  saiu da tela inicial e fica em **Configurações**.
- **Extrato geral da loja**: consulta na tela (Faturamento) com filtros de
  período e motoboy — pedido, despacho, entrega, motoboy (inclusive
  desligado) e forma de pagamento — e botão **Emitir PDF** com totais.
- **Redesign v2** (painel, motoboy, plataforma e APKs): identidade
  "sinalização viária", navegação inferior no celular, alvos de toque
  grandes, foco visível.

## Estado atual (v1.7 — hospedável para teste)

- **Banco PostgreSQL real** com migrations versionadas, transações e
  isolamento **multi-loja** (cada loja só vê os próprios dados; teste
  automatizado forçando IDs de outra loja).
- **Segurança reforçada**: senhas scrypt + política + bloqueio de login,
  sessões longas com renovação silenciosa (ver abaixo), autorização por
  perfil em todas as rotas, headers de segurança, CORS por lista de origens,
  validação de entrada, rate limiting, CSRF, campos sensíveis cifrados
  (AES-256-GCM), auditoria sem dados sensíveis e retenção/exclusão LGPD.
  Detalhes em `docs/seguranca.md`.
- Camada iFood (`src/ifood/`) implementada contra a API oficial e
  **desligada por padrão**; liga com as credenciais do sandbox no ambiente.
  Webhook com assinatura HMAC pronto.
- Loja nasce pelo cadastro na tela do painel — até o superadmin da
  plataforma existir; depois, só pelo provisionamento (ver abaixo).
  Não há modo de demonstração nem dados fictícios em produção.
- **Painel da plataforma** (`/plataforma`): acesso do dono do RotaCerta,
  separado das lojas. Vê todas as lojas, ativa/desativa cada uma,
  configura os administradores de cada loja e provisiona loja nova com
  senha temporária. Não enxerga pedidos nem faturamento das lojas.
- APKs (projeto irmão `controle-entregas-apk`): **RotaCerta Loja**,
  **RotaCerta Motoboy**, ícones/pacotes
  distintos, já configurados para a API hospedada (sem seletor de servidor
  e sem modo offline), login digitado.
- **Despachados** em aba própria (quem está com cada pedido e desde
  quando), retorno de pedido despachado dentro do app para trocar o
  motoboy (sem comunicar o iFood), **diária por turno** (manhã/tarde/noite
  configuráveis; contabiliza na conclusão da primeira rota **recebida**
  dentro do turno), **chat flutuante** com bolinha de não-lidas em todas
  as telas e **valores a receber/devolver** (dinheiro/notinha da
  maquininha descontam do saldo do motoboy até a loja confirmar).

### Sessões: ninguém reloga no uso normal

"Manter conectado" é o padrão no APK e já vem marcado no painel: a sessão
só expira após **30 dias sem uso** e cada uso renova o prazo em silêncio
(token opaco com hash no banco, girando 1x/dia sem pedir senha; reuso de
token antigo derruba a sessão). Desmarcado: 12h sem uso. Revogação imediata
ao sair de todos os aparelhos, trocar a senha ou o administrador encerrar
sessões/desativar a conta (aba Motoboys do painel). Recarregar a página
não pede login: o painel tenta restaurar a sessão pelo cookie sempre ao
abrir, e criar a primeira loja já entra logado. Detalhes e justificativa
em [`docs/seguranca.md`](docs/seguranca.md).

## Rodar local (desenvolvimento)

Requer Node.js 20+ e PostgreSQL local (docker-compose incluído):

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
npm test          # domínio + segurança/multi-loja (integração HTTP real)
npm run test:ui   # interface (jsdom)
npm run bench     # benchmark local de performance (fictício, sem rede)
npm run typecheck
npm run build     # emite dist/server.js via esbuild (start: npm start)
                  # build não checa tipos: rode typecheck + testes antes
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

1. Abra `https://<seu-servico>.onrender.com/painel`.
2. **Primeira vez? Criar minha loja** — nome da loja, seu nome, e-mail e
   senha forte (10+ caracteres, letras e números). A localização é marcada
   num mapa (Leaflet/OpenStreetMap): arraste o mapa até o pin ficar sobre a
   loja, toque no ponto certo, arraste o pin ou use **Usar minha
   localização**; latitude/longitude acompanham ao vivo e podem ser
   digitadas para ajuste fino. Depois, o administrador pode corrigir o
   ponto em **Configurações → Localização da loja**.
3. Você já entra logado como administrador (sem precisar relogar ao
   recarregar). Administradores novos você cadastra digitando uma **senha
   temporária** (10+ caracteres, letras e números) e repassa — no primeiro
   login a pessoa troca pela própria senha. **Motoboy não é cadastrado pela
   loja**: ele cria a conta única dele no aplicativo (identificação
   completa), informa o **código identificador** e você convida pelo painel;
   ele aceita no app. Ajuste a tabela de valores com a loja fechada e abra
   a loja.
4. Nos APKs não há o que configurar: eles já nascem apontando para a API
   hospedada, com login digitado.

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
3. A partir daí o **cadastro público de lojas fecha sozinho**: loja nova
   só nasce no seu painel, em **+ Nova loja** (nome, localização no mapa,
   administrador inicial e merchantId opcional). O sistema gera uma
   **senha temporária** mostrada uma única vez para você repassar; no
   primeiro login a loja é obrigada a trocar.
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

Na aba **Configurações** do painel ficam os dados da loja, o mapa de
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
despacho. As Configurações mostram a última verificação, o último pedido
recebido e o erro recente da sincronização. Para testar: Portal do
Desenvolvedor → **Testes → Gerar pedido de teste** → selecionar a loja →
pedido no painel em até ~30s → despacho avisa o iFood → motoboy confirma
com o código do cliente → confirmação oficial. Detalhes, fontes e
incertezas em `docs/ifood-sandbox.md`.

## Regras da operação (resumo)

- **Cancelamento**: só no painel do iFood. Cancelado sem despacho some
  das telas; já despachado permanece na aba Despachados e na tela do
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
- **Motoboy separado da loja (v1.11)**: conta única do motoboy, com
  identificação completa (nome, CPF validado, nascimento, endereço,
  telefone, placa e CNH — cifrados, mascarados no dia a dia, visualização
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
  recebimento na aba **Valores a receber**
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
em produção ele é **fechado por padrão** (v1.24, D2) e só abre com
`sempre`; o `render.yaml` declara `nunca`. Fora de produção o padrão
`auto` continua (aberto até o superadmin existir, p/ desenvolvimento).

## v1.23 (23/12/2026) — sessão do serviço, bloqueio de motoboy, sem botão de localização

- **Login repetido corrigido**: tela e serviço Android de eventos
  guardavam o mesmo token de sessão em lugares diferentes; a rotação
  diária de um revogava a família inteira por "reuso". Agora o serviço
  tem sessão própria (`POST /api/sessao/servico-eventos`, escopo
  `eventos`, só long-poll) e token anterior dentro da graça de 24h
  autentica sem girar de novo (sem cascata; APK antigo degrada sem
  derrubar a sessão). Logout derruba também o serviço.
- **Bloquear motoboy** (plataforma, senha de confirmação + auditoria):
  sessões caem, login com senha correta mostra "conta bloqueada" e
  libera mensagem ao suporte (token de 30 min, hash no banco, limite
  anti-spam), visível ao administrador em Mensagens ao suporte.
  Despacho novo recusado no servidor; extrato/saldo/histórico
  preservados e visíveis à loja/admin. Rota em andamento fica
  despachada (loja pode retornar à fila); desbloquear restaura o
  acesso com o mesmo histórico/saldo.
- **Sem botão manual "Enviar minha localização"** e sem o ícone sólido
  (quadradinho branco) no "Iniciar rota". GPS automático do CHEGUEI e
  da confirmação atualiza a posição do motoboy (mapa/anti-burla).
- Migração 21 (aditiva): `sessoes.escopo`, campos de bloqueio/token de
  suporte em `contas_motoboy`, tabela `mensagens_suporte`.

## v1.24 (24/12/2026) — Fase 1 das auditorias: estabilidade e segurança

- **URL inválida não derruba mais o servidor** (P0-1): handler inteiro
  dentro do try; `GET //[` responde 400 e o processo segue.
- **Pool do banco com ouvinte de erro** (P0-2): erro em conexão ociosa
  loga sanitizado e não encerra o processo.
- **Bloqueio de login por formato** (P1-1): contador de falhas usa a
  chave normalizada (telefone só dígitos sem 55; e-mail minúsculo) no
  login do motoboy, da loja e da plataforma — variar o formato do
  mesmo telefone soma no mesmo contador e bloqueia na 5ª falha.
- **Cadastro público fechado em produção** (P1-4/D2): abre só com
  `CADASTRO_PUBLICO_LOJAS=sempre`; `render.yaml` declara `nunca`.
  Produção atual (com superadmin) inalterada.
- **Pausa falha fechado** (P2-8): erro ao aplicar pausa automática ou
  ler a assinatura recusa operação nova (loja/GPS/chat operacional),
  com log sanitizado; extrato/saldo e rota já despachada continuam
  visíveis/concluíveis. Jobs (expurgo/prazos/desvinculos) logam falha
  em vez de engolir.
- **Coordenada sem valor pré-preenchido** (P2-11/D4): latitude/longitude
  de loja nova (cadastro e plataforma) e de pedido manual nascem
  vazias (placeholder é exemplo); salvar sem marcar no mapa/digitar é
  recusado com aviso; marcando, salva a marcada. Dados antigos intactos.
- **Selo com 0 some** (P3-2): regra CSS `[hidden]{display:none!important}`
  nas 3 telas.
- Sem migração nova; APK antigo, rotas e payloads intactos.

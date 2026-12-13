# RotaCerta — controle de entregas próprias (multi-loja)

Aplicação para lojas que vendem pelo iFood com **motoboys próprios**: despacho,
rota, confirmação de entrega por código + localização, cancelamento com
devolução e decisão de pagamento da rota, e faturamento dos motoboys
(diária + taxas, pagamento e vale). A confirmação do pedido no iFood continua
como a loja já faz hoje — o RotaCerta é **só logística**, do despacho em diante.

- Especificação: [`docs/especificacao-v1.md`](docs/especificacao-v1.md)
- Arquitetura e endpoints: [`docs/arquitetura.md`](docs/arquitetura.md)
- Segurança (linguagem clara): [`docs/seguranca.md`](docs/seguranca.md)
- Checklist de homologação iFood: [`docs/homologacao-ifood.md`](docs/homologacao-ifood.md)
- Sandbox do iFood: [`docs/ifood-sandbox.md`](docs/ifood-sandbox.md)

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
- Seed de demonstração **só** com `SEED_DEMO=1` (proibido em produção).
  Loja real nasce pelo cadastro na tela do painel — até o superadmin da
  plataforma existir; depois, só pelo provisionamento (ver abaixo).
- **Painel da plataforma** (`/plataforma`): acesso do dono do RotaCerta,
  separado das lojas. Vê todas as lojas, ativa/desativa cada uma,
  configura os administradores de cada loja e provisiona loja nova com
  senha temporária. Não enxerga pedidos nem faturamento das lojas.
- APK de teste (projeto irmão `controle-entregas-apk`): demonstração offline
  ou conectado nesta API pelo card "Servidor de teste" — login digitado,
  multi-loja transparente para o motoboy.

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
cp .env.example .env   # ajuste DATABASE_URL se precisar; SEED_DEMO=1 p/ demo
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
npm run build     # compila para dist/ (start de produção: npm start)
```

### Logins de demonstração (só com `SEED_DEMO=1`, dados fictícios)

| Perfil | Login | Senha |
|---|---|---|
| Administrador | `admin@loja.demo` | `admin123` |
| Despachante | `despacho@loja.demo` | `despacho123` |
| Motoboy Carlos | `61999990001` | `1234` |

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
   recarregar). Cadastre despachante e motoboys digitando uma **senha
   temporária** para cada um (10+ caracteres, letras e números; motoboy entra
   pelo telefone) e repasse — no primeiro login cada um troca pela própria
   senha. Esqueceu? **Resetar senha** no card da pessoa digita uma nova
   temporária e derruba as sessões. Ajuste a tabela de valores com a loja
   fechada e abra a loja.
4. No APK, card **Servidor de teste**: cole a URL do Render e salve. Painel
   e motoboy passam a usar a API hospedada, com login digitado.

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
   depois de criada. Se esquecer: no Render, ajuste `PLATAFORMA_ADMIN_SENHA`
   e adicione `PLATAFORMA_ADMIN_REDEFINIR=1`, salve, entre com a nova e
   **remova** a variável de redefinição em seguida.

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
caracteres), `DATA_ENCRYPTION_KEY`. `SEED_DEMO=1` é proibido em produção.
`PLATAFORMA_ADMIN_USUARIO`/`PLATAFORMA_ADMIN_SENHA` criam o acesso do dono
em `/plataforma` (sem elas, o painel da plataforma fica indisponível e o
cadastro público de lojas continua aberto).
`CADASTRO_PUBLICO_LOJAS=auto|sempre|nunca` controla o cadastro público
(padrão `auto`: aberto até o superadmin existir).

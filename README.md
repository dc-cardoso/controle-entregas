# RotaCerta — controle de entregas próprias (protótipo)

Nome do produto: **RotaCerta** — curto, fácil de falar na loja e na rua, e diz exatamente o que o sistema faz: a rota certa para cada motoboy.

Aplicação para lojas que vendem pelo iFood com **motoboys próprios**: despacho,
rota, confirmação de entrega por código + localização, cancelamento com
devolução e faturamento dos motoboys (diária + taxas, pagamento e vale).

Especificação completa: [`docs/especificacao-v1.md`](docs/especificacao-v1.md).
Arquitetura e endpoints: [`docs/arquitetura.md`](docs/arquitetura.md).
Como conectar o sandbox do iFood: [`docs/ifood-sandbox.md`](docs/ifood-sandbox.md).

## Estado atual

Protótipo em **modo manual + simulador**: a loja lança pedidos (ou gera pelo
simulador) e todo o fluxo de logística funciona. A camada de integração com a
API oficial do iFood está implementada em `src/ifood/`, **desligada por
padrão**, aguardando as credenciais do sandbox (via `.env`, nunca no código).

## Como rodar

Requer Node.js 20+.

```bash
npm install
npm run dev     # ou: npm start
```

- Painel da loja: http://localhost:3333/painel
- Visão do motoboy (mobile-first, base do futuro APK): http://localhost:3333/motoboy
- Saúde da API: http://localhost:3333/api/saude

Porta configurável com `PORT` no ambiente (ver `.env.example`).

### Logins de demonstração (seed fictício — trocar em uso real)

| Perfil | Login | Senha |
|---|---|---|
| Administrador | `admin@loja.demo` | `admin123` |
| Despachante | `despacho@loja.demo` | `despacho123` |
| Motoboy Carlos | `61999990001` | `1234` |
| Motoboy Rafael | `61999990002` | `1234` |
| Motoboy Diego | `61999990003` | `1234` |

O banco do protótipo é `data/banco.json` (criado com seed de demonstração:
loja de sushi fictícia, motoboys e pedidos fictícios). O botão
"Limpar e recomeçar demonstração" no painel volta ao seed.

## Deploy de teste no Render (sandbox iFood)

O repositório já traz um `render.yaml` (Blueprint) pronto. Passo a passo:

1. Crie a conta no [Render](https://render.com) (pode entrar com o GitHub).
2. **New → Blueprint**, conecte o repositório privado `dc-cardoso/controle-entregas`
   e autorize o acesso do Render a ele.
3. O Render lê o `render.yaml` e propõe o serviço web `rotacerta-teste`
   (Node 20, plano free, health check em `/api/saude`). Aplique.
4. No serviço criado, em **Environment**, preencha as variáveis da
   integração iFood com as credenciais do **app de teste** do Portal do
   Desenvolvedor (sandbox) — só os valores, direto no painel do Render:
   - `IFOOD_CLIENT_ID`
   - `IFOOD_CLIENT_SECRET`
   - `IFOOD_MERCHANT_ID` (loja de teste do sandbox)
   Sem preencher, o sistema sobe em modo manual/simulador.
5. Aguarde o deploy e abra a URL pública do serviço:
   `/painel` (loja), `/motoboy` (motoboy) e `/api/saude` (saúde da API).
6. No APK de teste, na tela inicial, informe essa URL em
   **"URL da API hospedada"** para o app conversar com o servidor em vez do
   modo demonstração offline.

Limitações do ambiente de teste (plano free): o banco é um arquivo JSON
local em disco efêmero — reinícios e redeploys voltam ao seed de
demonstração — e o serviço "dorme" após inatividade (a primeira chamada
pode demorar ~1 minuto). Para produção: banco persistente, senhas com
bcrypt/argon2 e sessões persistentes.

## Testes

```bash
npm test          # fluxo principal: despacho, confirmação, cancelamento/
                  # devolução, faturamento, tabela, localização errada,
                  # diária editável, raio/valor digitados validados
npm run test:ui   # interface (jsdom): seleção, abas, mapa, foco/teclado,
                  # rota genérica geo:, diária e raio digitáveis
npm run typecheck
```

## Estrutura

```
src/
  server.ts        nossa API (HTTP) + serve o painel e a visão do motoboy
  dominio.ts       regras de negócio (despacho, confirmação, faturamento…)
  banco.ts         banco JSON do protótipo + seed de demonstração
  tipos.ts         tipos TypeScript centrais
  util.ts          utilidades (distância, CPF mascarado, códigos…)
  ifood/
    cliente.ts     integração oficial (OAuth, eventos, despacho, verifyDeliveryCode) — desligada sem credenciais
    simulador.ts   gerador de pedidos fictícios para testar sem sandbox
web/
  painel.html      painel web da loja (fila, despacho, mapa, faturamento, chat)
  motoboy.html     visão mobile do motoboy (entregas, rota, código, chat, faturamento)
docs/              especificação, arquitetura, sandbox/homologação
tests/             testes automatizados do fluxo principal
```

## Segurança

- Nenhuma credencial real neste repositório. Segredos só em `.env`
  (ignorado pelo git — ver `.gitignore` e `.env.example`).
- CPF exibido mascarado; código de devolução e localizador do iFood nunca
  são enviados ao motoboy.
- Senhas do protótipo usam hash simples e sessões em memória — trocar por
  bcrypt/argon2 e sessões persistentes antes de produção.

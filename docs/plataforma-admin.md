# Administrador da plataforma — acesso e recuperação de senha

O painel do dono (`/plataforma`, app **RotaCerta Admin**) tem acesso
próprio, separado das lojas. Não existe senha padrão nem atalho de
entrada: o acesso nasce das variáveis de ambiente do Render e a senha
fica guardada no banco só como hash forte (scrypt).

## Como o acesso é criado (primeira vez)

1. No Render: serviço **rotacerta-teste** → **Environment**.
2. Preencha:
   - `PLATAFORMA_ADMIN_USUARIO` — um e-mail/usuário só seu, diferente
     dos logins das lojas e dos motoboys.
   - `PLATAFORMA_ADMIN_SENHA` — senha forte (10+ caracteres, letras e
     números). **Sem aspas e sem espaços nas pontas** — cole só a
     senha, nada além dela.
3. Salve (o Render reinicia o serviço sozinho). Na subida, o sistema
   cria o acesso e registra no log:
   `Administrador da plataforma criado pelas variáveis de ambiente`.
4. Abra `/plataforma` (ou o app RotaCerta Admin) e entre com esse
   usuário e senha. Espaços nas pontas e maiúsculas no **login** não
   importam; a **senha** é exata.

## Regra que mais confunde

Depois de criado, **trocar `PLATAFORMA_ADMIN_SENHA` no Render NÃO troca
a senha de entrada**. É proteção de propósito: se a variável fosse
obedecida a cada subida, qualquer troca de senha feita no painel seria
desfeita no próximo reinício. A senha que vale é a gravada no banco
(a da criação, ou a última troca feita em **Minha senha** no painel).

Se na subida a senha da variável estiver diferente da gravada, o log
do serviço avisa:

```
AVISO: a senha de PLATAFORMA_ADMIN_SENHA difere da senha gravada do
administrador da plataforma — trocar a variável sozinha NÃO troca a
senha. Para redefinir: defina PLATAFORMA_ADMIN_REDEFINIR=1 ...
```

## Recuperação (esqueceu a senha ou ela não entra)

1. No Render: serviço **rotacerta-teste** → **Environment**.
2. Confira `PLATAFORMA_ADMIN_USUARIO` e `PLATAFORMA_ADMIN_SENHA`:
   valores **sem aspas** (`"..."`/`'...'`) e **sem espaços ou quebras
   de linha nas pontas**. Ajuste a senha para a que você quer usar.
   (Desde a v1.18 o sistema também limpa espaços/aspas das pontas
   sozinho, mas conferir não custa.)
3. Adicione a variável `PLATAFORMA_ADMIN_REDEFINIR` com valor `1`
   (também aceita `true` ou `sim`).
4. Salve e aguarde o deploy/restart terminar. No log aparece:
   `Senha do administrador da plataforma redefinida pelas variáveis`.
   Nesse momento todas as sessões antigas da plataforma são
   derrubadas.
5. Entre em `/plataforma` com o usuário e a senha da variável para
   confirmar que funciona.
6. **Volte ao Render → Environment, apague `PLATAFORMA_ADMIN_REDEFINIR`
   e salve** (novo restart). Sem isso, a senha seria redefinida de
   novo a cada subida e derrubaria suas sessões sempre.

## Se ainda não entrar

- **Bloqueio por tentativas**: várias senhas erradas seguidas bloqueiam
  o login por 15 minutos (mesma regra das lojas). Aguarde e tente uma
  vez, com calma.
- **Usuário diferente**: o login precisa ser exatamente o
  `PLATAFORMA_ADMIN_USUARIO` (maiúsculas/espaços nas pontas não
  importam). Login de loja ou de motoboy não abre a plataforma.
- **Confira o log da subida** no Render (aba **Logs**): as mensagens
  acima dizem se o acesso foi criado, redefinido, se as variáveis
  faltam ou se a senha da variável difere da gravada.

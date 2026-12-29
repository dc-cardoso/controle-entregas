# web/comum — arquivos compartilhados das três telas

Refatoração completa (v1.45): as três telas usam daqui
`tokens.css`, `base.css`, `componentes.css`, `tema-inicial.js`,
`util.js`, `modal.js` e `acoes.js` (CSS/JS comuns; o específico de
cada tela mora em `web/painel|motoboy|plataforma/`).

Como funciona:
- O servidor serve esta pasta por LISTA FECHADA (`ARQUIVOS_COMUM`
  em `src/http/infra.ts`), igual ao `web/vendor`: caminho fora da
  lista é 404, sem caminho do usuário no disco.
- Arquivo novo aqui só entra no ar depois de entrar na lista, com
  o tipo de conteúdo declarado. Cache `no-cache` + ETag: o
  navegador revalida e recebe 304 se nada mudou.
- O sincronizador do APK espelha esta pasta (e as das telas) para
  `www/`, então o mesmo arquivo existe no servidor e no APK.

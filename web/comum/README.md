# web/comum — arquivos compartilhados das três telas

Refatoração etapa 0 (v1.31): só o encanamento. Nenhuma tela usa
arquivo daqui ainda — CSS e JS comuns chegam nas etapas seguintes
(plano: v1.32 tokens/base, v1.33 componentes, v1.35 JS comum).

Como funciona:
- O servidor serve esta pasta por LISTA FECHADA (`ARQUIVOS_COMUM`
  em `src/server.ts`), igual ao `web/vendor`: caminho fora da lista
  é 404, sem caminho do usuário no disco.
- Arquivo novo aqui só entra no ar depois de entrar na lista, com
  o tipo de conteúdo declarado. Cache `no-cache` + ETag: o
  navegador revalida e recebe 304 se nada mudou.
- O sincronizador do APK copia esta pasta inteira para
  `www/comum/`, então o mesmo arquivo existe no servidor e no APK.

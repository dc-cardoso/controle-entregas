# RotaCerta — histórico de versões

O README descreve só o estado atual; o histórico mora aqui. A versão
vigente é a do `package.json` (fonte única — `/api/saude` lê dela).

## v1.25 (24/12/2026) — Fases 2+6 das auditorias: qualidade e documentação

- **CI no GitHub** (`.github/workflows/ci.yml`): Node 24, `npm ci`,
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

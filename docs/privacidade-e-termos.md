# Privacidade (LGPD) e Termos de Uso — v1.28 (24/12/2026)

Fonte pública e vigente dos textos: `src/documentos-legais.ts`, servidos
sem login em **`/termos`** e **`/privacidade`** (versão
`2026-12-24-v3`, com data e hash SHA-256 dos dois textos no rodapé).
Este documento é o resumo operacional para quem mantém o sistema — ele
não substitui os textos públicos nem revisão por advogado.

## Papéis (como declarado nos textos)

- **RotaCerta**: controlador dos dados da conta e da plataforma
  (cadastro, login, sessão, segurança, suporte, cobrança da assinatura
  da loja) e **operador** dos dados que a loja decide tratar.
- **Loja**: controladora da operação dela (motoboys vinculados,
  clientes/pedidos, valores combinados, extrato/acerto).
- **Motoboy e cliente final**: titulares dos dados.
- Operadores/suboperadores citados: iFood (recebe nome, telefone e tipo
  de veículo do motoboy nas etapas Logistics), Render (hospedagem),
  Neon (PostgreSQL), OpenFreeMap (mapa, dados © OpenStreetMap) e ViaCEP (CEP
  digitado no cadastro). Transferência internacional declarada sem
  inventar país.

## Aceite obrigatório antes de operar

- Loja (administrador) e motoboy (conta) só operam após aceitar a
  versão vigente: banner no painel/app com links para ler os textos
  inteiros, checkbox **não pré-marcado**, botão travado até marcar.
- Registro auditável na tabela `aceites_documentos` (migração aditiva
  23): perfil, usuário/loja/conta, versão, **hash dos textos aceitos**,
  IP só como hash, data/hora. Idempotente por pessoa+versão.
- Sem aceite: leitura (extrato/saldo/histórico), chat de acerto,
  concluir rota já despachada e acertar valores continuam; operação
  nova (despachar, receber rota, aceitar convite, configurar) é
  recusada **no servidor** com mensagem e caminho de aceite — APK
  antigo não fura a regra nem fica em beco. Recusar/adiar não apaga
  conta nem saldo. Nova versão dos documentos exige novo aceite.
- Cadastro novo (loja pública ou motoboy) já registra o aceite quando
  a tela declara a versão vigente; payload antigo cria a conta
  pendente de aceite. Loja provisionada pela plataforma: o
  administrador aceita após trocar a senha temporária.

## Inventário e retenção (o que o sistema realmente faz)

- Motoboy: nome, CPF (hash HMAC + cifrado, sem CNH), nascimento e
  endereço cifrados (AES-256-GCM), telefone (login), e-mail opcional,
  placa, código identificador (hash + cifrado). Exibição mascarada;
  visualização completa só loja vinculada/plataforma com senha, motivo
  e auditoria.
- GPS só no CHEGUEI/confirmação (sem rastreamento contínuo em segundo
  plano); distância anti-burla apenas sinaliza, nunca bloqueia código.
- Retenção real (`expurgarDadosAntigos`): cliente de pedido encerrado
  anonimizado após 90 dias; chat apagado após 180 dias (exceto vínculo
  com pendência aberta); sessões revogadas 30 dias; convites
  recusados/expirados sem operação 90 dias. Extrato, aceites e
  auditoria ficam por obrigação legal/defesa de direitos.
- Direitos na prática: motoboy exporta os próprios dados (JSON) e
  corrige nome/e-mail/nascimento/placa/endereço no app (CPF/telefone
  pelo suporte auditado); loja exporta os dados dela no painel
  (senha + auditoria) e tem expurgo escopado; plataforma anonimiza
  motoboy preservando lançamentos pseudonimizados. **Não há
  autoexclusão de conta** (motoboy ou loja): o pedido vai pelo canal e
  a plataforma executa — o texto público diz exatamente isso.
- Bases legais declaradas: execução de contrato (principal), obrigação
  legal, exercício de direitos/processo, legítimo interesse
  (segurança/antifraude). Consentimento só para o opcional — hoje não
  há marketing nem venda de dados.

## O que o responsável precisa preencher (marcadores)

Sem inventar CNPJ, endereço, e-mail ou encarregado, os textos mostram
`[a preencher pelo responsável: ...]` até estas variáveis serem
preenchidas **só no painel do Render** (declaradas `sync: false` no
`render.yaml`, nunca no repo/chat):

- `ROTACERTA_CONTROLADOR_NOME`
- `ROTACERTA_CONTROLADOR_DOCUMENTO` (CPF ou CNPJ)
- `ROTACERTA_CONTROLADOR_ENDERECO`
- `ROTACERTA_ENCARREGADO_NOME`
- `ROTACERTA_ENCARREGADO_EMAIL`
- `ROTACERTA_CONTATO_EMAIL`

Enquanto o e-mail não é publicado, o canal do titular declarado é o
suporte dentro do aplicativo/painel.

## Dívida declarada

- Revisão dos textos por advogado antes de loja pagante (nenhum texto
  elimina risco jurídico; não há "blindagem total").
- Preencher controlador/encarregado/e-mail acima e publicar o canal.
- Autoexclusão de conta pelo próprio titular (hoje: pedido pelo canal
  + execução pela plataforma).
- Registro de operações de tratamento (art. 37) formal e política
  interna de incidentes além do compromisso público de comunicação.

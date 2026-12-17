# Assinatura mensal da loja e exportação de motoboys (v1.19)

## Cobrança — desenho adotado

Mensalidade **pré-paga**: a loja paga (Pix, por exemplo), o
administrador da plataforma confirma o recebimento no painel e o
sistema renova **+1 mês de uso automaticamente**:

- Renovando antes de vencer, o mês novo **empilha** a partir do
  vencimento atual (não perde dias).
- Estando vencida/pausada, confirmar o pagamento **reativa** e o mês
  conta da confirmação.
- Valor e forma de pagamento ficam registrados no histórico da loja
  (sem nenhum dado de cartão) e vêm pré-preenchidos no próximo mês.
- Sem gateway de pagamento no início: ativação manual pelo admin.
  Gateway/automação só faz sentido com volume (taxa e integração não
  se pagam com poucas lojas).

Botão principal no cartão de cada loja (painel da plataforma):
**"Confirmar pagamento e renovar mês"**.

## Pausa do serviço

- **Pausa automática (opcional por loja)**: ligada, se não houver
  renovação em até **5 dias corridos** após o vencimento (carência),
  o serviço pausa sozinho. Durante a carência a loja funciona com
  aviso visível de vencimento/atraso; perto do vencimento também há
  aviso. A pausa é aplicada na primeira leitura (plataforma, painel,
  evento iFood) — sem depender de cron em servidor que dorme.
- **"Pausar serviço" manual**: pausa imediata, com motivo opcional e
  confirmação da senha da plataforma.
- **Reativar**: botão próprio (sem pagamento) ou confirmar pagamento.
- Loja pausada vê **"Serviço pausado — favor entrar em contato com o
  administrador"** (web e APK Loja) e não opera; dados preservados.
  Motoboy vinculado não recebe despacho novo dessa loja nem entra
  nela como loja ativa, mas extrato/acerto/histórico continuam
  visíveis. Pedidos iFood que chegam com a loja pausada são
  registrados e auditados (ack normal), sem despacho, e o
  diagnóstico mostra o motivo.
- Lojas sem assinatura registrada funcionam como antes até o admin
  ativar o primeiro período.
- Todas as ações (pagamento, pausa manual/automática, reativação,
  liga/desliga da pausa automática) ficam na auditoria com
  quem/quando/motivo.

## Exportação da lista de motoboys

No painel da plataforma (seção Motoboys): **Gerar PDF** e **Gerar
Excel (.xlsx)** com nome, telefone, placa, CPF, status, lojas
vinculadas, cadastro (Excel também e-mail e loja ativa).

- Ação sensível: exige a **senha da plataforma** e fica **auditada**
  (formato, total, CPF completo ou não).
- **CPF mascarado por padrão**; completo só marcando a opção
  explícita "incluir CPF completo".
- XLSX de verdade gerado no servidor sem dependência nova (zip/XML
  próprios, células de texto — fórmula colada em nome não executa).
- No APK Admin salva em **Downloads** e oferece compartilhar (ponte
  nativa da v1.18); na web baixa normalmente.

## v1.20 — pausa na hora, extrato de pagamentos e rotas por loja

- **Card "Serviço pausado" legível**: a causa era variável CSS
  inexistente (`--superficie`) com fallback branco + texto do tema
  escuro (contraste 1,16:1). Agora usa `--cartao`/`--texto` do tema
  (claro 16,6:1, escuro 14,3:1; texto suave ≥5,3:1), sem mensagem
  duplicada. Varredura removeu também `--fundo`/`--borda` inexistentes.
- **Pausa/reativação/renovação na hora**: evento `assinatura` pelo
  canal de tempo real para a loja E todos os motoboys vinculados
  (antes só a loja; motoboy esperava o polling de 8s). Pausa automática
  agora é aplicada pelo servidor a cada minuto (antes era preguiçosa,
  só na leitura) e avisa no mesmo instante. Latência medida em teste:
  72 ms até loja e motoboy receberem.
- **Extrato de pagamentos (admin)**: seção própria com data, loja,
  valor, forma, período renovado e quem confirmou; filtro por loja e
  período; total no período; PDF/Excel com senha + auditoria, salvando
  em Downloads/compartilhar no APK Admin.
- **Lojas e rotas realizadas (admin)**: rotas por loja nos últimos
  30 dias (seletor 7/30/90), total geral do período, busca e ordenação.
  Definição visível na tela: rota realizada = entrega concluída
  (pedido `entregue` com `entregue_em` na janela); cancelado,
  devolvido e não devolvido não contam. Sem dado pessoal.
- **Confirmar pagamento idempotente**: chave por confirmação; clique
  duplo/reenvio não empilha mês em dobro (migração 19, aditiva).

### Auditoria adversarial da pausa (v1.20)

Regra definida: **rota já despachada antes da pausa pode concluir e
gerar acerto** (o cliente já está esperando; bloquear criaria prejuízo
sem fechar brecha operacional) — nada novo passa.

| Tentativa | Resultado |
|---|---|
| API direta da loja pausada (pedidos, despacho, pronto, retornar, chat, financeiro, convites, tabela, usuários, extrato geral/PDF, exportação LGPD, iFood conectar/atualizar/desconectar, abrir loja) | 403 `servicoPausado` no servidor em todas |
| Apelidos antigos de rota (APK velho: `/api/pedidos`, `/api/despachar`, `/api/chat`) | 403 igual |
| `/api/estado` com loja pausada (API/cache/APK antigo) | estado mínimo: sem pedidos, motoboys, lançamentos, mensagens |
| Sessão antiga (token pré-pausa) e login novo durante a pausa | só tela de pausado; operar recusado |
| Loja/motoboy chamando endpoints de assinatura/relatórios do admin | 401 (sessão de plataforma separada) |
| Motoboy entrar na loja pausada como ativa | recusado; extrato/acerto seguem em Minhas lojas |
| Motoboy concluir rota já despachada (CHEGUEI + código) | permitido, gera acerto (regra acima) |
| Motoboy localização/status na loja pausada | 403 |
| Chat motoboy→loja pausada | só com rota em andamento ou pendência de acerto; operacional bloqueado |
| Pedido novo iFood com loja pausada (webhook/polling) | registrado e auditado, sem aviso operacional e sem despacho; não reativa |
| Reconectar iFood / manipular datas pelo cliente / relógio do aparelho | rotas iFood da loja 403; tempo e período são do servidor |
| Confirmar pagamento duplicado (clique duplo) | chave de idempotência recusa o segundo |
| Exportar por rota alternativa com loja pausada | extrato geral, PDF e exportação LGPD 403 |

Limites honestos: concluir rota em andamento e o acerto dela são
intencionais; pedido iFood que chega pausado fica registrado na fila
para quando reativar (não some, não despacha). Quem tem a senha da
plataforma é o administrador — step-up protege pausa e exportações.

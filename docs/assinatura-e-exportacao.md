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

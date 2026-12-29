# Especificação — Aplicação de Controle de Entregas Próprias (iFood)
## Versão 1 — 11/12/2026 (com estado atual anotado)

> Estado atual (v1.45): o sistema descrito aqui está construído e em
> teste hospedado, multi-loja, com motoboy separado da loja (conta
> única, só CPF, sem CNH), assinatura mensal da loja, painel da
> plataforma e eventos em tempo real. Onde esta especificação original
> divergia do construído, o texto abaixo foi corrigido — em especial:
> **offline é requisito futuro** (hoje tudo é online-only) e
> **notificação imediata é o serviço Android por long-poll, sem FCM**.
> Na v1.28, **Termos e Aviso de Privacidade públicos versionados**
> (`/termos`, `/privacidade`) com **aceite obrigatório registrado**
> antes de loja/motoboy operarem (extrato/saldo sempre visíveis sem
> aceite; detalhe em `docs/privacidade-e-termos.md`).
> Na v1.29, o **valor a devolver** devido é o **valor a cobrar**
> quando existe; o valor declarado pelo motoboy fica registrado à
> parte e a divergência é sinalizada à loja (sem valor a cobrar,
> vale o declarado; prospectivo — gravado não muda).
> Matriz requisito → módulo → teste: `docs/rastreabilidade.md`.

Sistema para lojas que vendem pelo iFood com **motoboys próprios**: controle de despacho, rota, confirmação de entrega por localização e código, e faturamento dos motoboys.

---

## 1. Arquitetura

Três partes, com a **nossa API** no centro:

1. **Nossa API (servidor):** conversa com a API oficial do iFood, guarda pedidos, motoboys, localizações e faturamento, aplica as regras e publica eventos em tempo real (long-poll; serviço Android notifica com o app minimizado — FCM é futuro).
2. **Painel web da loja:** fila de pedidos, despacho, mapa ao vivo, cadastros, valores por região e faturamento.
3. **APK do motoboy:** entregas atribuídas, rota, confirmação, chat com a loja, GPS e faturamento dele.

Painel e APK falam só com a nossa API. Só a nossa API fala com o iFood.

**Escopo:** a aplicação é **só de logística**. A confirmação do pedido no iFood continua do jeito que a loja já faz hoje (Gestor de Pedidos/PDV atual). Nossa aplicação recebe o pedido já confirmado e cuida do despacho em diante, sem confirmar nada em duplicidade.

## 2. Usuários e acessos

- **Administrador da loja:** cadastros, tabela de valores, diária, faturamento, pagamentos e vales.
- **Administrador da loja:** pedidos, despacho, chat, código de devolução, valores e diária. (Não existe perfil de despachante separado.)
- **Motoboy:** só as próprias entregas, chat com a loja e o próprio faturamento.
- Sem cadastro público em produção (fechado por padrão): loja nasce pelo painel da plataforma; motoboy cria a própria conta única e entra por convite da loja. Login do motoboy pelo telefone + senha.
- Desenho preparado para **multi-loja**: cada loja vê só os seus pedidos, motoboys e valores.

## 3. Motoboys: cadastro e escala do dia

- Cadastro: **nome completo, telefone, placa da moto e CPF** (CPF exibido mascarado, guardado só se a loja usa para pagamento/contrato — LGPD).
- No início da operação, a loja marca quem está **ativo no dia**.
- Status ao vivo de cada ativo: **na loja** (disponível), **em rota**, **retornando**, **pausado/offline**.
- **Fila de espera** visível (ordem de chegada/rodízio), para a atribuição ser justa.

## 4. Pedidos na tela da loja

Cada pedido confirmado aparece automaticamente com:

- **Código do pedido em destaque** — o código que sai na comanda/nota, para a loja conferir fisicamente.
- Nome do cliente, descrição curta dos itens, bairro/região, valor da rota calculado e tempo decorrido.
- **Forma de pagamento destacada:** já pago online, **dinheiro na entrega** (com troco para quanto) ou **levar maquininha** (cartão na entrega). Vem dos detalhes do pedido no iFood.
- **Tem bebida:** marcação do logista, destacada no pedido. O sistema sugere a marcação olhando os itens; o logista confirma ou ajusta antes do despacho.
- **Observações:** a observação do cliente vinda do iFood aparece automaticamente; o logista pode adicionar a dele. **Depois de despachado, observação não altera mais** (fica registrada com autor e horário).

Por dentro, cada pedido guarda também o **código localizador** do iFood (`phone.localizer`, vem nos detalhes do pedido) e as **coordenadas do cliente** (latitude/longitude do endereço cadastrado). O motoboy nunca procura nem digita o localizador.

Estados do pedido: novo → confirmado → pronto → despachado → entregue / cancelado / devolução pendente → devolvido.

## 5. Despacho

1. Pedidos prontos: a loja **seleciona um ou vários pedidos pelo código** e clica em **Despachar**.
2. A aplicação pergunta **qual motoboy** (só os ativos no dia); a loja escolhe e confirma.
3. Os pedidos vão para o APK do motoboy na hora, com notificação do serviço de eventos. Uma saída pode levar vários pedidos; cada um mantém o valor da sua região.
4. **A aplicação avisa o iFood automaticamente:** marca os pedidos como prontos e chama o despacho oficial de entrega própria (`/dispatch`) para cada pedido da saída. O status muda no iFood e o cliente recebe o aviso de "saiu para entrega", sem ninguém mexer no Gestor de Pedidos.
5. Observações e marcação de bebida travam no despacho.

## 6. Aplicativo do motoboy

- Lista das entregas dele, com destaques de **pagamento** (dinheiro/maquininha) e **bebida**. Ele **escolhe qual entregar primeiro** (pode reordenar a sequência sugerida).
- Ao abrir um pedido, duas opções: **Iniciar rota** ou **Digitar código**.
  - **Iniciar rota** abre o app de mapas que ele usa (Waze, Google Maps ou outro) já com a localização do cliente.
  - Chegando, volta ao nosso app e digita **só o código do cliente**.
- **Confirmação de entrega:** o motoboy digita o código que o cliente informa na entrega e nossa API envia **exatamente esse código** ao endpoint oficial `verifyDeliveryCode` — quem valida é o iFood (confirmado em teste real no Portal do Parceiro: só o código correto é aceito; código errado retorna erro). Só marcamos entregue e lançamos a taxa se o iFood aceitar; código recusado mantém o pedido em rota, conta tentativa persistida e bloqueia temporariamente após 5 erros. O localizador (`phone.localizer`) é só referência/0800, guardado cifrado e nunca usado como código de entrega nem exibido. Ninguém abre o site de confirmação do iFood.
  - Pedido manual/local: a loja pode cadastrar um código do cliente no lançamento e a conferência é local, com o mesmo erro/limite; sem código cadastrado, o digitado fica como prova interna.
  - Registramos horário e proximidade do GPS ao ponto do cliente como prova complementar.
  - Pagamento na entrega: ao confirmar, registra **quanto recebeu** (dinheiro/troco ou cartão), fechando o caixa da rota.
- Pedido concluído some da tela do motoboy e aparece **entregue** na tela da loja.
- **Chat loja ↔ motoboy** no app, com notificação imediata e mensagens rápidas.
- **Offline é requisito futuro (decisão D1) — hoje NÃO existe fila
  offline.** Online-only hoje: login, fila de pedidos, despacho,
  Iniciar rota, CHEGUEI, código do cliente/devolução, chat, GPS,
  extrato/saldo e notificações. Sem internet, a ação não acontece e
  nada sincroniza depois; a tela mostra o erro e a pessoa tenta de
  novo com sinal. Fila offline (idempotência, conflito, expiração)
  só como produto novo decidido, não como correção.

## 7. Cancelamento e devolução

- Cancelamento no iFood (antes ou depois de sair) chega por evento à nossa API: pedido fica **vermelho** no APK do motoboy, com alerta imediato e aviso de devolução; na tela da loja também.
- A loja gera um **código de devolução aleatório** para o pedido. Ele só sai da tela do motoboy quando ele **retorna à loja, devolve o pedido e digita o código de devolução** (loja confirma o recebimento; foto opcional).
- Pedido pendente de devolução **não bloqueia** novas rotas; fica visível como registro até a baixa.
- Pagamento da rota cancelada após o despacho **não entra automático** no faturamento: fica pendente até a loja escolher **integral, parcial (metade) ou nenhum pagamento** (ex.: motoboy nem tinha se encaminhado) e confirmar. Só então vira lançamento identificado no extrato (opção, autor, horário; "nenhum" gera lançamento de R$ 0,00 auditável). Decisão imutável; correção só por estorno/ajuste. Cancelamento antes do despacho só remove da fila, sem pagamento nem pendência. (Decisão do Daniel, 12/12/2026, testando a v1.5.)

## 8. Valores por região

- Motoboy fixo recebe **valor da rota**, não o valor da nota. A loja define a tabela:
  - por **raio** de distância da loja, e/ou
  - **desenhando regiões no mapa** (polígonos), cada uma com seu valor.
- A tabela **só pode ser alterada com a loja fechada** (trava do sistema). Cada alteração gera uma **nova versão**; pedidos já despachados mantêm o valor vigente no despacho.
- O motoboy abre o mapa no app e **confere os valores de cada região**.
- O valor de cada pedido é calculado pela **localização informada pelo iFood**.
- **Localização errada:** botão no APK para informar a divergência; ao chegar no local certo, o app **captura a localização correta**. A loja aprova a correção e, se a região real for outra, a diferença entra como ajuste no faturamento.

## 9. Monitoramento de localização

- APK pede autorização de localização; a loja vê no mapa onde está cada motoboy ativo.
- Monitoramento **só durante o turno ativo** (check-in até o fim da escala), com aviso claro ao motoboy. Ping de GPS em intervalo que não destrua a bateria; histórico de trajeto por período limitado, só para a operação.

## 10. Faturamento

Aba de faturamento dos dois lados: a loja acompanha ganhos e rotas concluídas de cada motoboy; o motoboy confere o dele.

- Composição: **diária** pré-configurada pela loja **+ taxas de entrega** de cada rota.
- Extrato detalhado e **imutável**: cada lançamento com número do pedido e valor da rota; diária, ajustes, vales e pagamentos como lançamentos próprios. Correção só com estorno registrado (motivo e autor).
- Saldo acumula até o pagamento (mesmo dia ou conforme combinado):
  - A loja emite **pedido de pagamento** informando o valor; o motoboy abre o faturamento e **confirma o recebimento**; fica registrado.
  - Pagamento **integral** zera o saldo; **parcial** deixa o saldo a pagar.
  - **Vale/adiantamento:** a loja abre a solicitação com o valor, o motoboy **aceita** no app e o valor entra no faturamento; se o saldo estava zerado, fica **negativo** até as próximas rotas cobrirem.
- Caixa da rota: valores recebidos em dinheiro/cartão na entrega aparecem para a loja conferir a devolução.
- Exportação do período em PDF/planilha; fechamento por dia/semana/quinzena sem apagar o histórico.

## 11. Integração com o iFood

- Só pela **API oficial**, categoria de aplicativo **Logística**, módulos: **Autenticação, Ordem, Eventos e Comerciante**.
- Usos principais: eventos de pedido (novo, cancelado, endereço alterado) por webhook/polling; detalhes do pedido (itens, cliente, endereço escrito + coordenadas, pagamento, localizador); marcar pronto e despachar; confirmar entrega (`verifyDeliveryCode`).
- Boas práticas obrigatórias: confirmar leitura de eventos, renovar token antes de vencer, webhook HTTPS com validação de assinatura, polling no intervalo recomendado, tratar cancelamentos corretamente (cancelamentos excessivos penalizam a loja).
- **Não automatizar o site de confirmação de entrega** nem raspar o Gestor de Pedidos: só API oficial.
- Dados do cliente usados só para a entrega (LGPD), apagados/anonimizados após o período necessário. Detalhes do pedido ficam disponíveis na API por 7 dias.
- Marca iFood: o sistema não pode parecer produto oficial do iFood.

## 12. Homologação e custos

- Sandbox gratuito, sem loja real: conta no Portal do Desenvolvedor gera loja e app de teste; pedidos de teste automáticos ou manuais.
- Produção exige **homologação** com aplicativo completo e funcional, conta **Profissional com CNPJ e CNAE de tecnologia**. Ponto aberto: CNAEs de desenvolvimento de software não são permitidos ao MEI — conferir o CNAE atual contra a lista aceita pelo portal; se não for aceito, alternativas são abrir ME (com custo de contabilidade) ou operar em modo manual.
- API e homologação: **gratuitos**. Operação: servidor/banco (grátis no início), mapas gratuitos (OpenFreeMap/MapLibre), domínio ~R$ 40/ano opcional, Play Store US$ 25 únicos se publicar o APK (instalação direta é grátis). Firebase/FCM só se o push de verdade for adotado.
- Cada loja real autoriza o acesso aos pedidos dela após a homologação.

## 13. Fases de construção

1. **Modo manual:** painel + APK completos, pedidos lançados pela loja — resolve o problema da primeira loja sem depender de homologação.
2. **Sandbox iFood:** conectar a API de testes; validar eventos, despacho automático e confirmação de entrega.
3. **Homologação:** checklist oficial do iFood, conta CNPJ/CNAE resolvida.
4. **Produção:** loja autoriza; pedidos caem automaticamente. Depois, oferecer a outras lojas por mensalidade.

## 14. Decisões pendentes

1. ~~Rota cancelada depois do despacho: paga integral, metade ou não paga?~~ **Resolvido (12/12/2026):** a loja decide caso a caso — integral, parcial (metade) ou nenhum — antes de entrar no faturamento.
2. Valor por pedido entregue, mesmo levando vários na mesma saída — confirmar.
3. ~~CPF do motoboy obrigatório ou opcional?~~ **Resolvido**: obrigatório e validado, só CPF identifica (sem CNH).
4. ~~Já nasce multi-loja?~~ **Resolvido**: multi-loja construído, com isolamento testado.
5. ~~Conta do Portal pessoal ou profissional?~~ **Resolvido**: profissional, CNPJ do MEI, CNAE 6190-6/99 aceito (ver atualização abaixo).

## Atualização 11/12/2026 (noite) — conta no Portal do Desenvolvedor
- Conta criada como **Profissional**, com o CNPJ do MEI vinculado e objetivo de empresa de software declarado.
- CNAE registrado no portal: **6190-6/99** (outras atividades de telecomunicações), aceito no cadastro.
- Isso libera o sandbox e indica que a barreira de CNAE temida pode não existir; **não é ainda a homologação** — ela continua sendo etapa posterior, com o aplicativo completo e validação do iFood.

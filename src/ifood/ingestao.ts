// Ingestão de pedidos do iFood: polling de eventos + webhook pelo MESMO
// caminho idempotente, para o pedido de teste (e depois o real) aparecer no
// painel sem duplicar.
//
// Regras que este módulo garante:
//  - polling no intervalo oficial (30s, nunca mais rápido), por loja
//    conectada (token distribuído da loja) e/ou modo centralizado
//    (token do aplicativo, filtrado pelos merchantIds vinculados);
//  - acknowledgment SÓ dos eventos processados e persistidos — evento que
//    falhou (detalhes ainda indisponíveis, API fora) volta no próximo
//    polling e é reprocessado sem duplicar (idempotência por ifoodOrderId);
//  - PLACED cria o pedido como "aguardando_confirmacao": a confirmação no
//    iFood continua como a loja já faz (Gestor/PDV); CONFIRMED libera para
//    despacho, READY_TO_PICKUP marca pronto, CONCLUDED/DELIVERED encerra o
//    pedido (sai da fila ativa; taxa da rota lançada uma vez se despachado
//    com motoboy, sem taxa se concluiu sem despacho local) e CANCELLED
//    cancela seguindo a regra existente (após o despacho vira devolução +
//    decisão de pagamento). DISPATCHED externo tira da fila de despacho,
//    DELIVERY_RETURNED_TO_ORIGIN baixa a devolução e os eventos de
//    rastreamento/informativos são registrados/auditados sem regressão.
//    Catálogo oficial completo em docs/ifood-sandbox.md;
//  - loja desativada: evento só auditado, nenhum pedido criado;
//    merchantId desconhecido: auditado e ignorado com segurança;
//  - erro/429: backoff exponencial (com Retry-After quando o iFood manda),
//    sem martelar a API e sem travar a subida do servidor.
import * as db from "../db.js";
import { publicarEvento } from "../eventos.js";
import * as dom from "../dominio.js";
import type { Banco, ItemPedidoIfood, Pedido } from "../tipos.js";
import { dinheiro, sugereBebida } from "../util.js";
import {
  ErroIfood,
  buscarEventos,
  confirmarLeituraEventos,
  detalhesPedido,
  ifoodLigado,
  obterToken,
  type EventoIfood,
} from "./cliente.js";
import { tokenDaLoja, tokenParaLoja } from "./conexao.js";
import { aplicarPausasAutomaticas } from "../assinatura.js";
import { mensagemSimplesErroIfood, registrarErroIfood } from "./diagnostico.js";

export const INTERVALO_POLLING_MS = 30_000; // mínimo oficial recomendado

// Catálogo oficial de eventos de pedido (Order events): código curto ->
// fullCode. Inclui os terminais (CONCLUDED/CANCELLED), despacho, retorno/
// devolução, handshake, alteração e rastreamento da entrega iFood.
const CODIGOS_CURTOS: Record<string, string> = {
  PLC: "PLACED",
  CFM: "CONFIRMED",
  PRS: "PREPARATION_STARTED",
  SPS: "SEPARATION_STARTED",
  SPE: "SEPARATION_ENDED",
  RTP: "READY_TO_PICKUP",
  DSP: "DISPATCHED",
  CON: "CONCLUDED",
  DLV: "DELIVERED",
  CAN: "CANCELLED",
  CAR: "CANCELLATION_REQUESTED",
  CARF: "CANCELLATION_REQUEST_FAILED",
  HSD: "HANDSHAKE_DISPUTE",
  HSS: "HANDSHAKE_SETTLEMENT",
  OPA: "ORDER_PATCHED",
  DAR: "DELIVERY_ADDRESS_CHANGE_REQUESTED",
  ADR: "ASSIGN_DRIVER",
  GTO: "GOING_TO_ORIGIN",
  AAO: "ARRIVED_AT_ORIGIN",
  CLT: "COLLECTED",
  AAD: "ARRIVED_AT_DESTINATION",
  DRGO: "DELIVERY_RETURNING_TO_ORIGIN",
  DRDO: "DELIVERY_RETURNED_TO_ORIGIN",
  DRCR: "DELIVERY_RETURN_CODE_REQUESTED",
  RPS: "RECOMMENDED_PREPARATION_START",
  DGAC: "DELIVERY_GROUP_ASSOCIATED",
  // Variações de fullCode que aparecem em páginas oficiais do módulo:
  ORDER_CONFIRMED: "CONFIRMED",
  ORDER_CANCELLED: "CANCELLED",
};

// Todos os eventos oficiais são tratados ou registrados/auditados —
// nenhum terminal pode ficar ignorado (era a causa de pedido concluído
// no iFood continuar ativo aqui: CONCLUDED não estava nesta lista).
const CODIGOS_RELEVANTES = new Set([
  "PLACED",
  "CONFIRMED",
  "PREPARATION_STARTED",
  "SEPARATION_STARTED",
  "SEPARATION_ENDED",
  "READY_TO_PICKUP",
  "DISPATCHED",
  "CONCLUDED",
  "DELIVERED", // equivalente terminal (FOOD_SELF_SERVICE)
  "CANCELLED",
  "CANCELLATION_REQUESTED",
  "CANCELLATION_REQUEST_FAILED",
  "HANDSHAKE_DISPUTE",
  "HANDSHAKE_SETTLEMENT",
  "ORDER_PATCHED",
  "DELIVERY_ADDRESS_CHANGE_REQUESTED",
  "ASSIGN_DRIVER",
  "GOING_TO_ORIGIN",
  "ARRIVED_AT_ORIGIN",
  "COLLECTED",
  "ARRIVED_AT_DESTINATION",
  "DELIVERY_RETURNING_TO_ORIGIN",
  "DELIVERY_RETURNED_TO_ORIGIN",
  "DELIVERY_RETURN_CODE_REQUESTED",
  "DELIVERY_DROP_CODE_REQUESTED",
  "RECOMMENDED_PREPARATION_START",
  "DELIVERY_GROUP_ASSOCIATED",
]);

// Informativos/rastreamento: sem mudança de status (entrega própria não
// usa entregador do iFood), mas registrados no pedido e auditados uma
// vez por código — repetição de polling/webhook não duplica a auditoria.
const CODIGOS_INFORMATIVOS = new Set([
  "ASSIGN_DRIVER",
  "GOING_TO_ORIGIN",
  "ARRIVED_AT_ORIGIN",
  "COLLECTED",
  "ARRIVED_AT_DESTINATION",
  "DELIVERY_RETURNING_TO_ORIGIN",
  "DELIVERY_RETURN_CODE_REQUESTED",
  "DELIVERY_DROP_CODE_REQUESTED",
  "RECOMMENDED_PREPARATION_START",
  "DELIVERY_GROUP_ASSOCIATED",
]);

export interface EventoNormalizado {
  id: string;
  codigo: string; // código completo (PLACED, CONFIRMED...)
  orderId: string;
  merchantId: string | null;
  createdAt: string | null;
  // Só campos seguros de cancelamento/negociação (nunca a mensagem do
  // cliente nem evidências do handshake).
  motivoCancelamento?: string;
  statusNegociacao?: string;
  prazoRespostaEm?: string;
}

const texto = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const objeto = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const numero = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

// Aceita o evento como a API documenta (id/code/fullCode/orderId/
// merchantId/createdAt) e variações defensivas (metadata, merchant.id).
export function normalizarEventoIfood(bruto: unknown): EventoNormalizado | null {
  const e = objeto(bruto);
  const metadata = objeto(e.metadata);
  const orderId = (texto(e.orderId) || texto(metadata.orderId)).slice(0, 80);
  if (!orderId) return null;
  const brutoCodigo = (texto(e.fullCode) || texto(e.code)).toUpperCase().slice(0, 64);
  const codigo = CODIGOS_CURTOS[brutoCodigo] ?? brutoCodigo;
  if (!codigo) return null;
  const merchantId =
    (texto(e.merchantId) || texto(metadata.merchantId) || texto(objeto(e.merchant).id)).slice(0, 80) || null;
  const disputa = objeto(metadata.dispute ?? e.dispute);
  const acordo = objeto(metadata.settlement ?? e.settlement);
  const prazoBruto = texto(disputa.expiresAt) || texto(metadata.expiresAt);
  return {
    id: (texto(e.id) || `${codigo}:${orderId}`).slice(0, 128),
    codigo,
    orderId,
    merchantId,
    // Data inválida/futura não entra: viraria entregueEm/despachadoEm falso.
    createdAt: (() => {
      const bruto = texto(e.createdAt);
      const ms = Date.parse(bruto);
      return Number.isFinite(ms) && ms <= Date.now() + 3600_000
        ? new Date(ms).toISOString()
        : null;
    })(),
    motivoCancelamento:
      (texto(metadata.reason) || texto(e.reason) || texto(acordo.reason)).slice(0, 200) || undefined,
    statusNegociacao: (texto(acordo.status) || texto(metadata.status)).slice(0, 64) || undefined,
    prazoRespostaEm: Number.isFinite(Date.parse(prazoBruto))
      ? new Date(prazoBruto).toISOString() : undefined,
  };
}

export function mensagemErroIfood(e: unknown): string {
  return mensagemSimplesErroIfood(e);
}

// ------------------------------------------------------- mapeamento
function resumoItens(itensBrutos: unknown): string {
  if (!Array.isArray(itensBrutos)) return "";
  const partes: string[] = [];
  const nomeComOpcoes = (item: Record<string, unknown>): string => {
    const nome = texto(item.name);
    if (!nome) return "";
    const opcoes = Array.isArray(item.options) ? item.options.slice(0, 30) : [];
    const nomesOpcoes = opcoes
      .map((o) => {
        const op = objeto(o);
        const qtd = numero(op.quantity) ?? 1;
        const base = texto(op.name);
        if (!base) return "";
        const sub = Array.isArray(op.customizations)
          ? op.customizations.map((c) => texto(objeto(c).name)).filter(Boolean)
          : [];
        const rotulo = sub.length ? `${base}: ${sub.join(", ")}` : base;
        return qtd > 1 ? `${formatarQuantidade(qtd)}x ${rotulo}` : rotulo;
      })
      .filter(Boolean);
    return nomesOpcoes.length ? `${nome} (${nomesOpcoes.join("; ")})` : nome;
  };
  for (const bruto of itensBrutos.slice(0, 100)) {
    const item = objeto(bruto);
    const nome = nomeComOpcoes(item);
    if (!nome) continue;
    const qtd = numero(item.quantity) ?? 1;
    const obs = texto(item.observations);
    partes.push(`${formatarQuantidade(qtd)}x ${nome}${obs ? ` (obs.: ${obs})` : ""}`);
  }
  return partes.join(", ").slice(0, 2000);
}

const formatarQuantidade = (q: number): string =>
  Number.isInteger(q) ? String(q) : String(Math.round(q * 100) / 100).replace(".", ",");

// Itens estruturados dos detalhes oficiais (items[]: id do catálogo,
// uniqueId da linha, externalCode, name, quantity, index) — guardados
// para exibição dos itens. Sem inventar identificador.
export function extrairItensIfood(detalhesBrutos: unknown): ItemPedidoIfood[] {
  const d = objeto(detalhesBrutos);
  if (!Array.isArray(d.items)) return [];
  const itens: ItemPedidoIfood[] = [];
  d.items.slice(0, 100).forEach((bruto, i) => {
    const item = objeto(bruto);
    const nome = texto(item.name);
    if (!nome) return;
    const quantidade = numero(item.quantity) ?? 1;
    itens.push({
      ...(texto(item.id) ? { id: texto(item.id).slice(0, 128) } : {}),
      ...(texto(item.uniqueId) ? { uniqueId: texto(item.uniqueId).slice(0, 128) } : {}),
      ...(texto(item.externalCode) ? { externalCode: texto(item.externalCode).slice(0, 128) } : {}),
      nome: nome.slice(0, 200),
      quantidade: quantidade > 0 ? Math.min(quantidade, 10_000) : 1,
      indice: numero(item.index) ?? i,
    });
  });
  return itens;
}

interface PedidoMapeado {
  dados: dom.NovoPedido;
  merchantIdDetalhes: string | null;
}

// Detalhes oficiais (GET /order/v1.0/orders/{id}) -> pedido interno.
// Sem inventar: código de confirmação do cliente não vem nos detalhes
// (só o localizador do 0800, guardado cifrado e nunca exibido); sem
// coordenadas válidas, usa as da loja para a rota não quebrar.
export function mapearDetalhesPedidoIfood(
  detalhesBrutos: unknown,
  evento: EventoNormalizado,
  loja: { lat: number; lng: number },
): PedidoMapeado {
  const d = objeto(detalhesBrutos);
  const cliente = objeto(d.customer);
  const entrega = objeto(d.delivery);
  const endereco = objeto(entrega.deliveryAddress);
  const coordenadas = objeto(endereco.coordinates);
  const pagamentos = objeto(d.payments);
  const metodos = (Array.isArray(pagamentos.methods) ? pagamentos.methods : []).map(objeto);
  const total = objeto(d.total);

  const latBruta = numero(coordenadas.latitude);
  const lngBruta = numero(coordenadas.longitude);
  const coordsValidas =
    latBruta !== null && lngBruta !== null &&
    latBruta >= -90 && latBruta <= 90 && lngBruta >= -180 && lngBruta <= 180 &&
    !(latBruta === 0 && lngBruta === 0);

  const offline = metodos.filter(
    (m) => texto(m.type).toUpperCase() === "OFFLINE" || m.prepaid === false,
  );
  const pendente =
    numero(pagamentos.pending) ??
    offline.reduce((s, m) => s + (numero(m.value) ?? 0), 0);
  const prePago =
    numero(pagamentos.prepaid) ??
    metodos
      .filter((m) => !offline.includes(m))
      .reduce((s, m) => s + (numero(m.value) ?? 0), 0);
  let pagamento: Pedido["pagamento"] = "online";
  let trocoPara: number | undefined;
  if (pendente > 0) {
    const principal = [...offline].sort(
      (a, b) => (numero(b.value) ?? 0) - (numero(a.value) ?? 0),
    )[0];
    if (principal && texto(principal.method).toUpperCase() === "CASH") {
      pagamento = "dinheiro";
      const troco = numero(objeto(principal.cash).changeFor);
      if (troco !== null && troco > 0) trocoPara = troco;
    } else {
      pagamento = "maquininha";
    }
  }
  const valorPedido =
    numero(total.orderAmount) ??
    (prePago + pendente > 0
      ? prePago + pendente
      : metodos.reduce((s, m) => s + (numero(m.value) ?? 0), 0));

  const observacoes: string[] = [];
  if (texto(entrega.observations)) observacoes.push(texto(entrega.observations));
  if (texto(d.extraInfo)) observacoes.push(texto(d.extraInfo));
  if (pendente > 0 && prePago > 0)
    observacoes.push(
      `Pagamento parcial: já pago online ${dinheiro(prePago)}; cobrar na entrega ${dinheiro(pendente)}.`,
    );
  else if (pendente > 0 && offline.length > 1)
    observacoes.push(`Cobrar na entrega: ${dinheiro(pendente)}.`);

  const enderecoBase =
    texto(endereco.formattedAddress) ||
    [texto(endereco.streetName), texto(endereco.streetNumber)].filter(Boolean).join(", ");
  const complementos = [texto(endereco.complement), texto(endereco.reference)]
    .filter((p) => p && !enderecoBase.includes(p));
  const criadoEmBruto = texto(d.createdAt) || evento.createdAt || "";
  const criadoEm = Number.isFinite(Date.parse(criadoEmBruto))
    ? new Date(criadoEmBruto).toISOString()
    : undefined;

  return {
    merchantIdDetalhes: texto(objeto(d.merchant).id).slice(0, 80) || null,
    dados: {
      codigo: (texto(d.displayId) || evento.orderId.slice(-6).toUpperCase()).slice(0, 32),
      localizador: texto(objeto(cliente.phone).localizer).slice(0, 64),
      ifoodOrderId: evento.orderId,
      cliente: (texto(cliente.name) || "Cliente iFood").slice(0, 120),
      itensResumo: resumoItens(d.items),
      endereco: ([enderecoBase, ...complementos].filter(Boolean).join(" - ") || "Endereço não informado pelo iFood").slice(0, 300),
      bairro: (texto(endereco.neighborhood) || texto(endereco.city)).slice(0, 80),
      lat: coordsValidas ? latBruta! : loja.lat,
      lng: coordsValidas ? lngBruta! : loja.lng,
      pagamento,
      trocoPara,
      valorPedido: Math.round(Math.max(0, valorPedido) * 100) / 100,
      // A cobrar do cliente na entrega (dinheiro/maquininha): vira saldo
      // a devolver do motoboy quando a entrega conclui.
      valorACobrar: pendente > 0 ? Math.round(pendente * 100) / 100 : undefined,
      observacaoCliente: observacoes.join(" ").slice(0, 2000),
      // O mais avançado entre evento e detalhes: pedido que já chega
      // concluído nasce encerrado, fora da fila de logística.
      status: statusInicialDoEvento(
        (() => {
          const dosDetalhes = codigoStatusDosDetalhes(detalhesBrutos);
          return dosDetalhes &&
            (ORDEM_STATUS[dosDetalhes] ?? -1) > (ORDEM_STATUS[evento.codigo] ?? -1)
            ? dosDetalhes
            : evento.codigo;
        })(),
      ),
      criadoEm,
      itensIfood: extrairItensIfood(detalhesBrutos),
    },
  };
}

// Status atual do pedido segundo os DETALHES (orderStatus/status/state).
// Essencial: um pedido pode chegar já concluído (evento antigo PLACED,
// detalhes CONCLUDED) ou concluir no Gestor sem o evento terminal chegar
// aqui — nesse caso quem manda é o status consultado, e o pedido nunca
// entra (nem fica) na fila de logística.
export function codigoStatusDosDetalhes(detalhesBrutos: unknown): string | null {
  const d = objeto(detalhesBrutos);
  // ATENÇÃO (causa raiz dos pedidos presos): a lista oficial de campos
  // dos detalhes NÃO inclui status — em produção a resposta pode vir
  // sem nenhum destes campos. Por isso a reconciliação também registra
  // diagnóstico quando o status está ausente e a saída manual da loja
  // existe; nunca presumimos conclusão sem evidência.
  const bruto = (
    texto(d.orderStatus) || texto(d.status) || texto(d.state) ||
    texto(objeto(d.delivery).status) || texto(objeto(d.order).status)
  ).toUpperCase().slice(0, 64);
  if (!bruto) return null;
  return CODIGOS_CURTOS[bruto] ?? bruto;
}

// Nomes dos campos de topo dos detalhes (só nomes, nunca valores) para
// o diagnóstico mostrar por que a reconciliação não viu status.
export function camposDosDetalhes(detalhesBrutos: unknown): string[] {
  return Object.keys(objeto(detalhesBrutos)).slice(0, 40);
}
const CODIGOS_TERMINAIS = new Set(["CONCLUDED", "DELIVERED", "CANCELLED"]);
const ORDEM_STATUS: Record<string, number> = {
  PLACED: 0, CONFIRMED: 1, PREPARATION_STARTED: 1, SEPARATION_STARTED: 1,
  READY_TO_PICKUP: 2, SEPARATION_ENDED: 2, DISPATCHED: 3,
  CONCLUDED: 4, DELIVERED: 4, CANCELLED: 4, DELIVERY_RETURNED_TO_ORIGIN: 4,
};

function statusInicialDoEvento(codigo: string): Pedido["status"] {
  switch (codigo) {
    case "CONFIRMED":
    case "PREPARATION_STARTED":
    case "SEPARATION_STARTED":
      return "confirmado";
    case "READY_TO_PICKUP":
    case "SEPARATION_ENDED":
      return "pronto";
    case "DISPATCHED":
      return "despachado";
    case "CONCLUDED":
    case "DELIVERED":
      return "entregue";
    case "DELIVERY_RETURNED_TO_ORIGIN":
      return "devolvido";
    case "CANCELLED":
      return "cancelado";
    default:
      return "aguardando_confirmacao";
  }
}

// ------------------------------------------------- processamento do evento
export interface ResultadoEvento {
  resultado: "criado" | "atualizado" | "duplicado" | "ignorado";
  lojaId?: string;
  pedidoId?: string;
  codigoPedido?: string;
}

interface LojaAlvo {
  id: string;
  ativa: boolean;
  merchantId: string | null;
  servicoPausado?: boolean;
}

export interface OpcoesProcessarEvento {
  origem: "polling" | "webhook";
  token?: string; // token já obtido pelo polling (da loja ou centralizado)
  lojaForcada?: LojaAlvo; // polling distribuído: a loja dona do token
  // Polling em lote: o ciclo registra a sincronização UMA vez por loja
  // (com pedidoRecebido agregado) em vez de uma escrita por evento.
  // Erro continua registrado na hora, evento a evento.
  coalescerSincronizacao?: boolean;
}

// Processa UM evento pelo caminho único (polling e webhook). Lança em falha
// transitória (detalhes/API/banco): quem chama NÃO confirma leitura (ack)
// desse evento, e ele volta depois sem duplicar o pedido.
export async function processarEventoIfood(
  pool: db.PoolMinimo,
  bruto: unknown,
  opcoes: OpcoesProcessarEvento,
): Promise<ResultadoEvento> {
  const evento = normalizarEventoIfood(bruto);
  if (!evento) return { resultado: "ignorado" };

  let loja: LojaAlvo | null = opcoes.lojaForcada ?? null;
  if (!loja && evento.merchantId) {
    const achada = await db.buscarLojaPorMerchantId(pool, evento.merchantId);
    if (achada) loja = { ...achada, merchantId: evento.merchantId };
  }
  if (!loja && !evento.merchantId) {
    loja = await db.buscarLojaPorPedidoIfood(pool, evento.orderId);
  }
  if (!loja) {
    await db.auditar(pool, null, null, "ifood.evento_ignorado", {
      origem: opcoes.origem,
      code: evento.codigo,
      orderId: evento.orderId,
      merchantReconhecido: false,
    });
    return { resultado: "ignorado" };
  }
  if (
    evento.merchantId && loja.merchantId && evento.merchantId !== loja.merchantId
  ) {
    await db.auditar(pool, loja.id, null, "ifood.evento_ignorado", {
      origem: opcoes.origem,
      code: evento.codigo,
      orderId: evento.orderId,
      merchantReconhecido: false,
      motivo: "merchant_diferente_da_loja_conectada",
    });
    await db
      .registrarSincronizacaoIfood(pool, loja.id, {
        erro: "Chegou um evento de outra loja do iFood e ele foi ignorado. Confira se o merchantId vinculado é o desta loja.",
      })
      .catch(() => {});
    return { resultado: "ignorado", lojaId: loja.id };
  }
  // Pausa automática da assinatura (v1.19): vencida além da carência,
  // pausa antes de processar — evento continua registrado abaixo.
  await aplicarPausasAutomaticas(pool, loja.id).catch(() => []);
  if (loja.servicoPausado === undefined) {
    const { rows } = await pool.query(
      "SELECT servico_pausado_em FROM lojas WHERE id = $1", [loja.id]);
    loja = { ...loja, servicoPausado: Boolean(rows[0]?.servico_pausado_em) };
  }
  if (!loja.ativa) {
    // Loja desativada pela plataforma: só auditoria, nenhum pedido criado.
    await db.auditar(pool, loja.id, null, "ifood.evento_loja_desativada", {
      origem: opcoes.origem,
      code: evento.codigo,
      orderId: evento.orderId,
    });
    return { resultado: "ignorado", lojaId: loja.id };
  }
  if (!CODIGOS_RELEVANTES.has(evento.codigo)) {
    return { resultado: "ignorado", lojaId: loja.id };
  }
  if (loja.servicoPausado) {
    // Loja pausada (assinatura): pedido é REGISTRADO e auditado para
    // não perder o evento (ack normal), mas nada é despachado — o
    // painel da loja está bloqueado e o motoboy não recebe despacho
    // novo. Diagnóstico mostra o motivo.
    await db.auditar(pool, loja.id, null, "ifood.evento_loja_pausada", {
      origem: opcoes.origem, code: evento.codigo, orderId: evento.orderId,
    });
    await db.registrarSincronizacaoIfood(pool, loja.id, {
      erro: "Serviço pausado (assinatura): pedidos do iFood são registrados, mas não despachados até a reativação pelo administrador.",
    }).catch(() => {});
  }

  try {
    // Já existe? PLACED repetido é duplicado (não busca detalhes à toa);
    // status subsequente atualiza sem precisar dos detalhes. Consulta
    // pontual com índice — antes carregava o estado inteiro da loja
    // (com trava) só para responder isso, a cada evento.
    const existenteAntes = await db.existePedidoIfood(pool, loja.id, evento.orderId);
    const precisaDetalhes =
      !existenteAntes ||
      evento.codigo === "ORDER_PATCHED" ||
      evento.codigo === "DELIVERY_ADDRESS_CHANGE_REQUESTED";
    let detalhes: unknown = null;
    if (precisaDetalhes) {
      const token = opcoes.token ?? (await tokenParaLoja(pool, loja.id));
      detalhes = await detalhesPedido(evento.orderId, token);
      const merchantDetalhes = texto(objeto(objeto(detalhes).merchant).id).slice(0, 80);
      const donaDetalhes = merchantDetalhes
        ? await db.buscarLojaIdPorMerchantId(pool, merchantDetalhes)
        : null;
      if (
        merchantDetalhes &&
        ((loja.merchantId && merchantDetalhes !== loja.merchantId) ||
          (evento.merchantId && merchantDetalhes !== evento.merchantId) ||
          (donaDetalhes && donaDetalhes !== loja.id))
      ) {
        await db.auditar(pool, loja.id, null, "ifood.evento_ignorado", {
          origem: opcoes.origem,
          code: evento.codigo,
          orderId: evento.orderId,
          merchantReconhecido: false,
          motivo: "merchant_dos_detalhes_diferente",
        });
        return { resultado: "ignorado", lojaId: loja.id };
      }
      if (merchantDetalhes && !loja.merchantId) {
        // Loja conectada (distribuído) ainda sem merchantId vinculado: o
        // evento chegou pelo token dela; vincula se ninguém mais é dona.
        if (!donaDetalhes || donaDetalhes === loja.id) {
          await db.definirMerchantIdLoja(pool, loja.id, merchantDetalhes);
          loja = { ...loja, merchantId: merchantDetalhes };
        }
      }
    }

    const resultado = await db.comLoja(pool, loja.id, async (b, tx) => {
      const existente = b.pedidos.find((p) => p.ifoodOrderId === evento.orderId);
      if (!existente) {
        if (!detalhes) return { resultado: "ignorado" as const, lojaId: loja!.id };
        const { dados } = mapearDetalhesPedidoIfood(detalhes, evento, b.loja);
        const pedido = dom.criarPedido(b, dados);
        aplicarStatusDoEvento(b, pedido, evento);
        aplicarStatusDosDetalhes(b, pedido, detalhes, evento);
        await db.auditar(tx, loja!.id, null, "ifood.pedido_recebido", {
          origem: opcoes.origem,
          code: evento.codigo,
          orderId: evento.orderId,
          pedidoCodigo: pedido.codigo,
          status: pedido.status,
        });
        // Loja pausada não recebe aviso operacional de pedido novo.
        if (!loja!.servicoPausado) publicarEvento({
          tipo: "pedido_novo", lojaId: loja!.id, destino: "loja",
          titulo: "Pedido novo no iFood",
          texto: `Pedido #${pedido.codigo} chegou para a loja.`,
          pedidoCodigo: pedido.codigo,
        });
        return {
          resultado: "criado" as const,
          lojaId: loja!.id,
          pedidoId: pedido.id,
          codigoPedido: pedido.codigo,
        };
      }
      let mudou = false;
      if (detalhes && !["entregue", "cancelado", "devolvido"].includes(existente.status)) {
        const itensNovos = extrairItensIfood(detalhes);
        if (itensNovos.length &&
            JSON.stringify(itensNovos) !== JSON.stringify(existente.itensIfood ?? [])) {
          existente.itensIfood = itensNovos;
          mudou = true;
        }
      }
      if (detalhes && ["aguardando_confirmacao", "confirmado", "pronto"].includes(existente.status)) {
        const { dados } = mapearDetalhesPedidoIfood(detalhes, evento, b.loja);
        const antes = JSON.stringify([
          existente.codigo, existente.cliente, existente.itensResumo, existente.endereco,
          existente.bairro, existente.lat, existente.lng, existente.pagamento,
          existente.trocoPara, existente.valorPedido, existente.valorACobrar,
          existente.observacaoCliente,
        ]);
        existente.codigo = dados.codigo;
        existente.cliente = dados.cliente;
        existente.itensResumo = dados.itensResumo;
        existente.endereco = dados.endereco;
        existente.bairro = dados.bairro;
        existente.lat = dados.lat;
        existente.lng = dados.lng;
        existente.pagamento = dados.pagamento;
        if (dados.trocoPara === undefined) delete existente.trocoPara;
        else existente.trocoPara = dados.trocoPara;
        existente.valorPedido = dados.valorPedido;
        // ORDER_PATCHED pode mudar o pendente a cobrar na entrega: sem
        // atualizar aqui, o saldo a devolver nascia com o valor velho.
        if (dados.valorACobrar === undefined) delete existente.valorACobrar;
        else existente.valorACobrar = dados.valorACobrar;
        existente.observacaoCliente = dados.observacaoCliente ?? "";
        if (dados.localizador) existente.localizador = dados.localizador;
        existente.bebidaSugerida = sugereBebida(dados.itensResumo);
        if (existente.bebidaSugerida) existente.temBebida = true;
        const depois = JSON.stringify([
          existente.codigo, existente.cliente, existente.itensResumo, existente.endereco,
          existente.bairro, existente.lat, existente.lng, existente.pagamento,
          existente.trocoPara, existente.valorPedido, existente.valorACobrar,
          existente.observacaoCliente,
        ]);
        if (antes !== depois) mudou = true;
      } else if (
        detalhes &&
        evento.codigo === "ORDER_PATCHED" &&
        !["entregue", "cancelado", "devolvido", "nao_devolvido", "devolucao_pendente"]
          .includes(existente.status)
      ) {
        // Já despachado: endereço/itens congelados na rota, mas o valor a
        // cobrar ainda pode ser corrigido pelo iFood antes da entrega —
        // é ele que vira saldo a devolver na conclusão. Terminal não
        // mexe (saldo já nasceu; correção é ajuste manual da loja).
        const { dados } = mapearDetalhesPedidoIfood(detalhes, evento, b.loja);
        if (dados.valorACobrar !== existente.valorACobrar) {
          if (dados.valorACobrar === undefined) delete existente.valorACobrar;
          else existente.valorACobrar = dados.valorACobrar;
          mudou = true;
        }
      }
      const statusAntes = existente.status;
      const cancelamentoAntes = JSON.stringify(existente.cancelamentoIfood ?? null);
      const conclusaoAntes = JSON.stringify(existente.conclusaoIfood ?? null);
      const ultimoEventoAntes = JSON.stringify(existente.ultimoEventoIfood ?? null);
      const lancamentosAntes = b.lancamentos.length;
      aplicarStatusDoEvento(b, existente, evento);
      if (detalhes) aplicarStatusDosDetalhes(b, existente, detalhes, evento);
      if (existente.status !== statusAntes) mudou = true;
      if (JSON.stringify(existente.cancelamentoIfood ?? null) !== cancelamentoAntes) mudou = true;
      if (JSON.stringify(existente.conclusaoIfood ?? null) !== conclusaoAntes) mudou = true;
      if (JSON.stringify(existente.ultimoEventoIfood ?? null) !== ultimoEventoAntes) mudou = true;
      if (b.lancamentos.length !== lancamentosAntes) mudou = true;
      if (mudou) {
        await db.auditar(tx, loja!.id, null, "ifood.pedido_atualizado", {
          origem: opcoes.origem,
          code: evento.codigo,
          orderId: evento.orderId,
          pedidoCodigo: existente.codigo,
          status: existente.status,
        });
      }
      return {
        resultado: mudou ? ("atualizado" as const) : ("duplicado" as const),
        lojaId: loja!.id,
        pedidoId: existente.id,
        codigoPedido: existente.codigo,
      };
    });
    if (!opcoes.coalescerSincronizacao) {
      await db
        .registrarSincronizacaoIfood(pool, loja.id, {
          verificou: true,
          pedidoRecebido: resultado.resultado === "criado",
          erro: null,
        })
        .catch(() => {});
    }
    return resultado;
  } catch (e) {
    await registrarErroIfood(pool, e, {
      lojaId: loja.id,
      contexto: { origem: opcoes.origem, evento: evento.codigo },
    });
    await db
      .registrarSincronizacaoIfood(pool, loja.id, { erro: mensagemErroIfood(e) })
      .catch(() => {});
    throw e;
  }
}

// Se os detalhes dizem que o pedido já concluiu/cancelou/foi despachado
// fora daqui, aplica esse estado mesmo que o evento seja anterior
// (PLACED/CONFIRMED antigos com detalhes CONCLUDED, por exemplo).
function aplicarStatusDosDetalhes(
  b: Banco,
  pedido: Pedido,
  detalhes: unknown,
  evento: EventoNormalizado,
): void {
  const codigo = codigoStatusDosDetalhes(detalhes);
  if (!codigo || codigo === evento.codigo) return;
  if (!CODIGOS_TERMINAIS.has(codigo) && codigo !== "DISPATCHED" &&
      codigo !== "DELIVERY_RETURNED_TO_ORIGIN") return;
  aplicarStatusDoEvento(b, pedido, { ...evento, codigo });
}

function aplicarStatusDoEvento(b: Banco, pedido: Pedido, evento: EventoNormalizado): void {
  const codigo = evento.codigo;
  const agoraIso = new Date().toISOString();
  const final = ["entregue", "cancelado", "devolvido", "devolucao_pendente"].includes(pedido.status);
  // Negociação/cancelamento podem acontecer DEPOIS da entrega (handshake
  // pós-entrega): entregue não bloqueia o registro, só os encerrados sem
  // retorno bloqueiam.
  const semRetorno = ["cancelado", "devolvido", "devolucao_pendente"].includes(pedido.status);
  if (CODIGOS_INFORMATIVOS.has(codigo)) {
    if (pedido.ultimoEventoIfood?.codigo !== codigo) {
      pedido.ultimoEventoIfood = { codigo, em: evento.createdAt ?? agoraIso };
    }
    // Checklist Logistics: monitorar DELIVERY_DROP_CODE_REQUESTED —
    // registra quando o iFood pediu o código de entrega (diagnóstico/
    // homologação), sem mudar status nem travar o fluxo do CHEGUEI.
    if (codigo === "DELIVERY_DROP_CODE_REQUESTED" && !pedido.logistica?.codigoSolicitadoEm) {
      pedido.logistica = {
        ...pedido.logistica,
        codigoSolicitadoEm: evento.createdAt ?? agoraIso,
      };
    }
    return;
  }
  switch (codigo) {
    case "CONFIRMED":
    case "PREPARATION_STARTED":
    case "SEPARATION_STARTED":
      if (pedido.status === "aguardando_confirmacao") pedido.status = "confirmado";
      break;
    case "READY_TO_PICKUP":
    case "SEPARATION_ENDED":
      if (pedido.status === "aguardando_confirmacao" || pedido.status === "confirmado")
        pedido.status = "pronto";
      break;
    case "DISPATCHED":
      // Despacho feito fora do RotaCerta (Gestor/PDV): sai da fila de
      // despacho para não ser despachado de novo, sem inventar motoboy
      // nem valor de rota. Eco do nosso próprio despacho: já despachado.
      if (["aguardando_confirmacao", "confirmado", "pronto"].includes(pedido.status)) {
        pedido.status = "despachado";
        pedido.despachadoEm = pedido.despachadoEm ?? evento.createdAt ?? agoraIso;
      }
      break;
    case "CONCLUDED":
    case "DELIVERED":
      // Terminal: encerra o pedido interno (ver dom.concluirPedidoIfood
      // para faturamento e não-regressão). Era o evento ignorado que
      // mantinha pedido concluído ativo na aplicação.
      dom.concluirPedidoIfood(b, pedido.id, evento.createdAt ?? agoraIso);
      break;
    case "DELIVERY_RETURNED_TO_ORIGIN":
      dom.registrarDevolucaoIfood(b, pedido.id);
      break;
    case "CANCELLATION_REQUESTED":
      // Solicitação aceita para processamento — ainda NÃO é cancelamento.
      if (!semRetorno && pedido.cancelamentoIfood?.status !== "confirmado") {
        pedido.cancelamentoIfood = {
          ...pedido.cancelamentoIfood,
          status: "solicitado",
          atualizadoEm: agoraIso,
          mensagem:
            "Cancelamento solicitado ao iFood. Aguardando a confirmação — o pedido só cancela quando o iFood confirmar.",
        };
      }
      break;
    case "CANCELLATION_REQUEST_FAILED":
      if (!semRetorno) {
        pedido.cancelamentoIfood = {
          ...pedido.cancelamentoIfood,
          status: "recusado",
          atualizadoEm: agoraIso,
          mensagem:
            "O iFood recusou o cancelamento deste pedido." +
            (evento.motivoCancelamento ? ` Motivo informado: ${evento.motivoCancelamento}.` : "") +
            " O pedido continua válido; trate pelo painel do iFood se precisar.",
        };
      }
      break;
    case "HANDSHAKE_DISPUTE":
      // Negociação iniciada pelo cliente: a loja responde no iFood/Gestor
      // dentro do prazo; sem resposta vale a ação automática do iFood.
      if (!semRetorno) {
        pedido.cancelamentoIfood = {
          ...pedido.cancelamentoIfood,
          status: "aguardando_cliente",
          atualizadoEm: agoraIso,
          prazoRespostaEm: evento.prazoRespostaEm,
          mensagem:
            "O cliente abriu uma negociação de cancelamento no iFood. Responda pelo Gestor/Portal do Parceiro" +
            (evento.prazoRespostaEm
              ? ` até ${new Date(evento.prazoRespostaEm).toLocaleString("pt-BR")}.`
              : " dentro do prazo mostrado no iFood."),
        };
      }
      break;
    case "HANDSHAKE_SETTLEMENT": {
      const st = (evento.statusNegociacao ?? "").toUpperCase();
      if (!semRetorno && (st === "REJECTED" || st === "EXPIRED")) {
        pedido.cancelamentoIfood = {
          ...pedido.cancelamentoIfood,
          status: "recusado",
          atualizadoEm: agoraIso,
          mensagem:
            st === "EXPIRED"
              ? "A negociação de cancelamento expirou sem resposta e o pedido continua válido."
              : "A negociação de cancelamento foi recusada e o pedido continua válido.",
        };
      } else if (!semRetorno && st) {
        pedido.cancelamentoIfood = {
          ...pedido.cancelamentoIfood,
          status: "solicitado",
          atualizadoEm: agoraIso,
          mensagem:
            "Negociação de cancelamento resolvida no iFood. Aguardando o evento de cancelamento para concluir.",
        };
      }
      break;
    }
    case "CANCELLED":
      pedido.cancelamentoIfood = {
        ...pedido.cancelamentoIfood,
        status: "confirmado",
        atualizadoEm: agoraIso,
        mensagem: "Cancelamento confirmado pelo iFood.",
      };
      if (final) break; // entregue/cancelado/devolução: sem regressão
      if (pedido.status === "despachado" && pedido.motoboyId) {
        // Regra existente: devolução pendente + decisão de pagamento da rota.
        dom.cancelarPedido(b, pedido.id, "iFood");
      } else {
        pedido.status = "cancelado";
      }
      break;
    default:
      break; // PLACED repetido, ORDER_PATCHED etc.: sem regressão de status
  }
}

// ------------------------------------------------------------- polling
export interface ResumoCicloPolling {
  ligado: boolean;
  lojasConsultadas: number;
  eventos: number;
  processados: number;
  ignorados: number;
  falhas: number;
  confirmadosLeitura: number;
  reconciliados?: number; // ativos encerrados pela consulta aos detalhes
  pulado?: boolean;
}

export interface SincronizadorIfood {
  executarCiclo(
    agoraMs?: number,
    opcoes?: { forcar?: boolean; lojaId?: string },
  ): Promise<ResumoCicloPolling>;
  // Botão "Atualizar pedidos": verificação imediata da loja, respeitando
  // o intervalo oficial de 30s entre consultas e o backoff de falhas.
  atualizarManual(lojaId: string, agoraMs?: number): Promise<ResumoCicloPolling & { aguardarMs?: number }>;
  iniciar(): boolean;
  parar(): void;
}

export function criarSincronizadorIfood(
  pool: db.PoolMinimo,
  opcoes: {
    intervaloMs?: number;
    log?: (mensagem: string) => void;
    agora?: () => number; // relógio injetável (testes do botão manual)
  } = {},
): SincronizadorIfood {
  // Nunca mais rápido que o mínimo oficial, mesmo se configurarem menor.
  const intervaloMs = Math.max(INTERVALO_POLLING_MS, opcoes.intervaloMs ?? INTERVALO_POLLING_MS);
  const log = opcoes.log ?? ((m: string) => console.log(m));
  const tentativas = new Map<string, { falhas: number; proximaEm: number }>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let rodando = false;
  let parado = false;
  let ultimaConsultaEm = 0; // última consulta ao iFood (auto ou manual)

  const devido = (chave: string, agoraMs: number, forcar: boolean): boolean =>
    forcar || (tentativas.get(chave)?.proximaEm ?? 0) <= agoraMs;

  function registrarFalha(chave: string, agoraMs: number, e: unknown): number {
    const anterior = tentativas.get(chave)?.falhas ?? 0;
    const falhas = anterior + 1;
    let espera = Math.min(15 * 60_000, intervaloMs * 2 ** Math.min(falhas, 5));
    if (e instanceof ErroIfood && e.status === 429) {
      espera = Math.max(espera, 60_000, Math.min(e.retryAfterMs ?? 0, 3600_000));
    } else if (e instanceof ErroIfood && e.retryAfterMs) {
      espera = Math.max(espera, Math.min(e.retryAfterMs, 3600_000));
    }
    tentativas.set(chave, { falhas, proximaEm: agoraMs + espera });
    return falhas;
  }

  async function processarLote(
    eventos: EventoIfood[],
    token: string,
    lojaForcada: LojaAlvo | undefined,
    resumo: ResumoCicloPolling,
  ): Promise<{ falhas: number; primeiroErro: unknown; lojasComPedidoNovo: Set<string> }> {
    const ordenados = [...eventos].sort((a, b) =>
      String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")),
    );
    const ackIds: string[] = [];
    const lojasComPedidoNovo = new Set<string>();
    let falhas = 0;
    let primeiroErro: unknown = null;
    // Eventos do MESMO pedido em ordem (PLACED antes de CONFIRMED);
    // pedidos diferentes em paralelo (concorrência 4): a busca de
    // detalhes no iFood de um não espera o outro, e a trava da loja
    // continua serializando a gravação — consistência intacta.
    const grupos = new Map<string, EventoIfood[]>();
    for (const evento of ordenados) {
      const chave = evento.orderId || evento.id;
      const grupo = grupos.get(chave) ?? [];
      grupo.push(evento);
      grupos.set(chave, grupo);
    }
    const fila = [...grupos.values()];
    const trabalhador = async (): Promise<void> => {
      for (;;) {
        const grupo = fila.shift();
        if (!grupo) return;
        for (const evento of grupo) {
          resumo.eventos += 1;
          try {
            const r = await processarEventoIfood(pool, evento, {
              origem: "polling",
              token,
              lojaForcada,
              coalescerSincronizacao: true,
            });
            if (r.resultado === "ignorado") resumo.ignorados += 1;
            else resumo.processados += 1;
            if (r.resultado === "criado" && r.lojaId) lojasComPedidoNovo.add(r.lojaId);
            ackIds.push(evento.id); // só confirma leitura do que persistiu/ignorou
          } catch (e) {
            falhas += 1;
            resumo.falhas += 1;
            primeiroErro ??= e;
            // Sem ack: o evento volta no próximo polling.
          }
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(4, fila.length) }, () => trabalhador()),
    );
    if (ackIds.length) {
      try {
        await confirmarLeituraEventos(ackIds, token);
        resumo.confirmadosLeitura += ackIds.length;
      } catch (e) {
        // Ack falhou: eventos voltam e a idempotência segura a repetição.
        await registrarErroIfood(pool, e, {
          lojaId: lojaForcada?.id ?? null,
          contexto: { eventos: ackIds.length },
        });
        falhas += 1;
        resumo.falhas += 1;
        primeiroErro ??= e;
      }
    }
    return { falhas, primeiroErro, lojasComPedidoNovo };
  }

  // Reconciliação: pedido ativo aqui pode já ter concluído/cancelado no
  // iFood sem o evento terminal chegar (concluído no Gestor, evento
  // confirmado por outro sistema). Consulta os detalhes dos ativos mais
  // antigos (no máximo 1x a cada 2 min por pedido) e encerra quem já
  // terminou — ele sai da fila de logística na sincronização.
  const ultimaReconciliacao = new Map<string, number>();
  const diagnosticoReconciliacao = new Set<string>();
  async function reconciliarAtivos(
    loja: LojaAlvo,
    token: string,
    agoraMs: number,
    resumo: ResumoCicloPolling,
  ): Promise<void> {
    let ativos: { id: string; ifoodOrderId: string; status: string }[] = [];
    try {
      ativos = await db.listarPedidosIfoodAtivos(pool, loja.id, 10);
    } catch {
      return; // reconciliação nunca derruba o ciclo de eventos
    }
    const devidos = ativos.filter(
      (a) => agoraMs - (ultimaReconciliacao.get(a.ifoodOrderId) ?? 0) >= 120_000,
    );
    for (let i = 0; i < devidos.length; i += 4) {
      await Promise.all(devidos.slice(i, i + 4).map(async (ativo) => {
        ultimaReconciliacao.set(ativo.ifoodOrderId, agoraMs);
        try {
          const detalhes = await detalhesPedido(ativo.ifoodOrderId, token);
          const codigo = codigoStatusDosDetalhes(detalhes);
          if (!codigo || !CODIGOS_TERMINAIS.has(codigo)) {
            // Diagnóstico sanitizado (só nomes de campos e o status
            // lido, se houver): é o que permite descobrir por que um
            // pedido concluído fora do app não foi removido.
            const chaveDiag = `${ativo.ifoodOrderId}:${codigo ?? "sem-status"}`;
            if (!diagnosticoReconciliacao.has(chaveDiag)) {
              diagnosticoReconciliacao.add(chaveDiag);
              await db.auditar(pool, loja.id, null, "ifood.reconciliacao_sem_remocao", {
                orderId: ativo.ifoodOrderId,
                statusLocal: ativo.status,
                statusDetalhes: codigo,
                camposDetalhes: camposDosDetalhes(detalhes),
              }).catch(() => {});
            }
            return;
          }
          const r = await processarEventoIfood(pool, {
            id: `reconciliacao:${ativo.ifoodOrderId}:${codigo}`,
            code: codigo,
            orderId: ativo.ifoodOrderId,
            merchantId: loja.merchantId ?? undefined,
            createdAt: new Date(agoraMs).toISOString(),
          }, { origem: "polling", token, lojaForcada: loja, coalescerSincronizacao: true });
          if (r.resultado === "atualizado") {
            resumo.reconciliados = (resumo.reconciliados ?? 0) + 1;
            ultimaReconciliacao.delete(ativo.ifoodOrderId);
          }
        } catch (e) {
          await registrarErroIfood(pool, e, {
            lojaId: loja.id, contexto: { reconciliacao: true },
          }).catch(() => {});
        }
      }));
    }
    if (ultimaReconciliacao.size > 1000) ultimaReconciliacao.clear();
    if (diagnosticoReconciliacao.size > 1000) diagnosticoReconciliacao.clear();
  }

  async function executarCiclo(
    agoraMs = opcoes.agora?.() ?? Date.now(),
    { forcar = false, lojaId }: { forcar?: boolean; lojaId?: string } = {},
  ): Promise<ResumoCicloPolling> {
    const resumo: ResumoCicloPolling = {
      ligado: ifoodLigado(),
      lojasConsultadas: 0,
      eventos: 0,
      processados: 0,
      ignorados: 0,
      falhas: 0,
      confirmadosLeitura: 0,
    };
    if (!resumo.ligado || rodando) return { ...resumo, pulado: true };
    rodando = true;
    try {
      const todas = await db.listarLojasPollingIfood(pool);
      const lojas = lojaId ? todas.filter((l) => l.id === lojaId) : todas;
      // Loja com conexão distribuída em QUALQUER status entra na
      // tentativa (antes, "precisa reconectar" a excluía do polling E
      // do centralizado — reconciliação nunca rodava e o pedido preso
      // nunca saía). Se o token dela falhar e houver merchantId, cai
      // para a consulta centralizada no mesmo ciclo.
      const distribuidas = lojas.filter((l) => l.temConexaoDistribuida);
      const falhaTokenDistribuido = new Set<string>();
      const centralizadas = lojas.filter((l) => !l.temConexaoDistribuida && l.merchantId);

      for (const loja of distribuidas) {
        const chave = `distribuido:${loja.id}`;
        if (!devido(chave, agoraMs, forcar)) continue;
        resumo.lojasConsultadas += 1;
        let token: string;
        try {
          const obtido = await tokenDaLoja(pool, loja.id);
          if (!obtido) throw new ErroIfood("autenticacao", 401);
          token = obtido;
        } catch (e) {
          // Só falha de token/refresh cai para o centralizado; falha
          // de polling não repete a consulta pelo outro caminho.
          resumo.falhas += 1;
          const tentativa = registrarFalha(chave, agoraMs, e);
          falhaTokenDistribuido.add(loja.id);
          if (loja.merchantId && !centralizadas.some((l) => l.id === loja.id)) {
            centralizadas.push(loja);
          }
          await registrarErroIfood(pool, e, { lojaId: loja.id, tentativa });
          await db
            .registrarSincronizacaoIfood(pool, loja.id, { erro: mensagemErroIfood(e) })
            .catch(() => {});
          continue;
        }
        try {
          const eventos = await buscarEventos(
            token,
            loja.merchantId ? [loja.merchantId] : undefined,
          );
          const lote = await processarLote(
            eventos,
            token,
            { id: loja.id, ativa: loja.ativa, merchantId: loja.merchantId },
            resumo,
          );
          await reconciliarAtivos(
            { id: loja.id, ativa: loja.ativa, merchantId: loja.merchantId },
            token, agoraMs, resumo,
          );
          await db
            .registrarSincronizacaoIfood(pool, loja.id, {
              verificou: true,
              pedidoRecebido: lote.lojasComPedidoNovo.has(loja.id),
              erro: lote.falhas ? undefined : null,
            })
            .catch(() => {});
          if (lote.falhas) registrarFalha(chave, agoraMs, lote.primeiroErro);
          else tentativas.delete(chave);
        } catch (e) {
          resumo.falhas += 1;
          const tentativa = registrarFalha(chave, agoraMs, e);
          await registrarErroIfood(pool, e, { lojaId: loja.id, tentativa });
          await db
            .registrarSincronizacaoIfood(pool, loja.id, { erro: mensagemErroIfood(e) })
            .catch(() => {});
        }
      }

      if (centralizadas.length && devido("centralizado", agoraMs, forcar)) {
        resumo.lojasConsultadas += centralizadas.length;
        try {
          const token = await obterToken();
          let falhasLote = 0;
          let primeiroErro: unknown = null;
          const lojasComPedidoNovo = new Set<string>();
          for (let i = 0; i < centralizadas.length; i += 100) {
            const grupo = centralizadas.slice(i, i + 100);
            const eventos = await buscarEventos(
              token,
              grupo.map((l) => l.merchantId!),
            );
            const lote = await processarLote(eventos, token, undefined, resumo);
            falhasLote += lote.falhas;
            primeiroErro ??= lote.primeiroErro;
            for (const id of lote.lojasComPedidoNovo) lojasComPedidoNovo.add(id);
          }
          for (const loja of centralizadas) {
            await reconciliarAtivos(
              { id: loja.id, ativa: loja.ativa, merchantId: loja.merchantId },
              token, agoraMs, resumo,
            );
          }
          await Promise.all(
            centralizadas.map((loja) =>
              db
                .registrarSincronizacaoIfood(pool, loja.id, {
                  verificou: true,
                  pedidoRecebido: lojasComPedidoNovo.has(loja.id),
                  // Fallback centralizado não apaga o aviso de
                  // reconectar a conexão distribuída da loja.
                  erro: falhasLote || falhaTokenDistribuido.has(loja.id) ? undefined : null,
                })
                .catch(() => {}),
            ),
          );
          if (falhasLote) registrarFalha("centralizado", agoraMs, primeiroErro);
          else tentativas.delete("centralizado");
        } catch (e) {
          resumo.falhas += 1;
          const tentativa = registrarFalha("centralizado", agoraMs, e);
          for (const loja of centralizadas) {
            // Mesmo erro para cada loja centralizada: cada uma vê o seu
            // diagnóstico (o objeto é clonado no registro via flag por
            // chamada — por isso registramos um ErroIfood novo por loja
            // quando aplicável).
            const erroLoja =
              e instanceof ErroIfood
                ? Object.assign(
                    new ErroIfood(e.etapa, e.status, e.retryAfterMs, e.diagnostico()),
                    {},
                  )
                : e;
            await registrarErroIfood(pool, erroLoja, {
              lojaId: loja.id,
              tentativa,
              contexto: { modo: "centralizado" },
            });
            await db
              .registrarSincronizacaoIfood(pool, loja.id, { erro: mensagemErroIfood(e) })
              .catch(() => {});
          }
        }
      }

      if (resumo.lojasConsultadas > 0) ultimaConsultaEm = agoraMs;
      if (resumo.eventos > 0 || resumo.falhas > 0) {
        log(
          `[iFood] polling: ${resumo.eventos} evento(s), ${resumo.processados} processado(s), ` +
            `${resumo.ignorados} ignorado(s), ${resumo.falhas} falha(s)`,
        );
      }
      return resumo;
    } finally {
      rodando = false;
    }
  }

  function agendar(esperaMs: number): void {
    if (parado) return;
    timer = setTimeout(() => {
      void executarCiclo()
        .catch(() => undefined) // polling nunca derruba o servidor
        .finally(() => agendar(intervaloMs));
    }, esperaMs);
    timer.unref?.();
  }

  async function atualizarManual(
    lojaId: string,
    agoraMs = opcoes.agora?.() ?? Date.now(),
  ): Promise<ResumoCicloPolling & { aguardarMs?: number }> {
    if (!ifoodLigado()) {
      return {
        ligado: false, lojasConsultadas: 0, eventos: 0, processados: 0,
        ignorados: 0, falhas: 0, confirmadosLeitura: 0, pulado: true,
      };
    }
    if (rodando) {
      return {
        ligado: true, lojasConsultadas: 0, eventos: 0, processados: 0,
        ignorados: 0, falhas: 0, confirmadosLeitura: 0, pulado: true, aguardarMs: 0,
      };
    }
    // Intervalo oficial: nunca consultar mais rápido que 30s, mesmo no
    // botão manual — a última consulta (automática ou manual) conta.
    const desdeUltima = agoraMs - ultimaConsultaEm;
    if (ultimaConsultaEm && desdeUltima < intervaloMs) {
      return {
        ligado: true, lojasConsultadas: 0, eventos: 0, processados: 0,
        ignorados: 0, falhas: 0, confirmadosLeitura: 0, pulado: true,
        aguardarMs: intervaloMs - desdeUltima,
      };
    }
    // Sem forcar: backoff de falha/429 da loja continua respeitado.
    return executarCiclo(agoraMs, { lojaId });
  }

  return {
    executarCiclo,
    atualizarManual,
    iniciar() {
      if (!ifoodLigado() || timer) return false;
      parado = false;
      agendar(1_000); // primeira consulta logo após subir; depois, 30s
      return true;
    },
    parar() {
      parado = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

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
//    despacho, READY_TO_PICKUP marca pronto e CANCELLED cancela seguindo a
//    regra existente (após o despacho vira devolução + decisão de pagamento);
//  - loja desativada: evento só auditado, nenhum pedido criado;
//    merchantId desconhecido: auditado e ignorado com segurança;
//  - erro/429: backoff exponencial (com Retry-After quando o iFood manda),
//    sem martelar a API e sem travar a subida do servidor.
import * as db from "../db.js";
import * as dom from "../dominio.js";
import type { Banco, Pedido } from "../tipos.js";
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
import { mensagemSimplesErroIfood, registrarErroIfood } from "./diagnostico.js";

export const INTERVALO_POLLING_MS = 30_000; // mínimo oficial recomendado

const CODIGOS_CURTOS: Record<string, string> = {
  PLC: "PLACED",
  CFM: "CONFIRMED",
  PRS: "PREPARATION_STARTED",
  SPS: "SEPARATION_STARTED",
  SPE: "SEPARATION_ENDED",
  RTP: "READY_TO_PICKUP",
  DSP: "DISPATCHED",
  CON: "CONCLUDED",
  CAN: "CANCELLED",
  CAR: "CANCELLATION_REQUESTED",
  CARF: "CANCELLATION_REQUEST_FAILED",
  HSD: "HANDSHAKE_DISPUTE",
  HSS: "HANDSHAKE_SETTLEMENT",
  OPA: "ORDER_PATCHED",
  DAR: "DELIVERY_ADDRESS_CHANGE_REQUESTED",
};

const CODIGOS_RELEVANTES = new Set([
  "PLACED",
  "CONFIRMED",
  "PREPARATION_STARTED",
  "SEPARATION_STARTED",
  "SEPARATION_ENDED",
  "READY_TO_PICKUP",
  "CANCELLED",
  "CANCELLATION_REQUESTED",
  "CANCELLATION_REQUEST_FAILED",
  "HANDSHAKE_DISPUTE",
  "HANDSHAKE_SETTLEMENT",
  "ORDER_PATCHED",
  "DELIVERY_ADDRESS_CHANGE_REQUESTED",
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
  const orderId = texto(e.orderId) || texto(metadata.orderId);
  if (!orderId) return null;
  const brutoCodigo = (texto(e.fullCode) || texto(e.code)).toUpperCase();
  const codigo = CODIGOS_CURTOS[brutoCodigo] ?? brutoCodigo;
  if (!codigo) return null;
  const merchantId =
    texto(e.merchantId) || texto(metadata.merchantId) || texto(objeto(e.merchant).id) || null;
  const disputa = objeto(metadata.dispute ?? e.dispute);
  const acordo = objeto(metadata.settlement ?? e.settlement);
  const prazoBruto = texto(disputa.expiresAt) || texto(metadata.expiresAt);
  return {
    id: texto(e.id) || `${codigo}:${orderId}`,
    codigo,
    orderId,
    merchantId,
    createdAt: texto(e.createdAt) || null,
    motivoCancelamento:
      texto(metadata.reason) || texto(e.reason) || texto(acordo.reason) || undefined,
    statusNegociacao: texto(acordo.status) || texto(metadata.status) || undefined,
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
    const opcoes = Array.isArray(item.options) ? item.options : [];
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
  for (const bruto of itensBrutos) {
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
    merchantIdDetalhes: texto(objeto(d.merchant).id) || null,
    dados: {
      codigo: texto(d.displayId) || evento.orderId.slice(-6).toUpperCase(),
      localizador: texto(objeto(cliente.phone).localizer),
      ifoodOrderId: evento.orderId,
      cliente: texto(cliente.name) || "Cliente iFood",
      itensResumo: resumoItens(d.items),
      endereco: [enderecoBase, ...complementos].filter(Boolean).join(" - ") || "Endereço não informado pelo iFood",
      bairro: texto(endereco.neighborhood) || texto(endereco.city),
      lat: coordsValidas ? latBruta! : loja.lat,
      lng: coordsValidas ? lngBruta! : loja.lng,
      pagamento,
      trocoPara,
      valorPedido: Math.round(Math.max(0, valorPedido) * 100) / 100,
      observacaoCliente: observacoes.join(" ").slice(0, 2000),
      status: statusInicialDoEvento(evento.codigo),
      criadoEm,
    },
  };
}

function statusInicialDoEvento(codigo: string): Pedido["status"] {
  switch (codigo) {
    case "CONFIRMED":
    case "PREPARATION_STARTED":
    case "SEPARATION_STARTED":
      return "confirmado";
    case "READY_TO_PICKUP":
    case "SEPARATION_ENDED":
      return "pronto";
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
}

export interface OpcoesProcessarEvento {
  origem: "polling" | "webhook";
  token?: string; // token já obtido pelo polling (da loja ou centralizado)
  lojaForcada?: LojaAlvo; // polling distribuído: a loja dona do token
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

  try {
    // Já existe? PLACED repetido é duplicado (não busca detalhes à toa);
    // status subsequente atualiza sem precisar dos detalhes.
    const existenteAntes = await db.comLoja(
      pool,
      loja.id,
      (b) => b.pedidos.find((p) => p.ifoodOrderId === evento.orderId) ?? null,
      { gravar: false },
    );
    const precisaDetalhes =
      !existenteAntes ||
      evento.codigo === "ORDER_PATCHED" ||
      evento.codigo === "DELIVERY_ADDRESS_CHANGE_REQUESTED";
    let detalhes: unknown = null;
    if (precisaDetalhes) {
      const token = opcoes.token ?? (await tokenParaLoja(pool, loja.id));
      detalhes = await detalhesPedido(evento.orderId, token);
      const merchantDetalhes = texto(objeto(objeto(detalhes).merchant).id);
      if (merchantDetalhes && loja.merchantId && merchantDetalhes !== loja.merchantId) {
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
        const dona = await db.buscarLojaIdPorMerchantId(pool, merchantDetalhes);
        if (!dona || dona === loja.id) {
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
        await db.auditar(tx, loja!.id, null, "ifood.pedido_recebido", {
          origem: opcoes.origem,
          code: evento.codigo,
          orderId: evento.orderId,
          pedidoCodigo: pedido.codigo,
          status: pedido.status,
        });
        return {
          resultado: "criado" as const,
          lojaId: loja!.id,
          pedidoId: pedido.id,
          codigoPedido: pedido.codigo,
        };
      }
      let mudou = false;
      if (detalhes && ["aguardando_confirmacao", "confirmado", "pronto"].includes(existente.status)) {
        const { dados } = mapearDetalhesPedidoIfood(detalhes, evento, b.loja);
        const antes = JSON.stringify([
          existente.codigo, existente.cliente, existente.itensResumo, existente.endereco,
          existente.bairro, existente.lat, existente.lng, existente.pagamento,
          existente.trocoPara, existente.valorPedido, existente.observacaoCliente,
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
        existente.observacaoCliente = dados.observacaoCliente ?? "";
        if (dados.localizador) existente.localizador = dados.localizador;
        existente.bebidaSugerida = sugereBebida(dados.itensResumo);
        if (existente.bebidaSugerida) existente.temBebida = true;
        const depois = JSON.stringify([
          existente.codigo, existente.cliente, existente.itensResumo, existente.endereco,
          existente.bairro, existente.lat, existente.lng, existente.pagamento,
          existente.trocoPara, existente.valorPedido, existente.observacaoCliente,
        ]);
        mudou = antes !== depois;
      }
      const statusAntes = existente.status;
      const cancelamentoAntes = JSON.stringify(existente.cancelamentoIfood ?? null);
      aplicarStatusDoEvento(b, existente, evento);
      if (existente.status !== statusAntes) mudou = true;
      if (JSON.stringify(existente.cancelamentoIfood ?? null) !== cancelamentoAntes) mudou = true;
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
    await db
      .registrarSincronizacaoIfood(pool, loja.id, {
        verificou: true,
        pedidoRecebido: resultado.resultado === "criado",
        erro: null,
      })
      .catch(() => {});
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

function aplicarStatusDoEvento(b: Banco, pedido: Pedido, evento: EventoNormalizado): void {
  const codigo = evento.codigo;
  const agoraIso = new Date().toISOString();
  const final = ["entregue", "cancelado", "devolvido", "devolucao_pendente"].includes(pedido.status);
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
    case "CANCELLATION_REQUESTED":
      // Solicitação aceita para processamento — ainda NÃO é cancelamento.
      if (!final && pedido.cancelamentoIfood?.status !== "confirmado") {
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
      if (!final) {
        pedido.cancelamentoIfood = {
          ...pedido.cancelamentoIfood,
          status: "recusado",
          atualizadoEm: agoraIso,
          mensagem:
            "O iFood recusou o cancelamento deste pedido." +
            (evento.motivoCancelamento ? ` Motivo informado: ${evento.motivoCancelamento}.` : "") +
            " O pedido continua válido; você pode tentar outro motivo ou tratar pelo Gestor.",
        };
      }
      break;
    case "HANDSHAKE_DISPUTE":
      // Negociação iniciada pelo cliente: a loja responde no iFood/Gestor
      // dentro do prazo; sem resposta vale a ação automática do iFood.
      if (!final) {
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
      if (!final && (st === "REJECTED" || st === "EXPIRED")) {
        pedido.cancelamentoIfood = {
          ...pedido.cancelamentoIfood,
          status: "recusado",
          atualizadoEm: agoraIso,
          mensagem:
            st === "EXPIRED"
              ? "A negociação de cancelamento expirou sem resposta e o pedido continua válido."
              : "A negociação de cancelamento foi recusada e o pedido continua válido.",
        };
      } else if (!final && st) {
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
      if (final) break;
      if (pedido.status === "despachado") {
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
      espera = Math.max(espera, 60_000, e.retryAfterMs ?? 0);
    } else if (e instanceof ErroIfood && e.retryAfterMs) {
      espera = Math.max(espera, e.retryAfterMs);
    }
    tentativas.set(chave, { falhas, proximaEm: agoraMs + espera });
    return falhas;
  }

  async function processarLote(
    eventos: EventoIfood[],
    token: string,
    lojaForcada: LojaAlvo | undefined,
    resumo: ResumoCicloPolling,
  ): Promise<{ falhas: number; primeiroErro: unknown }> {
    const ordenados = [...eventos].sort((a, b) =>
      String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")),
    );
    const ackIds: string[] = [];
    let falhas = 0;
    let primeiroErro: unknown = null;
    for (const evento of ordenados) {
      resumo.eventos += 1;
      try {
        const r = await processarEventoIfood(pool, evento, {
          origem: "polling",
          token,
          lojaForcada,
        });
        if (r.resultado === "ignorado") resumo.ignorados += 1;
        else resumo.processados += 1;
        ackIds.push(evento.id); // só confirma leitura do que persistiu/ignorou
      } catch (e) {
        falhas += 1;
        resumo.falhas += 1;
        primeiroErro ??= e;
        // Sem ack: o evento volta no próximo polling.
      }
    }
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
    return { falhas, primeiroErro };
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
      const distribuidas = lojas.filter((l) => l.distribuidoConectado);
      const centralizadas = lojas.filter((l) => !l.temConexaoDistribuida && l.merchantId);

      for (const loja of distribuidas) {
        const chave = `distribuido:${loja.id}`;
        if (!devido(chave, agoraMs, forcar)) continue;
        resumo.lojasConsultadas += 1;
        try {
          const token = await tokenDaLoja(pool, loja.id);
          if (!token) throw new ErroIfood("autenticacao", 401);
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
          await db
            .registrarSincronizacaoIfood(pool, loja.id, {
              verificou: true,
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
          for (let i = 0; i < centralizadas.length; i += 100) {
            const grupo = centralizadas.slice(i, i + 100);
            const eventos = await buscarEventos(
              token,
              grupo.map((l) => l.merchantId!),
            );
            const lote = await processarLote(eventos, token, undefined, resumo);
            falhasLote += lote.falhas;
            primeiroErro ??= lote.primeiroErro;
          }
          for (const loja of centralizadas) {
            await db
              .registrarSincronizacaoIfood(pool, loja.id, {
                verificou: true,
                erro: falhasLote ? undefined : null,
              })
              .catch(() => {});
          }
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

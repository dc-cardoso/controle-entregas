// Ingestão de pedidos do iFood: polling (30s) + webhook pelo mesmo caminho
// idempotente. PLACED cria aguardando confirmação, CONFIRMED libera,
// READY_TO_PICKUP marca pronto, CANCELLED segue a regra de devolução/
// decisão de pagamento. Ack só após persistir; repetição não duplica;
// merchant desconhecido e loja desativada só auditam. API 100% mockada.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import * as dom from "../src/dominio.js";
import { criarServidor } from "../src/server.js";
import { criarSincronizadorIfood } from "../src/ifood/ingestao.js";
import { _limparCacheTokensLoja } from "../src/ifood/conexao.js";

process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
process.env.IFOOD_CLIENT_ID = "client-id-ingestao";
process.env.IFOOD_CLIENT_SECRET = "client-secret-ingestao-nao-vazar";
process.env.IFOOD_WEBHOOK_SECRET = "segredo-webhook-ingestao";

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";

const fetchOriginal = globalThis.fetch;
let filaCentral: unknown[] = [];
let filaDistribuida: unknown[] = [];
let pollingCentral429 = false;
const acks: { auth: string; ids: string[] }[] = [];
const chamadasDetalhes: { orderId: string; auth: string }[] = [];
const pollingChamadas: { auth: string; merchants: string }[] = [];
const detalhesQueFalhamUmaVez = new Set<string>();

function detalhes(orderId: string, merchantId: string, displayId: string, extra: any = {}) {
  return {
    id: orderId,
    displayId,
    orderType: "DELIVERY",
    createdAt: "2026-12-12T20:00:00.000Z",
    isTest: true,
    merchant: { id: merchantId, name: "Loja de teste" },
    customer: {
      id: "cliente-1",
      name: "Cliente Teste",
      phone: { number: "0800 000 0000", localizer: "12345678" },
    },
    items: [
      {
        id: "item-combo", uniqueId: "linha-combo", externalCode: "CB1",
        name: "Combo sushi 20 peças",
        quantity: 1, index: 0,
        observations: "sem cebola",
        options: [{ name: "Molho extra", quantity: 2 }],
      },
      { id: "item-guarana", uniqueId: "linha-guarana", name: "Guaraná 1L", quantity: 1, index: 1 },
    ],
    total: { subTotal: 60, deliveryFee: 5, orderAmount: 65 },
    payments: {
      prepaid: 20,
      pending: 45,
      methods: [
        { value: 20, currency: "BRL", type: "ONLINE", method: "CREDIT" },
        { value: 45, currency: "BRL", type: "OFFLINE", method: "CASH", cash: { changeFor: 50 } },
      ],
    },
    delivery: {
      deliveredBy: "MERCHANT",
      observations: "Deixar na portaria",
      deliveryAddress: {
        streetName: "Ramal Bujari",
        streetNumber: "100",
        formattedAddress: "Ramal Bujari, 100",
        neighborhood: "Centro",
        complement: "Casa 2",
        city: "Brasília",
        state: "DF",
        coordinates: { latitude: -15.83, longitude: -48.12 },
      },
    },
    ...extra,
  };
}

const detalhesPorPedido: Record<string, unknown> = {
  "order-central-1": detalhes("order-central-1", "merchant-central", "9001"),
  "order-dist-1": detalhes("order-dist-1", "merchant-dist", "9002", {
    payments: {
      prepaid: 65,
      pending: 0,
      methods: [{ value: 65, currency: "BRL", type: "ONLINE", method: "PIX" }],
    },
  }),
  "order-webhook-1": detalhes("order-webhook-1", "merchant-central", "9003", {
    payments: {
      prepaid: 0,
      pending: 65,
      methods: [{ value: 65, currency: "BRL", type: "OFFLINE", method: "CREDIT" }],
    },
  }),
  "order-conc-rota": detalhes("order-conc-rota", "merchant-central", "9010"),
  "order-conc-sem": detalhes("order-conc-sem", "merchant-central", "9011"),
  "order-conc-cancelado": detalhes("order-conc-cancelado", "merchant-central", "9012"),
  "order-desp-ext": detalhes("order-desp-ext", "merchant-central", "9013"),
};

function mockIfood() {
  globalThis.fetch = (async (input: unknown, init?: any) => {
    const url = String(input);
    if (!url.startsWith("https://merchant-api.ifood.com.br/")) {
      return (fetchOriginal as Function)(input, init);
    }
    const auth = String(init?.headers?.Authorization ?? "");
    const corpo = init?.body ? String(init.body) : "";
    if (url.includes("/authentication/v1.0/oauth/token")) {
      const params = new URLSearchParams(corpo);
      if (params.get("grantType") === "client_credentials")
        return Response.json({ accessToken: "access-central-ing", expiresIn: 21600 });
      if (params.get("grantType") === "refresh_token" && params.get("refreshToken") === "refresh-dist")
        return Response.json({ accessToken: "access-dist-ing", expiresIn: 21600 });
      return new Response("auth recusada", { status: 401 });
    }
    if (url.includes("/events/v1.0/events:polling")) {
      pollingChamadas.push({
        auth,
        merchants: String(init?.headers?.["x-polling-merchants"] ?? ""),
      });
      if (auth === "Bearer access-central-ing") {
        if (pollingCentral429)
          return new Response("limite", { status: 429, headers: { "retry-after": "120" } });
        return Response.json({ events: filaCentral });
      }
      if (auth === "Bearer access-dist-ing") return Response.json(filaDistribuida);
      return new Response("sem token", { status: 401 });
    }
    if (url.includes("/events/v1.0/events/acknowledgment")) {
      acks.push({ auth, ids: (JSON.parse(corpo) as { id: string }[]).map((e) => e.id) });
      return new Response(null, { status: 202 });
    }
    const m = url.match(/\/order\/v1\.0\/orders\/([^/]+)$/);
    if (m) {
      const orderId = decodeURIComponent(m[1]);
      chamadasDetalhes.push({ orderId, auth });
      if (detalhesQueFalhamUmaVez.has(orderId)) {
        detalhesQueFalhamUmaVez.delete(orderId);
        return new Response("ainda não", { status: 404 });
      }
      const payload = detalhesPorPedido[orderId];
      return payload ? Response.json(payload) : new Response("não achei", { status: 404 });
    }
    return new Response("não mockado", { status: 404 });
  }) as typeof fetch;
}

before(async () => {
  await db.migrar(pool);
  await new Promise<void>((r) => servidor.listen(0, r));
  base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
  mockIfood();
});
after(async () => {
  globalThis.fetch = fetchOriginal;
  servidor.close();
  await pool.end?.();
});

async function chamar(
  caminho: string,
  { metodo = "GET", token, corpo }: { metodo?: string; token?: string; corpo?: unknown } = {},
) {
  const r = await fetchOriginal(base + caminho, {
    method: metodo,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  return { status: r.status, dados: await r.json().catch(() => ({})) };
}

async function criarLoja(nome: string, email: string, merchantId?: string) {
  const cadastro = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
      nomeLoja: nome, nomeAdmin: "Admin " + nome, emailAdmin: email,
      senhaAdmin: "senha-forte-123", lat: -15.82, lng: -48.11,
      ...(merchantId ? { ifoodMerchantId: merchantId } : {}),
    },
  });
  assert.equal(cadastro.status, 201, JSON.stringify(cadastro.dados));
  return { lojaId: cadastro.dados.lojaId as string, token: cadastro.dados.token as string };
}

const evento = (id: string, code: string, fullCode: string, orderId: string, merchantId: string) => ({
  id, code, fullCode, orderId, merchantId, category: "FOOD",
  createdAt: "2026-12-12T20:00:01.000Z", salesChannel: "IFOOD",
});

let lojaCentral: { lojaId: string; token: string };
let lojaDist: { lojaId: string; token: string };
let lojaDesativada: { lojaId: string; token: string };
const sincronizador = criarSincronizadorIfood(pool, { log: () => {} });

test("polling centralizado: PLACED cria aguardando confirmação, ack após persistir, repetição não duplica", async () => {
  lojaCentral = await criarLoja("Loja Central Ingestão", "admin@central-ing.example", "merchant-central");
  filaCentral = [evento("evt-1", "PLC", "PLACED", "order-central-1", "merchant-central")];
  const ciclo = await sincronizador.executarCiclo(Date.now(), { forcar: true });
  assert.equal(ciclo.eventos, 1);
  assert.equal(ciclo.processados, 1);
  assert.equal(ciclo.falhas, 0);
  assert.deepEqual(acks.at(-1), { auth: "Bearer access-central-ing", ids: ["evt-1"] });
  assert.ok(
    pollingChamadas.some((c) => c.merchants.includes("merchant-central")),
    "polling centralizado filtra pelos merchantIds vinculados",
  );

  const estado = await chamar("/api/estado", { token: lojaCentral.token });
  assert.equal(estado.dados.pedidos.length, 1);
  const p = estado.dados.pedidos[0];
  assert.equal(p.codigo, "9001");
  assert.equal(p.status, "aguardando_confirmacao");
  assert.equal(p.cliente, "Cliente Teste");
  assert.match(p.itensResumo, /Combo sushi/);
  assert.match(p.itensResumo, /Guaraná/);
  assert.match(p.endereco, /Ramal Bujari, 100/);
  assert.equal(p.bairro, "Centro");
  assert.equal(p.lat, -15.83);
  assert.equal(p.pagamento, "dinheiro");
  assert.equal(p.trocoPara, 50);
  assert.equal(p.valorPedido, 65);
  assert.equal(p.temBebida, true);
  assert.match(p.observacaoCliente, /portaria/);
  assert.match(p.observacaoCliente, /cobrar na entrega/i);
  assert.ok(!JSON.stringify(estado.dados).includes("12345678"), "localizador nunca vai para a tela");
  const sinc = estado.dados.integracaoIfood.sincronizacao;
  assert.ok(sinc.ultimaVerificacaoEm, "última verificação registrada");
  assert.ok(sinc.ultimoPedidoEm, "último pedido recebido registrado");
  assert.equal(sinc.ultimoErro, null);

  // Mesmo evento de novo (ack perdido/retry): não duplica.
  const repetido = await sincronizador.executarCiclo(Date.now(), { forcar: true });
  assert.equal(repetido.falhas, 0);
  const estado2 = await chamar("/api/estado", { token: lojaCentral.token });
  assert.equal(estado2.dados.pedidos.length, 1, "idempotência por ifoodOrderId");
});

test("CONFIRMED libera, READY_TO_PICKUP marca pronto e CANCELLED após despacho vira devolução com decisão pendente", async () => {
  filaCentral = [evento("evt-2", "CFM", "CONFIRMED", "order-central-1", "merchant-central")];
  await sincronizador.executarCiclo(Date.now(), { forcar: true });
  let estado = await chamar("/api/estado", { token: lojaCentral.token });
  assert.equal(estado.dados.pedidos[0].status, "confirmado");

  filaCentral = [evento("evt-3", "RTP", "READY_TO_PICKUP", "order-central-1", "merchant-central")];
  await sincronizador.executarCiclo(Date.now(), { forcar: true });
  estado = await chamar("/api/estado", { token: lojaCentral.token });
  assert.equal(estado.dados.pedidos[0].status, "pronto");

  // Despacha internamente e só então o cancelamento chega do iFood.
  await db.comLoja(pool, lojaCentral.lojaId, (b) => {
    b.motoboys.push({
      id: "motoboy-ing-1", nome: "Motoboy Ingestão", telefone: "61999990000",
      placa: "ABC1D23", cpf: "", ativoHoje: true, status: "na_loja",
      ordemFila: 1, diaria: 80,
    });
    dom.despachar(b, [b.pedidos[0].id], "motoboy-ing-1");
  });
  filaCentral = [evento("evt-4", "CAN", "CANCELLED", "order-central-1", "merchant-central")];
  await sincronizador.executarCiclo(Date.now(), { forcar: true });
  estado = await chamar("/api/estado", { token: lojaCentral.token });
  const p = estado.dados.pedidos[0];
  assert.equal(p.status, "devolucao_pendente");
  assert.equal(p.pagamentoRotaCancelada.status, "pendente",
    "pagamento da rota cancelada aguarda decisão da loja (regra existente)");
});

test("polling distribuído usa o token da loja; detalhe indisponível não recebe ack e volta depois", async () => {
  lojaDist = await criarLoja("Loja Distribuída Ingestão", "admin@dist-ing.example");
  await db.salvarConexaoIfood(pool, lojaDist.lojaId, {
    refreshToken: "refresh-dist", merchantId: "merchant-dist",
  });
  await db.definirMerchantIdLoja(pool, lojaDist.lojaId, "merchant-dist");
  _limparCacheTokensLoja();
  detalhesQueFalhamUmaVez.add("order-dist-1");
  filaCentral = [];
  filaDistribuida = [evento("evt-dist-1", "PLC", "PLACED", "order-dist-1", "merchant-dist")];
  const acksAntes = acks.length;
  const t0 = Date.now();
  const ciclo1 = await sincronizador.executarCiclo(t0, { forcar: true });
  assert.ok(ciclo1.falhas >= 1, "detalhe 404 conta como falha transitória");
  assert.ok(
    !acks.slice(acksAntes).some((a) => a.ids.includes("evt-dist-1")),
    "sem ack enquanto o pedido não persistiu",
  );
  let estado = await chamar("/api/estado", { token: lojaDist.token });
  assert.equal(estado.dados.pedidos.length, 0);
  assert.match(
    estado.dados.integracaoIfood.sincronizacao.ultimoErro,
    /ainda não disponível/i,
  );

  const ciclo2 = await sincronizador.executarCiclo(t0 + 180_000);
  assert.equal(ciclo2.falhas, 0);
  assert.ok(
    acks.some((a) => a.auth === "Bearer access-dist-ing" && a.ids.includes("evt-dist-1")),
    "ack com o token da loja depois de persistir",
  );
  assert.ok(
    chamadasDetalhes.some((c) => c.orderId === "order-dist-1" && c.auth === "Bearer access-dist-ing"),
    "detalhes buscados com o token distribuído da loja",
  );
  assert.ok(
    pollingChamadas.some((c) => c.auth === "Bearer access-dist-ing" && c.merchants === "merchant-dist"),
    "polling da loja filtrado pelo merchantId dela",
  );
  estado = await chamar("/api/estado", { token: lojaDist.token });
  assert.equal(estado.dados.pedidos.length, 1);
  assert.equal(estado.dados.pedidos[0].codigo, "9002");
  assert.equal(estado.dados.pedidos[0].pagamento, "online");
  assert.equal(estado.dados.integracaoIfood.sincronizacao.ultimoErro, null,
    "sucesso limpa o erro recente");
});

test("merchant desconhecido e loja desativada: só auditoria, nenhum pedido, com ack", async () => {
  lojaDesativada = await criarLoja(
    "Loja Desativada Ingestão", "admin@desativada-ing.example", "merchant-desativada",
  );
  await pool.query("UPDATE lojas SET ativa = false WHERE id = $1", [lojaDesativada.lojaId]);
  filaDistribuida = [];
  filaCentral = [
    evento("evt-desconhecido", "PLC", "PLACED", "order-desconhecido", "merchant-ninguem"),
    evento("evt-desativada", "PLC", "PLACED", "order-desativada", "merchant-desativada"),
  ];
  const detalhesAntes = chamadasDetalhes.length;
  const ciclo = await sincronizador.executarCiclo(Date.now(), { forcar: true });
  assert.equal(ciclo.ignorados, 2);
  assert.equal(ciclo.falhas, 0);
  assert.equal(chamadasDetalhes.length, detalhesAntes, "nem busca detalhes");
  const pedidos = await pool.query(
    "SELECT COUNT(*) AS n FROM pedidos WHERE loja_id = $1", [lojaDesativada.lojaId],
  );
  assert.equal(Number(pedidos.rows[0].n), 0, "loja desativada não cria pedido");
  const auditoria = await pool.query(
    "SELECT acao FROM auditoria WHERE acao IN ('ifood.evento_ignorado','ifood.evento_loja_desativada')",
  );
  assert.ok(auditoria.rows.length >= 2, "eventos ignorados ficam auditados");
  assert.ok(
    acks.some((a) => a.ids.includes("evt-desconhecido") && a.ids.includes("evt-desativada")),
    "ack dos ignorados para não voltarem para sempre",
  );
});

test("webhook assinado cria pelo mesmo caminho idempotente; assinatura inválida é recusada", async () => {
  const corpo = JSON.stringify({
    events: [evento("evt-webhook-1", "PLC", "PLACED", "order-webhook-1", "merchant-central")],
  });
  const assinatura = createHmac("sha256", "segredo-webhook-ingestao").update(corpo).digest("hex");
  const invalido = await fetchOriginal(base + "/api/ifood/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-ifood-signature": "errada" },
    body: corpo,
  });
  assert.equal(invalido.status, 401);
  for (let i = 0; i < 2; i++) {
    const r = await fetchOriginal(base + "/api/ifood/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-ifood-signature": assinatura },
      body: corpo,
    });
    assert.equal(r.status, 202);
  }
  const estado = await chamar("/api/estado", { token: lojaCentral.token });
  const doWebhook = estado.dados.pedidos.filter((p: any) => p.codigo === "9003");
  assert.equal(doWebhook.length, 1, "webhook repetido não duplica");
  assert.equal(doWebhook[0].status, "aguardando_confirmacao");
  assert.equal(doWebhook[0].pagamento, "maquininha");
});

test("429 no polling: backoff respeita Retry-After e não martela a API", async () => {
  filaCentral = [];
  filaDistribuida = [];
  pollingCentral429 = true;
  const sinc429 = criarSincronizadorIfood(pool, { log: () => {} });
  const t0 = Date.now();
  const chamadasAntes = pollingChamadas.filter((c) => c.auth === "Bearer access-central-ing").length;
  const ciclo1 = await sinc429.executarCiclo(t0);
  assert.ok(ciclo1.falhas >= 1);
  const depois1 = pollingChamadas.filter((c) => c.auth === "Bearer access-central-ing").length;
  assert.equal(depois1, chamadasAntes + 1);
  await sinc429.executarCiclo(t0 + 30_000); // ainda no backoff (Retry-After 120s)
  const depois2 = pollingChamadas.filter((c) => c.auth === "Bearer access-central-ing").length;
  assert.equal(depois2, depois1, "não consulta de novo durante o backoff");
  pollingCentral429 = false;
  const ciclo3 = await sinc429.executarCiclo(t0 + 121_000);
  assert.equal(ciclo3.falhas, 0);
  const depois3 = pollingChamadas.filter((c) => c.auth === "Bearer access-central-ing").length;
  assert.equal(depois3, depois2 + 1, "volta a consultar depois do backoff");
  const estado = await chamar("/api/estado", { token: lojaCentral.token });
  assert.ok(estado.dados.integracaoIfood.sincronizacao.ultimaVerificacaoEm);
});

const pedidoPorCodigo = async (codigo: string) => {
  const estado = await chamar("/api/estado", { token: lojaCentral.token });
  return estado.dados.pedidos.find((x: any) => x.codigo === codigo);
};
const enviar = async (...eventos: unknown[]) => {
  filaCentral = eventos;
  filaDistribuida = [];
  return sincronizador.executarCiclo(Date.now(), { forcar: true });
};

test("CONCLUDED após despacho encerra, lança a taxa uma vez e repetição não duplica", async () => {
  await enviar(evento("evt-conc-1", "PLC", "PLACED", "order-conc-rota", "merchant-central"));
  await enviar(evento("evt-conc-2", "CFM", "CONFIRMED", "order-conc-rota", "merchant-central"));
  let p = await pedidoPorCodigo("9010");
  assert.equal(p.itensIfood.length, 2, "itens estruturados guardados na ingestão");
  assert.equal(p.itensIfood[0].uniqueId, "linha-combo");
  const valorRota = await db.comLoja(pool, lojaCentral.lojaId, (b) => {
    const pedido = b.pedidos.find((x) => x.codigo === "9010")!;
    dom.despachar(b, [pedido.id], "motoboy-ing-1");
    return pedido.valorRota!;
  });
  assert.ok(valorRota > 0);
  await enviar(evento("evt-conc-3", "CON", "CONCLUDED", "order-conc-rota", "merchant-central"));
  p = await pedidoPorCodigo("9010");
  assert.equal(p.status, "entregue", "concluído no iFood sai da fila ativa");
  assert.equal(p.conclusaoIfood.semDespacho, false);
  assert.ok(p.entregueEm);
  let taxas = await db.comLoja(pool, lojaCentral.lojaId, (b) =>
    b.lancamentos.filter((l) => l.tipo === "taxa_entrega" && l.pedidoCodigo === "9010"),
    { gravar: false });
  assert.equal(taxas.length, 1, "faturamento da rota preservado (uma taxa)");
  assert.equal(taxas[0].valor, valorRota);
  // Repetição (ack perdido) e CANCELLED tardio: sem regressão, sem duplicar.
  await enviar(evento("evt-conc-3", "CON", "CONCLUDED", "order-conc-rota", "merchant-central"));
  await enviar(evento("evt-conc-4", "CAN", "CANCELLED", "order-conc-rota", "merchant-central"));
  p = await pedidoPorCodigo("9010");
  assert.equal(p.status, "entregue");
  taxas = await db.comLoja(pool, lojaCentral.lojaId, (b) =>
    b.lancamentos.filter((l) => l.tipo === "taxa_entrega" && l.pedidoCodigo === "9010"),
    { gravar: false });
  assert.equal(taxas.length, 1);
});

test("CONCLUDED sem despacho local encerra sem taxa; handshake pós-entrega é registrado", async () => {
  await enviar(evento("evt-sem-1", "PLC", "PLACED", "order-conc-sem", "merchant-central"));
  await enviar(evento("evt-sem-2", "CON", "CONCLUDED", "order-conc-sem", "merchant-central"));
  let p = await pedidoPorCodigo("9011");
  assert.equal(p.status, "entregue", "concluiu sem despacho: sai da fila ativa");
  assert.equal(p.conclusaoIfood.semDespacho, true);
  assert.equal(p.conclusaoIfood.statusAnterior, "aguardando_confirmacao");
  const taxas = await db.comLoja(pool, lojaCentral.lojaId, (b) =>
    b.lancamentos.filter((l) => l.pedidoCodigo === "9011"), { gravar: false });
  assert.equal(taxas.length, 0, "sem rota local, sem faturamento inventado");
  await enviar({
    ...evento("evt-sem-3", "HSD", "HANDSHAKE_DISPUTE", "order-conc-sem", "merchant-central"),
    metadata: { dispute: { expiresAt: "2026-12-12T23:00:00.000Z" } },
  });
  p = await pedidoPorCodigo("9011");
  assert.equal(p.status, "entregue");
  assert.equal(p.cancelamentoIfood.status, "aguardando_cliente",
    "negociação pós-entrega aparece mesmo com pedido entregue");
});

test("CONCLUDED após CANCELLED não regride; DISPATCHED externo e informativos auditados", async () => {
  await enviar(evento("evt-cc-1", "PLC", "PLACED", "order-conc-cancelado", "merchant-central"));
  await enviar(evento("evt-cc-2", "CAN", "CANCELLED", "order-conc-cancelado", "merchant-central"));
  await enviar(evento("evt-cc-3", "CON", "CONCLUDED", "order-conc-cancelado", "merchant-central"));
  let p = await pedidoPorCodigo("9012");
  assert.equal(p.status, "cancelado", "conclusão tardia não ressuscita pedido cancelado");

  await enviar(evento("evt-de-1", "PLC", "PLACED", "order-desp-ext", "merchant-central"));
  await enviar(evento("evt-de-2", "DSP", "DISPATCHED", "order-desp-ext", "merchant-central"));
  p = await pedidoPorCodigo("9013");
  assert.equal(p.status, "despachado", "despacho externo sai da fila de despacho");
  assert.equal(p.motoboyId, undefined, "sem inventar motoboy");
  // Informativo de rastreamento: registrado/auditado uma vez só.
  await enviar(evento("evt-de-3", "ADR", "ASSIGN_DRIVER", "order-desp-ext", "merchant-central"));
  await enviar(evento("evt-de-3", "ADR", "ASSIGN_DRIVER", "order-desp-ext", "merchant-central"));
  p = await pedidoPorCodigo("9013");
  assert.equal(p.status, "despachado");
  assert.equal(p.ultimoEventoIfood.codigo, "ASSIGN_DRIVER");
  const auditoria = await pool.query(
    "SELECT detalhe FROM auditoria WHERE acao = 'ifood.pedido_atualizado'",
  );
  const doAdr = auditoria.rows.filter((r: any) =>
    JSON.stringify(r.detalhe).includes("ASSIGN_DRIVER"));
  assert.equal(doAdr.length, 1, "informativo auditado sem duplicar na repetição");
  // DELIVERED (equivalente terminal) encerra sem taxa (sem motoboy local).
  await enviar(evento("evt-de-4", "DELIVERED", "DELIVERED", "order-desp-ext", "merchant-central"));
  p = await pedidoPorCodigo("9013");
  assert.equal(p.status, "entregue");
  assert.equal(p.conclusaoIfood.semDespacho, true);
});

test("DELIVERY_RETURNED_TO_ORIGIN baixa a devolução e preserva a decisão pendente", async () => {
  let p = await pedidoPorCodigo("9001");
  assert.equal(p.status, "devolucao_pendente");
  await enviar(evento("evt-drdo-1", "DRDO", "DELIVERY_RETURNED_TO_ORIGIN", "order-central-1", "merchant-central"));
  p = await pedidoPorCodigo("9001");
  assert.equal(p.status, "devolvido");
  assert.equal(p.pagamentoRotaCancelada.status, "pendente",
    "decisão de pagamento da rota continua pendente para a loja");
});

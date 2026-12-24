// v1.17 — módulo Logistics do iFood + botão CHEGUEI.
// Sequência automatizada no despacho (assignDriver → goingToOrigin →
// arrivedAtOrigin → dispatch), arrivedAtDestination no CHEGUEI,
// idempotência/409, falha parcial com retry, pedido manual fora,
// DELIVERY_DROP_CODE_REQUESTED monitorado e isolamento entre lojas.
// API do iFood 100% mockada, sem credenciais reais.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { DOCUMENTOS_VERSAO, hashDocumentos } from "../src/documentos-legais.js";
import * as dom from "../src/dominio.js";
import { criarServidor } from "../src/server.js";
import { hashSenha } from "../src/seguranca.js";
import { novoId } from "../src/util.js";
import { avancarLogistica } from "../src/ifood/logistica.js";
import { processarEventoIfood } from "../src/ifood/ingestao.js";

process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.IFOOD_CLIENT_ID = "client-id-logistica";
process.env.IFOOD_CLIENT_SECRET = "segredo-teste-logistica";
delete process.env.PERMITIR_SIMULADOR;

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";
let lojaId = "";
let outraLojaId = "";
let tokenLoja = "";
let tokenMoto = "";
let motoboyId = "";

const fetchOriginal = globalThis.fetch;
const chamadas: { metodo: string; caminho: string; corpo: string }[] = [];
// Controle de falha por trecho do caminho: status forçado N vezes.
const falhas: { trecho: string; status: number; restantes: number }[] = [];

function mockIfood() {
  globalThis.fetch = (async (input: unknown, init?: any) => {
    const url = String(input);
    if (!url.startsWith("https://merchant-api.ifood.com.br/")) {
      return (fetchOriginal as Function)(input, init);
    }
    const caminho = new URL(url).pathname;
    chamadas.push({
      metodo: init?.method ?? "GET",
      caminho,
      corpo: init?.body ? String(init.body) : "",
    });
    if (caminho.includes("/authentication/v1.0/oauth/token")) {
      return Response.json({ accessToken: "access-logistica", expiresIn: 21600 });
    }
    const falha = falhas.find((f) => caminho.includes(f.trecho) && f.restantes > 0);
    if (falha) {
      falha.restantes--;
      return Response.json(
        { code: String(falha.status), message: "falha simulada" },
        { status: falha.status },
      );
    }
    if (caminho.startsWith("/logistics/v1.0/orders/")) {
      return new Response(null, { status: 202 });
    }
    if (/\/order\/v1\.0\/orders\/[^/]+\/verifyDeliveryCode$/.test(caminho)) {
      return Response.json({ valid: true });
    }
    if (/\/order\/v1\.0\/orders\/[^/]+\/dispatch$/.test(caminho)) {
      return Response.json({});
    }
    if (/\/order\/v1\.0\/orders\/[^/]+$/.test(caminho)) {
      return Response.json({ id: "x", status: "DISPATCHED" });
    }
    return new Response("não mockado", { status: 404 });
  }) as typeof fetch;
}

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

const aguardar = async (cond: () => Promise<boolean>, rotulo: string) => {
  for (let i = 0; i < 100; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`timeout aguardando: ${rotulo}`);
};

const estadoPedido = (id: string, loja = lojaId) =>
  db.comLoja(pool, loja, (b) => b.pedidos.find((p) => p.id === id)!, { gravar: false });

async function pedidoPronto(codigo: string, ifoodOrderId?: string, loja = lojaId) {
  return db.comLoja(pool, loja, (b) =>
    dom.criarPedido(b, {
      codigo, cliente: "Cliente Teste", itensResumo: "1x Combo",
      endereco: "Rua A, 1", bairro: "Centro", lat: -15.83, lng: -48.12,
      pagamento: "online", valorPedido: 50, status: "pronto", ifoodOrderId,
    }),
  );
}

const etapasChamadas = (orderId: string) =>
  chamadas
    .filter((c) => c.caminho.startsWith(`/logistics/v1.0/orders/${orderId}/`))
    .map((c) => c.caminho.split("/").pop());

before(async () => {
  await db.migrar(pool);
  await new Promise<void>((r) => servidor.listen(0, r));
  base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
  mockIfood();
  const cadastro = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
      nomeLoja: "Loja Logistica", nomeAdmin: "Admin Logistica",
      emailAdmin: "admin@logistica.example", senhaAdmin: "senha-forte-123",
      lat: -15.82, lng: -48.11, ifoodMerchantId: "merchant-logistica",
    },
  });
  assert.equal(cadastro.status, 201, JSON.stringify(cadastro.dados));
  lojaId = cadastro.dados.lojaId;
  tokenLoja = cadastro.dados.token;
  const outra = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
      nomeLoja: "Outra Loja", nomeAdmin: "Admin Outra",
      emailAdmin: "admin@outra.example", senhaAdmin: "senha-forte-123",
      lat: -15.82, lng: -48.11, ifoodMerchantId: "merchant-outra",
    },
  });
  outraLojaId = outra.dados.lojaId;
  motoboyId = novoId();
  await db.comLoja(pool, lojaId, (b) => {
    b.motoboys.push({
      id: motoboyId, nome: "Motoboy Logistica", telefone: "61977770001",
      placa: "ABC1D23", cpf: "", ativoHoje: true, status: "na_loja",
      ordemFila: 1, diaria: 80,
    });
    b.usuarios.push({
      id: novoId(), lojaId, nome: "Motoboy Logistica", login: "61977770001",
      senhaHash: hashSenha("senha-motoboy-123"), perfil: "motoboy",
      motoboyId, ativo: true,
    });
  });
  { const conta = await pool.query(
      "SELECT conta_id FROM motoboys WHERE id = $1", [motoboyId]);
    await db.registrarAceiteDocumentos(pool, {
      perfil: "motoboy", contaMotoboyId: conta.rows[0].conta_id,
      versao: DOCUMENTOS_VERSAO, hashDocumentos: hashDocumentos(),
    }); }
  const login = await chamar("/api/login", {
    metodo: "POST", corpo: { login: "61977770001", senha: "senha-motoboy-123" },
  });
  assert.equal(login.status, 200, JSON.stringify(login.dados));
  tokenMoto = login.dados.token;
});
after(async () => {
  globalThis.fetch = fetchOriginal;
  servidor.close();
  await pool.end?.();
});

test("despacho iFood: sequência Logistics automatizada em ordem + dispatch Order mantido", async () => {
  const p = await pedidoPronto("9301", "order-log-1");
  const r = await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja, corpo: { pedidoIds: [p.id], motoboyId },
  });
  assert.equal(r.status, 200, JSON.stringify(r.dados));
  await aguardar(
    async () => Boolean((await estadoPedido(p.id)).logistica?.etapas?.dispatch),
    "etapa dispatch registrada",
  );
  assert.deepEqual(etapasChamadas("order-log-1"), [
    "assignDriver", "goingToOrigin", "arrivedAtOrigin", "dispatch",
  ]);
  const assign = chamadas.find((c) => c.caminho.endsWith("/assignDriver"))!;
  assert.deepEqual(JSON.parse(assign.corpo), {
    workerName: "Motoboy Logistica",
    workerPhone: "61977770001",
    workerVehicleType: "MOTORCYCLE",
  });
  // Módulo Order continua: dispatch deliveredBy MERCHANT também saiu.
  assert.ok(
    chamadas.some((c) => c.caminho === "/order/v1.0/orders/order-log-1/dispatch"),
    "dispatch do módulo Order mantido",
  );
  const salvo = await estadoPedido(p.id);
  assert.equal(salvo.logistica?.chegouEm, undefined, "sem CHEGUEI ainda");
  // Diagnóstico da loja expõe as etapas sem dado pessoal.
  const estado = await chamar("/api/estado", { token: tokenLoja });
  const item = estado.dados.integracaoIfood.logistica.find(
    (x: any) => x.codigo === "9301",
  );
  assert.ok(item, "etapas no diagnóstico");
  assert.ok(item.etapas.assignDriver && item.etapas.dispatch);
  assert.ok(!JSON.stringify(item).includes("61977770001"), "sem telefone no diagnóstico");
});

test("pedido manual: despacho e CHEGUEI sem nenhuma chamada Logistics", async () => {
  const antes = chamadas.filter((c) => c.caminho.startsWith("/logistics/")).length;
  const p = await pedidoPronto("9302");
  const r = await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja, corpo: { pedidoIds: [p.id], motoboyId },
  });
  assert.equal(r.status, 200);
  const cheguei = await chamar(`/api/pedidos/${p.id}/cheguei`, {
    metodo: "POST", token: tokenMoto, corpo: {},
  });
  assert.equal(cheguei.status, 200, JSON.stringify(cheguei.dados));
  assert.ok(cheguei.dados.pedido.logistica.chegouEm, "chegada local registrada");
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(
    chamadas.filter((c) => c.caminho.startsWith("/logistics/")).length,
    antes,
    "manual não chama Logistics",
  );
});

test("CHEGUEI: arrivedAtDestination uma vez, idempotente, persiste", async () => {
  const p = await pedidoPronto("9303", "order-log-3");
  await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja, corpo: { pedidoIds: [p.id], motoboyId },
  });
  await aguardar(
    async () => Boolean((await estadoPedido(p.id)).logistica?.etapas?.dispatch),
    "dispatch logistics",
  );
  const r1 = await chamar(`/api/pedidos/${p.id}/cheguei`, {
    metodo: "POST", token: tokenMoto, corpo: {},
  });
  assert.equal(r1.status, 200, JSON.stringify(r1.dados));
  const chegouEm = r1.dados.pedido.logistica.chegouEm;
  assert.ok(chegouEm);
  await aguardar(
    async () =>
      Boolean((await estadoPedido(p.id)).logistica?.etapas?.arrivedAtDestination),
    "arrivedAtDestination registrado",
  );
  const r2 = await chamar(`/api/pedidos/${p.id}/cheguei`, {
    metodo: "POST", token: tokenMoto, corpo: {},
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.dados.pedido.logistica.chegouEm, chegouEm, "horário não muda");
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(
    etapasChamadas("order-log-3").filter((e) => e === "arrivedAtDestination").length,
    1,
    "arrivedAtDestination chamado uma única vez",
  );
  assert.deepEqual(etapasChamadas("order-log-3"), [
    "assignDriver", "goingToOrigin", "arrivedAtOrigin", "dispatch",
    "arrivedAtDestination",
  ]);
});

test("409 no assignDriver conta como já atribuído e a sequência continua", async () => {
  falhas.push({ trecho: "order-log-4/assignDriver", status: 409, restantes: 1 });
  const p = await pedidoPronto("9304", "order-log-4");
  await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja, corpo: { pedidoIds: [p.id], motoboyId },
  });
  await aguardar(
    async () => Boolean((await estadoPedido(p.id)).logistica?.etapas?.dispatch),
    "sequência completa apesar do 409",
  );
  const salvo = await estadoPedido(p.id);
  assert.equal(salvo.logistica?.etapas?.assignDriver?.jaEstava, true);
  assert.equal(salvo.logistica?.etapas?.assignDriver?.statusHttp, 409);
});

test("falha parcial: para na etapa, registra diagnóstico e retry retoma sem duplicar", async () => {
  falhas.push({ trecho: "order-log-5/goingToOrigin", status: 500, restantes: 3 });
  const p = await pedidoPronto("9305", "order-log-5");
  await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja, corpo: { pedidoIds: [p.id], motoboyId },
  });
  await aguardar(async () => {
    const { rows } = await pool.query(
      "SELECT id FROM ifood_erros_integracao WHERE operacao = 'logistica_going_to_origin'",
    );
    return rows.length >= 1;
  }, "diagnóstico da falha");
  const parcial = await estadoPedido(p.id);
  assert.ok(parcial.logistica?.etapas?.assignDriver, "assignDriver feito");
  assert.equal(parcial.logistica?.etapas?.goingToOrigin, undefined, "parou na falha");
  assert.equal(parcial.logistica?.etapas?.dispatch, undefined, "não avançou fora de ordem");
  assert.equal(parcial.status, "despachado", "operação local intacta");

  // iFood voltou: retry retoma de onde parou, sem re-atribuir.
  const confirmadas = await avancarLogistica(pool, lojaId, p.id, "dispatch", {
    dormir: async () => {},
  });
  assert.deepEqual(confirmadas, ["goingToOrigin", "arrivedAtOrigin", "dispatch"]);
  assert.equal(
    etapasChamadas("order-log-5").filter((e) => e === "assignDriver").length,
    1,
    "assignDriver não duplicado no retry",
  );
});

test("CHEGUEI com iFood fora: registra chegada e não bloqueia o código", async () => {
  const p = await pedidoPronto("9306", "order-log-6");
  await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja, corpo: { pedidoIds: [p.id], motoboyId },
  });
  await aguardar(
    async () => Boolean((await estadoPedido(p.id)).logistica?.etapas?.dispatch),
    "dispatch logistics",
  );
  falhas.push({ trecho: "order-log-6/arrivedAtDestination", status: 500, restantes: 3 });
  const r = await chamar(`/api/pedidos/${p.id}/cheguei`, {
    metodo: "POST", token: tokenMoto, corpo: {},
  });
  assert.equal(r.status, 200, "CHEGUEI responde sem esperar o iFood");
  assert.ok(r.dados.pedido.logistica.chegouEm);
  await aguardar(async () => {
    const { rows } = await pool.query(
      "SELECT id FROM ifood_erros_integracao WHERE operacao = 'logistica_arrived_at_destination'",
    );
    return rows.length >= 1;
  }, "falha registrada");
  const salvo = await estadoPedido(p.id);
  assert.ok(salvo.logistica?.chegouEm, "chegada persistida apesar da falha");
  assert.equal(salvo.status, "despachado");
});

test("CHEGUEI recusado fora de rota e em devolução pendente; isolamento entre lojas", async () => {
  const pronto = await pedidoPronto("9307", "order-log-7");
  const semRota = await chamar(`/api/pedidos/${pronto.id}/cheguei`, {
    metodo: "POST", token: tokenMoto, corpo: {},
  });
  assert.notEqual(semRota.status, 200, "sem despacho não há CHEGUEI");

  const p = await pedidoPronto("9308", "order-log-8");
  await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja, corpo: { pedidoIds: [p.id], motoboyId },
  });
  await db.comLoja(pool, lojaId, (b) => dom.cancelarPedido(b, p.id, "iFood"));
  const devolucao = await chamar(`/api/pedidos/${p.id}/cheguei`, {
    metodo: "POST", token: tokenMoto, corpo: {},
  });
  assert.notEqual(devolucao.status, 200, "devolução tem fluxo próprio, sem CHEGUEI");

  // Pedido de outra loja não existe para este motoboy/loja.
  const alheio = await pedidoPronto("9309", "order-log-9", outraLojaId);
  const cruzado = await chamar(`/api/pedidos/${alheio.id}/cheguei`, {
    metodo: "POST", token: tokenMoto, corpo: {},
  });
  assert.notEqual(cruzado.status, 200, "isolamento entre lojas");
  const confirmadas = await avancarLogistica(pool, lojaId, alheio.id, "dispatch", {
    dormir: async () => {},
  });
  assert.deepEqual(confirmadas, [], "orquestração não atravessa loja");
  assert.equal(etapasChamadas("order-log-9").length, 0);
});

test("DELIVERY_DROP_CODE_REQUESTED é monitorado sem mudar status", async () => {
  const p = await pedidoPronto("9310", "order-log-10");
  await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja, corpo: { pedidoIds: [p.id], motoboyId },
  });
  await aguardar(
    async () => Boolean((await estadoPedido(p.id)).logistica?.etapas?.dispatch),
    "dispatch logistics",
  );
  const r = await processarEventoIfood(
    pool,
    {
      id: "evt-drop-1", code: "DDCR", fullCode: "DELIVERY_DROP_CODE_REQUESTED",
      orderId: "order-log-10", merchantId: "merchant-logistica",
      createdAt: new Date().toISOString(),
    },
    { origem: "webhook", token: "token-teste" },
  );
  assert.notEqual(r.resultado, "ignorado", JSON.stringify(r));
  const salvo = await estadoPedido(p.id);
  assert.ok(salvo.logistica?.codigoSolicitadoEm, "evento registrado no pedido");
  assert.equal(salvo.status, "despachado", "status intacto");
});

test("auditoria: chamadas simultâneas da sequência não duplicam etapas", async () => {
  const p = await pedidoPronto("9311", "order-log-11");
  await db.comLoja(pool, lojaId, (b) => dom.despachar(b, [p.id], motoboyId));
  const [a, b] = await Promise.all([
    avancarLogistica(pool, lojaId, p.id, "dispatch", { dormir: async () => {} }),
    avancarLogistica(pool, lojaId, p.id, "dispatch", { dormir: async () => {} }),
  ]);
  assert.deepEqual([...a, ...b].sort(), [
    "arrivedAtOrigin", "assignDriver", "dispatch", "goingToOrigin",
  ]);
  assert.deepEqual(etapasChamadas("order-log-11"), [
    "assignDriver", "goingToOrigin", "arrivedAtOrigin", "dispatch",
  ], "cada etapa chamada uma única vez mesmo com concorrência");
});

test("auditoria: código digitado logo após CHEGUEI espera arrivedAtDestination", async () => {
  const p = await pedidoPronto("9312", "order-log-12");
  await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja, corpo: { pedidoIds: [p.id], motoboyId },
  });
  await aguardar(
    async () => Boolean((await estadoPedido(p.id)).logistica?.etapas?.dispatch),
    "dispatch logistics",
  );
  // Chegada registrada localmente, mas etapa ainda não avisada ao iFood
  // (simula o segundo plano ainda em andamento).
  await db.comLoja(pool, lojaId, (b) => dom.registrarChegada(b, p.id, motoboyId));
  const antes = chamadas.length;
  const r = await chamar(`/api/pedidos/${p.id}/confirmar-entrega`, {
    metodo: "POST", token: tokenMoto, corpo: { codigoCliente: "9999" },
  });
  assert.equal(r.status, 200, JSON.stringify(r.dados));
  const novas = chamadas.slice(antes).map((c) => c.caminho);
  const iArrived = novas.findIndex((c) => c.endsWith("/arrivedAtDestination"));
  const iVerify = novas.findIndex((c) => c.endsWith("/verifyDeliveryCode"));
  assert.ok(iArrived >= 0 && iVerify > iArrived,
    `arrivedAtDestination antes do verify: ${novas.join(", ")}`);
});

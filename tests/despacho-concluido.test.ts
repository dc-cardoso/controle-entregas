// Despacho rápido (resposta não espera o iFood) + pedido concluído sem
// despacho fora da fila de logística (detalhes CONCLUDED e reconciliação).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { DOCUMENTOS_VERSAO, hashDocumentos } from "../src/documentos-legais.js";
import { criarServidor } from "../src/server.js";
import { criarSincronizadorIfood } from "../src/ifood/ingestao.js";
import { hashSenha } from "../src/seguranca.js";

process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.IFOOD_CLIENT_ID = "client-id-despacho";
process.env.IFOOD_CLIENT_SECRET = "segredo-despacho";

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";
const fetchOriginal = globalThis.fetch;
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

let filaEventos: unknown[] = [];
const statusDetalhes: Record<string, string> = {};
let chamadasDispatch = 0;
let dispatchConcluiu = false;

function detalhes(orderId: string, displayId: string) {
  return {
    id: orderId, displayId, orderType: "DELIVERY",
    orderStatus: statusDetalhes[orderId] ?? "CONFIRMED",
    createdAt: new Date().toISOString(), isTest: true,
    merchant: { id: "merchant-despacho", name: "Loja Despacho" },
    customer: { id: "c1", name: "Cliente Teste", phone: { localizer: "12345678" } },
    items: [{ id: "i1", uniqueId: "u1", name: "Combo", quantity: 1, index: 0 }],
    total: { subTotal: 60, deliveryFee: 5, orderAmount: 65 },
    payments: { prepaid: 65, pending: 0, methods: [{ value: 65, type: "ONLINE", method: "PIX" }] },
    delivery: {
      deliveredBy: "MERCHANT",
      deliveryAddress: {
        formattedAddress: "Rua Teste, 10", neighborhood: "Centro", city: "Brasília",
        coordinates: { latitude: -15.83, longitude: -48.12 },
      },
    },
  };
}

function mockIfood() {
  globalThis.fetch = (async (input: unknown, init?: any) => {
    const url = String(input);
    if (!url.startsWith("https://merchant-api.ifood.com.br/"))
      return (fetchOriginal as Function)(input, init);
    if (url.includes("/authentication/v1.0/oauth/token"))
      return Response.json({ accessToken: "access-despacho", expiresIn: 21600 });
    if (url.includes("events:polling")) return Response.json({ events: filaEventos });
    if (url.includes("acknowledgment")) return new Response(null, { status: 202 });
    if (url.includes("/verifyDeliveryCode")) {
      const { code } = JSON.parse(String(init?.body || "{}"));
      // Como no sandbox real: só o código certo (9999) é aceito.
      return code === "9999"
        ? Response.json({ valid: true })
        : Response.json({ code: "400", message: "Confirmation code is invalid" }, { status: 400 });
    }
    if (url.includes("/dispatch")) {
      chamadasDispatch += 1;
      await dormir(600); // iFood lento: não pode travar a resposta do painel
      dispatchConcluiu = true;
      return new Response(null, { status: 202 });
    }
    const m = url.match(/\/order\/v1\.0\/orders\/([^/]+)$/);
    if (m) return Response.json(detalhes(decodeURIComponent(m[1]), "7001"));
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

async function chamar(caminho: string, metodo = "GET", token?: string, corpo?: unknown) {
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

const sincronizador = criarSincronizadorIfood(pool, { log: () => {} });
let loja: { lojaId: string; token: string };

test("setup: loja + pedido confirmado do iFood", async () => {
  const cadastro = await chamar("/api/lojas/cadastro", "POST", undefined, {
    nomeLoja: "Loja Despacho", nomeAdmin: "Admin", emailAdmin: "admin@despacho.example",
    senhaAdmin: "senha-forte-123", lat: -15.82, lng: -48.11,
    aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
    ifoodMerchantId: "merchant-despacho",
  });
  assert.equal(cadastro.status, 201, JSON.stringify(cadastro.dados));
  loja = { lojaId: cadastro.dados.lojaId, token: cadastro.dados.token };
  await db.comLoja(pool, loja.lojaId, (b) => {
    b.usuarios.push({
      id: "usr-moto-despacho", lojaId: loja.lojaId, nome: "Motoboy Teste",
      login: "61999990000", senhaHash: hashSenha("senha-moto-123"),
      perfil: "motoboy", motoboyId: "moto-despacho", ativo: true,
    });
    b.motoboys.push({
      id: "moto-despacho", nome: "Motoboy Teste", telefone: "61999990000",
      placa: "ABC1D23", cpf: "", ativoHoje: true, status: "na_loja",
      ordemFila: 1, diaria: 80,
    });
  });
  { const conta = await pool.query(
      "SELECT conta_id FROM motoboys WHERE id = $1", ["moto-despacho"]);
    await db.registrarAceiteDocumentos(pool, {
      perfil: "motoboy", contaMotoboyId: conta.rows[0].conta_id,
      versao: DOCUMENTOS_VERSAO, hashDocumentos: hashDocumentos(),
    }); }
  statusDetalhes["order-despacho-1"] = "CONFIRMED";
  filaEventos = [{
    id: "ev-d1", code: "CFM", fullCode: "CONFIRMED", orderId: "order-despacho-1",
    merchantId: "merchant-despacho", createdAt: new Date().toISOString(),
  }];
  await sincronizador.executarCiclo(Date.now(), { forcar: true });
  const estado = await chamar("/api/estado", "GET", loja.token);
  assert.equal(estado.dados.pedidos.length, 1);
  assert.equal(estado.dados.pedidos[0].status, "confirmado");
});

test("despacho responde sem esperar o iFood lento; aviso segue em segundo plano", async () => {
  const estado = await chamar("/api/estado", "GET", loja.token);
  const pedidoId = estado.dados.pedidos[0].id;
  const t0 = performance.now();
  const r = await chamar("/api/despachar", "POST", loja.token, {
    pedidoIds: [pedidoId], motoboyId: "moto-despacho",
  });
  const duracao = performance.now() - t0;
  assert.equal(r.status, 200, JSON.stringify(r.dados));
  assert.equal(r.dados.ifoodAviso, "pendente");
  assert.equal(r.dados.pedidos[0].status, "despachado");
  assert.ok(duracao < 400, `resposta em ${duracao.toFixed(0)}ms (iFood mock demora 600ms)`);
  assert.equal(dispatchConcluiu, false, "resposta saiu antes do iFood responder");

  // Clique repetido não duplica despacho nem aviso.
  const repetido = await chamar("/api/despachar", "POST", loja.token, {
    pedidoIds: [pedidoId], motoboyId: "moto-despacho",
  });
  assert.ok(repetido.status >= 400, "segundo despacho do mesmo pedido é recusado");

  await dormir(900);
  assert.equal(dispatchConcluiu, true, "aviso ao iFood concluiu em segundo plano");
  assert.equal(chamadasDispatch, 1, "um único dispatch oficial");
});

test("pedido que já chega concluído (detalhes CONCLUDED) não entra na fila", async () => {
  statusDetalhes["order-concluido-1"] = "CONCLUDED";
  filaEventos = [{
    id: "ev-c1", code: "PLC", fullCode: "PLACED", orderId: "order-concluido-1",
    merchantId: "merchant-despacho", createdAt: new Date().toISOString(),
  }];
  await sincronizador.executarCiclo(Date.now(), { forcar: true });
  const estado = await chamar("/api/estado", "GET", loja.token);
  const p = estado.dados.pedidos.find((x: any) => x.codigo === "7001" && x.status === "entregue");
  assert.ok(p, "pedido concluído registrado como entregue (histórico)");
  const ativos = estado.dados.pedidos.filter(
    (x: any) => !["entregue", "cancelado"].includes(x.status),
  );
  assert.ok(!ativos.some((x: any) => x.id === p.id), "fora da fila de logística");
  const lancamentos = estado.dados.lancamentos ?? [];
  assert.ok(
    !lancamentos.some((l: any) => l.pedidoCodigo === p.codigo && l.tipo === "taxa_entrega"),
    "sem taxa: nunca foi despachado",
  );
});

test("reconciliação: ativo aqui, concluído no iFood sem evento — sai da fila ao sincronizar", async () => {
  statusDetalhes["order-recon-1"] = "CONFIRMED";
  filaEventos = [{
    id: "ev-r1", code: "CFM", fullCode: "CONFIRMED", orderId: "order-recon-1",
    merchantId: "merchant-despacho", createdAt: new Date().toISOString(),
  }];
  await sincronizador.executarCiclo(Date.now(), { forcar: true });
  let estado = await chamar("/api/estado", "GET", loja.token);
  const antes = estado.dados.pedidos.filter((x: any) => x.status === "confirmado");
  assert.equal(antes.length, 1, "pedido ativo na fila antes da reconciliação");

  // Concluiu no Gestor; nenhum evento novo chega. (Pedido ativo há mais
  // de 2 min entra na reconciliação; recém-chegado segue o fluxo normal.)
  await pool.query(
    "UPDATE pedidos SET criado_em = $1 WHERE ifood_order_id = 'order-recon-1'",
    [new Date(Date.now() - 10 * 60_000).toISOString()],
  );
  statusDetalhes["order-recon-1"] = "CONCLUDED";
  filaEventos = [];
  const ciclo = await sincronizador.executarCiclo(Date.now() + 180_000, { forcar: true });
  assert.ok((ciclo.reconciliados ?? 0) >= 1, "reconciliação encerrou o pedido");
  estado = await chamar("/api/estado", "GET", loja.token);
  assert.equal(
    estado.dados.pedidos.filter((x: any) => x.status === "confirmado").length, 0,
    "não aparece mais como acionável no painel de logística",
  );
});

async function tokenMotoboy() {
  const login = await chamar("/api/login", "POST", undefined, {
    login: "61999990000", senha: "senha-moto-123",
  });
  assert.equal(login.status, 200, JSON.stringify(login.dados));
  return login.dados.token as string;
}

test("preso despachado + concluído no iFood: sincronização destrava e sai das telas", async () => {
  // order-despacho-1 está despachado (em rota) e concluiu no iFood.
  statusDetalhes["order-despacho-1"] = "CONCLUDED";
  filaEventos = [];
  const ciclo = await sincronizador.executarCiclo(Date.now() + 300_000, { forcar: true });
  assert.ok((ciclo.reconciliados ?? 0) >= 1, "reconciliação destravou o pedido preso");
  const estado = await chamar("/api/estado", "GET", loja.token);
  const p = estado.dados.pedidos.find((x: any) => x.status === "entregue" && x.motoboyId);
  assert.ok(p, "encerrado como entregue, fora da fila ativa");
  const taxas = (estado.dados.lancamentos ?? []).filter(
    (l: any) => l.tipo === "taxa_entrega" && l.pedidoCodigo === p.codigo,
  );
  assert.equal(taxas.length, 1, "taxa lançada uma única vez");
  const meu = await chamar("/api/meu", "GET", await tokenMotoboy());
  assert.ok(!meu.dados.pedidos.some((x: any) => x.id === p.id),
    "sumiu também da tela do motoboy");
});

test("código em pedido já concluído: reconcilia sem contar código errado", async () => {
  statusDetalhes["order-preso-2"] = "CONFIRMED";
  filaEventos = [{
    id: "ev-p2", code: "CFM", fullCode: "CONFIRMED", orderId: "order-preso-2",
    merchantId: "merchant-despacho", createdAt: new Date().toISOString(),
  }];
  await sincronizador.executarCiclo(Date.now() + 360_000, { forcar: true });
  let estado = await chamar("/api/estado", "GET", loja.token);
  const alvo = estado.dados.pedidos.find((x: any) => x.status === "confirmado");
  assert.ok(alvo);
  const desp = await chamar("/api/despachar", "POST", loja.token, {
    pedidoIds: [alvo.id], motoboyId: "moto-despacho",
  });
  assert.equal(desp.status, 200);
  // Concluiu no iFood; o motoboy digita o código e o iFood recusa (400).
  statusDetalhes["order-preso-2"] = "CONCLUDED";
  const r = await chamar(`/api/pedidos/${alvo.id}/confirmar-entrega`, "POST",
    await tokenMotoboy(), { codigoCliente: "1234" });
  assert.equal(r.status, 200, JSON.stringify(r.dados));
  assert.equal(r.dados.jaConcluidoNoIfood, true);
  assert.equal(r.dados.removerDaTela, true);
  assert.match(r.dados.mensagem, /já estava concluído no iFood/);
  estado = await chamar("/api/estado", "GET", loja.token);
  const p = estado.dados.pedidos.find((x: any) => x.id === alvo.id);
  assert.equal(p.status, "entregue");
  assert.equal(p.tentativasCodigo ?? 0, 0, "não contou como código errado");
});

test("código correto: entrega sai da tela do motoboy na mesma resposta", async () => {
  statusDetalhes["order-ok-1"] = "CONFIRMED";
  filaEventos = [{
    id: "ev-ok1", code: "CFM", fullCode: "CONFIRMED", orderId: "order-ok-1",
    merchantId: "merchant-despacho", createdAt: new Date().toISOString(),
  }];
  await sincronizador.executarCiclo(Date.now() + 420_000, { forcar: true });
  const estado = await chamar("/api/estado", "GET", loja.token);
  const alvo = estado.dados.pedidos.find((x: any) => x.status === "confirmado");
  assert.ok(alvo);
  await chamar("/api/despachar", "POST", loja.token, {
    pedidoIds: [alvo.id], motoboyId: "moto-despacho",
  });
  const tokenMoto = await tokenMotoboy();
  const r = await chamar(`/api/pedidos/${alvo.id}/confirmar-entrega`, "POST",
    tokenMoto, { codigoCliente: "9999" });
  assert.equal(r.status, 200, JSON.stringify(r.dados));
  assert.equal(r.dados.removerDaTela, true);
  assert.match(r.dados.mensagem, /Entrega confirmada/);
  const meu = await chamar("/api/meu", "GET", tokenMoto);
  assert.ok(!meu.dados.pedidos.some((x: any) => x.id === alvo.id),
    "pedido fora da tela do motoboy imediatamente");
});

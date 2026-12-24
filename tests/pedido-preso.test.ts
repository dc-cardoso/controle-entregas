// Caso real do Daniel: pedidos concluídos no iFood presos na tela do
// motoboy. Detalhes oficiais SEM campo de status (lista oficial de
// campos não inclui status) + verifyDeliveryCode recusando.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { DOCUMENTOS_VERSAO, hashDocumentos } from "../src/documentos-legais.js";
import { criarServidor } from "../src/server.js";
import { criarSincronizadorIfood } from "../src/ifood/ingestao.js";
import { hashSenha } from "../src/seguranca.js";

process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
process.env.IFOOD_CLIENT_ID = "client-id-preso";
process.env.IFOOD_CLIENT_SECRET = "secret-preso";

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";
const fetchOriginal = globalThis.fetch;
let filaEventos: unknown[] = [];
let verifyStatus = 412; // inelegível: já concluído
let verifyMensagem = "Order is not eligible for delivery code verification";

function detalhes(orderId: string) {
  // Como a API real: SEM orderStatus/status/state.
  return {
    id: orderId, displayId: "8001", orderType: "DELIVERY",
    createdAt: new Date().toISOString(), isTest: true,
    merchant: { id: "merchant-preso", name: "Loja Preso" },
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
      return Response.json({ accessToken: "access-preso", expiresIn: 21600 });
    if (url.includes("events:polling")) return Response.json({ events: filaEventos });
    if (url.includes("acknowledgment")) return new Response(null, { status: 202 });
    if (url.includes("/verifyDeliveryCode"))
      return Response.json({ code: String(verifyStatus), message: verifyMensagem }, { status: verifyStatus });
    if (url.includes("/dispatch")) return new Response(null, { status: 202 });
    const m = url.match(/\/order\/v1\.0\/orders\/([^/]+)$/);
    if (m) return Response.json(detalhes(decodeURIComponent(m[1])));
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
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  return { status: r.status, dados: await r.json().catch(() => ({})) };
}

const sincronizador = criarSincronizadorIfood(pool, { log: () => {} });
let loja: { lojaId: string; token: string };
let pedidoId = "";
let tokenMoto = "";

test("setup: pedido despachado preso (detalhes sem status)", async () => {
  const cadastro = await chamar("/api/lojas/cadastro", "POST", undefined, {
    nomeLoja: "Loja Preso", nomeAdmin: "Admin", emailAdmin: "admin@preso.example",
    senhaAdmin: "senha-forte-123", lat: -15.82, lng: -48.11,
    aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
    ifoodMerchantId: "merchant-preso",
  });
  assert.equal(cadastro.status, 201, JSON.stringify(cadastro.dados));
  loja = { lojaId: cadastro.dados.lojaId, token: cadastro.dados.token };
  await db.comLoja(pool, loja.lojaId, (b) => {
    b.usuarios.push({
      id: "usr-moto-preso", lojaId: loja.lojaId, nome: "Motoboy Teste",
      login: "61999990001", senhaHash: hashSenha("senha-moto-123"),
      perfil: "motoboy", motoboyId: "moto-preso", ativo: true,
    });
    b.motoboys.push({
      id: "moto-preso", nome: "Motoboy Teste", telefone: "61999990001",
      placa: "ABC1D23", cpf: "", ativoHoje: true, status: "na_loja",
      ordemFila: 1, diaria: 80,
    });
  });
  { const conta = await pool.query(
      "SELECT conta_id FROM motoboys WHERE id = $1", ["moto-preso"]);
    await db.registrarAceiteDocumentos(pool, {
      perfil: "motoboy", contaMotoboyId: conta.rows[0].conta_id,
      versao: DOCUMENTOS_VERSAO, hashDocumentos: hashDocumentos(),
    }); }
  filaEventos = [{
    id: "ev-p1", code: "CFM", fullCode: "CONFIRMED", orderId: "order-preso-1",
    merchantId: "merchant-preso", createdAt: new Date().toISOString(),
  }];
  await sincronizador.executarCiclo(Date.now(), { forcar: true });
  const estado = await chamar("/api/estado", "GET", loja.token);
  pedidoId = estado.dados.pedidos[0].id;
  const desp = await chamar("/api/despachar", "POST", loja.token, {
    pedidoIds: [pedidoId], motoboyId: "moto-preso",
  });
  assert.equal(desp.status, 200, JSON.stringify(desp.dados));
  const login = await chamar("/api/login", "POST", undefined, {
    login: "61999990001", senha: "senha-moto-123",
  });
  tokenMoto = login.dados.token;
  const meu = await chamar("/api/meu", "GET", tokenMoto);
  assert.equal(meu.dados.pedidos.length, 1, "preso na tela do motoboy");
});

test("reconciliação sem status nos detalhes registra diagnóstico sanitizado", async () => {
  filaEventos = [];
  await sincronizador.executarCiclo(Date.now() + 300_000, { forcar: true });
  const { rows } = await pool.query(
    "SELECT detalhe FROM auditoria WHERE acao = 'ifood.reconciliacao_sem_remocao'",
  );
  assert.ok(rows.length >= 1, "diagnóstico gravado");
  const d = typeof rows[0].detalhe === "string" ? JSON.parse(rows[0].detalhe) : rows[0].detalhe;
  assert.equal(d.statusDetalhes, null);
  assert.ok(Array.isArray(d.camposDetalhes) && d.camposDetalhes.includes("displayId"));
});

test("código em pedido já concluído (412): reconcilia, remove, sem contar erro", async () => {
  verifyStatus = 412;
  const r = await chamar(`/api/pedidos/${pedidoId}/confirmar-entrega`, "POST", tokenMoto, {
    codigoCliente: "9999",
  });
  assert.equal(r.status, 200, JSON.stringify(r.dados));
  assert.equal(r.dados.jaConcluidoNoIfood, true);
  assert.equal(r.dados.removerDaTela, true);
  const meu = await chamar("/api/meu", "GET", tokenMoto);
  assert.equal(meu.dados.pedidos.length, 0, "saiu da tela do motoboy");
  const estado = await chamar("/api/estado", "GET", loja.token);
  const taxas = (estado.dados.lancamentos ?? []).filter(
    (l: any) => l.tipo === "taxa_entrega" && l.pedidoCodigo === "8001",
  );
  assert.equal(taxas.length, 1, "taxa uma vez");
});

test("saída manual de emergência: loja encerra preso, motoboy não pode", async () => {
  // Novo pedido preso despachado.
  filaEventos = [{
    id: "ev-p2", code: "CFM", fullCode: "CONFIRMED", orderId: "order-preso-2",
    merchantId: "merchant-preso", createdAt: new Date().toISOString(),
  }];
  await sincronizador.executarCiclo(Date.now() + 600_000, { forcar: true });
  let estado = await chamar("/api/estado", "GET", loja.token);
  const novo = estado.dados.pedidos.find((p: any) => p.status === "confirmado");
  assert.ok(novo);
  await chamar("/api/despachar", "POST", loja.token, {
    pedidoIds: [novo.id], motoboyId: "moto-preso",
  });
  // Motoboy não pode.
  const proibido = await chamar(`/api/pedidos/${novo.id}/encerrar-preso`, "POST", tokenMoto, {
    confirmar: true,
  });
  assert.equal(proibido.status, 403);
  // Sem confirmação explícita, não encerra.
  const semConfirmar = await chamar(`/api/pedidos/${novo.id}/encerrar-preso`, "POST", loja.token, {});
  assert.equal(semConfirmar.status, 400);
  // Loja encerra: some das telas, taxa uma vez, idempotente.
  const r = await chamar(`/api/pedidos/${novo.id}/encerrar-preso`, "POST", loja.token, {
    confirmar: true,
  });
  assert.equal(r.status, 200, JSON.stringify(r.dados));
  assert.equal(r.dados.removerDaTela, true);
  const deNovo = await chamar(`/api/pedidos/${novo.id}/encerrar-preso`, "POST", loja.token, {
    confirmar: true,
  });
  assert.equal(deNovo.status, 200);
  const meu = await chamar("/api/meu", "GET", tokenMoto);
  assert.equal(meu.dados.pedidos.length, 0);
  estado = await chamar("/api/estado", "GET", loja.token);
  const taxas = (estado.dados.lancamentos ?? []).filter(
    (l: any) => l.tipo === "taxa_entrega" && l.pedidoCodigo === "8001",
  );
  assert.equal(taxas.length, 2, "uma taxa por pedido, sem duplicar no repetido");
  const { rows } = await pool.query(
    "SELECT id FROM auditoria WHERE acao = 'pedido.encerramento_manual'",
  );
  assert.ok(rows.length >= 1, "encerramento auditado");
});

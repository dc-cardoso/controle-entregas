// Confirmação de entrega: quem valida o código é o iFood, com
// EXATAMENTE o código digitado pelo motoboy (nunca o localizador).
// Código certo entrega e lança a taxa uma vez; código errado não
// entrega, conta tentativa persistida e bloqueia após o limite.
// Pedido manual com código cadastrado confere localmente, igual.
// API 100% mockada, sem credenciais reais.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import * as dom from "../src/dominio.js";
import { criarServidor } from "../src/server.js";
import { hashSenha } from "../src/seguranca.js";
import { novoId } from "../src/util.js";

process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
process.env.IFOOD_CLIENT_ID = "client-id-entrega";
process.env.IFOOD_CLIENT_SECRET = "secret-entrega-teste";
delete process.env.PERMITIR_SIMULADOR;

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";
let lojaId = "";
let tokenMoto = "";
let motoboyId = "";

const fetchOriginal = globalThis.fetch;
const chamadasVerify: { orderId: string; corpo: string }[] = [];
// Código que o "iFood" aceita por pedido (como o 9999 do sandbox).
const codigoAceito: Record<string, string> = {};
const statusDetalhes: Record<string, string> = {};
let falharVerifyCom500 = false;
const statusVerifyForcado: Record<string, number> = {};

function mockIfood() {
  globalThis.fetch = (async (input: unknown, init?: any) => {
    const url = String(input);
    if (!url.startsWith("https://merchant-api.ifood.com.br/")) {
      return (fetchOriginal as Function)(input, init);
    }
    const corpo = init?.body ? String(init.body) : "";
    if (url.includes("/authentication/v1.0/oauth/token")) {
      return Response.json({ accessToken: "access-entrega", expiresIn: 21600 });
    }
    const mVerify = url.match(/\/order\/v1\.0\/orders\/([^/]+)\/verifyDeliveryCode$/);
    if (mVerify) {
      const orderId = decodeURIComponent(mVerify[1]);
      chamadasVerify.push({ orderId, corpo });
      if (falharVerifyCom500) return new Response("erro interno", { status: 500 });
      if (statusVerifyForcado[orderId])
        return Response.json({ code: String(statusVerifyForcado[orderId]), message: "Order already concluded" }, { status: statusVerifyForcado[orderId] });
      const { code } = JSON.parse(corpo || "{}");
      if (code === codigoAceito[orderId]) return Response.json({ valid: true });
      // Como no teste real do Daniel: código errado = erro do iFood.
      return Response.json(
        { code: "400", message: "Confirmation code is invalid" },
        { status: 400 },
      );
    }
    const mDetalhes = url.match(/\/order\/v1\.0\/orders\/([^/]+)$/);
    if (mDetalhes) {
      const orderId = decodeURIComponent(mDetalhes[1]);
      return Response.json({ id: orderId, status: statusDetalhes[orderId] ?? "DISPATCHED" });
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

const confirmar = (pedidoId: string, codigoCliente: string) =>
  chamar(`/api/pedidos/${pedidoId}/confirmar-entrega`, {
    metodo: "POST", token: tokenMoto, corpo: { codigoCliente },
  });

async function pedidoDespachado(dados: Partial<dom.NovoPedido> & { codigo: string }) {
  return db.comLoja(pool, lojaId, (b) => {
    const p = dom.criarPedido(b, {
      cliente: "Cliente Teste", itensResumo: "1x Combo", endereco: "Rua A, 1",
      bairro: "Centro", lat: -15.83, lng: -48.12, pagamento: "online",
      valorPedido: 50, status: "pronto", ...dados,
    });
    dom.despachar(b, [p.id], motoboyId);
    return p;
  });
}
const estadoPedido = (id: string) =>
  db.comLoja(pool, lojaId, (b) => b.pedidos.find((p) => p.id === id)!, { gravar: false });
const taxasDoPedido = (codigo: string) =>
  db.comLoja(
    pool, lojaId,
    (b) => b.lancamentos.filter((l) => l.tipo === "taxa_entrega" && l.pedidoCodigo === codigo),
    { gravar: false },
  );

before(async () => {
  await db.migrar(pool);
  await new Promise<void>((r) => servidor.listen(0, r));
  base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
  mockIfood();
  const cadastro = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
      nomeLoja: "Loja Entrega", nomeAdmin: "Admin Entrega",
      emailAdmin: "admin@entrega.example", senhaAdmin: "senha-forte-123",
      lat: -15.82, lng: -48.11, ifoodMerchantId: "merchant-entrega",
    },
  });
  assert.equal(cadastro.status, 201, JSON.stringify(cadastro.dados));
  lojaId = cadastro.dados.lojaId;
  motoboyId = novoId();
  await db.comLoja(pool, lojaId, (b) => {
    b.motoboys.push({
      id: motoboyId, nome: "Motoboy Entrega", telefone: "61988880001",
      placa: "ABC1D23", cpf: "", ativoHoje: true, status: "na_loja",
      ordemFila: 1, diaria: 80,
    });
    b.usuarios.push({
      id: novoId(), lojaId, nome: "Motoboy Entrega", login: "61988880001",
      senhaHash: hashSenha("senha-motoboy-123"), perfil: "motoboy",
      motoboyId, ativo: true,
    });
  });
  const login = await chamar("/api/login", {
    metodo: "POST", corpo: { login: "61988880001", senha: "senha-motoboy-123" },
  });
  assert.equal(login.status, 200, JSON.stringify(login.dados));
  tokenMoto = login.dados.token;
});
after(async () => {
  globalThis.fetch = fetchOriginal;
  servidor.close();
  await pool.end?.();
});

test("iFood: código digitado vai ao verifyDeliveryCode (nunca o localizador); certo entrega e lança taxa uma vez", async () => {
  codigoAceito["order-entrega-1"] = "9999";
  const p = await pedidoDespachado({
    codigo: "9201", localizador: "87654321", ifoodOrderId: "order-entrega-1",
  });

  const curto = await confirmar(p.id, "99");
  assert.equal(curto.status, 400);
  assert.match(curto.dados.erro, /código completo/);
  assert.equal(chamadasVerify.length, 0, "código curto nem chega ao iFood");

  const errado = await confirmar(p.id, "1234");
  assert.equal(errado.status, 422, JSON.stringify(errado.dados));
  assert.match(errado.dados.erro, /recusado pelo iFood/);
  assert.equal(errado.dados.tentativasCodigo, 1);
  assert.equal((await estadoPedido(p.id)).status, "despachado", "continua em rota");
  assert.equal((await estadoPedido(p.id)).tentativasCodigo, 1, "tentativa persistida");
  assert.equal((await taxasDoPedido("9201")).length, 0, "sem taxa no código errado");
  // O que foi enviado é o código digitado — jamais o localizador.
  assert.deepEqual(JSON.parse(chamadasVerify.at(-1)!.corpo), { code: "1234" });
  assert.ok(!chamadasVerify.some((c) => c.corpo.includes("87654321")));

  const certo = await confirmar(p.id, "9999");
  assert.equal(certo.status, 200, JSON.stringify(certo.dados));
  assert.equal(certo.dados.pedido.status, "entregue");
  assert.deepEqual(JSON.parse(chamadasVerify.at(-1)!.corpo), { code: "9999" });
  assert.equal((await taxasDoPedido("9201")).length, 1, "taxa lançada uma vez");
  assert.equal((await estadoPedido(p.id)).tentativasCodigo, 0);

  // Diagnóstico da recusa existe e não guarda o código digitado.
  const { rows } = await pool.query(
    "SELECT mensagem_ifood, mensagem_simples, contexto FROM ifood_erros_integracao WHERE operacao = 'verify_delivery_code'",
  );
  assert.ok(rows.length >= 1);
  assert.ok(!JSON.stringify(rows).includes("1234"), "código digitado fora do diagnóstico");
  assert.ok(!JSON.stringify(rows).includes("87654321"), "localizador fora do diagnóstico");
});

test("iFood: limite de tentativas bloqueia temporariamente e persiste", async () => {
  codigoAceito["order-entrega-2"] = "9999";
  const p = await pedidoDespachado({
    codigo: "9202", localizador: "87654321", ifoodOrderId: "order-entrega-2",
  });
  let ultima: any;
  for (let i = 0; i < 5; i++) ultima = await confirmar(p.id, "0000");
  assert.equal(ultima.status, 422);
  assert.equal(ultima.dados.tentativasCodigo, 5);
  assert.ok(ultima.dados.bloqueadoAte, "bloqueio temporário informado");
  assert.match(ultima.dados.erro, /fale com a loja/);

  const chamadasAntes = chamadasVerify.length;
  const bloqueado = await confirmar(p.id, "9999");
  assert.equal(bloqueado.status, 400);
  assert.match(bloqueado.dados.erro, /Muitas tentativas/);
  assert.equal(chamadasVerify.length, chamadasAntes, "bloqueado nem consulta o iFood");
  const salvo = await estadoPedido(p.id);
  assert.equal(salvo.status, "despachado");
  assert.equal(salvo.tentativasCodigo, 5);
  assert.ok(salvo.codigoBloqueadoAte);
});

test("iFood fora do ar: não entrega, não conta tentativa, mensagem específica", async () => {
  codigoAceito["order-entrega-3"] = "9999";
  const p = await pedidoDespachado({
    codigo: "9203", localizador: "87654321", ifoodOrderId: "order-entrega-3",
  });
  falharVerifyCom500 = true;
  const r = await confirmar(p.id, "9999");
  falharVerifyCom500 = false;
  assert.equal(r.status, 502, JSON.stringify(r.dados));
  assert.match(r.dados.erro, /continua em rota/);
  const salvo = await estadoPedido(p.id);
  assert.equal(salvo.status, "despachado");
  assert.equal(salvo.tentativasCodigo, 0, "erro de API não é código errado");

  const certo = await confirmar(p.id, "9999");
  assert.equal(certo.status, 200);
  assert.equal((await taxasDoPedido("9203")).length, 1);
});

test("iFood já concluiu por outro caminho: reconcilia sem duplicar taxa", async () => {
  codigoAceito["order-entrega-4"] = "9999";
  statusDetalhes["order-entrega-4"] = "CONCLUDED";
  statusVerifyForcado["order-entrega-4"] = 409;
  const p = await pedidoDespachado({
    codigo: "9204", localizador: "87654321", ifoodOrderId: "order-entrega-4",
  });
  const r = await confirmar(p.id, "9999");
  assert.equal(r.status, 200, JSON.stringify(r.dados));
  assert.equal(r.dados.jaConcluidoNoIfood, true);
  assert.equal(r.dados.pedido.status, "entregue");
  assert.equal((await taxasDoPedido("9204")).length, 1, "taxa uma vez na reconciliação");
  // Repetir não lança de novo.
  const deNovo = await confirmar(p.id, "9999");
  assert.equal(deNovo.status, 400);
  assert.equal((await taxasDoPedido("9204")).length, 1);
});

test("manual com código cadastrado: confere localmente, mesmo erro/limite; sem código segue como antes", async () => {
  const p = await pedidoDespachado({ codigo: "9205", codigoClienteEsperado: "4321" });
  const errado = await confirmar(p.id, "1111");
  assert.equal(errado.status, 422);
  assert.match(errado.dados.erro, /Código incorreto/);
  assert.equal((await estadoPedido(p.id)).tentativasCodigo, 1);
  assert.equal((await estadoPedido(p.id)).status, "despachado");

  const certo = await confirmar(p.id, "4321");
  assert.equal(certo.status, 200, JSON.stringify(certo.dados));
  assert.equal(certo.dados.pedido.status, "entregue");
  assert.ok(!JSON.stringify(certo.dados).includes("codigoClienteEsperado"));

  const semCodigo = await pedidoDespachado({ codigo: "9206" });
  const livre = await confirmar(semCodigo.id, "7777");
  assert.equal(livre.status, 200, "manual sem código cadastrado continua confirmando");
});

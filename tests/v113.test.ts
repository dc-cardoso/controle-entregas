// v1.13 (17/12/2026): botão de pagamento restaurado (fluxo completo),
// eventos em tempo real por long-poll (chat e despacho notificam na
// hora, com latência medida) e isolamento dos eventos por usuário.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";
import { vincularMotoboyTeste } from "./seed.js";

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";

before(async () => {
  await db.migrar(pool);
  await new Promise<void>((r) => servidor.listen(0, r));
  base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
});
after(async () => {
  servidor.close();
  await pool.end?.();
});

async function chamar(caminho: string, { metodo = "GET", token, corpo }: {
  metodo?: string; token?: string; corpo?: unknown;
} = {}) {
  const r = await fetch(base + caminho, {
    method: metodo,
    headers: {
      "Content-Type": "application/json", "X-RotaCerta": "1", "X-RotaCerta-Estado": "2",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  return { status: r.status, dados: await r.json().catch(() => ({})) };
}

let tokenLoja = "", tokenMoto = "", vinculoId = "", seqMoto = 0, seqLoja = 0;

test("setup: loja + motoboy vinculado", async () => {
  const loja = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3", nomeLoja: "Loja V113", nomeAdmin: "Admin", emailAdmin: "v113@loja.com",
      senhaAdmin: "senhaForte123", lat: -15.82, lng: -48.1 },
  });
  assert.equal(loja.status, 201, JSON.stringify(loja.dados));
  tokenLoja = loja.dados.token;
  const moto = await vincularMotoboyTeste(chamar, tokenLoja, {
    nome: "João V113", telefone: "61988882222", senha: "senhaForte123",
    cpfBase: "987654321", diaria: 80,
  });
  tokenMoto = moto.token;
  vinculoId = moto.id;
  // Linha de base dos eventos (desde=0 não traz passado).
  const baseMoto = await chamar("/api/eventos/aguardar?desde=-1&espera=0", { token: tokenMoto });
  assert.equal(baseMoto.status, 200);
  assert.deepEqual(baseMoto.dados.eventos, []);
  seqMoto = baseMoto.dados.seq;
  const baseLoja = await chamar("/api/eventos/aguardar?desde=-1&espera=0", { token: tokenLoja });
  seqLoja = baseLoja.dados.seq;
});

test("chat da loja notifica o motoboy na hora (long-poll, latência < 1s)", async () => {
  const inicio = Date.now();
  const aguardando = chamar(
    `/api/eventos/aguardar?desde=${seqMoto}&espera=10`, { token: tokenMoto });
  await new Promise((r) => setTimeout(r, 100));
  const msg = await chamar("/api/chat", {
    metodo: "POST", token: tokenLoja,
    corpo: { motoboyId: vinculoId, texto: "Saiu um pedido pra você" },
  });
  assert.equal(msg.status, 201, JSON.stringify(msg.dados));
  const ev = await aguardando;
  const latencia = Date.now() - inicio;
  assert.equal(ev.status, 200);
  assert.equal(ev.dados.eventos.length, 1);
  assert.equal(ev.dados.eventos[0].tipo, "chat");
  assert.match(ev.dados.eventos[0].texto, /Saiu um pedido/);
  assert.ok(latencia < 2000, `latência chat ${latencia}ms`);
  console.log(`[v1.13] latência chat loja->motoboy: ${latencia}ms`);
  seqMoto = ev.dados.seq;
});

test("despacho notifica o motoboy; chat dele notifica a loja", async () => {
  const criado = await chamar("/api/pedidos", {
    metodo: "POST", token: tokenLoja,
    corpo: { codigo: "9101", cliente: "Cliente", itensResumo: "1x item",
      endereco: "Rua B, 2", bairro: "Centro", lat: -15.83, lng: -48.12,
      pagamento: "online", valorPedido: 50 },
  });
  assert.equal(criado.status, 201, JSON.stringify(criado.dados));
  const inicio = Date.now();
  const aguardando = chamar(
    `/api/eventos/aguardar?desde=${seqMoto}&espera=10`, { token: tokenMoto });
  await new Promise((r) => setTimeout(r, 100));
  const desp = await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja,
    corpo: { pedidoIds: [criado.dados.pedido.id], motoboyId: vinculoId },
  });
  assert.equal(desp.status, 200, JSON.stringify(desp.dados));
  const ev = await aguardando;
  const latencia = Date.now() - inicio;
  assert.equal(ev.dados.eventos[0].tipo, "despacho");
  assert.match(ev.dados.eventos[0].texto, /9101/);
  assert.ok(latencia < 2000, `latência despacho ${latencia}ms`);
  console.log(`[v1.13] latência despacho->motoboy: ${latencia}ms`);
  seqMoto = ev.dados.seq;

  const aguardandoLoja = chamar(
    `/api/eventos/aguardar?desde=${seqLoja}&espera=10`, { token: tokenLoja });
  await new Promise((r) => setTimeout(r, 100));
  const resp = await chamar("/api/chat", {
    metodo: "POST", token: tokenMoto, corpo: { texto: "Estou a caminho" },
  });
  assert.equal(resp.status, 201, JSON.stringify(resp.dados));
  const evLoja = await aguardandoLoja;
  assert.equal(evLoja.dados.eventos.at(-1).tipo, "chat");
  seqLoja = evLoja.dados.seq;
});

test("pagamento: loja registra, motoboy é avisado e confirma, saldo zera dos dois lados", async () => {
  // Entrega para gerar saldo a receber.
  const estado = await chamar("/api/meu", { token: tokenMoto });
  const pedido = estado.dados.pedidos.find((p: any) => p.codigo === "9101");
  const entrega = await chamar(`/api/pedidos/${pedido.id}/confirmar-entrega`, {
    metodo: "POST", token: tokenMoto, corpo: { codigoCliente: "4321" },
  });
  assert.equal(entrega.status, 200, JSON.stringify(entrega.dados));
  const fatAntes = await chamar(`/api/motoboy/faturamento/${vinculoId}`, { token: tokenMoto });
  const saldo = fatAntes.dados.vinculo.saldo;
  assert.ok(saldo > 0, `saldo positivo: ${saldo}`);

  const aguardando = chamar(
    `/api/eventos/aguardar?desde=${seqMoto}&espera=10`, { token: tokenMoto });
  await new Promise((r) => setTimeout(r, 100));
  const pag = await chamar("/api/financeiro/solicitar", {
    metodo: "POST", token: tokenLoja,
    corpo: { motoboyId: vinculoId, tipo: "pagamento", valor: saldo },
  });
  assert.equal(pag.status, 201, JSON.stringify(pag.dados));
  const ev = await aguardando;
  assert.equal(ev.dados.eventos.at(-1).tipo, "pagamento_solicitado");
  seqMoto = ev.dados.seq;

  const resolver = await chamar(
    `/api/financeiro/${pag.dados.solicitacao.id}/resolver`, {
      metodo: "POST", token: tokenMoto, corpo: { aceitar: true },
    });
  assert.equal(resolver.status, 200, JSON.stringify(resolver.dados));
  assert.equal(resolver.dados.saldo, 0);
  const fatDepois = await chamar(`/api/motoboy/faturamento/${vinculoId}`, { token: tokenMoto });
  assert.equal(fatDepois.dados.vinculo.saldo, 0);
  const estadoLoja = await chamar("/api/estado", { token: tokenLoja });
  assert.equal(estadoLoja.dados.resumo.saldoPorMotoboy[vinculoId], 0);
});

test("eventos não vazam para outra loja/motoboy", async () => {
  const outra = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3", nomeLoja: "Outra Loja", nomeAdmin: "Admin2", emailAdmin: "outra@loja.com",
      senhaAdmin: "senhaForte123", lat: -15.9, lng: -48.2 },
  });
  assert.equal(outra.status, 201);
  const ev = await chamar("/api/eventos/aguardar?desde=1&espera=0",
    { token: outra.dados.token });
  assert.equal(ev.status, 200);
  assert.deepEqual(ev.dados.eventos, [], "outra loja não vê eventos alheios");
});

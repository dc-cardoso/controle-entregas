// v1.21 — pacote anti-burla SÓ SINAL (nunca bloqueia): plausibilidade
// de GPS, distância no CHEGUEI/confirmação e conta em dois aparelhos.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import * as dom from "../src/dominio.js";
import { criarServidor } from "../src/server.js";

delete process.env.CADASTRO_PUBLICO_LOJAS;
const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "", tokenLoja = "", tokenMoto = "", vinculoId = "", pedidoId = "";
const TELEFONE = "61977776666";

before(async () => {
  await db.migrar(pool);
  await new Promise<void>((r) => servidor.listen(0, r));
  base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
});
after(async () => { servidor.close(); await pool.end?.(); });

async function chamar(caminho: string, { metodo = "GET", token, corpo }: {
  metodo?: string; token?: string; corpo?: unknown;
} = {}) {
  const r = await fetch(base + caminho, {
    method: metodo,
    headers: { "Content-Type": "application/json", "X-RotaCerta": "1",
      ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  return { status: r.status, dados: await r.json().catch(() => ({})) };
}
async function auditoria(acao: string) {
  const { rows } = await pool.query(
    "SELECT detalhe FROM auditoria WHERE acao = $1 ORDER BY criado_em", [acao]);
  return rows.map((r: { detalhe: string }) =>
    typeof r.detalhe === "string" ? JSON.parse(r.detalhe) : r.detalhe);
}

test("setup: loja, motoboy ativo, rota despachada", async () => {
  const loja = await chamar("/api/lojas/cadastro", { metodo: "POST", corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
    nomeLoja: "Loja AntiBurla", nomeAdmin: "Ana", emailAdmin: "ana@antiburla.com",
    senhaAdmin: "senhaForte123", lat: -15.82, lng: -48.1 } });
  assert.equal(loja.status, 201, JSON.stringify(loja.dados));
  tokenLoja = loja.dados.token;
  const moto = await chamar("/api/motoboy/cadastro", { metodo: "POST", corpo: {
    nome: "Carlos Eduardo Silva", telefone: TELEFONE,
    cpf: "529.982.247-25", dataNascimento: "1995-04-12",
    endereco: { logradouro: "QNM 05", numero: "12", bairro: "Ceilândia",
      cidade: "Brasília", uf: "DF", cep: "72215-000" },
    placa: "ABC1D23", senha: "senhaForte123", aceiteTermos: true, versaoDocumentos: "2026-12-24-v3",
    aparelhoId: "aparelho-1" } });
  assert.equal(moto.status, 201, JSON.stringify(moto.dados));
  tokenMoto = moto.dados.token;
  await chamar("/api/loja/motoboys/convidar", { metodo: "POST", token: tokenLoja,
    corpo: { codigo: moto.dados.codigoIdentificador, diaria: 80 } });
  const meu = await chamar("/api/meu", { token: tokenMoto });
  vinculoId = meu.dados.convites[0].vinculoId;
  await chamar(`/api/motoboy/convites/${vinculoId}/responder`,
    { metodo: "POST", token: tokenMoto, corpo: { resposta: "aceitar" } });
  await chamar("/api/motoboy/loja-ativa", { metodo: "POST", token: tokenMoto,
    corpo: { vinculoId } });
  const p = await chamar("/api/loja/pedidos", { metodo: "POST", token: tokenLoja,
    corpo: { codigo: "8001", cliente: "Cliente", itensResumo: "1x item",
      endereco: "Rua A, 1", bairro: "Centro", lat: -15.82, lng: -48.1,
      pagamento: "online", valorPedido: 50 } });
  pedidoId = p.dados.pedido.id;
  const desp = await chamar("/api/loja/despachar", { metodo: "POST", token: tokenLoja,
    corpo: { pedidoIds: [pedidoId], motoboyId: vinculoId } });
  assert.equal(desp.status, 200, JSON.stringify(desp.dados));
});

test("plausibilidade: salto impossível é suspeito; tremida parado não", () => {
  const t0 = Date.parse("2026-12-20T12:00:00Z");
  const salto = dom.avaliarPlausibilidadeLocalizacao(
    { lat: -15.82, lng: -48.1, em: new Date(t0).toISOString() },
    { lat: -15.72, lng: -48.1 }, t0 + 30_000);
  assert.equal(salto.suspeito, true);
  assert.ok((salto.velocidadeKmh ?? 0) > 120);
  const tremida = dom.avaliarPlausibilidadeLocalizacao(
    { lat: -15.82, lng: -48.1, em: new Date(t0).toISOString() },
    { lat: -15.8205, lng: -48.1 }, t0 + 5_000);
  assert.equal(tremida.suspeito, false);
  assert.equal(dom.avaliarPlausibilidadeLocalizacao(undefined,
    { lat: 0, lng: 0 }).suspeito, false);
});

test("localização: salto marca suspeito e audita, sem bloquear", async () => {
  const ok1 = await chamar("/api/meu/localizacao", { metodo: "POST",
    token: tokenMoto, corpo: { lat: -15.82, lng: -48.1 } });
  assert.equal(ok1.status, 200);
  assert.equal(ok1.dados.suspeito, false);
  // Envelhece o ponto anterior p/ passar da frequência mínima.
  await pool.query("UPDATE motoboys SET localizacao = $1 WHERE id = $2",
    [JSON.stringify({ lat: -15.82, lng: -48.1,
      em: new Date(Date.now() - 30_000).toISOString() }), vinculoId]);
  const salto = await chamar("/api/meu/localizacao", { metodo: "POST",
    token: tokenMoto, corpo: { lat: -15.72, lng: -48.1 } });
  assert.equal(salto.status, 200, "suspeito não bloqueia a operação");
  assert.equal(salto.dados.suspeito, true);
  const sinais = await auditoria("antiburla.localizacao_suspeita");
  assert.equal(sinais.length, 1);
  assert.equal(sinais[0].sinal, true);
  const estado = await chamar("/api/estado", { token: tokenLoja });
  const m = estado.dados.motoboys.find((x: { id: string }) => x.id === vinculoId);
  assert.equal(m.localizacao.suspeito, true, "loja vê o sinal no mapa");
});

test("CHEGUEI longe: distância gravada, sinal na auditoria, código libera", async () => {
  const r = await chamar(`/api/pedidos/${pedidoId}/cheguei`, { metodo: "POST",
    token: tokenMoto, corpo: { gps: { lat: -15.81, lng: -48.1 } } });
  assert.equal(r.status, 200, JSON.stringify(r.dados));
  assert.ok(r.dados.pedido.distanciaChegadaM > 300,
    `distância gravada: ${r.dados.pedido.distanciaChegadaM}`);
  const sinais = await auditoria("pedido.chegou_ao_cliente");
  assert.equal(sinais.at(-1).sinalDistancia, true);
  // Idempotente: segundo CHEGUEI não regrava distância nem horário.
  const r2 = await chamar(`/api/pedidos/${pedidoId}/cheguei`, { metodo: "POST",
    token: tokenMoto, corpo: { gps: { lat: -15.82, lng: -48.1 } } });
  assert.equal(r2.dados.pedido.distanciaChegadaM, r.dados.pedido.distanciaChegadaM);
});

test("conta em dois aparelhos: sinal em auditoria, login não bloqueia", async () => {
  const login2 = await chamar("/api/login", { metodo: "POST", corpo: {
    login: TELEFONE, senha: "senhaForte123", aparelhoId: "aparelho-2" } });
  assert.equal(login2.status, 200, "segundo aparelho não é bloqueado");
  const sinais = await auditoria("antiburla.conta_dois_aparelhos");
  assert.ok(sinais.length >= 1, "sinal registrado");
  assert.ok(sinais.at(-1).aparelhos >= 2);
});

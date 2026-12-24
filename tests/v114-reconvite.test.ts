// Bug 17/12/2026 (v1.13): motoboy desligado e reconvidado pela mesma loja
// via saldo e histórico sumirem durante o convite pendente; aceitar
// retornava "convite recusado" (app envia {resposta}, servidor só lia
// {aceitar}); reconvidar era bloqueado por quarentena de 30 dias.
// Correção: saldo/histórico visíveis em qualquer status, aceite funciona
// reaproveitando o vínculo, sem quarentena, duplicadas consolidadas.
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
      "Content-Type": "application/json", "X-RotaCerta": "1",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  return { status: r.status, dados: await r.json().catch(() => ({})) };
}

let tokenLoja = "", tokenMoto = "", vinculoId = "", codigo = "";
let saldoAntes = 0, lancamentosAntes = 0;

test("preparação: entrega em dinheiro, saldo a devolver e desligamento", async () => {
  const loja = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3", nomeLoja: "Loja Reconvite", nomeAdmin: "Admin",
      emailAdmin: "reconvite@loja.com", senhaAdmin: "senhaForte123",
      lat: -15.82, lng: -48.1 },
  });
  assert.equal(loja.status, 201, JSON.stringify(loja.dados));
  tokenLoja = loja.dados.token;
  const moto = await vincularMotoboyTeste(chamar, tokenLoja, {
    nome: "João Reconvite", telefone: "61988882222", senha: "senhaForte123",
    cpfBase: "987654321", diaria: 80,
  });
  tokenMoto = moto.token; vinculoId = moto.id; codigo = moto.codigo;

  const criado = await chamar("/api/pedidos", {
    metodo: "POST", token: tokenLoja,
    corpo: { codigo: "9101", cliente: "Cliente", itensResumo: "1x item",
      endereco: "Rua A, 1", bairro: "Centro", lat: -15.83, lng: -48.12,
      pagamento: "dinheiro", valorPedido: 60 },
  });
  assert.equal(criado.status, 201, JSON.stringify(criado.dados));
  const desp = await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja,
    corpo: { pedidoIds: [criado.dados.pedido.id], motoboyId: vinculoId },
  });
  assert.equal(desp.status, 200, JSON.stringify(desp.dados));
  const entrega = await chamar(
    `/api/pedidos/${criado.dados.pedido.id}/confirmar-entrega`,
    { metodo: "POST", token: tokenMoto,
      corpo: { codigoCliente: "4321", valorRecebido: 60 } });
  assert.equal(entrega.status, 200, JSON.stringify(entrega.dados));

  const extrato = await chamar(`/api/motoboy/faturamento/${vinculoId}`,
    { token: tokenMoto });
  saldoAntes = extrato.dados.vinculo.saldo;
  lancamentosAntes = extrato.dados.lancamentos.length;
  assert.ok(lancamentosAntes >= 1);
  assert.equal(extrato.dados.saldosADevolver[0].valor, 60);

  const desligar = await chamar(`/api/loja/motoboys/${vinculoId}/desligar`, {
    metodo: "POST", token: tokenLoja, corpo: { senhaConfirmacao: "senhaForte123" },
  });
  assert.equal(desligar.status, 200, JSON.stringify(desligar.dados));
});

test("reconvidar: saldo e histórico continuam visíveis com convite pendente", async () => {
  const convite = await chamar("/api/loja/motoboys/convidar", {
    metodo: "POST", token: tokenLoja, corpo: { codigo, diaria: 80 },
  });
  assert.equal(convite.status, 201, JSON.stringify(convite.dados));
  assert.equal(convite.dados.vinculoId, vinculoId,
    "convite reaproveita o mesmo vínculo (histórico fica nele)");

  // Motoboy: convite aparece E a loja continua em trabalhadas/faturamento.
  const conta = await chamar("/api/motoboy/conta", { token: tokenMoto });
  assert.equal(conta.dados.convites.length, 1);
  const trabalhada = conta.dados.lojasTrabalhadas
    .find((l: any) => l.vinculoId === vinculoId);
  assert.ok(trabalhada, "loja com histórico não some durante o convite");
  assert.equal(trabalhada.saldo, saldoAntes);

  const fat = await chamar("/api/motoboy/faturamento", { token: tokenMoto });
  const lojaFat = fat.dados.lojas.find((l: any) => l.vinculoId === vinculoId);
  assert.ok(lojaFat, "faturamento mantém a loja durante o convite");
  assert.equal(lojaFat.saldo, saldoAntes);
  assert.equal(lojaFat.totalADevolver, 60);

  const extrato = await chamar(`/api/motoboy/faturamento/${vinculoId}`,
    { token: tokenMoto });
  assert.equal(extrato.dados.lancamentos.length, lancamentosAntes);
  assert.equal(extrato.dados.saldosADevolver[0].status, "pendente");

  const meu = await chamar("/api/meu", { token: tokenMoto });
  assert.equal(meu.dados.totalADevolver, 60, "valor a devolver não some");
  assert.equal(meu.dados.saldo, saldoAntes, "saldo total não some");

  // Loja: motoboy pendente continua no estado com saldo a receber.
  const estado = await chamar("/api/loja/estado", { token: tokenLoja });
  const m = estado.dados.motoboys.find((x: any) => x.id === vinculoId);
  assert.equal(m.statusVinculo, "pendente");
  assert.equal(
    estado.dados.saldosADevolver.filter((x: any) => x.status === "pendente").length, 1);
});

test("aceitar no formato do app {resposta:'aceitar'} funciona e preserva tudo", async () => {
  const aceite = await chamar(`/api/motoboy/convites/${vinculoId}/responder`, {
    metodo: "POST", token: tokenMoto, corpo: { resposta: "aceitar" },
  });
  assert.equal(aceite.status, 200, JSON.stringify(aceite.dados));
  assert.match(aceite.dados.aviso, /ativo/);
  const vinculo = aceite.dados.vinculos.find((v: any) => v.vinculoId === vinculoId);
  assert.ok(vinculo, "vínculo ativo após aceite");
  assert.equal(vinculo.saldo, saldoAntes);
  const extrato = await chamar(`/api/motoboy/faturamento/${vinculoId}`,
    { token: tokenMoto });
  assert.equal(extrato.dados.lancamentos.length, lancamentosAntes);
  assert.equal(extrato.dados.saldosADevolver[0].status, "pendente",
    "acerto aberto continua quitável após o aceite");
});

test("recusar e reconvidar imediatamente: sem quarentena de 30 dias", async () => {
  const desligar = await chamar(`/api/loja/motoboys/${vinculoId}/desligar`, {
    metodo: "POST", token: tokenLoja, corpo: { senhaConfirmacao: "senhaForte123" },
  });
  assert.equal(desligar.status, 200, JSON.stringify(desligar.dados));

  const convite = await chamar("/api/loja/motoboys/convidar", {
    metodo: "POST", token: tokenLoja, corpo: { codigo, diaria: 80 },
  });
  assert.equal(convite.status, 201, JSON.stringify(convite.dados));

  const recusa = await chamar(`/api/motoboy/convites/${vinculoId}/responder`, {
    metodo: "POST", token: tokenMoto, corpo: { resposta: "recusar" },
  });
  assert.equal(recusa.status, 200, JSON.stringify(recusa.dados));
  assert.equal(recusa.dados.aviso, "Convite recusado.");
  // Histórico/saldo seguem visíveis após a recusa.
  const fat = await chamar("/api/motoboy/faturamento", { token: tokenMoto });
  assert.ok(fat.dados.lojas.some((l: any) => l.vinculoId === vinculoId),
    "loja continua no faturamento após recusar");

  // Reconvidar na hora (antes: "aguarde 30 dias").
  const reconvite = await chamar("/api/loja/motoboys/convidar", {
    metodo: "POST", token: tokenLoja, corpo: { codigo, diaria: 85 },
  });
  assert.equal(reconvite.status, 201, JSON.stringify(reconvite.dados));
  assert.equal(reconvite.dados.vinculoId, vinculoId);

  // Formato antigo {aceitar:true} continua funcionando.
  const aceite = await chamar(`/api/motoboy/convites/${vinculoId}/responder`, {
    metodo: "POST", token: tokenMoto, corpo: { aceitar: true },
  });
  assert.equal(aceite.status, 200, JSON.stringify(aceite.dados));
  assert.match(aceite.dados.aviso, /ativo/);
});

test("linha duplicada antiga é consolidada na leitura, sem perder saldo", async () => {
  const { rows } = await pool.query(
    "SELECT loja_id, conta_id FROM motoboys WHERE id = $1", [vinculoId]);
  const duplicadoId = "vinculo-duplicado-teste";
  await pool.query(
    `INSERT INTO motoboys (id, loja_id, nome, telefone, placa, ativo_hoje,
       status, ordem_fila, diaria, conta_id, status_vinculo)
     VALUES ($1,$2,'João Reconvite','61988882222','ABC1D23',false,
       'offline',99,80,$3,'recusado')`,
    [duplicadoId, rows[0].loja_id, rows[0].conta_id]);
  await pool.query(
    `INSERT INTO lancamentos (id, loja_id, motoboy_id, tipo, valor,
       descricao, criado_em, autor)
     VALUES ('lanc-duplicado-teste',$1,$2,'ajuste',10,'Ajuste antigo',$3,'teste')`,
    [rows[0].loja_id, duplicadoId, new Date().toISOString()]);

  const fat = await chamar("/api/motoboy/faturamento", { token: tokenMoto });
  const daLoja = fat.dados.lojas.filter((l: any) => l.lojaNome === "Loja Reconvite");
  assert.equal(daLoja.length, 1, "uma loja só, mesmo com linha duplicada");
  assert.equal(daLoja[0].saldo, Math.round((saldoAntes + 10) * 100) / 100,
    "saldo consolidado soma as duas linhas");
  const extrato = await chamar(`/api/motoboy/faturamento/${vinculoId}`,
    { token: tokenMoto });
  assert.ok(extrato.dados.lancamentos.some(
    (l: any) => l.descricao === "Ajuste antigo"),
    "extrato inclui lançamento da linha duplicada");
});

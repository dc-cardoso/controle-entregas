// Testes automatizados do fluxo principal (regras de domínio, sem servidor).
// Rodar: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { bancoSeed } from "../src/banco.js";
import * as dom from "../src/dominio.js";

function cenario() {
  const b = bancoSeed();
  const carlos = b.motoboys[0];
  dom.definirAtivoHoje(b, carlos.id, true, "teste"); // lança a diária
  return { b, carlos };
}

test("despacho congela valor da rota e exige motoboy ativo", () => {
  const { b, carlos } = cenario();
  const [p] = dom.despachar(b, [b.pedidos[0].id], carlos.id);
  assert.equal(p.status, "despachado");
  assert.ok((p.valorRota ?? 0) > 0);
  assert.equal(p.tabelaVersao, 1);
  const inativo = b.motoboys[2];
  assert.throws(() => dom.despachar(b, [b.pedidos[1].id], inativo.id), /não está ativo/);
});

test("observação trava após o despacho", () => {
  const { b, carlos } = cenario();
  const p = b.pedidos[0];
  dom.editarAntesDoDespacho(b, p.id, { observacaoLoja: "levar troco" }, "loja");
  dom.despachar(b, [p.id], carlos.id);
  assert.throws(
    () => dom.editarAntesDoDespacho(b, p.id, { observacaoLoja: "mudar" }, "loja"),
    /já despachado/,
  );
});

test("confirmação de entrega lança taxa e soma diária + taxa no saldo", () => {
  const { b, carlos } = cenario();
  const [p] = dom.despachar(b, [b.pedidos[0].id], carlos.id);
  dom.confirmarEntrega(b, p.id, carlos.id, "4321", { lat: p.lat, lng: p.lng });
  assert.equal(p.status, "entregue");
  assert.equal(p.codigoClienteDigitado, "4321");
  assert.equal(p.distanciaConfirmacaoM, 0);
  assert.equal(dom.saldoMotoboy(b, carlos.id), carlos.diaria + (p.valorRota ?? 0));
});

test("cancelamento após despacho gera devolução, paga rota e não bloqueia", () => {
  const { b, carlos } = cenario();
  const [p1, p2] = dom.despachar(b, [b.pedidos[0].id, b.pedidos[2].id], carlos.id);
  dom.cancelarPedido(b, p1.id, "loja");
  assert.equal(p1.status, "devolucao_pendente");
  // outra entrega continua confirmável (devolução não bloqueia)
  dom.confirmarEntrega(b, p2.id, carlos.id, "1234");
  assert.equal(p2.status, "entregue");
  // código de devolução: errado recusa, certo baixa
  dom.gerarCodigoDevolucao(b, p1.id);
  assert.throws(() => dom.confirmarDevolucao(b, p1.id, carlos.id, "0000"), /incorreto/);
  dom.confirmarDevolucao(b, p1.id, carlos.id, p1.codigoDevolucao!);
  assert.equal(p1.status, "devolvido");
  // saldo = diária + taxa da entregue + taxa integral da cancelada
  const esperado = carlos.diaria + (p2.valorRota ?? 0) + (p1.valorRota ?? 0);
  assert.equal(dom.saldoMotoboy(b, carlos.id), esperado);
});

test("pagamento parcial, vale com saldo negativo e pagamento integral", () => {
  const { b, carlos } = cenario();
  const [p] = dom.despachar(b, [b.pedidos[0].id], carlos.id);
  dom.confirmarEntrega(b, p.id, carlos.id, "4321");
  const saldo1 = dom.saldoMotoboy(b, carlos.id);
  // pagamento parcial de R$ 50
  const s1 = dom.solicitarFinanceiro(b, carlos.id, "pagamento", 50);
  dom.resolverFinanceiro(b, s1.id, carlos.id, true, "motoboy");
  assert.equal(dom.saldoMotoboy(b, carlos.id), saldo1 - 50);
  // vale maior que o saldo -> negativo
  const s2 = dom.solicitarFinanceiro(b, carlos.id, "vale", saldo1);
  dom.resolverFinanceiro(b, s2.id, carlos.id, true, "motoboy");
  assert.equal(dom.saldoMotoboy(b, carlos.id), -50);
  // recusar não lança nada
  const s3 = dom.solicitarFinanceiro(b, carlos.id, "pagamento", 10);
  dom.resolverFinanceiro(b, s3.id, carlos.id, false, "motoboy");
  assert.equal(dom.saldoMotoboy(b, carlos.id), -50);
});

test("tabela de valores só muda com loja fechada e versiona", () => {
  const { b } = cenario();
  assert.throws(
    () => dom.atualizarTabela(b, [{ ateKm: 3, valor: 8 }], []),
    /Feche a loja/,
  );
  b.loja.aberta = false;
  const nova = dom.atualizarTabela(b, [{ ateKm: 3, valor: 8 }], []);
  assert.equal(nova.versao, 2);
});

test("localização errada aprovada gera ajuste de valor", () => {
  const { b, carlos } = cenario();
  const [p] = dom.despachar(b, [b.pedidos[0].id], carlos.id); // Ceilândia, perto
  const valorAntes = p.valorRota ?? 0;
  // ponto correto bem mais longe (Águas Claras, região de R$ 15)
  dom.relatarLocalizacaoErrada(b, p.id, carlos.id, -15.842, -48.028);
  dom.aprovarLocalizacaoErrada(b, p.id, true, "loja");
  assert.equal(p.valorRota, 15);
  const ajuste = b.lancamentos.find((l) => l.tipo === "ajuste_localizacao");
  assert.equal(ajuste?.valor, 15 - valorAntes);
});

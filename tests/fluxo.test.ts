// Testes automatizados do fluxo principal (regras de domínio, sem servidor).
// Rodar: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { bancoSeed } from "./seed.js";
import * as dom from "../src/dominio.js";

function cenario() {
  const b = bancoSeed();
  const carlos = b.motoboys[0];
  dom.definirAtivoHoje(b, carlos.id, true, "teste"); // escala (diária é por turno, na 1ª rota concluída)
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

test("cancelamento após despacho gera devolução, não bloqueia e NÃO paga automático", () => {
  const { b, carlos } = cenario();
  const [p1, p2] = dom.despachar(b, [b.pedidos[0].id, b.pedidos[2].id], carlos.id);
  dom.cancelarPedido(b, p1.id, "loja");
  assert.equal(p1.status, "devolucao_pendente");
  // pagamento da rota fica pendente de decisão da loja, sem lançamento
  assert.equal(p1.pagamentoRotaCancelada?.status, "pendente");
  assert.equal(p1.pagamentoRotaCancelada?.valorRota, p1.valorRota);
  assert.equal(b.lancamentos.some((l) => l.tipo === "taxa_cancelada"), false);
  // outra entrega continua confirmável (devolução não bloqueia)
  dom.confirmarEntrega(b, p2.id, carlos.id, "1234");
  assert.equal(p2.status, "entregue");
  // saldo = diária + taxa da entregue (cancelada ainda não entrou)
  assert.equal(dom.saldoMotoboy(b, carlos.id), carlos.diaria + (p2.valorRota ?? 0));
  // código de devolução: errado recusa, certo baixa — pendência continua
  dom.gerarCodigoDevolucao(b, p1.id);
  assert.throws(() => dom.confirmarDevolucao(b, p1.id, carlos.id, "0000"), /incorreto/);
  dom.confirmarDevolucao(b, p1.id, carlos.id, p1.codigoDevolucao!);
  assert.equal(p1.status, "devolvido");
  assert.equal(p1.pagamentoRotaCancelada?.status, "pendente");
  assert.equal(dom.saldoMotoboy(b, carlos.id), carlos.diaria + (p2.valorRota ?? 0));
});

test("decisão integral da rota cancelada soma 100% e registra autor/horário", () => {
  const { b, carlos } = cenario();
  const [p] = dom.despachar(b, [b.pedidos[0].id], carlos.id);
  dom.cancelarPedido(b, p.id, "loja");
  const saldoAntes = dom.saldoMotoboy(b, carlos.id);
  dom.decidirPagamentoRotaCancelada(b, p.id, "integral", "Admin Demo");
  assert.equal(dom.saldoMotoboy(b, carlos.id), saldoAntes + (p.valorRota ?? 0));
  const d = p.pagamentoRotaCancelada!;
  assert.equal(d.status, "decidido");
  assert.equal(d.opcao, "integral");
  assert.equal(d.valorPago, p.valorRota);
  assert.equal(d.decididoPor, "Admin Demo");
  assert.ok(d.decididoEm);
  const lanc = b.lancamentos.find((l) => l.id === d.lancamentoId);
  assert.equal(lanc?.tipo, "taxa_cancelada");
  assert.equal(lanc?.valor, p.valorRota);
  assert.equal(lanc?.autor, "Admin Demo");
  assert.match(lanc?.descricao ?? "", /integral/);
  // decisão é imutável: decidir de novo é recusado
  assert.throws(() => dom.decidirPagamentoRotaCancelada(b, p.id, "nenhum", "Admin"), /já foi decidido/);
});

test("decisão parcial soma metade da rota (arredondado em centavos)", () => {
  const { b, carlos } = cenario();
  const [p] = dom.despachar(b, [b.pedidos[2].id], carlos.id); // Águas Claras, rota R$ 15
  assert.equal(p.valorRota, 15);
  dom.cancelarPedido(b, p.id, "loja");
  const saldoAntes = dom.saldoMotoboy(b, carlos.id);
  dom.decidirPagamentoRotaCancelada(b, p.id, "parcial", "Admin Demo");
  assert.equal(p.pagamentoRotaCancelada?.valorPago, 7.5);
  assert.equal(dom.saldoMotoboy(b, carlos.id), saldoAntes + 7.5);
});

test("decisão nenhum pagamento soma 0 e fica auditável no extrato", () => {
  const { b, carlos } = cenario();
  const [p] = dom.despachar(b, [b.pedidos[0].id], carlos.id);
  dom.cancelarPedido(b, p.id, "loja");
  const saldoAntes = dom.saldoMotoboy(b, carlos.id);
  dom.decidirPagamentoRotaCancelada(b, p.id, "nenhum", "Admin Demo");
  assert.equal(dom.saldoMotoboy(b, carlos.id), saldoAntes);
  const lanc = b.lancamentos.find((l) => l.tipo === "taxa_cancelada");
  assert.equal(lanc?.valor, 0);
  assert.match(lanc?.descricao ?? "", /nenhum pagamento/);
  assert.equal(p.pagamentoRotaCancelada?.opcao, "nenhum");
});

test("cancelamento antes do despacho não gera pagamento nem pendência", () => {
  const { b, carlos } = cenario();
  const p = b.pedidos[0];
  dom.cancelarPedido(b, p.id, "loja");
  assert.equal(p.status, "cancelado");
  assert.equal(p.pagamentoRotaCancelada, undefined);
  assert.equal(b.lancamentos.some((l) => l.tipo === "taxa_cancelada"), false);
  assert.throws(
    () => dom.decidirPagamentoRotaCancelada(b, p.id, "integral", "Admin"),
    /não tem pagamento/,
  );
  // sem rota concluída no turno, nenhuma diária foi contabilizada
  assert.equal(dom.saldoMotoboy(b, carlos.id), 0);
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

test("localização errada aprovada antes da entrega não duplica o ajuste (A1)", () => {
  const { b, carlos } = cenario();
  const [p] = dom.despachar(b, [b.pedidos[0].id], carlos.id); // Ceilândia, perto
  const valorAntes = p.valorRota ?? 0;
  // ponto correto bem mais longe (Águas Claras, região de R$ 15)
  dom.relatarLocalizacaoErrada(b, p.id, carlos.id, -15.842, -48.028);
  dom.aprovarLocalizacaoErrada(b, p.id, true, "loja");
  assert.equal(p.valorRota, 15);
  // Antes da entrega não lança ajuste: a taxa nasce com o valor novo.
  const ajuste = b.lancamentos.find((l) => l.tipo === "ajuste_localizacao");
  assert.equal(ajuste, undefined);
});

test("diária editável vale para próximos lançamentos, sem retroagir o extrato", () => {
  const { b, carlos } = cenario();
  const [p] = dom.despachar(b, [b.pedidos[0].id], carlos.id);
  dom.confirmarEntrega(b, p.id, carlos.id, "4321"); // diária do turno: R$ 80
  const lancamentosAntes = b.lancamentos.map((l) => ({ ...l }));
  dom.alterarDiariaMotoboy(b, carlos.id, 95.5, "admin");
  assert.equal(carlos.diaria, 95.5);
  assert.equal(carlos.diariaAlteradaPor, "admin");
  assert.deepEqual(b.lancamentos, lancamentosAntes); // extrato antigo intacto
  // próximo turno (chave nova) já usa o valor novo
  b.diariasLancadas = [];
  const [p2] = dom.despachar(b, [b.pedidos[2].id], carlos.id);
  dom.confirmarEntrega(b, p2.id, carlos.id, "4321");
  const diarias = b.lancamentos.filter((l) => l.tipo === "diaria").map((l) => l.valor);
  assert.deepEqual(diarias, [80, 95.5]);
  assert.throws(() => dom.alterarDiariaMotoboy(b, carlos.id, -1, "admin"), /válido/);
  assert.throws(() => dom.alterarDiariaMotoboy(b, "ninguem", 10, "admin"), /não encontrado/);
});

test("raio e valor digitados são validados ao salvar a tabela", () => {
  const { b } = cenario();
  b.loja.aberta = false;
  const nova = dom.atualizarTabela(
    b,
    [{ ateKm: 4.5, valor: 8.5 }],
    [{ nome: "Águas Claras", lat: -15.842, lng: -48.028, raioKm: 3.2, valor: 18.25 }],
  );
  assert.equal(nova.faixas[0].ateKm, 4.5);
  assert.equal(nova.regioes[0].raioKm, 3.2);
  assert.equal(nova.regioes[0].valor, 18.25);
  assert.throws(() => dom.atualizarTabela(b, [{ ateKm: 0, valor: 8 }], []), /Raio da faixa/);
  assert.throws(() => dom.atualizarTabela(b, [{ ateKm: 3, valor: -1 }], []), /Valor da faixa/);
  assert.throws(
    () => dom.atualizarTabela(b, [], [{ nome: "X", lat: 0, lng: 0, raioKm: 0, valor: 1 }]),
    /Raio da região/,
  );
});

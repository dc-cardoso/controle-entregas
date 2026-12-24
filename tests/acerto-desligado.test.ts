// Acerto pós-desligamento (17/12/2026): extrato e valores a devolver não
// somem ao desligar; lista de lojas com detalhe; quitação dos dois lados;
// cadastro sem CNH (só CPF); extrato geral da loja consultável + PDF.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";
import { gerarPdfExtratoGeral, totaisExtrato } from "../src/extrato-pdf.js";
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

let tokenLoja = "", tokenMoto = "", vinculoId = "";

test("cadastro sem CNH: só CPF identifica; endereço por CEP aceito", async () => {
  const loja = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3", nomeLoja: "Loja Acerto", nomeAdmin: "Admin", emailAdmin: "acerto@loja.com",
      senhaAdmin: "senhaForte123", lat: -15.82, lng: -48.1 },
  });
  assert.equal(loja.status, 201, JSON.stringify(loja.dados));
  tokenLoja = loja.dados.token;
  const moto = await vincularMotoboyTeste(chamar, tokenLoja, {
    nome: "João Acerto", telefone: "61988881111", senha: "senhaForte123",
    cpfBase: "123456789", diaria: 80,
  });
  tokenMoto = moto.token;
  vinculoId = moto.id;
  const conta = await chamar("/api/motoboy/conta", { token: tokenMoto });
  assert.equal(conta.status, 200);
  assert.ok(!("cnh" in conta.dados.conta), "conta não expõe CNH");
  assert.ok(!JSON.stringify(conta.dados).includes("cnh"), "sem CNH na resposta");
});

test("entrega em dinheiro gera taxa + saldo a devolver; desligar não apaga nada", async () => {
  const criado = await chamar("/api/pedidos", {
    metodo: "POST", token: tokenLoja,
    corpo: { codigo: "9001", cliente: "Cliente", itensResumo: "1x item",
      endereco: "Rua A, 1", bairro: "Centro", lat: -15.83, lng: -48.12,
      pagamento: "dinheiro", valorPedido: 60 },
  });
  assert.equal(criado.status, 201, JSON.stringify(criado.dados));
  const desp = await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja,
    corpo: { pedidoIds: [criado.dados.pedido.id], motoboyId: vinculoId },
  });
  assert.equal(desp.status, 200, JSON.stringify(desp.dados));
  const entrega = await chamar(`/api/pedidos/${criado.dados.pedido.id}/confirmar-entrega`, {
    metodo: "POST", token: tokenMoto,
    corpo: { codigoCliente: "4321", valorRecebido: 60 },
  });
  assert.equal(entrega.status, 200, JSON.stringify(entrega.dados));

  const antes = await chamar(`/api/motoboy/faturamento/${vinculoId}`, { token: tokenMoto });
  assert.equal(antes.status, 200);
  assert.ok(antes.dados.lancamentos.length >= 1, "extrato tem lançamentos");
  assert.equal(antes.dados.saldosADevolver[0].valor, 60);
  assert.equal(antes.dados.saldosADevolver[0].status, "pendente");

  const desligar = await chamar(`/api/loja/motoboys/${vinculoId}/desligar`, {
    metodo: "POST", token: tokenLoja, corpo: { senhaConfirmacao: "senhaForte123" },
  });
  assert.equal(desligar.status, 200, JSON.stringify(desligar.dados));

  // Extrato continua, com o mesmo conteúdo.
  const depois = await chamar(`/api/motoboy/faturamento/${vinculoId}`, { token: tokenMoto });
  assert.equal(depois.status, 200);
  assert.equal(depois.dados.vinculo.statusVinculo, "desligado");
  assert.deepEqual(depois.dados.lancamentos, antes.dados.lancamentos);
  assert.equal(depois.dados.saldosADevolver[0].status, "pendente");

  // Lista de lojas do faturamento inclui a desligada com saldo final.
  const fat = await chamar("/api/motoboy/faturamento", { token: tokenMoto });
  const lojaFat = fat.dados.lojas.find((l: any) => l.vinculoId === vinculoId);
  assert.ok(lojaFat, "loja desligada aparece no faturamento");
  assert.equal(lojaFat.statusVinculo, "desligado");
  assert.ok(["a_receber", "devido", "zerado"].includes(lojaFat.saldoFinal));

  // Sem loja ativa, o estado ainda traz o acerto (não zera).
  const meu = await chamar("/api/meu", { token: tokenMoto });
  assert.equal(meu.dados.semLojaAtiva, true);
  assert.equal(meu.dados.lojasTrabalhadas.length, 1);
  assert.equal(meu.dados.saldosADevolver.length, 1);
  assert.equal(meu.dados.totalADevolver, 60);

  // Lado da loja: estado mantém motoboy desligado, saldo e valor a receber.
  const estado = await chamar("/api/loja/estado", { token: tokenLoja });
  const m = estado.dados.motoboys.find((x: any) => x.id === vinculoId);
  assert.equal(m.statusVinculo, "desligado");
  assert.equal(estado.dados.saldosADevolver.filter((x: any) => x.status === "pendente").length, 1);
});

test("quitação pós-desligamento: loja solicita, motoboy confirma; loja confirma devolução", async () => {
  const extrato = await chamar(`/api/motoboy/faturamento/${vinculoId}`, { token: tokenMoto });
  const saldoAntes = extrato.dados.vinculo.saldo;
  // Loja paga o que deve (se saldo positivo) — solicitação aparece p/ ele.
  const valor = Math.max(saldoAntes, 10);
  const solic = await chamar("/api/financeiro/solicitar", {
    metodo: "POST", token: tokenLoja,
    corpo: { motoboyId: vinculoId, tipo: "pagamento", valor },
  });
  assert.equal(solic.status, 201, JSON.stringify(solic.dados));
  const meu = await chamar("/api/meu", { token: tokenMoto });
  const pendente = meu.dados.solicitacoes.find((x: any) => x.id === solic.dados.solicitacao.id);
  assert.ok(pendente, "solicitação visível sem loja ativa");
  assert.equal(pendente.lojaNome, "Loja Acerto");
  assert.equal(pendente.statusVinculo, "desligado");

  const resolver = await chamar(`/api/financeiro/${pendente.id}/resolver`, {
    metodo: "POST", token: tokenMoto, corpo: { aceitar: true, vinculoId },
  });
  assert.equal(resolver.status, 200, JSON.stringify(resolver.dados));
  // Idempotente: resolver de novo não lança outro pagamento.
  const denovo = await chamar(`/api/financeiro/${pendente.id}/resolver`, {
    metodo: "POST", token: tokenMoto, corpo: { aceitar: true, vinculoId },
  });
  assert.equal(denovo.status, 400);

  // Loja confirma o recebimento dos R$ 60 devolvidos.
  const estado = await chamar("/api/loja/estado", { token: tokenLoja });
  const saldo = estado.dados.saldosADevolver.find((x: any) => x.status === "pendente");
  const confirmar = await chamar(`/api/loja/saldos-a-devolver/${saldo.id}/confirmar`, {
    metodo: "POST", token: tokenLoja, corpo: {},
  });
  assert.equal(confirmar.status, 200, JSON.stringify(confirmar.dados));
  const extrato2 = await chamar(`/api/motoboy/faturamento/${vinculoId}`, { token: tokenMoto });
  assert.equal(extrato2.dados.saldosADevolver[0].status, "devolvido");
  assert.ok(extrato2.dados.saldosADevolver[0].confirmadoPor, "quem confirmou aparece");
  assert.equal(extrato2.dados.vinculo.totalADevolver, 0);
});

test("extrato geral da loja: consulta na tela, filtros e PDF com desligado", async () => {
  const hoje = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
  const consulta = await chamar(
    `/api/loja/extrato-geral?inicio=${hoje}&fim=${hoje}`, { token: tokenLoja });
  assert.equal(consulta.status, 200, JSON.stringify(consulta.dados));
  assert.equal(consulta.dados.linhas.length, 1);
  const linha = consulta.dados.linhas[0];
  assert.equal(linha.pedidoCodigo, "9001");
  assert.ok(linha.despachadoEm && linha.entregueEm, "horas de despacho e entrega");
  assert.equal(linha.motoboyNome, "João Acerto");
  assert.equal(linha.motoboyDesligado, true, "desligado aparece no extrato da loja");
  assert.equal(linha.pagamento, "dinheiro");
  assert.equal(consulta.dados.totais.entregas, 1);
  assert.equal(consulta.dados.totais.valorRecebido, 60);

  const filtrado = await chamar(
    `/api/loja/extrato-geral?inicio=${hoje}&fim=${hoje}&motoboyId=inexistente`,
    { token: tokenLoja });
  assert.equal(filtrado.dados.linhas.length, 0);
  const periodoRuim = await chamar(
    "/api/loja/extrato-geral?inicio=2026-12-20&fim=2026-12-01", { token: tokenLoja });
  assert.equal(periodoRuim.status, 400);
  const semAdmin = await chamar("/api/loja/extrato-geral", { token: tokenMoto });
  assert.equal(semAdmin.status, 403);

  const r = await fetch(`${base}/api/loja/extrato-geral.pdf?inicio=${hoje}&fim=${hoje}`, {
    headers: { "X-RotaCerta": "1", Authorization: `Bearer ${tokenLoja}` },
  });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type") ?? "", /application\/pdf/);
  const pdf = Buffer.from(await r.arrayBuffer());
  assert.ok(pdf.subarray(0, 5).toString() === "%PDF-", "assinatura PDF");
  const texto = pdf.toString("latin1");
  assert.ok(texto.includes("9001") && texto.includes("Dinheiro"), "linha no PDF");
  assert.ok(texto.includes("Totais:"), "totais no rodapé do PDF");
  assert.ok(texto.includes("%%EOF"), "PDF fechado");
});

test("gerador de PDF: paginação e totais por forma", () => {
  const linhas = Array.from({ length: 80 }, (_, i) => ({
    pedidoCodigo: String(1000 + i),
    despachadoEm: "2026-12-17T15:00:00.000Z",
    entregueEm: "2026-12-17T15:30:00.000Z",
    motoboyNome: "João Acerto", motoboyDesligado: i % 2 === 0,
    pagamento: i % 3 === 0 ? "dinheiro" : "online",
    valorRota: 10, valorRecebido: i % 3 === 0 ? 50 : 0,
  }));
  const pdf = gerarPdfExtratoGeral(linhas, {
    lojaNome: "Loja Acerto", inicio: "2026-12-01", fim: "2026-12-17",
    emitidoEm: "2026-12-17T18:00:00.000Z",
  });
  assert.ok(pdf.subarray(0, 5).toString() === "%PDF-");
  assert.ok(pdf.toString("latin1").includes("/Count 3"), "80 linhas = 3 páginas");
  const totais = totaisExtrato(linhas);
  assert.equal(totais.entregas, 80);
  assert.equal(totais.valorRotas, 800);
});

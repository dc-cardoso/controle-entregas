// v1.20 — tela pausada legível, pausa refletindo na hora (evento),
// extrato de pagamentos + lojas×rotas no admin e AUDITORIA ADVERSARIAL
// da pausa (pedido de Daniel: impedir qualquer contorno).
// Regra definida: rota JÁ despachada antes da pausa pode concluir e
// gerar acerto; nada novo (despacho, entrada na loja, chat operacional,
// configuração, exportação) passa com a loja pausada — no servidor,
// não só escondido na tela.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";
import {
  extratoPagamentosPlataforma, rotasPorLojaPlataforma,
  gerarPdfExtratoPagamentos, gerarXlsxExtratoPagamentos,
} from "../src/relatorios-plataforma.js";

delete process.env.CADASTRO_PUBLICO_LOJAS;
const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";
let lojaId = "", loja2Id = "", tokenLoja = "", tokenPlat = "", tokenMoto = "";
let vinculoId = "", pedidoId = "", pedido2Id = "";
const SENHA_PLAT = "senhaPlataforma123";
const latencias: Record<string, number> = {};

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
  return { status: r.status, dados: await r.json().catch(() => ({})),
    headers: r.headers };
}
const novoPedido = (codigo: string) => ({
  codigo, cliente: "Cliente " + codigo, itensResumo: "1x item",
  endereco: "Rua A, 1", bairro: "Centro", lat: -15.82, lng: -48.1,
  pagamento: "online", valorPedido: 50,
});

test("setup: 2 lojas, plataforma, motoboy ativo e rota despachada", async () => {
  const loja = await chamar("/api/lojas/cadastro", { metodo: "POST", corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
    nomeLoja: "Loja Pausa", nomeAdmin: "Ana", emailAdmin: "ana@pausa.com",
    senhaAdmin: "senhaForte123", lat: -15.82, lng: -48.1 } });
  assert.equal(loja.status, 201, JSON.stringify(loja.dados));
  lojaId = loja.dados.lojaId; tokenLoja = loja.dados.token;
  const loja2 = await chamar("/api/lojas/cadastro", { metodo: "POST", corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
    nomeLoja: "Loja Outra", nomeAdmin: "Bia", emailAdmin: "bia@outra.com",
    senhaAdmin: "senhaForte123", lat: -15.83, lng: -48.11 } });
  loja2Id = loja2.dados.lojaId;
  await db.garantirAdminPlataforma(pool, {
    PLATAFORMA_ADMIN_USUARIO: "daniel@rotacerta.com",
    PLATAFORMA_ADMIN_SENHA: SENHA_PLAT, PLATAFORMA_ADMIN_NOME: "Daniel" });
  tokenPlat = (await chamar("/api/plataforma/login", { metodo: "POST",
    corpo: { login: "daniel@rotacerta.com", senha: SENHA_PLAT } })).dados.token;
  const moto = await chamar("/api/motoboy/cadastro", { metodo: "POST", corpo: {
    nome: "Carlos Eduardo Silva", telefone: "61988887777",
    cpf: "529.982.247-25", dataNascimento: "1995-04-12",
    endereco: { logradouro: "QNM 05", numero: "12", bairro: "Ceilândia",
      cidade: "Brasília", uf: "DF", cep: "72215-000" },
    placa: "ABC1D23", senha: "senhaForte123", aceiteTermos: true, versaoDocumentos: "2026-12-24-v3" } });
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
  const p1 = await chamar("/api/loja/pedidos", { metodo: "POST", token: tokenLoja,
    corpo: novoPedido("7001") });
  pedidoId = p1.dados.pedido.id;
  const p2 = await chamar("/api/loja/pedidos", { metodo: "POST", token: tokenLoja,
    corpo: novoPedido("7002") });
  pedido2Id = p2.dados.pedido.id;
  const desp = await chamar("/api/loja/despachar", { metodo: "POST", token: tokenLoja,
    corpo: { pedidoIds: [pedidoId], motoboyId: vinculoId } });
  assert.equal(desp.status, 200, JSON.stringify(desp.dados));
});

test("pagamentos: confirmar com chave; clique duplo não renova em dobro", async () => {
  const corpo = { valor: 149.9, formaPagamento: "pix", pausaAutomatica: true,
    chaveIdempotencia: "chave-teste-1" };
  const r1 = await chamar(`/api/plataforma/lojas/${lojaId}/assinatura/confirmar-pagamento`,
    { metodo: "POST", token: tokenPlat, corpo });
  assert.equal(r1.status, 200, JSON.stringify(r1.dados));
  const fim1 = r1.dados.assinatura.periodoFim;
  const dup = await chamar(`/api/plataforma/lojas/${lojaId}/assinatura/confirmar-pagamento`,
    { metodo: "POST", token: tokenPlat, corpo });
  assert.equal(dup.status, 400);
  assert.match(dup.dados.erro, /já foi confirmado/);
  const det = await chamar(`/api/plataforma/lojas/${lojaId}/assinatura`, { token: tokenPlat });
  assert.equal(det.dados.assinatura.periodoFim, fim1, "período não empilhou em dobro");
  await chamar(`/api/plataforma/lojas/${loja2Id}/assinatura/confirmar-pagamento`,
    { metodo: "POST", token: tokenPlat,
      corpo: { valor: 99.9, formaPagamento: "dinheiro", chaveIdempotencia: "chave-teste-2" } });
});

test("extrato de pagamentos: filtros, total e exportação", async () => {
  const todos = await chamar("/api/plataforma/pagamentos", { token: tokenPlat });
  assert.equal(todos.status, 200);
  assert.equal(todos.dados.quantidade, 2);
  assert.equal(todos.dados.total, 249.8);
  assert.equal(todos.dados.pagamentos[0].registradoPor, "Daniel");
  const soLoja = await chamar(`/api/plataforma/pagamentos?lojaId=${lojaId}`,
    { token: tokenPlat });
  assert.equal(soLoja.dados.quantidade, 1);
  assert.equal(soLoja.dados.total, 149.9);
  const futuro = await chamar("/api/plataforma/pagamentos?inicio=2999-01-01",
    { token: tokenPlat });
  assert.equal(futuro.dados.quantidade, 0);
  assert.equal((await chamar("/api/plataforma/pagamentos?inicio=2026-02-31",
    { token: tokenPlat })).status, 400);
  assert.equal((await chamar("/api/plataforma/pagamentos?inicio=2026-12-10&fim=2026-12-01",
    { token: tokenPlat })).status, 400);
  // Loja/motoboy não acessam relatórios do admin.
  assert.equal((await chamar("/api/plataforma/pagamentos", { token: tokenLoja })).status, 401);
  assert.equal((await chamar("/api/plataforma/pagamentos", { token: tokenMoto })).status, 401);
  assert.equal((await chamar("/api/plataforma/rotas-por-loja", { token: tokenLoja })).status, 401);
  // Exportação exige senha (step-up) e gera PDF/XLSX válidos.
  assert.equal((await chamar("/api/plataforma/pagamentos/exportar",
    { metodo: "POST", token: tokenPlat, corpo: { formato: "pdf" } })).status, 401);
  const extrato = await extratoPagamentosPlataforma(pool, {});
  assert.ok(gerarPdfExtratoPagamentos(extrato, new Date().toISOString())
    .subarray(0, 4).toString() === "%PDF");
  assert.ok(gerarXlsxExtratoPagamentos(extrato).subarray(0, 2).toString() === "PK");
});

test("pausar reflete na hora: evento chega p/ loja e motoboy (latência)", async () => {
  const seqLoja = (await chamar("/api/eventos/aguardar?desde=-1&espera=0",
    { token: tokenLoja })).dados.seq;
  const seqMoto = (await chamar("/api/eventos/aguardar?desde=-1&espera=0",
    { token: tokenMoto })).dados.seq;
  const t0 = Date.now();
  const esperaLoja = chamar(`/api/eventos/aguardar?desde=${seqLoja}&espera=10`,
    { token: tokenLoja }).then((r) => { latencias.loja = Date.now() - t0; return r; });
  const esperaMoto = chamar(`/api/eventos/aguardar?desde=${seqMoto}&espera=10`,
    { token: tokenMoto }).then((r) => { latencias.motoboy = Date.now() - t0; return r; });
  const pausa = await chamar(`/api/plataforma/lojas/${lojaId}/assinatura/pausar`,
    { metodo: "POST", token: tokenPlat,
      corpo: { confirmar: true, motivo: "teste", senhaConfirmacao: SENHA_PLAT } });
  assert.equal(pausa.status, 200, JSON.stringify(pausa.dados));
  const [evLoja, evMoto] = await Promise.all([esperaLoja, esperaMoto]);
  assert.ok(evLoja.dados.eventos.some((e: any) => e.tipo === "assinatura"));
  assert.ok(evMoto.dados.eventos.some((e: any) => e.tipo === "assinatura"));
  assert.ok(latencias.loja < 3000 && latencias.motoboy < 3000,
    JSON.stringify(latencias));
  console.log("  latência evento pausa (ms):", JSON.stringify(latencias),
    "— antes: motoboy só no polling de 8s; loja dependia do ciclo");
});

test("ADVERSARIAL loja pausada: API direta recusa operar; estado mínimo", async () => {
  const tentativas: Array<[string, string, unknown?]> = [
    ["POST", "/api/loja/pedidos", novoPedido("7999")],
    ["POST", "/api/loja/despachar", { pedidoIds: [pedido2Id], motoboyId: vinculoId }],
    ["POST", `/api/loja/pedidos/${pedido2Id}/pronto`, {}],
    ["POST", `/api/loja/pedidos/${pedidoId}/retornar`, {}],
    ["POST", "/api/loja/chat", { motoboyId: vinculoId, texto: "oi" }],
    ["POST", "/api/loja/financeiro/solicitar", { motoboyId: vinculoId, tipo: "pagamento", valor: 10 }],
    ["POST", "/api/loja/motoboys/convidar", { codigo: "X" }],
    ["POST", "/api/loja/tabela", {}],
    ["POST", "/api/loja/usuarios", {}],
    ["GET", "/api/loja/usuarios"],
    ["GET", "/api/loja/extrato-geral"],
    ["GET", "/api/loja/extrato-geral.pdf"],
    ["POST", "/api/admin/exportar", { senhaConfirmacao: "senhaForte123" }],
    ["POST", "/api/ifood/conectar/iniciar", {}],
    ["POST", "/api/ifood/atualizar-pedidos", {}],
    ["POST", "/api/ifood/desconectar", {}],
    ["POST", "/api/loja/aberta", { aberta: true }],
    // Apelidos antigos (APK velho) também recusam:
    ["POST", "/api/pedidos", novoPedido("7998")],
    ["POST", "/api/despachar", { pedidoIds: [pedido2Id], motoboyId: vinculoId }],
    ["POST", "/api/chat", { motoboyId: vinculoId, texto: "oi" }],
  ];
  for (const [metodo, caminho, corpo] of tentativas) {
    const r = await chamar(caminho, { metodo, token: tokenLoja, corpo });
    assert.equal(r.status, 403, `${metodo} ${caminho} -> ${r.status}`);
    assert.equal(r.dados.servicoPausado, true, caminho);
  }
  const estado = await chamar("/api/estado", { token: tokenLoja });
  assert.equal(estado.status, 200);
  assert.equal(estado.dados.servicoPausado, true);
  assert.deepEqual(estado.dados.pedidos, []);
  assert.deepEqual(estado.dados.motoboys, []);
  assert.deepEqual(estado.dados.lancamentos, []);
  assert.deepEqual(estado.dados.mensagens, []);
  // Login novo (sessão fresca) também só vê pausado; relógio do cliente
  // não entra: datas manipuladas no corpo são ignoradas pelo servidor.
  const login = await chamar("/api/login", { metodo: "POST",
    corpo: { login: "ana@pausa.com", senha: "senhaForte123" } });
  assert.equal(login.status, 200);
  const estado2 = await chamar("/api/estado", { token: login.dados.token });
  assert.equal(estado2.dados.servicoPausado, true);
  // Loja não renova/pausa/reativa a si mesma nem exporta pagamentos.
  for (const caminho of [
    `/api/plataforma/lojas/${lojaId}/assinatura/reativar`,
    `/api/plataforma/lojas/${lojaId}/assinatura/confirmar-pagamento`,
    "/api/plataforma/pagamentos/exportar",
  ]) {
    assert.equal((await chamar(caminho, { metodo: "POST", token: tokenLoja,
      corpo: { valor: 1, formaPagamento: "pix", senhaConfirmacao: SENHA_PLAT } })).status, 401, caminho);
    assert.equal((await chamar(caminho, { metodo: "POST", token: tokenMoto,
      corpo: {} })).status, 401, caminho);
  }
});

test("ADVERSARIAL motoboy: conclui rota em andamento; nada novo; extrato visível", async () => {
  const meu = await chamar("/api/meu", { token: tokenMoto });
  assert.equal(meu.dados.lojaPausada, true);
  assert.ok(meu.dados.pedidos.some((p: any) => p.id === pedidoId),
    "rota já despachada continua visível p/ concluir");
  assert.ok(!meu.dados.pedidos.some((p: any) => p.id === pedido2Id),
    "pedido não despachado não aparece p/ motoboy");
  // Entrar de novo na loja pausada como ativa: recusado.
  const entrar = await chamar("/api/motoboy/loja-ativa", { metodo: "POST",
    token: tokenMoto, corpo: { vinculoId } });
  assert.equal(entrar.status, 400);
  assert.match(entrar.dados.erro, /pausado/);
  // Localização/status operacional: recusado.
  assert.equal((await chamar("/api/meu/localizacao", { metodo: "POST",
    token: tokenMoto, corpo: { lat: -15.82, lng: -48.1 } })).status, 403);
  // Chat operacional com rota em andamento: permitido (acerto/rota).
  const chat = await chamar("/api/chat", { metodo: "POST", token: tokenMoto,
    corpo: { texto: "estou concluindo a rota" } });
  assert.equal(chat.status, 201, JSON.stringify(chat.dados));
  // Concluir a rota já despachada: permitido e gera acerto.
  const cheguei = await chamar(`/api/motoboy/pedidos/${pedidoId}/cheguei`,
    { metodo: "POST", token: tokenMoto, corpo: {} });
  assert.equal(cheguei.status, 200, JSON.stringify(cheguei.dados));
  const entrega = await chamar(`/api/motoboy/pedidos/${pedidoId}/confirmar-entrega`,
    { metodo: "POST", token: tokenMoto, corpo: { codigoCliente: "1234" } });
  assert.equal(entrega.status, 200, JSON.stringify(entrega.dados));
  const fat = await chamar("/api/motoboy/faturamento", { token: tokenMoto });
  assert.equal(fat.status, 200);
  assert.ok(fat.dados.lojas.some((l: any) => l.lojaPausada === true));
  const extrato = await chamar(`/api/motoboy/faturamento/${vinculoId}`,
    { token: tokenMoto });
  assert.equal(extrato.status, 200, "extrato do motoboy continua visível");
  // Sem rota em andamento e sem pendência nova de chat operacional:
  // (saldo pode existir = pendência; então só valida que não despacha)
  const desp = await chamar("/api/loja/despachar", { metodo: "POST", token: tokenMoto,
    corpo: { pedidoIds: [pedido2Id], motoboyId: vinculoId } });
  assert.ok([401, 403].includes(desp.status));
});

test("rotas por loja: conta entregue, exclui cancelada/devolvida, fronteira", async () => {
  const agora = Date.now();
  const ins = async (id: string, loja: string, status: string, entregueMs: number | null) =>
    pool.query(
      `INSERT INTO pedidos (id, loja_id, codigo, cliente, itens_resumo, endereco,
         bairro, lat, lng, pagamento, status, criado_em, entregue_em)
       VALUES ($1,$2,$3,'C','1x','Rua','Centro',-15.82,-48.1,'online',$4,$5,$6)`,
      [id, loja, id, status, new Date(agora).toISOString(),
       entregueMs === null ? null : new Date(entregueMs).toISOString()]);
  const dia = 24 * 3600_000;
  await ins("r-dentro", loja2Id, "entregue", agora - 29 * dia);
  await ins("r-fora", loja2Id, "entregue", agora - 31 * dia);
  await ins("r-cancelada", loja2Id, "cancelado", agora - dia);
  await ins("r-devolvida", loja2Id, "devolvido", agora - dia);
  await ins("r-sem-data", loja2Id, "entregue", null);
  const rel = await rotasPorLojaPlataforma(pool, { dias: 30 }, agora);
  const l1 = rel.lojas.find((l) => l.lojaId === lojaId)!;
  const l2 = rel.lojas.find((l) => l.lojaId === loja2Id)!;
  assert.equal(l1.rotasRealizadas, 1, "entrega concluída na pausa conta");
  assert.equal(l2.rotasRealizadas, 1, "só a entregue dentro de 30d");
  assert.equal(rel.totalRotas, 2);
  assert.match(rel.definicao, /entrega concluída/);
  const busca = await rotasPorLojaPlataforma(pool, { dias: 30, busca: "outra" }, agora);
  assert.equal(busca.lojas.length, 1);
  assert.equal(busca.totalRotas, 2, "total geral não muda com a busca");
  const http = await chamar("/api/plataforma/rotas-por-loja?dias=30", { token: tokenPlat });
  assert.equal(http.status, 200);
  assert.equal(http.dados.dias, 30);
});

test("reativar reflete na hora e volta a operar", async () => {
  const seq = (await chamar("/api/eventos/aguardar?desde=-1&espera=0",
    { token: tokenLoja })).dados.seq;
  const espera = chamar(`/api/eventos/aguardar?desde=${seq}&espera=10`, { token: tokenLoja });
  const r = await chamar(`/api/plataforma/lojas/${lojaId}/assinatura/reativar`,
    { metodo: "POST", token: tokenPlat, corpo: {} });
  assert.equal(r.status, 200);
  const ev = await espera;
  assert.ok(ev.dados.eventos.some((e: any) => e.tipo === "assinatura"));
  const estado = await chamar("/api/estado", { token: tokenLoja });
  assert.notEqual(estado.dados.servicoPausado, true);
  assert.ok(estado.dados.pedidos.length >= 1);
});

test("UI: card pausado sem fundo fixo claro, sem duplicar, relatórios no admin", () => {
  const painel = readFileSync(new URL("../web/painel.html", import.meta.url), "utf8");
  const plataforma = readFileSync(new URL("../web/plataforma.html", import.meta.url), "utf8");
  const motoboy = readFileSync(new URL("../web/motoboy.html", import.meta.url), "utf8");
  for (const html of [painel, plataforma, motoboy]) {
    assert.ok(!html.includes("var(--superficie"), "variável inexistente --superficie");
    assert.ok(!html.includes("var(--fundo)"), "variável inexistente --fundo");
    assert.ok(!html.includes("var(--borda"), "variável inexistente --borda");
  }
  assert.match(painel, /id="avisoAssinatura"[^>]*background:var\(--cartao\);color:var\(--texto\)/);
  const ocorrencias = painel.split("Favor entrar em contato com o administrador do RotaCerta para reativar").length - 1;
  assert.equal(ocorrencias, 1, "mensagem de contato não duplicada na tela");
  assert.match(plataforma, /Extrato de pagamentos/);
  assert.match(plataforma, /Lojas e rotas realizadas/);
  assert.match(plataforma, /exportarExtratoPagamentos\('xlsx'\)/);
  assert.match(motoboy, /lojaPausada/);
});

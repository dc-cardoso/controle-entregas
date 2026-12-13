// Cancelamento de pedidos do iFood pelo fluxo oficial + botão
// "Atualizar pedidos" (polling manual). 202 = solicitação aceita, NÃO
// cancelado: só o evento CANCELLED cancela; CARF recusa; handshake é
// negociação do cliente. API 100% mockada, sem credenciais reais.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import * as dom from "../src/dominio.js";
import { criarServidor } from "../src/server.js";
import { criarSincronizadorIfood } from "../src/ifood/ingestao.js";
import { _limparCacheTokensLoja } from "../src/ifood/conexao.js";
import { hashSenha } from "../src/seguranca.js";

process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.IFOOD_CLIENT_ID = "client-id-cancel";
process.env.IFOOD_CLIENT_SECRET = "client-secret-cancel";
delete process.env.PERMITIR_SIMULADOR;
delete process.env.SEED_DEMO;

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
let relogio = Date.now();
const sincronizador = criarSincronizadorIfood(pool, {
  log: () => {},
  agora: () => relogio,
});
const servidor = criarServidor({ pool, sincronizadorIfood: sincronizador });
let base = "";

const fetchOriginal = globalThis.fetch;
let filaEventos: unknown[] = [];
const chamadas: { url: string; auth: string; corpo: string }[] = [];
// Comportamento por pedido: motivos e resposta do requestCancellation.
const motivosPorPedido: Record<string, unknown> = {};
const respostaCancelamento: Record<string, () => Response> = {};

function mockIfood() {
  globalThis.fetch = (async (input: unknown, init?: any) => {
    const url = String(input);
    if (!url.startsWith("https://merchant-api.ifood.com.br/")) {
      return (fetchOriginal as Function)(input, init);
    }
    const auth = String(init?.headers?.Authorization ?? "");
    const corpo = init?.body ? String(init.body) : "";
    chamadas.push({ url, auth, corpo });
    if (url.includes("/authentication/v1.0/oauth/token")) {
      const params = new URLSearchParams(corpo);
      if (params.get("grantType") === "client_credentials")
        return Response.json({ accessToken: "access-central-cancel", expiresIn: 21600 });
      if (params.get("grantType") === "refresh_token" && params.get("refreshToken") === "refresh-cancel")
        return Response.json({ accessToken: "access-dist-cancel", expiresIn: 21600 });
      return new Response("auth recusada", { status: 401 });
    }
    if (url.includes("/events/v1.0/events:polling")) return Response.json({ events: filaEventos });
    if (url.includes("/events/v1.0/events/acknowledgment")) return new Response(null, { status: 202 });
    const mMotivos = url.match(/\/order\/v1\.0\/orders\/([^/]+)\/cancellationReasons$/);
    if (mMotivos) {
      const payload = motivosPorPedido[decodeURIComponent(mMotivos[1])];
      return payload === undefined
        ? Response.json({ reasons: [{ code: "503", description: "ITEM UNAVAILABLE" }, { code: "504", description: "RESTAURANT WITHOUT DELIVERY DRIVER" }] })
        : Response.json(payload);
    }
    const mCancelar = url.match(/\/order\/v1\.0\/orders\/([^/]+)\/requestCancellation$/);
    if (mCancelar) {
      const fn = respostaCancelamento[decodeURIComponent(mCancelar[1])];
      return fn ? fn() : new Response(null, { status: 202 });
    }
    const mDetalhes = url.match(/\/order\/v1\.0\/orders\/([^/]+)$/);
    if (mDetalhes) {
      const orderId = decodeURIComponent(mDetalhes[1]);
      return Response.json({
        id: orderId, displayId: "9100", createdAt: "2026-12-12T21:00:00.000Z",
        merchant: { id: "merchant-cancel", name: "Loja Cancel" },
        customer: { name: "Cliente Teste", phone: { localizer: "87654321" } },
        items: [
          { id: "item-combo", uniqueId: "linha-combo", externalCode: "CB1", name: "Combo", quantity: 1, index: 0 },
          { id: "item-suco", uniqueId: "linha-suco", name: "Suco", quantity: 2, index: 1 },
        ],
        total: { orderAmount: 50 },
        payments: { prepaid: 50, pending: 0, methods: [{ value: 50, type: "ONLINE", method: "PIX" }] },
        delivery: { deliveryAddress: {
          formattedAddress: "Rua A, 1", neighborhood: "Centro",
          coordinates: { latitude: -15.83, longitude: -48.12 },
        } },
      });
    }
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

let loja: { lojaId: string; token: string };

async function criarPedidoIfood(orderId: string, codigo: string, status: any = "confirmado") {
  return db.comLoja(pool, loja.lojaId, (b) =>
    dom.criarPedido(b, {
      codigo, localizador: "87654321", ifoodOrderId: orderId,
      cliente: "Cliente Teste", itensResumo: "1x Combo, 2x Suco", endereco: "Rua A, 1",
      bairro: "Centro", lat: -15.83, lng: -48.12, pagamento: "online",
      valorPedido: 50, status,
      itensIfood: [
        { id: "item-combo", uniqueId: "linha-combo", externalCode: "CB1", nome: "Combo", quantidade: 1, indice: 0 },
        { id: "item-suco", uniqueId: "linha-suco", nome: "Suco", quantidade: 2, indice: 1 },
      ],
    }),
  );
}

const evento = (id: string, code: string, fullCode: string, orderId: string, extra: any = {}) => ({
  id, code, fullCode, orderId, merchantId: "merchant-cancel",
  createdAt: "2026-12-12T21:01:00.000Z", ...extra,
});

test("motivos oficiais traduzidos e cancelamento 202 = solicitado (não cancelado), com token da loja", async () => {
  const cadastro = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: {
      nomeLoja: "Loja Cancel", nomeAdmin: "Admin Cancel",
      emailAdmin: "admin@cancel.example", senhaAdmin: "senha-forte-123",
      lat: -15.82, lng: -48.11, ifoodMerchantId: "merchant-cancel",
    },
  });
  assert.equal(cadastro.status, 201, JSON.stringify(cadastro.dados));
  loja = { lojaId: cadastro.dados.lojaId, token: cadastro.dados.token };
  await db.salvarConexaoIfood(pool, loja.lojaId, {
    refreshToken: "refresh-cancel", merchantId: "merchant-cancel",
  });
  _limparCacheTokensLoja();

  const pedido = await criarPedidoIfood("order-cancel-1", "9101");
  const motivos = await chamar(`/api/pedidos/${pedido.id}/motivos-cancelamento`, {
    metodo: "POST", token: loja.token, corpo: {},
  });
  assert.equal(motivos.status, 200, JSON.stringify(motivos.dados));
  assert.deepEqual(motivos.dados.motivos, [
    { codigo: "503", descricao: "Item indisponível", exigeItens: true },
    { codigo: "504", descricao: "Loja sem motoboy disponível", exigeItens: false },
  ]);
  assert.equal(motivos.dados.itens.length, 2, "modal recebe os itens do pedido");
  assert.equal(motivos.dados.itens[0].uniqueId, "linha-combo");
  assert.ok(
    chamadas.some((c) => c.url.includes("cancellationReasons") && c.auth === "Bearer access-dist-cancel"),
    "motivos consultados com o token distribuído da loja",
  );

  const invalido = await chamar(`/api/pedidos/${pedido.id}/cancelar`, {
    metodo: "POST", token: loja.token, corpo: { motivoCodigo: "999" },
  });
  assert.equal(invalido.status, 409);
  assert.match(invalido.dados.erro, /não vale para este pedido/);

  // Motivo que exige itens, sem seleção: 400 local, iFood nem é chamado.
  const chamadasAntes = chamadas.filter((c) => c.url.includes("requestCancellation")).length;
  const semItens = await chamar(`/api/pedidos/${pedido.id}/cancelar`, {
    metodo: "POST", token: loja.token, corpo: { motivoCodigo: "503" },
  });
  assert.equal(semItens.status, 400);
  assert.equal(semItens.dados.exigeItens, true);
  assert.match(semItens.dados.erro, /selecionar os itens/);
  assert.equal(
    chamadas.filter((c) => c.url.includes("requestCancellation")).length, chamadasAntes,
    "sem itens selecionados não chama o iFood",
  );

  const r = await chamar(`/api/pedidos/${pedido.id}/cancelar`, {
    metodo: "POST", token: loja.token,
    corpo: {
      motivoCodigo: "503",
      itensSelecionados: [
        { uniqueId: "linha-combo", quantidade: 1 },
        { uniqueId: "linha-suco", quantidade: 2 },
      ],
    },
  });
  assert.equal(r.status, 202, JSON.stringify(r.dados));
  assert.equal(r.dados.cancelamento.status, "solicitado");
  assert.equal(r.dados.pedido.status, "confirmado", "202 não cancela localmente");
  assert.equal(r.dados.pedido.cancelamentoIfood.status, "solicitado");
  assert.equal(r.dados.pedido.cancelamentoIfood.motivo, "Item indisponível");
  const chamadaCancelar = chamadas.find((c) => c.url.includes("requestCancellation"));
  assert.equal(chamadaCancelar?.auth, "Bearer access-dist-cancel");
  assert.deepEqual(JSON.parse(chamadaCancelar!.corpo), {
    reason: "503",
    items: [
      { id: "item-combo", uniqueId: "linha-combo", externalCode: "CB1", quantity: 1, index: 0 },
      { id: "item-suco", uniqueId: "linha-suco", quantity: 2, index: 1 },
    ],
  }, "todos os itens selecionados vão no corpo oficial");
  assert.equal(r.dados.pedido.cancelamentoIfood.itensSelecionados.length, 2);

  const duplicado = await chamar(`/api/pedidos/${pedido.id}/cancelar`, {
    metodo: "POST", token: loja.token,
    corpo: { motivoCodigo: "503", itensSelecionados: [{ uniqueId: "linha-combo", quantidade: 1 }] },
  });
  assert.equal(duplicado.status, 409);
  assert.match(duplicado.dados.erro, /já existe um cancelamento em andamento/i);
});

test("CARF recusa com motivo, nova tentativa funciona e CANCELLED cancela de verdade", async () => {
  filaEventos = [evento("evt-carf-1", "CARF", "CANCELLATION_REQUEST_FAILED", "order-cancel-1", {
    metadata: { reason: "Pedido já em preparo" },
  })];
  await sincronizador.executarCiclo(Date.now(), { forcar: true });
  let estado = await chamar("/api/estado", { token: loja.token });
  let p = estado.dados.pedidos.find((x: any) => x.codigo === "9101");
  assert.equal(p.status, "confirmado", "recusa mantém o pedido válido");
  assert.equal(p.cancelamentoIfood.status, "recusado");
  assert.match(p.cancelamentoIfood.mensagem, /recusou o cancelamento/);
  assert.match(p.cancelamentoIfood.mensagem, /já em preparo/);

  const retry = await chamar(`/api/pedidos/${p.id}/cancelar`, {
    metodo: "POST", token: loja.token, corpo: { motivoCodigo: "504" },
  });
  assert.equal(retry.status, 202);

  filaEventos = [evento("evt-can-1", "CAN", "CANCELLED", "order-cancel-1")];
  await sincronizador.executarCiclo(Date.now(), { forcar: true });
  estado = await chamar("/api/estado", { token: loja.token });
  p = estado.dados.pedidos.find((x: any) => x.codigo === "9101");
  assert.equal(p.status, "cancelado");
  assert.equal(p.cancelamentoIfood.status, "confirmado");
});

test("handshake do cliente: aguardando negociação e settlement recusado mantém pedido", async () => {
  const pedido = await criarPedidoIfood("order-cancel-2", "9102");
  filaEventos = [evento("evt-hsd-1", "HSD", "HANDSHAKE_DISPUTE", "order-cancel-2", {
    metadata: { dispute: { expiresAt: "2026-12-12T22:00:00.000Z", message: "não guardar" } },
  })];
  await sincronizador.executarCiclo(Date.now(), { forcar: true });
  let estado = await chamar("/api/estado", { token: loja.token });
  let p = estado.dados.pedidos.find((x: any) => x.id === pedido.id);
  assert.equal(p.cancelamentoIfood.status, "aguardando_cliente");
  assert.equal(p.cancelamentoIfood.prazoRespostaEm, "2026-12-12T22:00:00.000Z");
  assert.ok(!JSON.stringify(p).includes("não guardar"), "mensagem do cliente não é guardada");

  filaEventos = [evento("evt-hss-1", "HSS", "HANDSHAKE_SETTLEMENT", "order-cancel-2", {
    metadata: { settlement: { status: "REJECTED" } },
  })];
  await sincronizador.executarCiclo(Date.now(), { forcar: true });
  estado = await chamar("/api/estado", { token: loja.token });
  p = estado.dados.pedidos.find((x: any) => x.id === pedido.id);
  assert.equal(p.status, "confirmado");
  assert.equal(p.cancelamentoIfood.status, "recusado");
});

test("erro do iFood no cancelamento: mensagem específica + diagnóstico sanitizado", async () => {
  const pedido = await criarPedidoIfood("order-cancel-3", "9103");
  respostaCancelamento["order-cancel-3"] = () =>
    Response.json(
      { code: "OrderExceededCancellationDeadline", message: "Order has exceeded the time to be cancelled." },
      { status: 400 },
    );
  const r = await chamar(`/api/pedidos/${pedido.id}/cancelar`, {
    metodo: "POST", token: loja.token,
    corpo: { motivoCodigo: "503", itensSelecionados: [{ uniqueId: "linha-combo", quantidade: 1 }] },
  });
  assert.equal(r.status, 400);
  assert.match(r.dados.erro, /passou do prazo permitido/);

  const estado = await chamar("/api/estado", { token: loja.token });
  const diag = estado.dados.integracaoIfood.diagnostico.find(
    (d: any) => d.operacao === "solicitar_cancelamento" &&
      d.codigoErro === "OrderExceededCancellationDeadline",
  );
  assert.ok(diag, "falha registrada no log de diagnóstico");
  assert.equal(diag.statusHttp, 400);
  assert.ok(!JSON.stringify(diag).includes("access-dist-cancel"));
  const p = estado.dados.pedidos.find((x: any) => x.id === pedido.id);
  assert.equal(p.status, "confirmado", "erro não cancela localmente");
});

test("cancelamento local/manual intacto e simulador desligado sem permissão", async () => {
  const manual = await chamar("/api/pedidos", {
    metodo: "POST", token: loja.token,
    corpo: {
      codigo: "9200", cliente: "Cliente Manual", itensResumo: "1x item",
      endereco: "Rua B, 2", bairro: "Centro", lat: -15.83, lng: -48.12,
      pagamento: "online", valorPedido: 40,
    },
  });
  assert.equal(manual.status, 201, JSON.stringify(manual.dados));
  const r = await chamar(`/api/pedidos/${manual.dados.pedido.id}/cancelar`, {
    metodo: "POST", token: loja.token, corpo: {},
  });
  assert.equal(r.status, 200);
  assert.equal(r.dados.pedido.status, "cancelado");

  const simulado = await chamar("/api/pedidos/simulado", {
    metodo: "POST", token: loja.token, corpo: {},
  });
  assert.equal(simulado.status, 403);
  const renderYaml = readFileSync(new URL("../render.yaml", import.meta.url), "utf8");
  assert.match(renderYaml, /PERMITIR_SIMULADOR\n\s+value: "0"/, "hospedado com simulador desligado");
});

test("Atualizar pedidos: força verificação sem duplicar e respeita o intervalo de 30s", async () => {
  // Avança o relógio para a última consulta ficar fora da janela de 30s.
  relogio += 60_000;
  filaEventos = [evento("evt-plc-novo", "PLC", "PLACED", "order-novo-manual")];
  const antes = chamadas.filter((c) => c.url.includes("events:polling")).length;
  const r = await chamar("/api/ifood/atualizar-pedidos", {
    metodo: "POST", token: loja.token, corpo: {},
  });
  assert.equal(r.status, 200, JSON.stringify(r.dados));
  assert.equal(r.dados.resumo.processados, 1, JSON.stringify(r.dados));
  assert.ok(r.dados.atualizadoEm);
  assert.match(r.dados.mensagem, /Pedidos atualizados/);
  assert.equal(
    chamadas.filter((c) => c.url.includes("events:polling")).length, antes + 1,
  );

  let estado = await chamar("/api/estado", { token: loja.token });
  assert.equal(
    estado.dados.pedidos.filter((p: any) => p.ifoodOrderId === "order-novo-manual").length, 1,
  );

  // Clique imediato de novo: não consulta o iFood (intervalo oficial).
  const r2 = await chamar("/api/ifood/atualizar-pedidos", {
    metodo: "POST", token: loja.token, corpo: {},
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.dados.resumo.pulado, true);
  assert.ok(r2.dados.resumo.aguardarMs > 0);
  assert.match(r2.dados.mensagem, /Aguarde \d+s/);
  assert.equal(
    chamadas.filter((c) => c.url.includes("events:polling")).length, antes + 1,
    "sem nova consulta dentro dos 30s",
  );
  estado = await chamar("/api/estado", { token: loja.token });
  assert.equal(
    estado.dados.pedidos.filter((p: any) => p.ifoodOrderId === "order-novo-manual").length, 1,
    "sem duplicar",
  );
});

test("cancelamento parcial, item inválido, quantidade inválida e motivo sem itens", async () => {
  const pedido = await criarPedidoIfood("order-cancel-parcial", "9104");
  const invalido = await chamar(`/api/pedidos/${pedido.id}/cancelar`, {
    metodo: "POST", token: loja.token,
    corpo: { motivoCodigo: "503", itensSelecionados: [{ uniqueId: "linha-de-outro", quantidade: 1 }] },
  });
  assert.equal(invalido.status, 400);
  assert.match(invalido.dados.erro, /não pertence a este pedido/);
  const qtd = await chamar(`/api/pedidos/${pedido.id}/cancelar`, {
    metodo: "POST", token: loja.token,
    corpo: { motivoCodigo: "503", itensSelecionados: [{ uniqueId: "linha-suco", quantidade: 3 }] },
  });
  assert.equal(qtd.status, 400);
  assert.match(qtd.dados.erro, /Quantidade inválida/);
  // Parcial: só o suco (1 de 2) selecionado.
  const parcial = await chamar(`/api/pedidos/${pedido.id}/cancelar`, {
    metodo: "POST", token: loja.token,
    corpo: { motivoCodigo: "503", itensSelecionados: [{ uniqueId: "linha-suco", quantidade: 1 }] },
  });
  assert.equal(parcial.status, 202, JSON.stringify(parcial.dados));
  const chamada = chamadas.filter((c) => c.url.includes("order-cancel-parcial/requestCancellation")).at(-1);
  assert.deepEqual(JSON.parse(chamada!.corpo), {
    reason: "503",
    items: [{ id: "item-suco", uniqueId: "linha-suco", quantity: 1, index: 1 }],
  });

  // Motivo que não exige itens: não força seleção nem manda items.
  const pedido2 = await criarPedidoIfood("order-cancel-sem-itens", "9105");
  const r = await chamar(`/api/pedidos/${pedido2.id}/cancelar`, {
    metodo: "POST", token: loja.token, corpo: { motivoCodigo: "504" },
  });
  assert.equal(r.status, 202, JSON.stringify(r.dados));
  const chamada2 = chamadas.filter((c) => c.url.includes("order-cancel-sem-itens/requestCancellation")).at(-1);
  assert.deepEqual(JSON.parse(chamada2!.corpo), { reason: "504" });
});

test("400 do iFood pedindo itens: mensagem específica, exigeItens p/ o modal e diagnóstico", async () => {
  const pedido = await criarPedidoIfood("order-cancel-400-itens", "9106");
  respostaCancelamento["order-cancel-400-itens"] = () =>
    Response.json(
      { code: "InvalidParameter", message: "Cancellation items are required for this reason" },
      { status: 400 },
    );
  const r = await chamar(`/api/pedidos/${pedido.id}/cancelar`, {
    metodo: "POST", token: loja.token, corpo: { motivoCodigo: "504" },
  });
  assert.equal(r.status, 400);
  assert.match(r.dados.erro, /exige selecionar os itens/);
  assert.equal(r.dados.exigeItens, true, "modal revela a seleção de itens");
  assert.equal(r.dados.itens.length, 2);
  const estado = await chamar("/api/estado", { token: loja.token });
  const diag = estado.dados.integracaoIfood.diagnostico.find(
    (d: any) => d.operacao === "solicitar_cancelamento" && d.codigoErro === "InvalidParameter",
  );
  assert.ok(diag, "400 registrado no diagnóstico sanitizado");
  assert.equal(diag.statusHttp, 400);
  assert.match(diag.mensagemSimples, /selecionar os itens/);
});

test("motoboy NÃO cancela (403 iFood e manual); despachante da loja pode", async () => {
  await db.comLoja(pool, loja.lojaId, (b) => {
    b.motoboys.push({
      id: "motoboy-cancel-1", nome: "Motoboy Cancel", telefone: "61999991111",
      placa: "ABC1D23", cpf: "", ativoHoje: true, status: "na_loja",
      ordemFila: 1, diaria: 80,
    });
    b.usuarios.push(
      { id: "u-motoboy-cancel", lojaId: loja.lojaId, nome: "Motoboy Cancel",
        login: "61999991111", senhaHash: hashSenha("senha-motoboy-123"),
        perfil: "motoboy", motoboyId: "motoboy-cancel-1", ativo: true },
      { id: "u-despachante-cancel", lojaId: loja.lojaId, nome: "Despachante Cancel",
        login: "despachante@cancel.example", senhaHash: hashSenha("senha-despachante-123"),
        perfil: "despachante", ativo: true },
    );
  });
  const loginMoto = await chamar("/api/login", {
    metodo: "POST", corpo: { login: "61999991111", senha: "senha-motoboy-123" },
  });
  assert.equal(loginMoto.status, 200, JSON.stringify(loginMoto.dados));
  const pedido = await criarPedidoIfood("order-cancel-motoboy", "9107");
  for (const acao of ["motivos-cancelamento", "cancelar", "decidir-pagamento-cancelamento"]) {
    const r = await chamar(`/api/pedidos/${pedido.id}/${acao}`, {
      metodo: "POST", token: loginMoto.dados.token,
      corpo: { motivoCodigo: "504", opcao: "integral" },
    });
    assert.equal(r.status, 403, `motoboy em ${acao} recebe 403`);
    assert.match(r.dados.erro, /Só a loja pode solicitar o cancelamento/);
  }
  assert.ok(
    !chamadas.some((c) => c.url.includes("order-cancel-motoboy/requestCancellation")),
    "motoboy nunca chega ao iFood",
  );
  // Manual/local também é só da loja.
  const manual = await chamar("/api/pedidos", {
    metodo: "POST", token: loja.token,
    corpo: { codigo: "9201", cliente: "Cliente Manual", itensResumo: "1x item",
      endereco: "Rua B, 2", bairro: "Centro", lat: -15.83, lng: -48.12,
      pagamento: "online", valorPedido: 40 },
  });
  const rManual = await chamar(`/api/pedidos/${manual.dados.pedido.id}/cancelar`, {
    metodo: "POST", token: loginMoto.dados.token, corpo: {},
  });
  assert.equal(rManual.status, 403);

  const loginDesp = await chamar("/api/login", {
    metodo: "POST", corpo: { login: "despachante@cancel.example", senha: "senha-despachante-123" },
  });
  assert.equal(loginDesp.status, 200, JSON.stringify(loginDesp.dados));
  const motivos = await chamar(`/api/pedidos/${pedido.id}/motivos-cancelamento`, {
    metodo: "POST", token: loginDesp.dados.token, corpo: {},
  });
  assert.equal(motivos.status, 200, "despachante consulta motivos");
  const r = await chamar(`/api/pedidos/${pedido.id}/cancelar`, {
    metodo: "POST", token: loginDesp.dados.token, corpo: { motivoCodigo: "504" },
  });
  assert.equal(r.status, 202, "despachante solicita cancelamento");
});

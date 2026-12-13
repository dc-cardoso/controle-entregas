// Cancelamento: o RotaCerta é logística e NÃO solicita cancelamento —
// a loja cancela direto no painel do iFood e o resultado chega por evento.
// Sem despacho: o pedido some das telas ativas. Já despachado: permanece
// para devolução (motoboy retorna, solicita o código à loja e só conclui
// com o código), com decisão de pagamento da rota pela loja.
// API 100% mockada, sem credenciais reais.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import * as dom from "../src/dominio.js";
import { criarServidor } from "../src/server.js";
import { criarSincronizadorIfood } from "../src/ifood/ingestao.js";
import { _limparCacheTokensLoja } from "../src/ifood/conexao.js";

process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.IFOOD_CLIENT_ID = "client-id-cancel";
process.env.IFOOD_CLIENT_SECRET = "segredo-cancel-nao-vazar";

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
const chamadasIfood: string[] = [];

function mockIfood() {
  globalThis.fetch = (async (input: unknown, init?: any) => {
    const url = String(input);
    if (!url.startsWith("https://merchant-api.ifood.com.br/")) {
      return (fetchOriginal as Function)(input, init);
    }
    chamadasIfood.push(url);
    const corpo = init?.body ? String(init.body) : "";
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
    const mDetalhes = url.match(/\/order\/v1\.0\/orders\/([^/]+)$/);
    if (mDetalhes) {
      const orderId = decodeURIComponent(mDetalhes[1]);
      return Response.json({
        id: orderId, displayId: "9100", createdAt: "2026-12-12T21:00:00.000Z",
        merchant: { id: "merchant-cancel", name: "Loja Cancel" },
        customer: { name: "Cliente Teste", phone: { localizer: "87654321" } },
        items: [{ id: "item-combo", uniqueId: "linha-combo", name: "Combo", quantity: 1, index: 0 }],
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
let motoboy: { id: string; token: string };

async function criarPedidoIfood(orderId: string, codigo: string, status: any = "confirmado") {
  return db.comLoja(pool, loja.lojaId, (b) =>
    dom.criarPedido(b, {
      codigo, localizador: "87654321", ifoodOrderId: orderId,
      cliente: "Cliente Teste", itensResumo: "1x Combo", endereco: "Rua A, 1",
      bairro: "Centro", lat: -15.83, lng: -48.12, pagamento: "online",
      valorPedido: 50, status,
    }),
  );
}

const evento = (id: string, code: string, fullCode: string, orderId: string, extra: any = {}) => ({
  id, code, fullCode, orderId, merchantId: "merchant-cancel",
  createdAt: "2026-12-12T21:01:00.000Z", ...extra,
});

async function sincronizar(eventos: unknown[]) {
  filaEventos = eventos;
  relogio += 60_000;
  await sincronizador.executarCiclo(relogio, { forcar: true });
  filaEventos = [];
}

test("setup: loja conectada, motoboy ativo; não existe função de cancelar", async () => {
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

  const mb = await chamar("/api/motoboys", {
    metodo: "POST", token: loja.token,
    corpo: {
      nome: "Motoboy Cancel", telefone: "61988887777", placa: "ABC1D23",
      cpf: "", diaria: 80, senhaTemporaria: "temporaria123",
    },
  });
  assert.equal(mb.status, 201, JSON.stringify(mb.dados));
  const loginTemp = await chamar("/api/login", {
    metodo: "POST", corpo: { login: "61988887777", senha: "temporaria123" },
  });
  const troca = await chamar("/api/minha-senha", {
    metodo: "POST", token: loginTemp.dados.token,
    corpo: { senhaAtual: "temporaria123", novaSenha: "senha-forte-789" },
  });
  motoboy = { id: mb.dados.motoboy.id, token: troca.dados.token };
  await chamar(`/api/motoboys/${motoboy.id}/ativo`, {
    metodo: "POST", token: loja.token, corpo: { ativo: true },
  });

  // Nenhum perfil tem rota de cancelar/motivos: a função foi removida.
  const pedido = await criarPedidoIfood("order-sem-cancelar", "9100");
  for (const acao of ["cancelar", "motivos-cancelamento"]) {
    for (const token of [loja.token, motoboy.token]) {
      const r = await chamar(`/api/pedidos/${pedido.id}/${acao}`, {
        metodo: "POST", token, corpo: {},
      });
      assert.equal(r.status, 403, `${acao} não pode existir`);
    }
  }
  assert.ok(
    !chamadasIfood.some((u) => u.includes("cancellationReasons") || u.includes("requestCancellation")),
    "nenhuma chamada de cancelamento ao iFood",
  );
});

test("cancelado no iFood sem despacho some das telas ativas", async () => {
  const pedido = await criarPedidoIfood("order-cancel-sem-despacho", "9101");
  await sincronizar([evento("ev-c1", "CAN", "CANCELLED", "order-cancel-sem-despacho")]);
  const estado = await chamar("/api/estado", { token: loja.token });
  const p = estado.dados.pedidos.find((x: any) => x.id === pedido.id);
  assert.ok(!p || p.status === "cancelado");
  const meu = await chamar("/api/meu", { token: motoboy.token });
  assert.ok(!meu.dados.pedidos.some((x: any) => x.id === pedido.id));
});

test("cancelado já despachado permanece para devolução com código", async () => {
  const pedido = await criarPedidoIfood("order-cancel-despachado", "9102");
  const desp = await chamar("/api/despachar", {
    metodo: "POST", token: loja.token,
    corpo: { pedidoIds: [pedido.id], motoboyId: motoboy.id },
  });
  assert.equal(desp.status, 200, JSON.stringify(desp.dados));

  await sincronizar([evento("ev-c2", "CAN", "CANCELLED", "order-cancel-despachado")]);

  const meu = await chamar("/api/meu", { token: motoboy.token });
  const meuPedido = meu.dados.pedidos.find((x: any) => x.id === pedido.id);
  assert.equal(meuPedido?.status, "devolucao_pendente");
  const estado = await chamar("/api/estado", { token: loja.token });
  const p = estado.dados.pedidos.find((x: any) => x.id === pedido.id);
  assert.equal(p?.status, "devolucao_pendente");
  assert.equal(p?.pagamentoRotaCancelada?.status, "pendente");

  // Sem código não conclui a devolução.
  const semCodigo = await chamar(`/api/pedidos/${pedido.id}/confirmar-devolucao`, {
    metodo: "POST", token: motoboy.token, corpo: { codigo: "0000" },
  });
  assert.equal(semCodigo.status, 400);

  // Motoboy solicita o código: cai no chat da loja (não lida) e audita.
  const solic = await chamar(`/api/pedidos/${pedido.id}/solicitar-codigo-devolucao`, {
    metodo: "POST", token: motoboy.token, corpo: {},
  });
  assert.equal(solic.status, 200, JSON.stringify(solic.dados));
  const estado2 = await chamar("/api/estado", { token: loja.token });
  assert.ok(estado2.dados.chatNaoLidas >= 1, "bolinha de notificação na loja");
  assert.ok(
    estado2.dados.mensagens.some((m: any) => m.texto.includes("código de devolução")),
  );

  // Loja gera o código; motoboy digita e a devolução conclui.
  const gerar = await chamar(`/api/pedidos/${pedido.id}/gerar-codigo-devolucao`, {
    metodo: "POST", token: loja.token, corpo: {},
  });
  assert.equal(gerar.status, 200, JSON.stringify(gerar.dados));
  const codigo = gerar.dados.pedido.codigoDevolucao;
  assert.ok(codigo);
  const devolver = await chamar(`/api/pedidos/${pedido.id}/confirmar-devolucao`, {
    metodo: "POST", token: motoboy.token, corpo: { codigo },
  });
  assert.equal(devolver.status, 200, JSON.stringify(devolver.dados));
  assert.equal(devolver.dados.pedido.status, "devolvido");

  const meu2 = await chamar("/api/meu", { token: motoboy.token });
  assert.ok(
    !meu2.dados.pedidos.some(
      (x: any) => x.id === pedido.id && x.status === "devolucao_pendente",
    ),
  );
  const decisao = await chamar(`/api/pedidos/${pedido.id}/decidir-pagamento-cancelamento`, {
    metodo: "POST", token: loja.token, corpo: { opcao: "parcial" },
  });
  assert.equal(decisao.status, 200, JSON.stringify(decisao.dados));
  assert.equal(decisao.dados.pedido.pagamentoRotaCancelada.status, "decidido");
});

test("negociação do cliente (handshake) é informativa: responder no iFood", async () => {
  const pedido = await criarPedidoIfood("order-handshake", "9103");
  await sincronizar([
    evento("ev-h1", "HSD", "HANDSHAKE_DISPUTE", "order-handshake"),
  ]);
  const estado = await chamar("/api/estado", { token: loja.token });
  const p = estado.dados.pedidos.find((x: any) => x.id === pedido.id);
  assert.equal(p?.status, "confirmado", "handshake não cancela sozinho");
  assert.equal(p?.cancelamentoIfood?.status, "aguardando_cliente");
});

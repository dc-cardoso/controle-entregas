// v1.18 — verifyDeliveryCode pelo módulo Logistics quando o pedido
// entrou no fluxo Logistics (v1.17). Regressão do teste do Daniel em
// 17/12/2026: o código de sandbox que era aceito pelo módulo Order
// deixou de ser aceito depois que o pedido passou a andar pelo
// Logistics. API do iFood 100% mockada, sem credenciais reais.
import { test } from "node:test";
import assert from "node:assert/strict";
import { confirmarEntregaIfood, ErroIfood } from "../src/ifood/cliente.js";

const fetchOriginal = globalThis.fetch;

function mockFetch(respostas: Record<string, { status: number; corpo?: unknown }>) {
  const chamadas: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const caminho = new URL(String(input)).pathname;
    chamadas.push(caminho);
    const chave = caminho.startsWith("/logistics/") ? "logistics" : "order";
    const r = respostas[chave] ?? { status: 500, corpo: { message: "sem mock" } };
    return r.corpo === undefined
      ? new Response(null, { status: r.status })
      : Response.json(r.corpo, { status: r.status });
  }) as typeof fetch;
  return chamadas;
}

test("viaLogistica: verifica no endpoint Logistics, sem tocar no Order", async () => {
  const chamadas = mockFetch({ logistics: { status: 200, corpo: { valid: true } } });
  try {
    await confirmarEntregaIfood("order-1", "9999", "token-loja", { viaLogistica: true });
    assert.deepEqual(chamadas, ["/logistics/v1.0/orders/order-1/verifyDeliveryCode"]);
  } finally { globalThis.fetch = fetchOriginal; }
});

test("viaLogistica + inelegível (412): cai uma vez para o endpoint Order", async () => {
  const chamadas = mockFetch({
    logistics: { status: 412, corpo: { code: "412", message: "order not eligible" } },
    order: { status: 200, corpo: { valid: true } },
  });
  try {
    await confirmarEntregaIfood("order-2", "9999", "token-loja", { viaLogistica: true });
    assert.deepEqual(chamadas, [
      "/logistics/v1.0/orders/order-2/verifyDeliveryCode",
      "/order/v1.0/orders/order-2/verifyDeliveryCode",
    ]);
  } finally { globalThis.fetch = fetchOriginal; }
});

test("viaLogistica + código errado (422): NÃO tenta no Order (sem tentativa em dobro)", async () => {
  const chamadas = mockFetch({
    logistics: { status: 422, corpo: { code: "422", message: "code does not match" } },
    order: { status: 200, corpo: { valid: true } },
  });
  try {
    await assert.rejects(
      confirmarEntregaIfood("order-3", "0000", "token-loja", { viaLogistica: true }),
      (e: unknown) => e instanceof ErroIfood && e.status === 422,
    );
    assert.deepEqual(chamadas, ["/logistics/v1.0/orders/order-3/verifyDeliveryCode"]);
  } finally { globalThis.fetch = fetchOriginal; }
});

test("sem viaLogistica: comportamento anterior, só endpoint Order", async () => {
  const chamadas = mockFetch({ order: { status: 200, corpo: { valid: true } } });
  try {
    await confirmarEntregaIfood("order-4", "9999", "token-loja");
    assert.deepEqual(chamadas, ["/order/v1.0/orders/order-4/verifyDeliveryCode"]);
  } finally { globalThis.fetch = fetchOriginal; }
});

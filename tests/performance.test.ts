// Testes de regressão de performance (ver scripts/bench-performance.ts):
// gravação por diferença (refresh não reescreve a loja), estado v2 enxuto
// com agregados, gzip/ETag, índices da migração 9 e scrypt assíncrono com
// os mesmos parâmetros de segurança.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import { get as httpGet } from "node:http";
import { gunzipSync } from "node:zlib";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";
import { LOJA_DEMO_ID } from "../src/banco.js";
import { hashSenhaAsync, verificarSenhaAsync } from "../src/seguranca.js";

process.env.SEED_DEMO = "1";

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const poolCru = new Pool() as unknown as db.PoolMinimo;

// Pool que conta consultas (para provar que refresh não escreve nada).
let consultas: string[] = [];
const envolver = (c: db.Consultavel & { release?: () => void }) => ({
  query: async (texto: string, params?: unknown[]) => {
    consultas.push(texto);
    return c.query(texto, params);
  },
  release: () => c.release?.(),
});
const pool: db.PoolMinimo = {
  query: envolver(poolCru).query,
  connect: async () => envolver(await poolCru.connect()),
  end: () => poolCru.end?.() ?? Promise.resolve(),
} as db.PoolMinimo;

const servidor = criarServidor({ pool });
let base = "";
let tokenAdmin = "";

before(async () => {
  await db.migrar(poolCru);
  await db.semearDemoSePedido(poolCru);
  // Histórico: 60 pedidos encerrados + 120 lançamentos + 60 mensagens.
  await db.comLoja(poolCru, LOJA_DEMO_ID, (b) => {
    const moto = b.motoboys[0];
    for (let i = 0; i < 60; i++) {
      b.pedidos.push({
        id: `hist-${i}`, codigo: String(5000 + i), localizador: `LOC${i}`,
        cliente: "Cliente histórico", itensResumo: "1x item", endereco: "Rua A",
        bairro: "Centro", lat: -15.82, lng: -48.11, pagamento: "dinheiro",
        valorPedido: 50, temBebida: false, bebidaSugerida: false,
        observacaoCliente: "", observacaoLoja: "", status: "entregue",
        motoboyId: moto.id, valorRota: 10, criadoEm: "2026-11-01T12:00:00.000Z",
        entregueEm: "2026-11-01T13:00:00.000Z", tentativasCodigo: 1, valorRecebido: 50,
      });
    }
    for (let i = 0; i < 120; i++) {
      b.lancamentos.push({
        id: `lanc-hist-${i}`, motoboyId: moto.id, tipo: "taxa_entrega", valor: 10,
        descricao: `Taxa ${i}`, criadoEm: "2026-11-01T12:00:00.000Z", autor: "sistema",
      });
    }
    for (let i = 0; i < 60; i++) {
      b.mensagens.push({
        id: `msg-hist-${i}`, motoboyId: moto.id, de: "loja", autorNome: "Loja",
        texto: `mensagem ${i}`, criadoEm: "2026-11-01T12:00:00.000Z",
      });
    }
  });
  await new Promise<void>((r) => servidor.listen(0, r));
  base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
  const r = await fetch(base + "/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ login: "admin@loja.demo", senha: "admin123" }),
  });
  tokenAdmin = (await r.json()).token;
});
after(async () => {
  servidor.close();
  await poolCru.end?.();
});

const escritas = () =>
  consultas.filter((q) => /^\s*(INSERT|UPDATE|DELETE)/i.test(q));

test("migração 9 cria os índices de roteamento/estado", async () => {
  const v9 = db.MIGRACOES.find((m) => m.versao === 9);
  assert.ok(v9, "migração 9 existe");
  for (const indice of [
    "idx_lojas_ifood_merchant",
    "idx_pedidos_ifood_order",
    "idx_pedidos_loja_criado",
    "idx_lancamentos_loja_criado",
    "idx_mensagens_loja_criado",
    "idx_sessoes_loja",
  ]) {
    assert.match(v9.sql, new RegExp(indice));
  }
  const { rows } = await poolCru.query(
    "SELECT versao FROM schema_migracoes WHERE versao = 9",
  );
  assert.equal(rows.length, 1);
});

test("comLoja sem mudança não escreve nada (refresh não reescreve a loja)", async () => {
  consultas = [];
  const totalPedidos = await db.comLoja(pool, LOJA_DEMO_ID, (b) => b.pedidos.length);
  assert.ok(totalPedidos >= 63);
  assert.deepEqual(escritas(), [], `não devia escrever: ${escritas().join(" | ")}`);
  assert.ok(consultas.length <= 6, `consultas demais: ${consultas.length}`);
});

test("comLoja grava só o que mudou e apaga só o que sumiu", async () => {
  consultas = [];
  await db.comLoja(pool, LOJA_DEMO_ID, (b) => {
    b.pedidos.find((p) => p.id === "hist-0")!.observacaoLoja = "editado";
    b.mensagens = b.mensagens.filter((m) => m.id !== "msg-hist-0");
  });
  const gravadas = escritas();
  assert.ok(gravadas.length <= 3, `escritas demais: ${gravadas.join(" | ")}`);
  const { rows: pedidos } = await poolCru.query(
    "SELECT observacao_loja FROM pedidos WHERE id = 'hist-0'",
  );
  assert.equal(pedidos[0].observacao_loja, "editado");
  const { rows: msgs } = await poolCru.query(
    "SELECT id FROM mensagens WHERE id = 'msg-hist-0'",
  );
  assert.equal(msgs.length, 0);
  const { rows: total } = await poolCru.query(
    "SELECT COUNT(*) AS n FROM pedidos WHERE loja_id = $1",
    [LOJA_DEMO_ID],
  );
  assert.ok(Number(total[0].n) >= 63, "histórico continua no banco");
});

test("estado v2 enxuto: sem histórico encerrado, com agregados iguais", async () => {
  const legado = await (
    await fetch(base + "/api/estado", {
      headers: { Authorization: `Bearer ${tokenAdmin}` },
    })
  ).json();
  const v2 = await (
    await fetch(base + "/api/estado", {
      headers: { Authorization: `Bearer ${tokenAdmin}`, "X-RotaCerta-Estado": "2" },
    })
  ).json();
  assert.ok(legado.pedidos.length >= 63, "legado continua completo (APK antigo)");
  assert.ok(
    v2.pedidos.every((p: any) => !["entregue", "cancelado"].includes(p.status)),
    "v2 não traz pedido encerrado",
  );
  for (const m of v2.motoboys) {
    assert.ok(
      v2.lancamentos.filter((l: any) => l.motoboyId === m.id).length <= 30,
      "v2 limita extrato por motoboy",
    );
    assert.ok(
      v2.mensagens.filter((x: any) => x.motoboyId === m.id).length <= 100,
      "v2 limita chat por motoboy",
    );
  }
  const saldoLegado = legado.lancamentos.reduce((s: number, l: any) => s + l.valor, 0);
  assert.equal(v2.resumo.saldoTotal, saldoLegado);
  const motoId = legado.motoboys[0].id;
  assert.equal(
    v2.resumo.caixaPorMotoboy[motoId],
    legado.pedidos
      .filter((p: any) => p.motoboyId === motoId && p.valorRecebido)
      .reduce((s: number, p: any) => s + p.valorRecebido, 0),
  );
  assert.equal(v2.resumo.rotasPorMotoboy[motoId], 120);
});

test("gzip no JSON e ETag/304 no HTML", async () => {
  const bruto = await new Promise<{ status: number; headers: any; corpo: Buffer }>(
    (resolve, reject) => {
      httpGet(
        base + "/api/estado",
        { headers: { Authorization: `Bearer ${tokenAdmin}`, "Accept-Encoding": "gzip" } },
        (res) => {
          const partes: Buffer[] = [];
          res.on("data", (p: Buffer) => partes.push(p));
          res.on("end", () =>
            resolve({ status: res.statusCode!, headers: res.headers, corpo: Buffer.concat(partes) }),
          );
        },
      ).on("error", reject);
    },
  );
  assert.equal(bruto.headers["content-encoding"], "gzip");
  const estado = JSON.parse(gunzipSync(bruto.corpo).toString("utf8"));
  assert.ok(estado.loja.nome);

  const html = await fetch(base + "/painel");
  const etag = html.headers.get("etag");
  assert.ok(etag);
  await html.text();
  const revalidado = await fetch(base + "/painel", {
    headers: { "If-None-Match": etag! },
  });
  assert.equal(revalidado.status, 304);
});

test("saúde responde sem tocar no banco; detalhe testa o banco", async () => {
  const r = await fetch(base + "/api/saude");
  assert.equal(r.status, 200);
  assert.equal((await r.json()).ok, true);
  const detalhe = await fetch(base + "/api/saude?detalhe=1");
  assert.equal((await detalhe.json()).banco, true);
});

test("existePedidoIfood é pontual e isolado por loja", async () => {
  await db.comLoja(poolCru, LOJA_DEMO_ID, (b) => {
    b.pedidos[0].ifoodOrderId = "order-perf-1";
  });
  assert.equal(await db.existePedidoIfood(poolCru, LOJA_DEMO_ID, "order-perf-1"), true);
  assert.equal(await db.existePedidoIfood(poolCru, LOJA_DEMO_ID, "order-inexistente"), false);
  assert.equal(await db.existePedidoIfood(poolCru, "outra-loja", "order-perf-1"), false);
});

test("scrypt assíncrono: mesmos parâmetros e verificação correta", async () => {
  const hash = await hashSenhaAsync("senha-forte-123");
  assert.match(hash, /^scrypt\$16384\$8\$1\$/);
  assert.ok(await verificarSenhaAsync("senha-forte-123", hash));
  assert.ok(!(await verificarSenhaAsync("errada", hash)));
});

// Benchmark LOCAL de performance (sem rede, sem credenciais, sem banco real).
//
// Monta uma loja fictícia com histórico realista em pg-mem, sobe o servidor
// HTTP de verdade e mede (mediana) login, restauração de sessão/estado,
// visão do motoboy, uma mutação pequena e um ciclo de sincronização iFood
// com mock. Como em produção o PostgreSQL é remoto (Neon), cada consulta
// paga um RTT: o benchmark injeta uma latência por consulta
// (BENCH_LATENCIA_DB_MS, padrão 10ms — conservador) e conta quantas
// consultas cada operação faz. É esse número que explode com histórico.
//
// Uso: npx tsx scripts/bench-performance.ts
//      BENCH_LATENCIA_DB_MS=0 npx tsx scripts/bench-performance.ts (só CPU)
import { newDb } from "pg-mem";
import { get as httpGet } from "node:http";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";
import { criarSincronizadorIfood } from "../src/ifood/ingestao.js";
import { hashSenha } from "../src/seguranca.js";
import { tabelaPadrao } from "../src/banco.js";
import type { Banco } from "../src/tipos.js";

process.env.IFOOD_CLIENT_ID = "bench-client-id";
process.env.IFOOD_CLIENT_SECRET = "bench-client-secret";
delete process.env.SEED_DEMO;

const LAT_DB = Number(process.env.BENCH_LATENCIA_DB_MS ?? 10);
const LAT_IFOOD = Number(process.env.BENCH_LATENCIA_IFOOD_MS ?? 120);
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mediana = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

// ------------------------------------------------------------ cenário
const LOJA = "loja-bench";
const senhaHash = hashSenha("senha-bench-123");
const dia = 24 * 3600_000;
const isoDiasAtras = (d: number) => new Date(Date.now() - d * dia).toISOString();

function cenario(): Banco {
  const motoboys: Banco["motoboys"] = Array.from({ length: 8 }, (_, i) => ({
    id: `moto-${i + 1}`,
    nome: `Motoboy Fictício ${i + 1}`,
    telefone: `6199999000${i + 1}`,
    placa: `ABC${i}D23`,
    cpf: "12345678901",
    ativoHoje: i < 5,
    status: i < 5 ? "na_loja" : "offline",
    ordemFila: i + 1,
    diaria: 80,
  }));
  const pedidos: Banco["pedidos"] = [];
  // 240 pedidos de histórico (entregues/cancelados nos últimos 60 dias)
  for (let i = 0; i < 240; i++) {
    pedidos.push({
      id: `ped-hist-${i}`, codigo: String(1000 + i), localizador: `LOC${i}`,
      ifoodOrderId: `ifood-hist-${i}`, cliente: `Cliente Fictício ${i}`,
      itensResumo: "1x Combo 20 peças, 1x refrigerante 1L",
      endereco: `QNM ${i % 40}, Ceilândia`, bairro: "Ceilândia",
      lat: -15.82, lng: -48.11, pagamento: i % 3 ? "online" : "dinheiro",
      valorPedido: 65, temBebida: true, bebidaSugerida: true,
      observacaoCliente: "", observacaoLoja: "",
      status: i % 10 === 9 ? "cancelado" : "entregue",
      motoboyId: `moto-${(i % 8) + 1}`, valorRota: 10, tabelaVersao: 1,
      criadoEm: isoDiasAtras(60 - Math.floor(i / 4)),
      entregueEm: isoDiasAtras(60 - Math.floor(i / 4)),
      tentativasCodigo: 1, valorRecebido: i % 3 ? undefined : 65,
    });
  }
  // 40 ativos de hoje (fila + em rota)
  for (let i = 0; i < 40; i++) {
    pedidos.push({
      id: `ped-hoje-${i}`, codigo: String(2000 + i), localizador: `LOC9${i}`,
      ifoodOrderId: `ifood-hoje-${i}`, cliente: `Cliente de Hoje ${i}`,
      itensResumo: "2x Temaki salmão", endereco: `CNB ${i}, Taguatinga`,
      bairro: "Taguatinga", lat: -15.83, lng: -48.05, pagamento: "online",
      valorPedido: 64, temBebida: false, bebidaSugerida: false,
      observacaoCliente: "", observacaoLoja: "",
      status: i < 25 ? "pronto" : "despachado",
      motoboyId: i < 25 ? undefined : `moto-${(i % 5) + 1}`,
      ordemEntrega: i < 25 ? undefined : i - 24,
      valorRota: i < 25 ? undefined : 10, tabelaVersao: 1,
      criadoEm: isoDiasAtras(0), tentativasCodigo: 0,
    });
  }
  const lancamentos: Banco["lancamentos"] = Array.from({ length: 800 }, (_, i) => ({
    id: `lanc-${i}`, motoboyId: `moto-${(i % 8) + 1}`,
    tipo: i % 4 ? "taxa_entrega" : "diaria", valor: i % 4 ? 10 : 80,
    descricao: i % 4 ? `Taxa de entrega pedido ${1000 + i}` : "Diária",
    pedidoCodigo: String(1000 + i), criadoEm: isoDiasAtras(60 - Math.floor(i / 14)),
    autor: "sistema",
  }));
  const mensagens: Banco["mensagens"] = Array.from({ length: 400 }, (_, i) => ({
    id: `msg-${i}`, motoboyId: `moto-${(i % 8) + 1}`,
    de: i % 2 ? "loja" : "motoboy", autorNome: "Bench",
    texto: `Mensagem fictícia número ${i} sobre a rota`,
    criadoEm: isoDiasAtras(30 - Math.floor(i / 14)),
  }));
  const solicitacoes: Banco["solicitacoes"] = Array.from({ length: 100 }, (_, i) => ({
    id: `sol-${i}`, motoboyId: `moto-${(i % 8) + 1}`, tipo: "pagamento",
    valor: 100, status: i < 95 ? "confirmada" : "pendente",
    criadoEm: isoDiasAtras(20 - Math.floor(i / 5)),
  }));
  return {
    loja: {
      id: LOJA, nome: "Loja Bench (fictícia)", aberta: true,
      lat: -15.8267, lng: -48.1139, ifoodMerchantId: "merchant-bench",
    },
    usuarios: [
      { id: "usr-admin", lojaId: LOJA, nome: "Admin Bench", login: "admin@bench.local", senhaHash, perfil: "administrador", ativo: true },
      { id: "usr-desp", lojaId: LOJA, nome: "Despacho Bench", login: "despacho@bench.local", senhaHash, perfil: "despachante", ativo: true },
      { id: "usr-moto1", lojaId: LOJA, nome: "Motoboy 1", login: "61999990001", senhaHash, perfil: "motoboy", motoboyId: "moto-1", ativo: true },
    ],
    motoboys, pedidos,
    tabelas: [1, 2, 3, 4, 5].map((v) => ({ ...tabelaPadrao(isoDiasAtras(30 - v)), versao: v })),
    lancamentos, solicitacoes, mensagens,
    diariasLancadas: motoboys.slice(0, 5).map((m) => `${m.id}:${new Date().toISOString().slice(0, 10)}`),
  };
}

// ------------------------------------------------- pool com latência/contagem
let consultas = 0;
function comLatencia(pool: db.PoolMinimo): db.PoolMinimo {
  const envolver = (c: db.Consultavel & { release?: () => void }) => ({
    query: async (texto: string, params?: unknown[]) => {
      consultas += 1;
      if (LAT_DB > 0) await dormir(LAT_DB);
      return c.query(texto, params);
    },
    release: () => c.release?.(),
  });
  return {
    query: envolver(pool).query,
    connect: async () => envolver(await pool.connect()),
    end: () => pool.end?.() ?? Promise.resolve(),
  } as db.PoolMinimo;
}

// ------------------------------------------------------------ mock iFood
const fetchOriginal = globalThis.fetch;
let eventosPolling: unknown[] = [];
let chamadasIfood = 0;
function mockIfood() {
  globalThis.fetch = (async (input: unknown, init?: any) => {
    const url = String(input);
    if (!url.startsWith("https://merchant-api.ifood.com.br/"))
      return (fetchOriginal as Function)(input, init);
    chamadasIfood += 1;
    if (LAT_IFOOD > 0) await dormir(LAT_IFOOD);
    if (url.includes("/authentication/v1.0/oauth/token"))
      return Response.json({ accessToken: "access-bench", expiresIn: 21600 });
    if (url.includes("events:polling")) return Response.json({ events: eventosPolling });
    if (url.includes("acknowledgment")) return new Response(null, { status: 202 });
    if (url.includes("/dispatch") || url.includes("/readyToPickup"))
      return new Response(null, { status: 202 });
    const m = url.match(/\/order\/v1\.0\/orders\/([^/]+)$/);
    if (m) {
      const orderId = decodeURIComponent(m[1]);
      return Response.json({
        id: orderId, displayId: orderId.replace("ifood-novo-", "30"),
        orderType: "DELIVERY", createdAt: new Date().toISOString(), isTest: true,
        merchant: { id: "merchant-bench", name: "Loja Bench" },
        customer: { id: "c1", name: "Cliente Novo Fictício", phone: { number: "0800", localizer: "87654321" } },
        items: [{ id: "i1", uniqueId: "u1", name: "Combo 20 peças", quantity: 1, index: 0 }],
        total: { subTotal: 60, deliveryFee: 5, orderAmount: 65 },
        payments: { prepaid: 65, pending: 0, methods: [{ value: 65, currency: "BRL", type: "ONLINE", method: "PIX" }] },
        delivery: {
          deliveredBy: "MERCHANT",
          deliveryAddress: {
            streetName: "QNM 05", streetNumber: "10", formattedAddress: "QNM 05, 10",
            neighborhood: "Ceilândia", city: "Brasília", state: "DF",
            coordinates: { latitude: -15.82, longitude: -48.11 },
          },
        },
      });
    }
    return new Response("não mockado", { status: 404 });
  }) as typeof fetch;
}

// ------------------------------------------------------------ medição
async function medir(
  rotulo: string,
  vezes: number,
  fn: () => Promise<{ bytes?: number } | void>,
): Promise<void> {
  const tempos: number[] = [];
  let consultasPorVez = 0;
  let bytes = 0;
  for (let i = 0; i < vezes; i++) {
    consultas = 0;
    const t0 = performance.now();
    const r = await fn();
    tempos.push(performance.now() - t0);
    consultasPorVez = consultas;
    if (r?.bytes) bytes = r.bytes;
  }
  console.log(
    `${rotulo.padEnd(46)} mediana ${mediana(tempos).toFixed(0).padStart(6)} ms` +
      `  consultasDB=${consultasPorVez}` +
      (bytes ? `  payload=${(bytes / 1024).toFixed(0)} KB` : ""),
  );
}

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const poolCru = new Pool() as unknown as db.PoolMinimo;
await db.migrar(poolCru);
await db.emTransacao(poolCru, (tx) => db.salvarLoja(tx, cenario()));

const pool = comLatencia(poolCru);
const sincronizador = criarSincronizadorIfood(pool, { log: () => {} });
const servidor = criarServidor({ pool, sincronizadorIfood: sincronizador });
await new Promise<void>((r) => servidor.listen(0, r));
const base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
mockIfood();

async function chamar(
  caminho: string,
  metodo = "GET",
  token?: string,
  corpo?: unknown,
  headersExtras: Record<string, string> = {},
) {
  const r = await fetch(base + caminho, {
    method: metodo,
    headers: {
      "Content-Type": "application/json", "X-RotaCerta": "1",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headersExtras,
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  const texto = await r.text();
  return { status: r.status, dados: JSON.parse(texto || "{}"), bytes: texto.length, headers: r.headers };
}

console.log(
  `Cenário: 280 pedidos (240 histórico), 800 lançamentos, 400 mensagens, ` +
    `100 solicitações, 8 motoboys | latência DB ${LAT_DB}ms/consulta, iFood ${LAT_IFOOD}ms/chamada\n`,
);

let tokenAdmin = "";
await medir("login painel (admin)", 5, async () => {
  const r = await chamar("/api/login", "POST", undefined, { login: "admin@bench.local", senha: "senha-bench-123" });
  tokenAdmin = r.dados.token;
  return r;
});
let tokenMoto = "";
await medir("login motoboy", 5, async () => {
  const r = await chamar("/api/login", "POST", undefined, { login: "61999990001", senha: "senha-bench-123" });
  tokenMoto = r.dados.token;
  return r;
});
await medir("GET /api/estado (refresh painel 8s)", 3, () => chamar("/api/estado", "GET", tokenAdmin));
await medir("GET /api/meu (refresh motoboy 8s)", 3, () => chamar("/api/meu", "GET", tokenMoto));
await medir("GET /api/estado v2 enxuto + gzip (fio)", 5, async () => {
  // http cru para medir os bytes comprimidos que trafegam de verdade
  // (fetch descomprime sozinho e esconderia o ganho).
  const bytes = await new Promise<number>((resolve, reject) => {
    httpGet(
      base + "/api/estado",
      {
        headers: {
          Authorization: `Bearer ${tokenAdmin}`,
          "X-RotaCerta-Estado": "2",
          "Accept-Encoding": "gzip",
        },
      },
      (res) => {
        let total = 0;
        res.on("data", (p: Buffer) => (total += p.length));
        res.on("end", () => resolve(total));
      },
    ).on("error", reject);
  });
  return { bytes };
});
await medir("GET /api/meu v2 enxuto", 5, () =>
  chamar("/api/meu", "GET", tokenMoto, undefined, { "X-RotaCerta-Estado": "2" }),
);
await medir("GET /painel (HTML, fio)", 5, async () => {
  const bytes = await new Promise<number>((resolve, reject) => {
    httpGet(base + "/painel", { headers: { "Accept-Encoding": "gzip" } }, (res) => {
      let total = 0;
      res.on("data", (p: Buffer) => (total += p.length));
      res.on("end", () => resolve(total));
    }).on("error", reject);
  });
  return { bytes };
});
await medir("POST /api/chat (mutação pequena)", 3, () =>
  chamar("/api/chat", "POST", tokenAdmin, { motoboyId: "moto-1", texto: "bench" }),
);
await medir("GET /api/saude", 5, () => chamar("/api/saude"));

// Despacho: 3 pedidos do iFood por clique (resposta percebida no painel)
let loteDespacho = 0;
await medir("POST /api/despachar (3 pedidos iFood)", 3, async () => {
  const ids = [0, 1, 2].map((i) => `ped-hoje-${loteDespacho * 3 + i}`);
  loteDespacho += 1;
  const r = await chamar("/api/despachar", "POST", tokenAdmin, {
    pedidoIds: ids, motoboyId: "moto-1",
  });
  if (r.status !== 200) throw new Error(`despacho ${r.status}: ${JSON.stringify(r.dados)}`);
  return r;
});

// iFood: ciclo com 5 pedidos novos (PLACED) e ciclo repetido (duplicados)
eventosPolling = Array.from({ length: 5 }, (_, i) => ({
  id: `ev-novo-${i}`, code: "PLACED", orderId: `ifood-novo-${i}`,
  merchantId: "merchant-bench", createdAt: new Date().toISOString(),
}));
chamadasIfood = 0;
await medir("iFood ciclo polling: 5 pedidos novos", 1, async () => {
  const r = await sincronizador.executarCiclo(Date.now(), { forcar: true });
  console.log(`   -> resumo ${JSON.stringify(r)} chamadasIfood=${chamadasIfood}`);
});
chamadasIfood = 0;
await medir("iFood ciclo polling: 5 duplicados", 1, async () => {
  const r = await sincronizador.executarCiclo(Date.now(), { forcar: true });
  console.log(`   -> resumo ${JSON.stringify(r)} chamadasIfood=${chamadasIfood}`);
});
eventosPolling = [];
chamadasIfood = 0;
await medir("iFood ciclo polling: sem eventos", 3, async () => {
  await sincronizador.executarCiclo(Date.now(), { forcar: true });
});

servidor.close();
await poolCru.end?.();
process.exit(0);

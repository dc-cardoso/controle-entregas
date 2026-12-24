// Regressões da auditoria geral de segurança/qualidade (2026-12-12):
// expurgo por loja, troca de senha temporária, merchantId no cadastro,
// cookie malformado, X-Forwarded-For forjado, domínio e validação iFood.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import * as dom from "../src/dominio.js";
import { criarServidor } from "../src/server.js";
import { bancoSeed, semearTeste} from "./seed.js";
import { decifrar, verificarSenha, Limitador } from "../src/seguranca.js";
import { hoje } from "../src/util.js";
import { normalizarEventoIfood } from "../src/ifood/ingestao.js";

process.env.TRUST_PROXY = "1";

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";

before(async () => {
  await db.migrar(pool);
  await semearTeste(pool);
  await new Promise<void>((r) => servidor.listen(0, r));
  base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
});
after(async () => {
  servidor.close();
  await pool.end?.();
});

async function chamar(
  caminho: string,
  { metodo = "GET", token, corpo, headers = {} }: {
    metodo?: string; token?: string; corpo?: unknown; headers?: Record<string, string>;
  } = {},
) {
  const r = await fetch(base + caminho, {
    method: metodo,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  return { status: r.status, dados: await r.json().catch(() => ({})), headers: r.headers };
}
const login = (usuario: string, senha: string, headers = {}) =>
  chamar("/api/login", { metodo: "POST", corpo: { login: usuario, senha }, headers });

test("auditoria: hoje() usa o dia civil de São Paulo, não UTC", () => {
  // 02:00 UTC = 23:00 do dia anterior em São Paulo.
  assert.equal(hoje(Date.parse("2026-12-13T02:00:00Z")), "2026-12-12");
  assert.equal(hoje(Date.parse("2026-12-13T12:00:00Z")), "2026-12-13");
});

test("auditoria: verificarSenha recusa parâmetros scrypt absurdos e senha gigante", () => {
  const salt = Buffer.alloc(16).toString("base64");
  const hash = Buffer.alloc(64).toString("base64");
  assert.equal(verificarSenha("qualquer123", `scrypt$1073741824$8$1${"$"}${salt}$${hash}`), false);
  assert.equal(verificarSenha("x".repeat(500), `scrypt$16384$8$1$${salt}$${hash}`), false);
  assert.equal(decifrar("v1.lixo"), "");
  assert.equal(decifrar("v1.."), "");
});

test("auditoria: Limitador poda chaves vencidas (memória limitada)", () => {
  const lim = new Limitador(1, 1000);
  for (let i = 0; i < 10_005; i++) lim.permitir(`ip-${i}`, 0);
  assert.equal(lim.permitir("nova", 2000), true);
});

test("auditoria: domínio — ordem de despacho continua, devolução não regride, tabela vazia recusa", () => {
  const b = bancoSeed();
  const m = b.motoboys[0];
  const [p1, p2] = b.pedidos;
  dom.despachar(b, [p1.id], m.id);
  dom.despachar(b, [p2.id], m.id);
  assert.equal(p1.ordemEntrega, 1);
  assert.equal(p2.ordemEntrega, 2, "segunda leva continua a sequência");
  assert.throws(() => dom.despachar(b, [p1.id, p1.id], m.id), /duplicidade|disponível/);
  dom.cancelarPedido(b, p1.id, "loja");
  assert.equal(p1.status, "devolucao_pendente");
  assert.throws(() => dom.cancelarPedido(b, p1.id, "loja"), /aguardando devolução/);
  assert.equal(p1.status, "devolucao_pendente", "não virou cancelado comum");
  b.loja.aberta = false;
  assert.throws(() => dom.atualizarTabela(b, [], []), /ao menos uma faixa/);
  assert.throws(
    () => dom.atualizarTabela(b, [{ ateKm: 3, valor: 7 }, { ateKm: 3, valor: 9 }], []),
    /mesmo raio/,
  );
  assert.throws(
    () => dom.atualizarTabela(b, [{ ateKm: 3, valor: 7 }],
      [{ nome: "X", lat: 999, lng: 0, raioKm: 1, valor: 5 }]),
    /localização válida/,
  );
  // Relatar localização de pedido entregue é recusado.
  dom.confirmarEntrega(b, p2.id, m.id, "1234");
  assert.throws(() => dom.relatarLocalizacaoErrada(b, p2.id, m.id, -15.8, -48.1), /em rota/);
  // Financeiro arredonda centavos e recusa NaN.
  assert.throws(() => dom.solicitarFinanceiro(b, m.id, "vale", Number.NaN), /positivo/);
  assert.equal(dom.solicitarFinanceiro(b, m.id, "vale", 10.005).valor, 10.01);
});

test("auditoria: evento iFood com data futura/inválida e campos gigantes é saneado", () => {
  const e = normalizarEventoIfood({
    id: "x".repeat(500), code: "PLC", orderId: "o".repeat(500),
    merchantId: "m".repeat(500), createdAt: "2999-01-01T00:00:00Z",
  });
  assert.ok(e);
  assert.ok(e.id.length <= 128 && e.orderId.length <= 80 && (e.merchantId ?? "").length <= 80);
  assert.equal(e.createdAt, null);
});

test("auditoria: cookie malformado responde 401, não 500", async () => {
  const r = await chamar("/api/estado", { headers: { Cookie: "rotacerta_sessao=%E0%A4%A" } });
  assert.equal(r.status, 401);
});

test("auditoria: cadastro público valida merchantId (formato e duplicidade)", async () => {
  const invalido = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
      nomeLoja: "Loja Auditoria", nomeAdmin: "Admin", emailAdmin: "auditoria@loja.example",
      senhaAdmin: "senha-forte-123", lat: -15.8, lng: -48.1, ifoodMerchantId: "id com espaço!",
    },
  });
  assert.equal(invalido.status, 400);
  const ok = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
      nomeLoja: "Loja Auditoria", nomeAdmin: "Admin", emailAdmin: "auditoria@loja.example",
      senhaAdmin: "senha-forte-123", lat: -15.8, lng: -48.1, ifoodMerchantId: "merchant-auditoria-1",
    },
  });
  assert.equal(ok.status, 201);
  const dup = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
      nomeLoja: "Outra", nomeAdmin: "Admin", emailAdmin: "outra@loja.example",
      senhaAdmin: "senha-forte-123", lat: -15.8, lng: -48.1, ifoodMerchantId: "merchant-auditoria-1",
    },
  });
  assert.equal(dup.status, 409);
});

test("auditoria: senha temporária não pode virar a definitiva igual", async () => {
  const admin = await login("admin@loja.demo", "admin123");
  const criado = await chamar("/api/usuarios", {
    metodo: "POST", token: admin.dados.token,
    corpo: {
      nome: "Admin Auditoria", login: "extra@auditoria.example",
      perfil: "administrador", senhaTemporaria: "temporaria123", senhaConfirmacao: "admin123",
    },
  });
  assert.equal(criado.status, 201, JSON.stringify(criado.dados));
  const primeiro = await login("extra@auditoria.example", "temporaria123");
  assert.equal(primeiro.dados.trocarSenhaObrigatoria, true);
  const igual = await chamar("/api/minha-senha", {
    metodo: "POST", token: primeiro.dados.token,
    corpo: { senhaAtual: "temporaria123", novaSenha: "temporaria123" },
  });
  assert.equal(igual.status, 400);
  assert.match(igual.dados.erro, /diferente da temporária/);
  const nova = await chamar("/api/minha-senha", {
    metodo: "POST", token: primeiro.dados.token,
    corpo: { senhaAtual: "temporaria123", novaSenha: "minha-senha-456" },
  });
  assert.equal(nova.status, 200);
});

test("auditoria: exportação é auditada e não leva código de devolução", async () => {
  const admin = await login("admin@loja.demo", "admin123");
  const exp = await chamar("/api/admin/exportar", {
    metodo: "POST", token: admin.dados.token, corpo: { senhaConfirmacao: "admin123" },
  });
  assert.equal(exp.status, 200);
  for (const p of exp.dados.pedidos) {
    assert.ok(!("codigoDevolucao" in p) && !("localizador" in p));
  }
  const { rows } = await pool.query(
    "SELECT acao FROM auditoria WHERE acao = 'lgpd.exportacao'",
  );
  assert.ok(rows.length >= 1);
});

test("auditoria: expurgo do admin só afeta a própria loja", async () => {
  const antiga = new Date(Date.now() - 200 * 24 * 3600_000).toISOString();
  const lojas = (await pool.query("SELECT id FROM lojas ORDER BY criada_em")).rows;
  assert.ok(lojas.length >= 2);
  for (const loja of lojas) {
    await pool.query(
      `INSERT INTO mensagens (id, loja_id, motoboy_id, de, autor_nome, texto, criado_em)
       VALUES ($1,$2,'m-x','loja','Teste','antiga',$3)`,
      [`msg-${loja.id}`, loja.id, antiga],
    );
  }
  const alvo = lojas[0].id;
  await db.expurgarDadosAntigos(pool, 90, 180, alvo);
  const restantes = (await pool.query(
    "SELECT loja_id FROM mensagens WHERE texto = 'antiga'",
  )).rows;
  assert.ok(!restantes.some((r) => r.loja_id === alvo), "mensagem da loja expurgada");
  assert.ok(restantes.length >= 1, "mensagem de outra loja preservada");
});

test("auditoria: X-Forwarded-For forjado não fura o bloqueio de login", async () => {
  // Primeiro endereço rotativo (forjado), último fixo (proxy confiável).
  for (let i = 0; i < 5; i++) {
    const r = await login("ninguem@loja.example", "senha-errada-123", {
      "X-Forwarded-For": `10.0.0.${i}, 203.0.113.9`,
    });
    assert.equal(r.status, 401);
  }
  const bloqueado = await login("ninguem@loja.example", "senha-errada-123", {
    "X-Forwarded-For": "10.9.9.9, 203.0.113.9",
  });
  assert.equal(bloqueado.status, 429);
});

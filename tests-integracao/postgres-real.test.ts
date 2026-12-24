// Integração com PostgreSQL REAL (container no CI) — o pg-mem da suíte
// rápida pode divergir do banco de verdade (advisory lock, constraints,
// concorrência, tipos). Aqui: migrations do zero, constraints,
// isolamento multi-loja, concorrência básica na trava da loja e
// idempotência por índice único.
//
// Roda SÓ com DATABASE_URL_TESTE local de teste +
// CONFIRMO_RESET_BANCO_TESTE=1 (guardas em guarda-banco-teste.ts):
// a suíte apaga e recria o schema public. Sem as variáveis, falha de
// propósito — nunca "passa" pulando. DATABASE_URL não é fallback.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import * as db from "../src/db.js";
import * as dom from "../src/dominio.js";
import { bancoSeed } from "../tests/seed.js";
import { agora, novoId } from "../src/util.js";
import {
  descricaoDestinoBancoTeste, validarDestinoBancoTeste,
} from "./guarda-banco-teste.js";

// Guardas (TEST-01, guarda-banco-teste.ts): DATABASE_URL_TESTE própria
// sem fallback, CONFIRMO_RESET_BANCO_TESTE=1, host local estrito, nome
// de banco de teste estrito — tudo conferido antes de conectar, e o
// destino (sem credenciais) impresso antes do DROP.
const destino = validarDestinoBancoTeste();
const url = destino.url;
console.log(descricaoDestinoBancoTeste(destino));

const pool = new pg.Pool({ connectionString: url, max: 10 }) as unknown as db.PoolMinimo;
const LOJA_A = "loja-pg-a";
const LOJA_B = "loja-pg-b";

function seedLoja(id: string, sufixo: string) {
  const b = bancoSeed();
  b.loja.id = id;
  b.loja.nome = `Loja PG ${sufixo} (fictícia)`;
  for (const u of b.usuarios) {
    u.lojaId = id;
    u.login = u.login.includes("@") ? u.login.replace("@", `-${sufixo}@`) : `${u.login}${sufixo === "a" ? "1" : "2"}`;
  }
  return b;
}

before(async () => {
  await pool.query("DROP SCHEMA public CASCADE");
  await pool.query("CREATE SCHEMA public");
});

after(async () => {
  await pool.end?.();
});

test("postgres real: migrations do zero e reaplicação idempotente", async () => {
  await db.migrar(pool);
  const primeira = await pool.query(
    "SELECT COUNT(*)::int AS n, MAX(versao)::int AS max FROM schema_migracoes",
  );
  assert.equal(primeira.rows[0].n, db.MIGRACOES.length);
  assert.equal(primeira.rows[0].max, db.MIGRACOES[db.MIGRACOES.length - 1].versao);
  await db.migrar(pool);
  const segunda = await pool.query("SELECT COUNT(*)::int AS n FROM schema_migracoes");
  assert.equal(segunda.rows[0].n, db.MIGRACOES.length, "migrar de novo não duplica");
});

test("postgres real: isolamento multi-loja no banco de verdade", async () => {
  await db.emTransacao(pool, async (tx) => {
    await db.salvarLoja(tx, seedLoja(LOJA_A, "a"));
    await db.salvarLoja(tx, seedLoja(LOJA_B, "b"));
  });
  const a = await db.carregarLoja(pool, LOJA_A);
  const b = await db.carregarLoja(pool, LOJA_B);
  assert.ok(a && b);
  assert.equal(a.loja.id, LOJA_A);
  assert.equal(b.loja.id, LOJA_B);
  assert.ok(a.pedidos.length > 0 && b.pedidos.length > 0);
  const codigosA = new Set(a.pedidos.map((p) => p.id));
  assert.ok(b.pedidos.every((p) => !codigosA.has(p.id)), "pedido de uma loja não vaza para a outra");
  const linhas = await pool.query(
    "SELECT loja_id, COUNT(*)::int AS n FROM pedidos GROUP BY loja_id ORDER BY loja_id",
  );
  assert.deepEqual(
    linhas.rows.map((r: any) => [r.loja_id, r.n]),
    [[LOJA_A, a.pedidos.length], [LOJA_B, b.pedidos.length]],
  );
});

test("postgres real: constraints (unique, check, FK) valem de verdade", async () => {
  const loginExistente = (await pool.query(
    "SELECT login FROM usuarios WHERE loja_id = $1 LIMIT 1", [LOJA_A],
  )).rows[0].login;
  await assert.rejects(
    pool.query(
      "INSERT INTO usuarios (id, loja_id, nome, login, senha_hash, perfil, criado_em) VALUES ($1,$2,'X',$3,'x','administrador',$4)",
      [novoId(), LOJA_A, loginExistente, agora()],
    ),
    (e: any) => e.code === "23505",
    "login duplicado viola UNIQUE",
  );
  await assert.rejects(
    pool.query(
      "INSERT INTO usuarios (id, loja_id, nome, login, senha_hash, perfil, criado_em) VALUES ($1,$2,'X',$3,'x','perfil-invalido',$4)",
      [novoId(), LOJA_A, `invalido-${novoId()}@teste`, agora()],
    ),
    (e: any) => e.code === "23514",
    "perfil fora da lista viola CHECK",
  );
  await assert.rejects(
    pool.query(
      "INSERT INTO usuarios (id, loja_id, nome, login, senha_hash, perfil, criado_em) VALUES ($1,'loja-que-nao-existe','X',$2,'x','administrador',$3)",
      [novoId(), `orfao-${novoId()}@teste`, agora()],
    ),
    (e: any) => e.code === "23503",
    "loja inexistente viola FK",
  );
});

test("postgres real: concorrência na mesma loja não perde lançamento", async () => {
  const antes = await db.carregarLoja(pool, LOJA_A);
  const motoboyId = antes!.motoboys[0].id;
  const N = 10;
  await Promise.all(
    Array.from({ length: N }, (_, i) =>
      db.comLoja(pool, LOJA_A, (b) => {
        b.lancamentos.push({
          id: novoId(), motoboyId, tipo: "taxa_entrega", valor: 1,
          descricao: `concorrência ${i}`, criadoEm: agora(), autor: "teste",
        });
      }),
    ),
  );
  const depois = await db.carregarLoja(pool, LOJA_A);
  const meus = depois!.lancamentos.filter((l) => l.descricao.startsWith("concorrência "));
  assert.equal(meus.length, N, "trava da loja serializa: nenhum lançamento some");
  assert.equal(meus.reduce((s, l) => s + l.valor, 0), N);
  const outra = await db.carregarLoja(pool, LOJA_B);
  assert.equal(
    outra!.lancamentos.filter((l) => l.descricao.startsWith("concorrência ")).length, 0,
    "loja B não recebe lançamento da A",
  );
});

test("postgres real: idempotência do pagamento por índice único", async () => {
  const chave = `teste-${novoId()}`;
  const inserir = () => pool.query(
    `INSERT INTO pagamentos_assinatura
       (id, loja_id, valor, forma_pagamento, periodo_inicio, periodo_fim,
        registrado_por, registrado_em, chave_idempotencia)
     VALUES ($1,$2,100,'pix',$3,$4,'teste',$3,$5)`,
    [novoId(), LOJA_A, agora(), agora(), chave],
  );
  await inserir();
  await assert.rejects(inserir(), (e: any) => e.code === "23505",
    "mesma chave de idempotência não grava duas vezes");
  const { rows } = await pool.query(
    "SELECT COUNT(*)::int AS n FROM pagamentos_assinatura WHERE chave_idempotencia = $1",
    [chave],
  );
  assert.equal(rows[0].n, 1);
});

test("postgres real: corrida despacho x despacho x CHEGUEI não duplica", async () => {
  const antes = await db.carregarLoja(pool, LOJA_A);
  const pedido = antes!.pedidos.find((p) => p.status === "pronto")!;
  const motoboyId = antes!.motoboys[0].id;
  // Dois despachos simultâneos do mesmo pedido: a trava da loja
  // (FOR UPDATE) serializa — um vence, o outro recusa no domínio.
  const resultados = await Promise.allSettled([1, 2].map(() =>
    db.comLoja(pool, LOJA_A, (b) => dom.despachar(b, [pedido.id], motoboyId))));
  assert.equal(resultados.filter((r) => r.status === "fulfilled").length, 1,
    "só um despacho vence a corrida");
  assert.equal(resultados.filter((r) => r.status === "rejected").length, 1);
  // CHEGUEI simultâneo repetido: idempotente, sem duplicar efeito.
  await Promise.all([1, 2, 3].map(() =>
    db.comLoja(pool, LOJA_A, (b) => dom.registrarChegada(b, pedido.id, motoboyId))));
  const depois = await db.carregarLoja(pool, LOJA_A);
  const p = depois!.pedidos.find((x) => x.id === pedido.id)!;
  assert.equal(p.status, "despachado");
  assert.equal(p.motoboyId, motoboyId);
  assert.ok(p.logistica?.chegouEm, "chegada registrada uma vez");
  assert.equal(
    depois!.lancamentos.filter(
      (l) => l.pedidoId === pedido.id && l.tipo === "taxa_entrega").length,
    0, "nenhuma taxa duplicada antes da entrega");
});

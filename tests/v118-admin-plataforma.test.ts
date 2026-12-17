// v1.18 — senha do administrador da plataforma não entrava: variável
// colada com espaços/aspas gravava hash de outra senha, e trocar a
// variável depois não tinha efeito (sem aviso). Correções provadas:
// normalização das pontas, aviso no log quando a variável difere da
// gravada, REDEFINIR aceitando 1/true/sim e login com espaços/caixa.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";

process.env.IFOOD_WEBHOOK_SECRET = "segredo-de-teste-v118";
delete process.env.CADASTRO_PUBLICO_LOJAS;
delete process.env.PERMITIR_CADASTRO_LOJAS;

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

async function loginPlataforma(login: string, senha: string) {
  const r = await fetch(base + "/api/plataforma/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-RotaCerta": "1" },
    body: JSON.stringify({ login, senha }),
  });
  return { status: r.status, dados: await r.json().catch(() => ({})) };
}

test("normalização: espaços/quebras e aspas envolventes saem, miolo fica", () => {
  assert.equal(db.normalizarValorAmbiente('  "senha123"  '), "senha123");
  assert.equal(db.normalizarValorAmbiente("\n'senha123'\r\n"), "senha123");
  assert.equal(db.normalizarValorAmbiente("  senha com espaços  "), "senha com espaços");
  assert.equal(db.normalizarValorAmbiente('"senha'), '"senha'); // aspa só de um lado: intacta
  assert.equal(db.normalizarValorAmbiente("   "), "");
  assert.equal(db.redefinicaoSolicitada({ PLATAFORMA_ADMIN_REDEFINIR: "1" }), true);
  assert.equal(db.redefinicaoSolicitada({ PLATAFORMA_ADMIN_REDEFINIR: " TRUE " }), true);
  assert.equal(db.redefinicaoSolicitada({ PLATAFORMA_ADMIN_REDEFINIR: "Sim" }), true);
  assert.equal(db.redefinicaoSolicitada({ PLATAFORMA_ADMIN_REDEFINIR: "0" }), false);
  assert.equal(db.redefinicaoSolicitada({}), false);
});

test("bootstrap com espaços/aspas na variável: entra com a senha limpa", async () => {
  const env = {
    PLATAFORMA_ADMIN_USUARIO: '  "Daniel@RotaCerta.com"  ',
    PLATAFORMA_ADMIN_SENHA: '\n  "senhaPlataforma123"  ',
    PLATAFORMA_ADMIN_NOME: "Daniel",
  };
  assert.equal(await db.garantirAdminPlataforma(pool, env), "criado");
  const ok = await loginPlataforma("daniel@rotacerta.com", "senhaPlataforma123");
  assert.equal(ok.status, 200);
  // Login digitado com espaços e maiúsculas também entra.
  const ok2 = await loginPlataforma("  DANIEL@ROTACERTA.COM ", "senhaPlataforma123");
  assert.equal(ok2.status, 200);
  // Senha errada: 401 genérico, sem dizer o que errou.
  const errada = await loginPlataforma("daniel@rotacerta.com", "senhaErrada123");
  assert.equal(errada.status, 401);
  assert.equal(errada.dados.erro, "Login ou senha incorretos");
});

test("trocar a variável sem REDEFINIR não muda a senha e avisa no log", async () => {
  const avisos: string[] = [];
  const warnOriginal = console.warn;
  console.warn = (...args: unknown[]) => avisos.push(args.join(" "));
  try {
    const r = await db.garantirAdminPlataforma(pool, {
      PLATAFORMA_ADMIN_USUARIO: "daniel@rotacerta.com",
      PLATAFORMA_ADMIN_SENHA: "outraSenha456",
    });
    assert.equal(r, "existente");
  } finally {
    console.warn = warnOriginal;
  }
  assert.equal(avisos.length, 1);
  assert.match(avisos[0], /PLATAFORMA_ADMIN_SENHA difere da senha gravada/);
  assert.match(avisos[0], /PLATAFORMA_ADMIN_REDEFINIR=1/);
  assert.ok(!avisos[0].includes("outraSenha456"), "log nunca registra a senha");
  // A senha nova da variável NÃO entra; a gravada continua valendo.
  assert.equal((await loginPlataforma("daniel@rotacerta.com", "outraSenha456")).status, 401);
  assert.equal((await loginPlataforma("daniel@rotacerta.com", "senhaPlataforma123")).status, 200);
});

test("variável igual à gravada não gera aviso", async () => {
  const avisos: string[] = [];
  const warnOriginal = console.warn;
  console.warn = (...args: unknown[]) => avisos.push(args.join(" "));
  try {
    const r = await db.garantirAdminPlataforma(pool, {
      PLATAFORMA_ADMIN_USUARIO: "daniel@rotacerta.com",
      PLATAFORMA_ADMIN_SENHA: ' "senhaPlataforma123" ',
    });
    assert.equal(r, "existente");
  } finally {
    console.warn = warnOriginal;
  }
  assert.equal(avisos.length, 0);
});

test("REDEFINIR=true redefine (senha com aspas simples) e revoga sessões", async () => {
  const antes = await loginPlataforma("daniel@rotacerta.com", "senhaPlataforma123");
  assert.equal(antes.status, 200);
  const tokenAntigo = antes.dados.token;
  const r = await db.garantirAdminPlataforma(pool, {
    PLATAFORMA_ADMIN_USUARIO: "daniel@rotacerta.com",
    PLATAFORMA_ADMIN_SENHA: "  'novaSenha789'  ",
    PLATAFORMA_ADMIN_REDEFINIR: "true",
  });
  assert.equal(r, "redefinido");
  // Sessão antiga derrubada.
  const estado = await fetch(base + "/api/plataforma/estado", {
    headers: { Authorization: `Bearer ${tokenAntigo}`, "X-RotaCerta": "1" },
  });
  assert.equal(estado.status, 401);
  // Senha antiga não entra mais; a nova (limpa) entra.
  assert.equal((await loginPlataforma("daniel@rotacerta.com", "senhaPlataforma123")).status, 401);
  assert.equal((await loginPlataforma("daniel@rotacerta.com", "novaSenha789")).status, 200);
});

test("REDEFINIR=sim também redefine", async () => {
  const r = await db.garantirAdminPlataforma(pool, {
    PLATAFORMA_ADMIN_USUARIO: "daniel@rotacerta.com",
    PLATAFORMA_ADMIN_SENHA: "senhaFinal000",
    PLATAFORMA_ADMIN_REDEFINIR: "sim",
  });
  assert.equal(r, "redefinido");
  assert.equal((await loginPlataforma("daniel@rotacerta.com", "senhaFinal000")).status, 200);
});

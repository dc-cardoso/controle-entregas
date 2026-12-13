// Senha temporária DIGITADA por quem cadastra (motoboy e usuários da loja):
// formulário tem o campo, primeiro login obriga a troca, reset pelo painel
// digita uma nova temporária e derruba as sessões. Nada de senha gerada
// automaticamente para motoboy/usuário, nada de senha em log/auditoria.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";
let tokenAdmin = "";

before(async () => {
  await db.migrar(pool);
  await new Promise<void>((r) => servidor.listen(0, r));
  base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
  const cadastro = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: {
      nomeLoja: "Loja Senha Temp (teste)", nomeAdmin: "Admin Temp",
      emailAdmin: "admin@senha-temp.example", senhaAdmin: "senha-forte-123",
      lat: -15.82, lng: -48.11,
    },
  });
  assert.equal(cadastro.status, 201, JSON.stringify(cadastro.dados));
  tokenAdmin = cadastro.dados.token;
});
after(async () => {
  servidor.close();
  await pool.end?.();
});

async function chamar(
  caminho: string,
  { metodo = "GET", token, corpo }: { metodo?: string; token?: string; corpo?: unknown } = {},
) {
  const r = await fetch(base + caminho, {
    method: metodo,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  return { status: r.status, dados: await r.json().catch(() => ({})) };
}
const login = (usuario: string, senha: string) =>
  chamar("/api/login", { metodo: "POST", corpo: { login: usuario, senha } });

test("cadastrar motoboy sem senha temporária: erro aponta o campo, não cria", async () => {
  const sem = await chamar("/api/motoboys", {
    metodo: "POST", token: tokenAdmin,
    corpo: { nome: "Motoboy Sem Senha", telefone: "61977770001", placa: "ABC1D23", diaria: 80 },
  });
  assert.equal(sem.status, 400);
  assert.match(sem.dados.erro, /senha temporária/i);
  assert.match(sem.dados.erro, /campo "Senha temporária"/);

  const fraca = await chamar("/api/motoboys", {
    metodo: "POST", token: tokenAdmin,
    corpo: {
      nome: "Motoboy Senha Fraca", telefone: "61977770001", placa: "ABC1D23",
      diaria: 80, senhaTemporaria: "abc123",
    },
  });
  assert.equal(fraca.status, 400);
  assert.match(fraca.dados.erro, /10 e 128/);
});

test("motoboy: temporária digitada, troca obrigatória no 1º login, depois opera", async () => {
  const criado = await chamar("/api/motoboys", {
    metodo: "POST", token: tokenAdmin,
    corpo: {
      nome: "Motoboy Temp", telefone: "61977770002", placa: "XYZ9K87",
      cpf: "11144477735", diaria: 80, senhaTemporaria: "temp-digitada-1",
    },
  });
  assert.equal(criado.status, 201, JSON.stringify(criado.dados));
  assert.equal(criado.dados.login, "61977770002");
  // A resposta NÃO devolve senha nenhuma (quem digitou já sabe).
  assert.ok(!JSON.stringify(criado.dados).includes("temp-digitada-1"));
  const motoboyId = criado.dados.motoboy.id;

  const primeiro = await login("61977770002", "temp-digitada-1");
  assert.equal(primeiro.status, 200);
  assert.equal(primeiro.dados.trocarSenhaObrigatoria, true);
  // Bloqueado até trocar:
  const bloqueado = await chamar("/api/meu", { token: primeiro.dados.token });
  assert.equal(bloqueado.status, 403);
  assert.equal(bloqueado.dados.trocarSenhaObrigatoria, true);

  const troca = await chamar("/api/minha-senha", {
    metodo: "POST", token: primeiro.dados.token,
    corpo: { senhaAtual: "temp-digitada-1", novaSenha: "senha-do-motoboy-2" },
  });
  assert.equal(troca.status, 200);
  const meu = await chamar("/api/meu", { token: troca.dados.token });
  assert.equal(meu.status, 200);
  // Temporária antiga não entra mais; a nova entra sem obrigar troca.
  assert.equal((await login("61977770002", "temp-digitada-1")).status, 401);
  const segundo = await login("61977770002", "senha-do-motoboy-2");
  assert.equal(segundo.status, 200);
  assert.equal(segundo.dados.trocarSenhaObrigatoria, false);

  // Reset pelo painel: nova temporária digitada, sessões caem, troca de novo.
  const reset = await chamar(`/api/motoboys/${motoboyId}/redefinir-senha`, {
    metodo: "POST", token: tokenAdmin,
    corpo: { senhaTemporaria: "nova-temp-999" },
  });
  assert.equal(reset.status, 200, JSON.stringify(reset.dados));
  assert.ok(!JSON.stringify(reset.dados).includes("nova-temp-999"));
  assert.ok(reset.dados.revogadas >= 1);
  assert.equal((await chamar("/api/meu", { token: segundo.dados.token })).status, 401);
  assert.equal((await login("61977770002", "senha-do-motoboy-2")).status, 401);
  const aposReset = await login("61977770002", "nova-temp-999");
  assert.equal(aposReset.status, 200);
  assert.equal(aposReset.dados.trocarSenhaObrigatoria, true);

  // Reset com temporária fraca é recusado apontando o campo.
  const resetFraco = await chamar(`/api/motoboys/${motoboyId}/redefinir-senha`, {
    metodo: "POST", token: tokenAdmin, corpo: { senhaTemporaria: "123" },
  });
  assert.equal(resetFraco.status, 400);
  assert.match(resetFraco.dados.erro, /campo "Senha temporária"/);
});

test("usuário da loja (despachante): temporária digitada, troca e reset idem", async () => {
  const sem = await chamar("/api/usuarios", {
    metodo: "POST", token: tokenAdmin,
    corpo: { nome: "Despacho Temp", login: "desp@senha-temp.example", perfil: "despachante" },
  });
  assert.equal(sem.status, 400);
  assert.match(sem.dados.erro, /campo "Senha temporária"/);

  const criado = await chamar("/api/usuarios", {
    metodo: "POST", token: tokenAdmin,
    corpo: {
      nome: "Despacho Temp", login: "desp@senha-temp.example",
      perfil: "despachante", senhaTemporaria: "temp-desp-123",
    },
  });
  assert.equal(criado.status, 201, JSON.stringify(criado.dados));
  assert.ok(!JSON.stringify(criado.dados).includes("temp-desp-123"));

  const primeiro = await login("desp@senha-temp.example", "temp-desp-123");
  assert.equal(primeiro.dados.trocarSenhaObrigatoria, true);
  assert.equal((await chamar("/api/estado", { token: primeiro.dados.token })).status, 403);
  const troca = await chamar("/api/minha-senha", {
    metodo: "POST", token: primeiro.dados.token,
    corpo: { senhaAtual: "temp-desp-123", novaSenha: "senha-desp-456" },
  });
  assert.equal((await chamar("/api/estado", { token: troca.dados.token })).status, 200);

  const reset = await chamar(`/api/usuarios/${criado.dados.usuario.id}/redefinir-senha`, {
    metodo: "POST", token: tokenAdmin, corpo: { senhaTemporaria: "temp-desp-789" },
  });
  assert.equal(reset.status, 200);
  assert.equal((await chamar("/api/estado", { token: troca.dados.token })).status, 401);
  const aposReset = await login("desp@senha-temp.example", "temp-desp-789");
  assert.equal(aposReset.dados.trocarSenhaObrigatoria, true);
});

test("auditoria nunca contém a senha temporária nem a definitiva", async () => {
  const { rows } = await pool.query("SELECT acao, detalhe FROM auditoria");
  const tudo = JSON.stringify(rows);
  for (const segredo of [
    "temp-digitada-1", "senha-do-motoboy-2", "nova-temp-999",
    "temp-desp-123", "senha-desp-456", "temp-desp-789",
  ]) {
    assert.ok(!tudo.includes(segredo), `auditoria vazou ${segredo}`);
  }
  assert.ok(rows.some((r: any) => r.acao === "motoboy.senha_redefinida"));
  assert.ok(rows.some((r: any) => r.acao === "usuario.senha_redefinida"));
});

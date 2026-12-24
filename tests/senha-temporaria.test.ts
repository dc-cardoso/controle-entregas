// Senha temporária: administrador da loja criado com temporária digitada
// (troca obrigatória). Motoboy define a própria senha no cadastro único;
// reset dele é só pelo suporte da plataforma (D7), com temporária gerada,
// troca obrigatória e sessões derrubadas. Nada de senha em log/auditoria.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";
import { vincularMotoboyTeste } from "./seed.js";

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
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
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

test("loja não cadastra motoboy nem define senha dele", async () => {
  const tentativa = await chamar("/api/motoboys", {
    metodo: "POST", token: tokenAdmin,
    corpo: { nome: "Motoboy Sem Senha", telefone: "61977770001", placa: "ABC1D23",
      diaria: 80, senhaTemporaria: "temporaria123" },
  });
  assert.equal(tentativa.status, 400);
  assert.match(tentativa.dados.erro, /código identificador/);
});

test("motoboy: senha própria no cadastro; reset só pelo suporte", async () => {
  const moto = await vincularMotoboyTeste(chamar, tokenAdmin, {
    nome: "Motoboy Temp", telefone: "61977770002", senha: "senha-do-motoboy-2",
    cpfBase: "111444777", placa: "XYZ9K87", diaria: 80,
  });
  const primeiro = await login("61977770002", "senha-do-motoboy-2");
  assert.equal(primeiro.status, 200);
  assert.equal(primeiro.dados.trocarSenhaObrigatoria, false);
  assert.equal((await chamar("/api/meu", { token: primeiro.dados.token })).status, 200);
  // Loja não reseta.
  const resetLoja = await chamar(`/api/motoboys/${moto.id}/redefinir-senha`, {
    metodo: "POST", token: tokenAdmin, corpo: { senhaTemporaria: "nova-temp-999" },
  });
  assert.equal(resetLoja.status, 403);
  // Suporte da plataforma reseta com temporária gerada (mostrada uma vez).
  await db.garantirAdminPlataforma(pool, {
    PLATAFORMA_ADMIN_USUARIO: "suporte@rotacerta.example",
    PLATAFORMA_ADMIN_SENHA: "senha-suporte-123",
    PLATAFORMA_ADMIN_NOME: "Suporte",
  });
  const plat = await chamar("/api/plataforma/login", {
    metodo: "POST",
    corpo: { login: "suporte@rotacerta.example", senha: "senha-suporte-123" },
  });
  const reset = await chamar(`/api/plataforma/motoboys/${moto.contaId}/redefinir-senha`, {
    metodo: "POST", token: plat.dados.token,
    corpo: { senhaConfirmacao: "senha-suporte-123" },
  });
  assert.equal(reset.status, 200, JSON.stringify(reset.dados));
  assert.ok(reset.dados.senhaTemporaria);
  assert.equal((await chamar("/api/meu", { token: primeiro.dados.token })).status, 401);
  const aposReset = await login("61977770002", reset.dados.senhaTemporaria);
  assert.equal(aposReset.status, 200);
  assert.equal(aposReset.dados.trocarSenhaObrigatoria, true);
  assert.equal((await chamar("/api/meu", { token: aposReset.dados.token })).status, 403);
  const troca = await chamar("/api/motoboy/minha-senha", {
    metodo: "POST", token: aposReset.dados.token,
    corpo: { senhaAtual: reset.dados.senhaTemporaria, novaSenha: "senha-nova-456" },
  });
  assert.equal(troca.status, 200);
  assert.equal((await chamar("/api/meu", { token: troca.dados.token })).status, 200);
});

test("usuário da loja (administrador): temporária digitada, troca e reset", async () => {
  const sem = await chamar("/api/usuarios", {
    metodo: "POST", token: tokenAdmin,
    corpo: { nome: "Admin Temp", login: "extra@senha-temp.example", perfil: "administrador", senhaConfirmacao: "senha-forte-123" },
  });
  assert.equal(sem.status, 400);
  assert.match(sem.dados.erro, /campo "Senha temporária"/);
  const criado = await chamar("/api/usuarios", {
    metodo: "POST", token: tokenAdmin,
    corpo: {
      nome: "Admin Temp", login: "extra@senha-temp.example",
      perfil: "administrador", senhaTemporaria: "temp-admin-123", senhaConfirmacao: "senha-forte-123",
    },
  });
  assert.equal(criado.status, 201, JSON.stringify(criado.dados));
  assert.ok(!JSON.stringify(criado.dados).includes("temp-admin-123"));
  const primeiro = await login("extra@senha-temp.example", "temp-admin-123");
  assert.equal(primeiro.dados.trocarSenhaObrigatoria, true);
  assert.equal((await chamar("/api/estado", { token: primeiro.dados.token })).status, 403);
  const troca = await chamar("/api/minha-senha", {
    metodo: "POST", token: primeiro.dados.token,
    corpo: { senhaAtual: "temp-admin-123", novaSenha: "senha-admin-456" },
  });
  assert.equal((await chamar("/api/estado", { token: troca.dados.token })).status, 200);
  const reset = await chamar(`/api/usuarios/${criado.dados.usuario.id}/redefinir-senha`, {
    metodo: "POST", token: tokenAdmin, corpo: { senhaTemporaria: "temp-admin-789", senhaConfirmacao: "senha-forte-123" },
  });
  assert.equal(reset.status, 200);
  assert.equal((await chamar("/api/estado", { token: troca.dados.token })).status, 401);
  const aposReset = await login("extra@senha-temp.example", "temp-admin-789");
  assert.equal(aposReset.dados.trocarSenhaObrigatoria, true);
});

test("auditoria nunca contém a senha temporária nem a definitiva", async () => {
  const { rows } = await pool.query("SELECT acao, detalhe FROM auditoria");
  const tudo = JSON.stringify(rows);
  for (const segredo of [
    "senha-do-motoboy-2", "nova-temp-999", "senha-nova-456",
    "temp-admin-123", "senha-admin-456", "temp-admin-789",
  ]) {
    assert.ok(!tudo.includes(segredo), `auditoria vazou ${segredo}`);
  }
  assert.ok(rows.some((r: any) => r.acao === "plataforma.motoboy_senha_redefinida"));
  assert.ok(rows.some((r: any) => r.acao === "usuario.senha_redefinida"));
});

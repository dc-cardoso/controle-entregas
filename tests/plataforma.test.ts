// Testes do painel da plataforma (superadministrador): bootstrap por
// variáveis de ambiente, isolamento total das lojas, provisionamento com
// senha temporária, ativar/desativar loja e gestão de administradores.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";

process.env.IFOOD_WEBHOOK_SECRET = "segredo-webhook-teste";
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

async function chamar(
  caminho: string,
  { metodo = "GET", token, corpo, cookie }: {
    metodo?: string;
    token?: string;
    corpo?: unknown;
    cookie?: string;
  } = {},
) {
  const r = await fetch(base + caminho, {
    method: metodo,
    headers: {
      "Content-Type": "application/json",
      "X-RotaCerta": "1",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  const dados = await r.json().catch(() => ({}));
  return { status: r.status, dados, headers: r.headers };
}
const loginLoja = (login: string, senha: string) =>
  chamar("/api/login", { metodo: "POST", corpo: { login, senha } });
const loginPlataforma = (login: string, senha: string) =>
  chamar("/api/plataforma/login", { metodo: "POST", corpo: { login, senha } });

let lojaA = "";
let tokenAdminA = "";
let tokenPlat = "";
let lojaB = "";
let tokenAdminB = "";
let adminExtraA = "";
let senhaTempExtraA = "";

test("antes do superadmin: cadastro público aberto e loja nasce pelo painel", async () => {
  const cfg = await chamar("/api/config-publica");
  assert.equal(cfg.dados.cadastroLojasAberto, true);
  const r = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
      nomeLoja: "Loja A", nomeAdmin: "Ana", emailAdmin: "ana@lojaa.com",
      senhaAdmin: "senhaForte123", lat: -15.82, lng: -48.1,
    },
  });
  assert.equal(r.status, 201);
  lojaA = r.dados.lojaId;
  tokenAdminA = r.dados.token;
});

test("bootstrap: sem variáveis nada é criado; com variáveis cria só o hash", async () => {
  assert.equal(await db.garantirAdminPlataforma(pool, {}), "sem-variaveis");
  assert.equal(await db.existeAdminPlataforma(pool), false);
  const env = {
    PLATAFORMA_ADMIN_USUARIO: "Daniel@RotaCerta.com",
    PLATAFORMA_ADMIN_SENHA: "senhaPlataforma123",
    PLATAFORMA_ADMIN_NOME: "Daniel",
  };
  assert.equal(await db.garantirAdminPlataforma(pool, env), "criado");
  const { rows } = await pool.query("SELECT senha_hash FROM plataforma_admins");
  assert.match(rows[0].senha_hash, /^scrypt\$/);
  assert.ok(!rows[0].senha_hash.includes("senhaPlataforma123"));
});

test("com superadmin, cadastro público fecha (lojas só pela plataforma)", async () => {
  const cfg = await chamar("/api/config-publica");
  assert.equal(cfg.dados.cadastroLojasAberto, false);
  const r = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
      nomeLoja: "Loja Pirata", nomeAdmin: "Eve", emailAdmin: "eve@x.com",
      senhaAdmin: "senhaForte123", lat: -15.82, lng: -48.1,
    },
  });
  assert.equal(r.status, 403);
});

test("login da plataforma: credencial de loja não entra; a do dono entra com cookie próprio", async () => {
  assert.equal((await loginPlataforma("ana@lojaa.com", "senhaForte123")).status, 401);
  const r = await loginPlataforma("daniel@rotacerta.com", "senhaPlataforma123");
  assert.equal(r.status, 200);
  assert.equal(r.dados.sessao.expiraAposInatividade, "30 dias");
  const cookie = r.headers.get("set-cookie") ?? "";
  assert.match(cookie, /rotacerta_plataforma=/);
  assert.match(cookie, /Max-Age=2592000/);
  assert.match(cookie, /HttpOnly/);
  tokenPlat = r.dados.token;
  const estado = await chamar("/api/plataforma/estado", { token: tokenPlat });
  assert.equal(estado.status, 200);
  assert.equal(estado.dados.lojas.length, 1);
  assert.equal(estado.dados.lojas[0].nome, "Loja A");
  assert.equal(estado.dados.lojas[0].ativa, true);
  assert.equal(estado.dados.lojas[0].administradores[0].login, "ana@lojaa.com");
  // Gestão apenas: nada de operação interna da loja.
  assert.equal(estado.dados.lojas[0].pedidos, undefined);
  assert.equal(estado.dados.lojas[0].lancamentos, undefined);
});

test("isolamento nos dois sentidos: loja não entra na plataforma e vice-versa", async () => {
  assert.equal((await chamar("/api/plataforma/estado", { token: tokenAdminA })).status, 401);
  assert.equal((await chamar("/api/estado", { token: tokenPlat })).status, 401);
  assert.equal(
    (await chamar("/api/estado", { cookie: `rotacerta_plataforma=${tokenPlat}` })).status,
    401,
  );
  assert.equal(
    (await chamar("/api/plataforma/estado", { cookie: `rotacerta_sessao=${tokenAdminA}` })).status,
    401,
  );
});

test("ambiente não sobrescreve a senha; recuperação só com REDEFINIR=1", async () => {
  const env = {
    PLATAFORMA_ADMIN_USUARIO: "daniel@rotacerta.com",
    PLATAFORMA_ADMIN_SENHA: "outraSenha456",
  };
  assert.equal(await db.garantirAdminPlataforma(pool, env), "existente");
  assert.equal((await loginPlataforma("daniel@rotacerta.com", "outraSenha456")).status, 401);
  assert.equal(
    await db.garantirAdminPlataforma(pool, { ...env, PLATAFORMA_ADMIN_REDEFINIR: "1" }),
    "redefinido",
  );
  // Sessões antigas derrubadas na recuperação.
  assert.equal((await chamar("/api/plataforma/estado", { token: tokenPlat })).status, 401);
  const r = await loginPlataforma("daniel@rotacerta.com", "outraSenha456");
  assert.equal(r.status, 200);
  tokenPlat = r.dados.token;
});

test("provisionar loja: senha temporária uma vez e troca obrigatória no 1º login", async () => {
  const r = await chamar("/api/plataforma/lojas", {
    metodo: "POST",
    token: tokenPlat,
    corpo: { senhaConfirmacao: "outraSenha456",
      nomeLoja: "Loja B", nomeAdmin: "Beto", emailAdmin: "beto@lojab.com",
      lat: -15.83, lng: -48.11, ifoodMerchantId: "merchant-b-1",
    },
  });
  assert.equal(r.status, 201);
  lojaB = r.dados.lojaId;
  assert.match(r.dados.senhaTemporaria, /^[A-Za-z0-9]{4}(-[A-Za-z0-9]{4}){3}$/);
  // Duplicados recusados.
  const dupEmail = await chamar("/api/plataforma/lojas", {
    metodo: "POST", token: tokenPlat,
    corpo: { senhaConfirmacao: "outraSenha456", nomeLoja: "Outra", nomeAdmin: "X", emailAdmin: "beto@lojab.com", lat: 0, lng: 0 },
  });
  assert.equal(dupEmail.status, 409);
  const dupMerchant = await chamar("/api/plataforma/lojas", {
    metodo: "POST", token: tokenPlat,
    corpo: { senhaConfirmacao: "outraSenha456",
      nomeLoja: "Outra", nomeAdmin: "X", emailAdmin: "x@outra.com", lat: 0, lng: 0,
      ifoodMerchantId: "merchant-b-1",
    },
  });
  assert.equal(dupMerchant.status, 409);

  const login = await loginLoja("beto@lojab.com", r.dados.senhaTemporaria);
  assert.equal(login.status, 200);
  assert.equal(login.dados.trocarSenhaObrigatoria, true);
  tokenAdminB = login.dados.token;
  const bloqueado = await chamar("/api/estado", { token: tokenAdminB });
  assert.equal(bloqueado.status, 403);
  assert.equal(bloqueado.dados.trocarSenhaObrigatoria, true);
  const troca = await chamar("/api/minha-senha", {
    metodo: "POST", token: tokenAdminB,
    corpo: { senhaAtual: r.dados.senhaTemporaria, novaSenha: "senhaDoBeto123" },
  });
  assert.equal(troca.status, 200);
  tokenAdminB = troca.dados.token ?? tokenAdminB;
  assert.equal((await chamar("/api/estado", { token: tokenAdminB })).status, 200);
  // A temporária não serve mais.
  assert.equal((await loginLoja("beto@lojab.com", r.dados.senhaTemporaria)).status, 401);
});

test("administradores da loja: criar, redefinir (sessões caem), desativar e reativar", async () => {
  const criado = await chamar(`/api/plataforma/lojas/${lojaA}/administradores`, {
    metodo: "POST", token: tokenPlat,
    corpo: { nome: "Carlos", login: "carlos@lojaa.com", senhaConfirmacao: "outraSenha456" },
  });
  assert.equal(criado.status, 201);
  adminExtraA = criado.dados.administrador.id;
  senhaTempExtraA = criado.dados.senhaTemporaria;

  const lista = await chamar(`/api/plataforma/lojas/${lojaA}/administradores`, { token: tokenPlat });
  assert.equal(lista.dados.administradores.length, 2);

  // Redefinir a Ana: token antigo dela morre, temporária nova exige troca.
  const admins = lista.dados.administradores;
  const ana = admins.find((a: { login: string }) => a.login === "ana@lojaa.com");
  const redef = await chamar(
    `/api/plataforma/lojas/${lojaA}/administradores/${ana.id}/redefinir-senha`,
    { metodo: "POST", token: tokenPlat, corpo: { senhaConfirmacao: "outraSenha456" } },
  );
  assert.equal(redef.status, 200);
  assert.equal((await chamar("/api/estado", { token: tokenAdminA })).status, 401);
  const loginAna = await loginLoja("ana@lojaa.com", redef.dados.senhaTemporaria);
  assert.equal(loginAna.dados.trocarSenhaObrigatoria, true);
  const trocaAna = await chamar("/api/minha-senha", {
    metodo: "POST", token: loginAna.dados.token,
    corpo: { senhaAtual: redef.dados.senhaTemporaria, novaSenha: "senhaDaAna123" },
  });
  tokenAdminA = trocaAna.dados.token ?? loginAna.dados.token;
  assert.equal((await chamar("/api/estado", { token: tokenAdminA })).status, 200);

  // Desativar o Carlos: não entra; reativar: volta a constar ativo.
  const des = await chamar(
    `/api/plataforma/lojas/${lojaA}/administradores/${adminExtraA}/desativar`,
    { metodo: "POST", token: tokenPlat, corpo: { senhaConfirmacao: "outraSenha456" } },
  );
  assert.equal(des.status, 200);
  assert.equal((await loginLoja("carlos@lojaa.com", senhaTempExtraA)).status, 401);
  const rea = await chamar(
    `/api/plataforma/lojas/${lojaA}/administradores/${adminExtraA}/reativar`,
    { metodo: "POST", token: tokenPlat, corpo: { senhaConfirmacao: "outraSenha456" } },
  );
  assert.equal(rea.dados.administrador.ativo, true);
  // Administrador de outra loja não é alcançável por esta rota.
  const cruzado = await chamar(
    `/api/plataforma/lojas/${lojaB}/administradores/${adminExtraA}/desativar`,
    { metodo: "POST", token: tokenPlat, corpo: { senhaConfirmacao: "outraSenha456" } },
  );
  assert.equal(cruzado.status, 404);
});

test("desativar loja: confirmação + senha, sessões caem, login barrado, webhook só auditado", async () => {
  const semConfirmar = await chamar(`/api/plataforma/lojas/${lojaB}/desativar`, {
    metodo: "POST", token: tokenPlat, corpo: { senhaConfirmacao: "outraSenha456" },
  });
  assert.equal(semConfirmar.status, 400);
  const semSenha = await chamar(`/api/plataforma/lojas/${lojaB}/desativar`, {
    metodo: "POST", token: tokenPlat, corpo: { confirmar: true },
  });
  assert.equal(semSenha.status, 401);
  const r = await chamar(`/api/plataforma/lojas/${lojaB}/desativar`, {
    metodo: "POST", token: tokenPlat,
    corpo: { confirmar: true, senhaConfirmacao: "outraSenha456" },
  });
  assert.equal(r.status, 200);
  assert.ok(r.dados.sessoesRevogadas >= 1);
  assert.equal((await chamar("/api/estado", { token: tokenAdminB })).status, 401);
  const login = await loginLoja("beto@lojab.com", "senhaDoBeto123");
  assert.equal(login.status, 403);
  assert.match(login.dados.erro, /desativada/);

  // Webhook da loja desativada: aceito p/ registro, auditado como desativada.
  const corpo = JSON.stringify({ code: "PLC", orderId: "pedido-1", merchantId: "merchant-b-1" });
  const assinatura = createHmac("sha256", "segredo-webhook-teste").update(corpo).digest("hex");
  const hook = await fetch(base + "/api/ifood/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-ifood-signature": assinatura },
    body: corpo,
  });
  assert.equal(hook.status, 202);
  const { rows } = await pool.query(
    "SELECT detalhe FROM auditoria WHERE acao = 'ifood.evento_loja_desativada' ORDER BY criado_em DESC LIMIT 1",
  );
  assert.equal(rows.length, 1, "evento da loja desativada fica auditado, sem criar pedido");
  const detalhe = typeof rows[0].detalhe === "string" ? JSON.parse(rows[0].detalhe) : rows[0].detalhe;
  assert.equal(detalhe.code, "PLACED");
  assert.equal(detalhe.origem, "webhook");

  const estado = await chamar("/api/plataforma/estado", { token: tokenPlat });
  const b = estado.dados.lojas.find((l: { id: string }) => l.id === lojaB);
  assert.equal(b.ativa, false);
  assert.ok(b.desativadaEm);
});

test("reativar loja restaura o acesso; dados preservados", async () => {
  const r = await chamar(`/api/plataforma/lojas/${lojaB}/reativar`, {
    metodo: "POST", token: tokenPlat, corpo: {},
  });
  assert.equal(r.status, 200);
  const login = await loginLoja("beto@lojab.com", "senhaDoBeto123");
  assert.equal(login.status, 200);
  tokenAdminB = login.dados.token;
  const estado = await chamar("/api/estado", { token: tokenAdminB });
  assert.equal(estado.dados.loja.nome, "Loja B");
});

test("trocar a própria senha da plataforma derruba as outras sessões", async () => {
  const outra = await loginPlataforma("daniel@rotacerta.com", "outraSenha456");
  assert.equal(outra.status, 200);
  const troca = await chamar("/api/plataforma/minha-senha", {
    metodo: "POST", token: tokenPlat,
    corpo: { senhaAtual: "outraSenha456", novaSenha: "senhaFinal789" },
  });
  assert.equal(troca.status, 200);
  tokenPlat = troca.dados.token ?? tokenPlat;
  assert.equal((await chamar("/api/plataforma/estado", { token: outra.dados.token })).status, 401);
  assert.equal((await chamar("/api/plataforma/estado", { token: tokenPlat })).status, 200);
  // Auditoria sem senha temporária nem senha da plataforma.
  const { rows } = await pool.query("SELECT detalhe FROM auditoria");
  const tudo = JSON.stringify(rows);
  assert.ok(!tudo.includes("senhaFinal789") && !tudo.includes(senhaTempExtraA));
});

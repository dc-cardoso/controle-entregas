// Testes da política de sessões: ninguém reloga no uso normal.
// Sessão longa com renovação silenciosa (30 dias de inatividade com
// "manter conectado", 12h sem), rotação diária do token com detecção de
// reuso e revogação imediata (senha, desativação, sair de todos, admin).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";
import { hashToken } from "../src/seguranca.js";
import { semearTeste } from "./seed.js";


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
const login = (usuario: string, senha: string, extra: Record<string, unknown> = {}) =>
  chamar("/api/login", { metodo: "POST", corpo: { login: usuario, senha, ...extra } });

const DIA = 24 * 3600_000;
// Reaproveita a sessão do admin entre testes (o limite de logins por IP é
// uma proteção real do servidor e os testes não devem estourá-lo).
let tokenAdmin = "";
const isoEm = (ms: number) => new Date(Date.now() + ms).toISOString();

// Simula a passagem do tempo mexendo nos carimbos da sessão no banco.
async function envelhecerSessao(token: string, campos: Record<string, string>) {
  const sets = Object.keys(campos).map((c, i) => `${c} = $${i + 2}`).join(", ");
  await pool.query(`UPDATE sessoes SET ${sets} WHERE token_hash = $1`, [
    hashToken(token),
    ...Object.values(campos),
  ]);
}

test("manter conectado é o padrão: cookie de 30 dias e expiração só por inatividade", async () => {
  const r = await login("admin@loja.demo", "admin123");
  assert.equal(r.status, 200);
  assert.equal(r.dados.sessao.manterConectado, true);
  assert.equal(r.dados.sessao.expiraAposInatividade, "30 dias");
  const cookie = r.headers.get("set-cookie") ?? "";
  assert.match(cookie, /Max-Age=2592000/); // 30 dias
  assert.match(cookie, /HttpOnly/);
  tokenAdmin = r.dados.token;
  const dias = (Date.parse(r.dados.expiraEm) - Date.now()) / DIA;
  assert.ok(dias > 29.9 && dias <= 30, `expira em ~30 dias (${dias})`);
});

test("sem manter conectado: 12h de inatividade e cookie só da sessão do navegador", async () => {
  const r = await login("admin@loja.demo", "admin123", { manterConectado: false });
  assert.equal(r.status, 200);
  assert.equal(r.dados.sessao.manterConectado, false);
  assert.equal(r.dados.sessao.expiraAposInatividade, "12 horas");
  assert.doesNotMatch(r.headers.get("set-cookie") ?? "", /Max-Age=/);
  const horas = (Date.parse(r.dados.expiraEm) - Date.now()) / 3600_000;
  assert.ok(horas > 11.9 && horas <= 12, `expira em ~12h (${horas})`);
});

test("usuário ativo renova sem relogar: uso desliza a expiração e gira o token", async () => {
  const r = await login("61999990001", "1234", { aparelhoNome: "APK do motoboy" });
  const token0 = r.dados.token;
  // 28 dias depois, ainda dentro do prazo: o uso renova por mais 30 dias.
  await envelhecerSessao(token0, {
    criada_em: isoEm(-28 * DIA),
    ultimo_uso_em: isoEm(-28 * DIA),
    token_emitido_em: isoEm(-28 * DIA),
    expira_em: isoEm(2 * DIA),
  });
  const uso = await chamar("/api/meu", { token: token0 });
  assert.equal(uso.status, 200);
  const token1 = uso.headers.get("x-rotacerta-novo-token");
  assert.ok(token1 && token1 !== token0, "token girado silenciosamente");
  const expira = Date.parse(uso.headers.get("x-rotacerta-sessao-expira") ?? "");
  assert.ok((expira - Date.now()) / DIA > 29.9, "expiração deslizou +30 dias");
  // O token novo funciona sem pedir senha de novo.
  assert.equal((await chamar("/api/meu", { token: token1! })).status, 200);
});

test("rotação: token anterior vale só na janela de graça; reuso depois derruba a sessão", async () => {
  const r = await login("61999990002", "1234");
  const token0 = r.dados.token;
  await envelhecerSessao(token0, { token_emitido_em: isoEm(-25 * 3600_000) });
  const uso = await chamar("/api/meu", { token: token0 });
  const token1 = uso.headers.get("x-rotacerta-novo-token")!;
  assert.ok(token1);
  // Requisição simultânea com o token anterior (dentro da graça de 24h):
  // aceita SEM girar de novo (v1.23: girar a cada uso do anterior criava
  // cascata tela x serviço e derrubava a sessão por "reuso").
  const simultanea = await chamar("/api/meu", { token: token0 });
  assert.equal(simultanea.status, 200);
  assert.equal(simultanea.headers.get("x-rotacerta-novo-token"), null);
  // Passada a janela de graça, reutilizar o token antigo = reuso suspeito:
  // a família inteira cai, inclusive o token atual.
  await pool.query(
    "UPDATE sessoes SET anterior_valido_ate = $2 WHERE token_hash = $1",
    [hashToken(token1), isoEm(-1000)],
  );
  assert.equal((await chamar("/api/meu", { token: token0 })).status, 401);
  assert.equal((await chamar("/api/meu", { token: token1 })).status, 401);
});

test("inatividade longa expira: 30 dias sem usar pede login de novo", async () => {
  const r = await login("61999990003", "1234");
  const token = r.dados.token;
  await envelhecerSessao(token, {
    ultimo_uso_em: isoEm(-31 * DIA),
    expira_em: isoEm(-DIA),
  });
  assert.equal((await chamar("/api/meu", { token })).status, 401);
});

test("cookie web também gira em silêncio e renova o Max-Age", async () => {
  const r = await login("admin@loja.demo", "admin123");
  const cookie0 = (r.headers.get("set-cookie") ?? "").split(";")[0];
  await envelhecerSessao(r.dados.token, { token_emitido_em: isoEm(-25 * 3600_000) });
  const uso = await chamar("/api/estado", { cookie: cookie0 });
  assert.equal(uso.status, 200);
  const novoCookie = uso.headers.get("set-cookie") ?? "";
  assert.match(novoCookie, /rotacerta_sessao=/);
  assert.match(novoCookie, /Max-Age=2592000/);
  assert.notEqual(novoCookie.split(";")[0], cookie0);
});

test("trocar a senha derruba as outras sessões e gira a atual sem relogar", async () => {
  const a = await login("admin@loja.demo", "admin123");
  const b = await login("admin@loja.demo", "admin123");
  const troca = await chamar("/api/minha-senha", {
    metodo: "POST",
    token: a.dados.token,
    corpo: { senhaAtual: "admin123", novaSenha: "admin45678" },
  });
  assert.equal(troca.status, 200);
  assert.equal((await chamar("/api/estado", { token: b.dados.token })).status, 401);
  // Token antigo da própria sessão morre na hora (sem janela de graça)...
  assert.equal((await chamar("/api/estado", { token: a.dados.token })).status, 401);
  // ...mas quem provou a senha continua logado com o token novo.
  const novo = troca.headers.get("x-rotacerta-novo-token") ?? troca.dados.token;
  assert.ok(novo);
  assert.equal((await chamar("/api/estado", { token: novo })).status, 200);
  assert.equal((await login("admin@loja.demo", "admin123")).status, 401);
  assert.equal((await login("admin@loja.demo", "admin45678")).status, 200);
});

test("sair de todos os aparelhos revoga todas as sessões do usuário", async () => {
  const a = await login("61999990001", "1234");
  const b = await login("61999990001", "1234");
  const r = await chamar("/api/logout/todos", { metodo: "POST", token: a.dados.token, corpo: {} });
  assert.equal(r.status, 200);
  assert.ok(r.dados.revogadas >= 2);
  assert.equal((await chamar("/api/meu", { token: a.dados.token })).status, 401);
  assert.equal((await chamar("/api/meu", { token: b.dados.token })).status, 401);
});

test("loja não encerra sessões do motoboy; desligar exige senha e tira a loja ativa", async () => {
  const admin = await login("admin@loja.demo", "admin45678");
  const moto = await login("61999990001", "1234");
  const estado = await chamar("/api/estado", { token: admin.dados.token });
  const carlos = estado.dados.motoboys.find((m: any) => m.nome.includes("Carlos"));

  // Conta global: a loja não encerra sessões nem reseta senha dele.
  const encerrar = await chamar(`/api/motoboys/${carlos.id}/sessoes/encerrar`, {
    metodo: "POST", token: admin.dados.token, corpo: {},
  });
  assert.equal(encerrar.status, 403);
  assert.equal((await chamar("/api/meu", { token: moto.dados.token })).status, 200);

  const semSenha = await chamar(`/api/motoboys/${carlos.id}/desativar`, {
    metodo: "POST", token: admin.dados.token, corpo: {},
  });
  assert.equal(semSenha.status, 401);

  const desativar = await chamar(`/api/motoboys/${carlos.id}/desativar`, {
    metodo: "POST", token: admin.dados.token, corpo: { senhaConfirmacao: "admin45678" },
  });
  assert.equal(desativar.status, 200, JSON.stringify(desativar.dados));
  // Sessão continua (conta global), mas sem loja ativa; login segue valendo.
  const meu = await chamar("/api/meu", { token: moto.dados.token });
  assert.equal(meu.status, 200);
  assert.equal(meu.dados.semLojaAtiva, true);
  assert.equal((await login("61999990001", "1234")).status, 200);
  const ativar = await chamar(`/api/motoboys/${carlos.id}/ativo`, {
    metodo: "POST", token: admin.dados.token, corpo: { ativo: true },
  });
  assert.equal(ativar.status, 400);
  // Voltar é por novo convite + aceite (histórico reaproveitado).
  const reativar = await chamar(`/api/motoboys/${carlos.id}/reativar`, {
    metodo: "POST", token: admin.dados.token, corpo: {},
  });
  assert.equal(reativar.status, 400);
  assert.match(reativar.dados.erro, /convide de novo pelo código/);
  const conta = await chamar("/api/motoboy/conta", { token: moto.dados.token });
  const convite = await chamar("/api/loja/motoboys/convidar", {
    metodo: "POST", token: admin.dados.token,
    corpo: { codigo: conta.dados.codigoIdentificador, diaria: 80 },
  });
  assert.equal(convite.status, 201, JSON.stringify(convite.dados));
  const aceite = await chamar(`/api/motoboy/convites/${carlos.id}/responder`, {
    metodo: "POST", token: moto.dados.token, corpo: { aceitar: true },
  });
  // Conta migrada precisa completar identificação antes de novo vínculo.
  assert.equal(aceite.status, 400);
  assert.equal(aceite.dados.identificacaoPendente, true);
});

test("administrador desativa outro administrador e exportação pede senha", async () => {
  const admin = await login("admin@loja.demo", "admin45678");
  const criado = await chamar("/api/usuarios", {
    metodo: "POST", token: admin.dados.token,
    corpo: { nome: "Admin Extra", login: "extra@loja.demo",
      senhaTemporaria: "temp-extra-123", perfil: "administrador", senhaConfirmacao: "admin45678" },
  });
  assert.equal(criado.status, 201, JSON.stringify(criado.dados));
  const usuarios = await chamar("/api/usuarios", { token: admin.dados.token });
  assert.equal(usuarios.status, 200);
  assert.ok(usuarios.dados.usuarios.every((u: any) => u.perfil === "administrador"));
  assert.ok(Array.isArray(usuarios.dados.sessoes));
  assert.ok(!JSON.stringify(usuarios.dados).includes("token_hash"));
  const extra = usuarios.dados.usuarios.find((u: any) => u.login === "extra@loja.demo");
  const loginExtra = await login("extra@loja.demo", "temp-extra-123");
  assert.equal(loginExtra.dados.trocarSenhaObrigatoria, true);
  const troca = await chamar("/api/minha-senha", {
    metodo: "POST", token: loginExtra.dados.token,
    corpo: { senhaAtual: "temp-extra-123", novaSenha: "senha-extra-456" },
  });
  const desativar = await chamar(`/api/usuarios/${extra.id}/desativar`, {
    metodo: "POST", token: admin.dados.token, corpo: { senhaConfirmacao: "admin45678" },
  });
  assert.equal(desativar.status, 200);
  assert.equal((await chamar("/api/estado", { token: troca.dados.token })).status, 401);
  assert.equal((await login("extra@loja.demo", "senha-extra-456")).status, 401);
  await chamar(`/api/usuarios/${extra.id}/reativar`, {
    metodo: "POST", token: admin.dados.token, corpo: {},
  });
  assert.equal((await login("extra@loja.demo", "senha-extra-456")).status, 200);
  assert.equal(
    (await chamar("/api/admin/exportar", { metodo: "POST", token: admin.dados.token, corpo: {} })).status,
    401,
  );
  assert.equal(
    (await chamar("/api/admin/exportar", {
      metodo: "POST", token: admin.dados.token, corpo: { senhaConfirmacao: "admin45678" },
    })).status,
    200,
  );
});

test("reload da página: só o cookie restaura a sessão, sem relogar", async () => {
  const r = await login("admin@loja.demo", "admin45678", { manterConectado: true });
  assert.equal(r.status, 200);
  const cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
  assert.match(cookie, /^rotacerta_sessao=/);
  // Simula recarregar a página: nova requisição só com o cookie do navegador.
  const estado = await chamar("/api/estado", { cookie });
  assert.equal(estado.status, 200);
  assert.equal(estado.dados.eu.perfil, "administrador");
  const deNovo = await chamar("/api/estado", { cookie });
  assert.equal(deNovo.status, 200);
});

test("criar a primeira loja já entra logado: cookie do cadastro vale no reload", async () => {
  const cadastro = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
      nomeLoja: "Loja Nova (teste)",
      nomeAdmin: "Admin Novo",
      emailAdmin: "admin@loja-nova.example",
      senhaAdmin: "senha-forte-789",
      lat: -15.819,
      lng: -48.108,
    },
  });
  assert.equal(cadastro.status, 201);
  const setCookie = cadastro.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Max-Age=2592000/); // manter conectado: 30 dias
  const cookie = setCookie.split(";")[0];
  const estado = await chamar("/api/estado", { cookie });
  assert.equal(estado.status, 200);
  assert.equal(estado.dados.loja.nome, "Loja Nova (teste)");
});

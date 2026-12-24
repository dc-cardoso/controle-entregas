// Fases 2+6 das auditorias: barreira de qualidade e documentação.
// CSRF direto (cookie sem header recusa, com header passa, APK Bearer
// não é afetado), sanitização em auditar(), versão fonte única,
// conferência de ambiente com a mesma validação da cifragem, trava
// anti-esquecimento de teste e long-poll sem cancelar o runner.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { conferirAmbienteProducao, criarServidor, VERSAO_APLICACAO } from "../src/server.js";
import { aguardarEventos, publicarEvento, seqEventosAtual } from "../src/eventos.js";
import { semearTeste } from "./seed.js";

const executar = promisify(execFile);
const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";
let cookieLoja = "";
let tokenLoja = "";

before(async () => {
  await db.migrar(pool);
  await semearTeste(pool);
  await db.garantirAdminPlataforma(pool, {
    PLATAFORMA_ADMIN_USUARIO: "dono@rotacerta.teste",
    PLATAFORMA_ADMIN_SENHA: "senhaPlataforma123",
  } as NodeJS.ProcessEnv);
  await new Promise<void>((r) => servidor.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
  const login = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-RotaCerta": "1" },
    body: JSON.stringify({ login: "admin@loja.demo", senha: "admin123" }),
  });
  assert.equal(login.status, 200);
  cookieLoja = (login.headers.get("set-cookie") ?? "").split(";")[0];
  assert.ok(cookieLoja.startsWith("rotacerta_sessao="));
  tokenLoja = (await login.json()).token;
});
after(async () => {
  servidor.close();
  await pool.end?.();
});

const post = (caminho: string, headers: Record<string, string>, corpo: unknown) =>
  fetch(base + caminho, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(corpo),
  });

test("CSRF: POST por cookie sem X-RotaCerta é recusado e não altera nada", async () => {
  const r = await post("/api/loja/aberta", { Cookie: cookieLoja }, { aberta: false });
  assert.equal(r.status, 403);
  assert.match((await r.json()).erro, /CSRF/);
  const estado = await fetch(`${base}/api/estado`, { headers: { Cookie: cookieLoja } });
  assert.equal((await estado.json()).loja.aberta, true, "loja continua aberta");
});

test("CSRF: POST por cookie COM X-RotaCerta passa", async () => {
  const r = await post(
    "/api/loja/aberta",
    { Cookie: cookieLoja, "X-RotaCerta": "1" },
    { aberta: true },
  );
  assert.equal(r.status, 200);
});

test("CSRF: APK com Bearer (sem header novo) não é afetado", async () => {
  const r = await post(
    "/api/loja/aberta",
    { Authorization: `Bearer ${tokenLoja}` },
    { aberta: true },
  );
  assert.equal(r.status, 200, "payload do APK instalado continua valendo");
});

test("CSRF: plataforma por cookie sem header também é recusada", async () => {
  const login = await post(
    "/api/plataforma/login",
    { "X-RotaCerta": "1" },
    { login: "dono@rotacerta.teste", senha: "senhaPlataforma123" },
  );
  assert.equal(login.status, 200);
  const cookiePlat = (login.headers.get("set-cookie") ?? "").split(";")[0];
  assert.ok(cookiePlat.startsWith("rotacerta_plataforma="));
  const semHeader = await post("/api/plataforma/logout", { Cookie: cookiePlat }, {});
  assert.equal(semHeader.status, 403);
  assert.match((await semHeader.json()).erro, /CSRF/);
  const comHeader = await post(
    "/api/plataforma/logout",
    { Cookie: cookiePlat, "X-RotaCerta": "1" },
    {},
  );
  assert.equal(comHeader.status, 200);
});

test("auditar(): segredo de chamador descuidado sai redigido no banco", async () => {
  await db.auditar(pool, null, null, "teste.sanitizacao", {
    senha: "minha-senha-secreta",
    refreshToken: "token-secreto-123",
    cpf: "52998224725",
    codigoCliente: "4321",
    aninhado: { localizador: "LOCSECRETO", ok: "visivel" },
    motivo: "falhou password=abc123 Bearer xyz789 cpf 529.982.247-25",
    pedidoCodigo: "1001",
    code: "PLACED",
  });
  const { rows } = await pool.query(
    "SELECT detalhe FROM auditoria WHERE acao = 'teste.sanitizacao'",
  );
  const texto = JSON.stringify(rows[0].detalhe);
  for (const segredo of ["minha-senha-secreta", "token-secreto-123", "52998224725",
    "529.982.247-25", "LOCSECRETO", "abc123", "xyz789", "4321"])
    assert.ok(!texto.includes(segredo), `auditoria não guarda ${segredo}`);
  const detalhe = typeof rows[0].detalhe === "string"
    ? JSON.parse(rows[0].detalhe) : rows[0].detalhe;
  assert.equal(detalhe.pedidoCodigo, "1001", "código do pedido não é segredo");
  assert.equal(detalhe.code, "PLACED");
  assert.equal(detalhe.aninhado.ok, "visivel");
  assert.equal(detalhe.senha, "[redigido]");
});

test("versão fonte única: /api/saude mostra a versão do package.json", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const esperado = pkg.version.split(".").slice(0, 2).join(".");
  assert.equal(VERSAO_APLICACAO, esperado);
  const saude = await (await fetch(`${base}/api/saude`)).json();
  assert.equal(saude.versao, esperado);
});

test("ambiente de produção: mesma validação de chave da cifragem", () => {
  const baseEnv = {
    DATABASE_URL: "postgres://x",
    SESSION_SECRET: "s".repeat(40),
  } as NodeJS.ProcessEnv;
  // Chave que decodifica para 32 bytes mas com caractere inválido no
  // meio: a validação antiga (só comprimento) aceitava; a de
  // erroDataEncryptionKey recusa — e agora a subida usa a mesma.
  const chaveRuim = Buffer.alloc(32, 1).toString("base64").slice(0, 10) + "!" +
    Buffer.alloc(32, 1).toString("base64").slice(11);
  assert.throws(
    () => conferirAmbienteProducao({ ...baseEnv, DATA_ENCRYPTION_KEY: chaveRuim }, true),
    /DATA_ENCRYPTION_KEY inválida/,
  );
  assert.throws(
    () => conferirAmbienteProducao({ ...baseEnv }, true),
    /DATA_ENCRYPTION_KEY \(32 bytes base64\)/,
  );
  conferirAmbienteProducao(
    { ...baseEnv, DATA_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString("base64") },
    true,
  );
  conferirAmbienteProducao({} as NodeJS.ProcessEnv, false); // fora de produção não exige
});

test("trava de testes: arquivo fora do script reprova; lista real confere", async () => {
  const raiz = new URL("..", import.meta.url).pathname;
  const ok = await executar("node", [join(raiz, "scripts/verificar-lista-testes.mjs"), raiz]);
  assert.match(ok.stdout, /confere/);

  const falsa = mkdtempSync(join(tmpdir(), "rotacerta-trava-"));
  mkdirSync(join(falsa, "tests"));
  mkdirSync(join(falsa, "tests-integracao"));
  writeFileSync(join(falsa, "tests", "esquecido.test.ts"), "// dummy\n");
  writeFileSync(join(falsa, "package.json"), JSON.stringify({
    scripts: { test: "tsx --test tests/outro.test.ts", "test:postgres": "tsx --test" },
  }));
  await assert.rejects(
    executar("node", [join(raiz, "scripts/verificar-lista-testes.mjs"), falsa]),
    (e: any) => /esquecido\.test\.ts/.test(e.stderr ?? ""),
  );
});

test("long-poll sem evento responde vazio no prazo (loop vivo no teste)", async () => {
  const desde = seqEventosAtual();
  const inicio = Date.now();
  const resultado = await aguardarEventos((ev) => ev.lojaId === "loja-v125", desde, 150);
  assert.deepEqual(resultado.eventos, []);
  assert.ok(Date.now() - inicio >= 140, "esperou o prazo em vez de cancelar");
  const aguardando = aguardarEventos((ev) => ev.lojaId === "loja-v125", desde, 2000);
  publicarEvento({
    tipo: "chat", lojaId: "loja-v125", destino: "loja",
    titulo: "oi", texto: "evento do teste",
  });
  assert.equal((await aguardando).eventos.length, 1);
});

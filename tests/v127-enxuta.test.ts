// v1.27 enxuta (verificação do plano GPT sobre a v1.26):
// DATA-01 campo cifrado ilegível nunca sobrescrito com vazio + marcador
// "ilegível"; DATA-02 UPDATE condicional na migração HMAC; TEST-01
// guardas do teste Postgres; PERF-01 exportação sem SELECT *.
process.env.NODE_ENV = "test";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import * as mb from "../src/motoboys.js";
import { criarServidor } from "../src/server.js";
import { dadosExportacaoMotoboys, gerarXlsxMotoboys } from "../src/exportacao-motoboys.js";
import {
  _resetChaveDados, cifrar, decifrar, hashSensivelV1,
} from "../src/seguranca.js";
import { agora, novoId } from "../src/util.js";
import { LOJA_DEMO_ID, cpfTeste, semearTeste, vincularMotoboyTeste } from "./seed.js";

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";
let tokenLoja = "";
let tokenPlat = "";
let moto: { id: string; token: string; codigo: string; contaId: string };

const chamar = async (
  caminho: string,
  opcoes: { metodo?: string; token?: string; corpo?: unknown } = {},
) => {
  const r = await fetch(base + caminho, {
    method: opcoes.metodo ?? "GET",
    headers: {
      "Content-Type": "application/json", "X-RotaCerta": "1",
      ...(opcoes.token ? { Authorization: `Bearer ${opcoes.token}` } : {}),
    },
    body: opcoes.corpo === undefined ? undefined : JSON.stringify(opcoes.corpo),
  });
  const texto = await r.text();
  let dados: any = {};
  try { dados = JSON.parse(texto || "{}"); } catch { dados = { texto }; }
  return { status: r.status, dados, headers: r.headers };
};

// Cifrado v1 (chave-mestra de dev/teste), como registro antigo de produção.
const cifrarV1 = (texto: string) => {
  const mestra = createHash("sha256")
    .update("rotacerta-dados:dev-apenas-nao-usar-em-producao").digest();
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", mestra, iv, { authTagLength: 16 });
  const d = Buffer.concat([c.update(texto, "utf8"), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"),
    d.toString("base64")].join(".");
};
// Corrompe a tag GCM mantendo o formato (ilegível, mas preservável).
const corromperTag = (guardado: string) => {
  const [v, iv, tag, dados] = guardado.split(".");
  const t = Buffer.from(tag, "base64");
  t[0] ^= 0xff;
  return [v, iv, t.toString("base64"), dados].join(".");
};

before(async () => {
  await db.migrar(pool);
  await semearTeste(pool);
  await new Promise<void>((r) => servidor.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
  const login = await chamar("/api/login", {
    metodo: "POST", corpo: { login: "admin@loja.demo", senha: "admin123" },
  });
  assert.equal(login.status, 200);
  tokenLoja = login.dados.token;
  moto = await vincularMotoboyTeste(chamar, tokenLoja, {
    nome: "Motoboy Ilegivel", telefone: "61988880001",
    senha: "senhaMotoboy123", cpfBase: "529982247",
  });
  await db.garantirAdminPlataforma(pool, {
    PLATAFORMA_ADMIN_USUARIO: "dono@rotacerta.com",
    PLATAFORMA_ADMIN_SENHA: "senhaPlataforma123",
    PLATAFORMA_ADMIN_NOME: "Dono",
  });
  const plat = await chamar("/api/plataforma/login", {
    metodo: "POST", corpo: { login: "dono@rotacerta.com", senha: "senhaPlataforma123" },
  });
  assert.equal(plat.status, 200);
  tokenPlat = plat.dados.token;
});
after(async () => {
  servidor.close();
  await pool.end?.();
});

// ------------------------------------------------------------ DATA-01
test("DATA-01 decifrarResultado: vazio, válido v1/v2, chave errada, tag inválida, formato desconhecido", async () => {
  const seg: any = await import("../src/seguranca.js");
  assert.equal(typeof seg.decifrarResultado, "function", "variante explícita existe");
  for (const vazio of [null, undefined, ""]) {
    assert.deepEqual(seg.decifrarResultado(vazio),
      { valor: "", ilegivel: false, vazio: true }, `vazio: ${String(vazio)}`);
  }
  const v2 = cifrar("52998224725");
  assert.deepEqual(seg.decifrarResultado(v2),
    { valor: "52998224725", ilegivel: false, vazio: false });
  assert.deepEqual(seg.decifrarResultado(cifrarV1("52998224725")),
    { valor: "52998224725", ilegivel: false, vazio: false }, "leitura v1 preservada");
  // Tag GCM inválida (adulterada) e tag truncada.
  assert.equal(seg.decifrarResultado(corromperTag(v2)).ilegivel, true);
  const [v, iv, tag, dados] = v2.split(".");
  const truncada = [v, iv, Buffer.from(tag, "base64").subarray(0, 8).toString("base64"), dados].join(".");
  assert.equal(seg.decifrarResultado(truncada).ilegivel, true);
  // Formato desconhecido.
  assert.equal(seg.decifrarResultado("v9.aaaa.bbbb.cccc").ilegivel, true);
  assert.equal(seg.decifrarResultado("lixo-sem-formato").ilegivel, true);
  // Chave errada: cifrado com a chave atual não abre com outra.
  const chaveAntes = process.env.DATA_ENCRYPTION_KEY;
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  _resetChaveDados();
  try {
    assert.equal(seg.decifrarResultado(v2).ilegivel, true, "chave errada = ilegível");
    assert.equal(decifrar(v2), "", "decifrar() antigo mantém contrato");
  } finally {
    if (chaveAntes) process.env.DATA_ENCRYPTION_KEY = chaveAntes;
    else delete process.env.DATA_ENCRYPTION_KEY;
    _resetChaveDados();
  }
  assert.equal(decifrar(v2), "52998224725", "chave certa volta a ler");
  // Marcador de exibição.
  assert.equal(seg.decifrarOuIlegivel(corromperTag(v2)), "ilegível");
  assert.equal(seg.decifrarOuIlegivel(""), "");
  assert.equal(seg.decifrarOuIlegivel(v2), "52998224725");
});

test("DATA-01 pedido ilegível: escrita após leitura preserva o cifrado original", async () => {
  const b = await db.carregarLoja(pool, LOJA_DEMO_ID);
  const pedido = b!.pedidos.find((p) => p.codigo === "1001")!;
  const locCorrompido = corromperTag(cifrar("LOC-SECRETO"));
  const esperadoCorrompido = corromperTag(cifrar("4321"));
  await pool.query(
    `UPDATE pedidos SET localizador_cifrado = $2,
       codigo_cliente_esperado_cifrado = $3 WHERE id = $1`,
    [pedido.id, locCorrompido, esperadoCorrompido],
  );
  const carregado = await db.carregarLoja(pool, LOJA_DEMO_ID);
  const p2 = carregado!.pedidos.find((p) => p.id === pedido.id)!;
  assert.equal(p2.localizador, "", "ilegível carrega vazio em memória");
  assert.equal((p2 as any).localizadorIlegivel, true, "marcador no estado");
  // Escrita qualquer na loja (observação) NÃO pode apagar os cifrados.
  await db.comLoja(pool, LOJA_DEMO_ID, (estado) => {
    const p = estado.pedidos.find((x) => x.id === pedido.id)!;
    p.observacaoLoja = "conferido na v1.27";
  });
  const { rows } = await pool.query(
    `SELECT localizador_cifrado, codigo_cliente_esperado_cifrado, observacao_loja
       FROM pedidos WHERE id = $1`, [pedido.id]);
  assert.equal(rows[0].observacao_loja, "conferido na v1.27");
  assert.equal(rows[0].localizador_cifrado, locCorrompido,
    "localizador ilegível preservado byte a byte");
  assert.equal(rows[0].codigo_cliente_esperado_cifrado, esperadoCorrompido,
    "código esperado ilegível preservado byte a byte");
  // Valor novo explícito sobrescreve (correção deliberada continua possível).
  await db.comLoja(pool, LOJA_DEMO_ID, (estado) => {
    const p = estado.pedidos.find((x) => x.id === pedido.id)!;
    p.localizador = "LOC-NOVO";
  });
  const depois = await pool.query(
    "SELECT localizador_cifrado FROM pedidos WHERE id = $1", [pedido.id]);
  assert.equal(decifrar(depois.rows[0].localizador_cifrado), "LOC-NOVO");
});

test("DATA-01 CPF ilegível: marcador nas telas e cifrado preservado em escrita da loja", async () => {
  const cpfCorrompido = corromperTag(cifrar(cpfTeste("529982247")));
  await pool.query("UPDATE contas_motoboy SET cpf_cifrado = $2 WHERE id = $1",
    [moto.contaId, cpfCorrompido]);
  const b = await db.carregarLoja(pool, LOJA_DEMO_ID);
  const m = b!.motoboys.find((x) => x.contaId === moto.contaId)!;
  assert.equal(m.cpf, "");
  assert.equal((m as any).cpfIlegivel, true);
  // Tela da loja (estado) mostra "ilegível", não vazio nem ***.
  const estado = await chamar("/api/estado", { token: tokenLoja });
  assert.equal(estado.status, 200);
  const naTela = estado.dados.motoboys.find((x: any) => x.contaId === moto.contaId);
  assert.equal(naTela.cpf, "ilegível", "marcador claro na tela administrativa da loja");
  // Plataforma: lista e ficha com marcador.
  const lista = await chamar("/api/plataforma/motoboys?busca=Motoboy%20Ilegivel",
    { token: tokenPlat });
  assert.equal(lista.dados.motoboys[0].cpf, "ilegível");
  const ficha = await chamar(`/api/plataforma/motoboys/${moto.contaId}`,
    { token: tokenPlat });
  assert.equal(ficha.dados.motoboy.cpf, "ilegível");
  // Escrita na loja não toca o cifrado da conta.
  await db.comLoja(pool, LOJA_DEMO_ID, (estadoLoja) => {
    const mm = estadoLoja.motoboys.find((x) => x.contaId === moto.contaId)!;
    mm.diaria = 95;
  });
  const { rows } = await pool.query(
    "SELECT cpf_cifrado FROM contas_motoboy WHERE id = $1", [moto.contaId]);
  assert.equal(rows[0].cpf_cifrado, cpfCorrompido, "cifrado original intacto");
  // Registro válido ao lado continua legível (válido + corrompido juntos).
  const outro = await vincularMotoboyTeste(chamar, tokenLoja, {
    nome: "Motoboy Valido", telefone: "61988880002",
    senha: "senhaMotoboy123", cpfBase: "390533447",
  });
  const lista2 = await mb.listarMotoboysPlataforma(pool, "Motoboy");
  const valido = lista2.find((c: any) => c.id === outro.contaId);
  const ilegive = lista2.find((c: any) => c.id === moto.contaId);
  assert.match(valido!.cpf, /^\*\*\*\.\*\*\*\.\d{3}-\*\*$/, "válido mascarado como sempre");
  assert.equal(ilegive!.cpf, "ilegível");
});

test("DATA-01 exportação: ilegível marcado (mascarado e completo), vazio continua vazio", async () => {
  // Conta anonimizada/vazia: cpf_cifrado '' não vira "ilegível".
  const vaziaId = novoId();
  await pool.query(
    `INSERT INTO contas_motoboy (id, nome, telefone, senha_hash, cpf_cifrado,
       placa, codigo_hash, codigo_cifrado, criado_em, atualizado_em)
     VALUES ($1,'Zzz Vazio','61988880003','x','','ABC1D23','h','',$2,$2)`,
    [vaziaId, agora()],
  );
  for (const cpfCompleto of [false, true]) {
    const linhas = await dadosExportacaoMotoboys(pool, { cpfCompleto });
    const ilegive = linhas.find((l) => l.nome === "Motoboy Ilegivel")!;
    assert.equal(ilegive!.cpf, "ilegível",
      `exportação cpfCompleto=${cpfCompleto} marca ilegível, nunca vazio silencioso`);
    const vazia = linhas.find((l) => l.nome === "Zzz Vazio")!;
    assert.equal(vazia.cpf, cpfCompleto ? "" : "***", "vazio de verdade não é ilegível");
    const valido = linhas.find((l) => l.nome === "Motoboy Valido")!;
    if (cpfCompleto) assert.match(valido!.cpf, /^\d{11}$/);
    else assert.match(valido!.cpf, /^\*\*\*\.\*\*\*\.\d{3}-\*\*$/);
  }
  const xlsx = gerarXlsxMotoboys(await dadosExportacaoMotoboys(pool, {}));
  assert.ok(xlsx.includes(Buffer.from("ilegível", "utf8")), "XLSX carrega o marcador");
});

test("DATA-01 busca por CPF: falha criptográfica não vira inexistência confirmada", async () => {
  // Conta com CPF ilegível e sem índice (hash nulo): busca por CPF não
  // acha pelo hash — a resposta tem de avisar que pode existir registro
  // ilegível, em vez de afirmar que não existe.
  const cpf = cpfTeste("111444777");
  const id = novoId();
  await pool.query(
    `INSERT INTO contas_motoboy (id, nome, telefone, senha_hash, cpf_cifrado,
       cpf_hash, placa, codigo_hash, codigo_cifrado, criado_em, atualizado_em)
     VALUES ($1,'Sem Indice','61988880004','x',$2,NULL,'ABC1D23','h2',$3,$4,$4)`,
    [id, corromperTag(cifrar(cpf)), cifrar("RC-ABCD-EFGH"), agora()],
  );
  const busca = await chamar(`/api/plataforma/motoboys?busca=${cpf}`, { token: tokenPlat });
  assert.equal(busca.status, 200);
  assert.equal(busca.dados.motoboys.length, 0);
  assert.match(String(busca.dados.avisoBusca ?? ""), /ilegível/i,
    "aviso de possível registro ilegível na busca");
  // Busca que acha não traz aviso.
  const achou = await chamar("/api/plataforma/motoboys?busca=Motoboy%20Valido",
    { token: tokenPlat });
  assert.ok(achou.dados.motoboys.length >= 1);
  assert.equal(achou.dados.avisoBusca, undefined);
});

// ------------------------------------------------------------ DATA-02
test("DATA-02 migração HMAC: UPDATE condicional não sobrescreve alteração concorrente; dupla execução idempotente", async () => {
  const cpf = cpfTeste("935411347");
  const codigo = "RC-WXYZ-2345";
  const id = novoId();
  await pool.query(
    `INSERT INTO contas_motoboy (id, nome, telefone, senha_hash, cpf_cifrado,
       cpf_hash, placa, codigo_hash, codigo_cifrado, criado_em, atualizado_em)
     VALUES ($1,'Concorrente','61988880005','x',$2,$3,'ABC1D23',$4,$5,$6,$6)`,
    [id, cifrarV1(cpf), hashSensivelV1(cpf, "cpf"),
     hashSensivelV1(codigo, "codigo"), cifrarV1(codigo), agora()],
  );
  // Simula outra instância alterando o índice entre a leitura e o UPDATE.
  let interceptou = false;
  const poolConcorrente: db.Consultavel = {
    query: async (sql: string, params?: unknown[]) => {
      if (!interceptou && /UPDATE contas_motoboy SET cpf_hash/.test(sql)) {
        interceptou = true;
        await pool.query(
          "UPDATE contas_motoboy SET cpf_hash = 'concorrente-nao-sobrescrever' WHERE id = $1",
          [id]);
      }
      return pool.query(sql, params);
    },
  };
  const resultado = await db.migrarIndicesHmacV2(poolConcorrente);
  assert.equal(interceptou, true, "migração tentou atualizar");
  const { rows } = await pool.query(
    "SELECT cpf_hash, codigo_hash FROM contas_motoboy WHERE id = $1", [id]);
  assert.equal(rows[0].cpf_hash, "concorrente-nao-sobrescrever",
    "alteração concorrente preservada (UPDATE condicional)");
  assert.equal(rows[0].codigo_hash, hashSensivelV1(codigo, "codigo"),
    "linha inteira não é sobrescrita quando o condicional falha");
  assert.equal(resultado.migrados, 0, "não conta como migrada a linha não atualizada");
  // Restaura o índice v1 e migra de verdade, duas vezes (idempotência).
  await pool.query("UPDATE contas_motoboy SET cpf_hash = $2 WHERE id = $1",
    [id, hashSensivelV1(cpf, "cpf")]);
  const primeira = await db.migrarIndicesHmacV2(pool);
  assert.equal(primeira.migrados, 1);
  const segunda = await db.migrarIndicesHmacV2(pool);
  assert.equal(segunda.migrados, 0, "segunda execução não migra nada");
  const depois = await pool.query(
    "SELECT cpf_hash, codigo_hash FROM contas_motoboy WHERE id = $1", [id]);
  assert.ok(depois.rows[0].cpf_hash.startsWith("v2:"));
  assert.ok(depois.rows[0].codigo_hash.startsWith("v2:"));
  // Busca dual continua achando (v2 agora; v1 antes da migração já era coberto).
  assert.equal((await mb.buscarContaPorCodigo(pool, codigo))?.id, id);
});

// ------------------------------------------------------------ TEST-01
test("TEST-01 guardas do banco de teste: confirmação, destino impresso sem credencial, regex estrita, sem fallback", async () => {
  const guarda: any = await import("../tests-integracao/guarda-banco-teste.js");
  const ok = {
    DATABASE_URL_TESTE: "postgres://usuario:segredo@127.0.0.1:5432/rotacerta_teste",
    CONFIRMO_RESET_BANCO_TESTE: "1",
  };
  const destino = guarda.validarDestinoBancoTeste(ok);
  assert.equal(destino.host, "127.0.0.1");
  assert.equal(destino.banco, "rotacerta_teste");
  const impresso = guarda.descricaoDestinoBancoTeste(destino);
  assert.match(impresso, /127\.0\.0\.1/);
  assert.match(impresso, /rotacerta_teste/);
  assert.ok(!impresso.includes("segredo"), "sem senha no destino impresso");
  assert.ok(!impresso.includes("usuario"), "sem usuário no destino impresso");
  // Variável ausente: falha (nunca pula).
  assert.throws(() => guarda.validarDestinoBancoTeste(
    { CONFIRMO_RESET_BANCO_TESTE: "1" }), /DATABASE_URL_TESTE/);
  // DATABASE_URL não serve de fallback.
  assert.throws(() => guarda.validarDestinoBancoTeste({
    DATABASE_URL: ok.DATABASE_URL_TESTE, CONFIRMO_RESET_BANCO_TESTE: "1",
  }), /DATABASE_URL_TESTE/);
  // Confirmação ausente ou diferente de "1": recusa antes de qualquer DROP.
  assert.throws(() => guarda.validarDestinoBancoTeste(
    { DATABASE_URL_TESTE: ok.DATABASE_URL_TESTE }), /CONFIRMO_RESET_BANCO_TESTE/);
  assert.throws(() => guarda.validarDestinoBancoTeste(
    { ...ok, CONFIRMO_RESET_BANCO_TESTE: "sim" }), /CONFIRMO_RESET_BANCO_TESTE/);
  // Host remoto recusado (produção Neon inclusive).
  assert.throws(() => guarda.validarDestinoBancoTeste({
    ...ok,
    DATABASE_URL_TESTE: "postgres://u:s@ep-exemplo.aws.neon.tech/rotacerta_teste",
  }), /local/i);
  assert.throws(() => guarda.validarDestinoBancoTeste({
    ...ok, DATABASE_URL_TESTE: "postgres://u:s@localhost.evil.com/rotacerta_teste",
  }), /local/i);
  // Nome do banco: regex estrita — "contest" não passa, segmentos test/teste passam.
  for (const nome of ["contest", "producao", "rotacerta", "testes2", "meuteste"]) {
    assert.throws(() => guarda.validarDestinoBancoTeste({
      ...ok, DATABASE_URL_TESTE: `postgres://u:s@localhost:5432/${nome}`,
    }), /teste/i, `banco ${nome} recusado`);
  }
  for (const nome of ["rotacerta_teste", "teste", "test_rotacerta", "rotacerta_test"]) {
    assert.equal(guarda.validarDestinoBancoTeste({
      ...ok, DATABASE_URL_TESTE: `postgres://u:s@localhost:5432/${nome}`,
    }).banco, nome);
  }
  // A suíte de integração usa a guarda e imprime o destino antes do DROP,
  // e o CI declara a confirmação explicitamente.
  const fonteSuite = readFileSync(
    join(process.cwd(), "tests-integracao/postgres-real.test.ts"), "utf8");
  assert.match(fonteSuite, /validarDestinoBancoTeste/);
  assert.ok(
    fonteSuite.indexOf("descricaoDestinoBancoTeste") <
      fonteSuite.indexOf("DROP SCHEMA"),
    "destino impresso antes de qualquer comando destrutivo");
  const ci = readFileSync(join(process.cwd(), ".github/workflows/ci.yml"), "utf8");
  assert.match(ci, /CONFIRMO_RESET_BANCO_TESTE:\s*"?1"?/,
    "CI confirma o reset do banco descartável explicitamente");
});

// ------------------------------------------------------------ PERF-01
test("PERF-01 exportação sem SELECT *: só colunas necessárias, relatório idêntico", async () => {
  const fonte = readFileSync(join(process.cwd(), "src/exportacao-motoboys.ts"), "utf8");
  assert.ok(!/SELECT \* FROM contas_motoboy/.test(fonte), "sem SELECT * na exportação");
  assert.match(fonte, /SELECT id, nome, telefone, email, placa, cpf_cifrado,/);
  const linhas = await dadosExportacaoMotoboys(pool, {});
  assert.ok(linhas.length >= 3, "todas as contas exportadas, sem limite truncando");
  for (const l of linhas) {
    assert.deepEqual(Object.keys(l).sort(), [
      "cadastradoEm", "cpf", "email", "lojaAtiva", "lojasVinculadas",
      "nome", "placa", "status", "telefone",
    ], "mesmas colunas do relatório de sempre");
  }
});

test("DATA-01 completar/editar identificação: ilegível não é apagado nem bloqueia o resto", async () => {
  // Completar: CPF guardado ilegível (teste anterior) + pendente.
  const antes = await pool.query(
    "SELECT cpf_cifrado, cnh_cifrada FROM contas_motoboy WHERE id = $1",
    [moto.contaId]);
  await pool.query(
    "UPDATE contas_motoboy SET identificacao_pendente = true, cnh_cifrada = $2 WHERE id = $1",
    [moto.contaId, cifrar("legado-nao-tocar")]);
  const corpoBase = {
    aceiteTermos: true, versaoDocumentos: "2026-12-24-v3", nome: "Motoboy Ilegivel Teste",
    dataNascimento: "1995-04-12",
    endereco: { logradouro: "Rua de Teste", numero: "1", bairro: "Centro",
      cidade: "Brasília", uf: "DF", cep: "70000000" },
    placa: "ABC1D23",
  };
  const semCpf = await chamar("/api/motoboy/conta/completar-identificacao", {
    metodo: "POST", token: moto.token, corpo: corpoBase,
  });
  assert.equal(semCpf.status, 400);
  assert.equal(semCpf.dados.cpfIlegivel, true, "erro claro, não CPF inválido genérico");
  const meio = await pool.query(
    "SELECT cpf_cifrado FROM contas_motoboy WHERE id = $1", [moto.contaId]);
  assert.equal(meio.rows[0].cpf_cifrado, antes.rows[0].cpf_cifrado,
    "cifrado ilegível intacto após tentativa sem CPF");
  const comCpf = await chamar("/api/motoboy/conta/completar-identificacao", {
    metodo: "POST", token: moto.token,
    corpo: { ...corpoBase, cpf: cpfTeste("529982247") },
  });
  assert.equal(comCpf.status, 200, "CPF novo explícito corrige");
  const depoisCompletar = await pool.query(
    "SELECT cpf_cifrado, cnh_cifrada FROM contas_motoboy WHERE id = $1",
    [moto.contaId]);
  assert.equal(decifrar(depoisCompletar.rows[0].cpf_cifrado), cpfTeste("529982247"));
  assert.equal(decifrar(depoisCompletar.rows[0].cnh_cifrada), "legado-nao-tocar",
    "coluna legada cnh_cifrada não é apagada pela escrita");
  // Editar: nascimento/endereço ilegíveis, edita só a placa.
  const nascCorrompido = corromperTag(cifrar("1995-04-12"));
  const endCorrompido = corromperTag(cifrar(JSON.stringify(corpoBase.endereco)));
  await pool.query(
    `UPDATE contas_motoboy SET data_nascimento_cifrada = $2,
       endereco_cifrado = $3 WHERE id = $1`,
    [moto.contaId, nascCorrompido, endCorrompido]);
  const editar = await chamar("/api/motoboy/conta/editar", {
    metodo: "POST", token: moto.token, corpo: { placa: "XYZ9K87" },
  });
  assert.equal(editar.status, 200, "editar o resto não é bloqueado pelo ilegível");
  const depoisEditar = await pool.query(
    `SELECT placa, data_nascimento_cifrada, endereco_cifrado, cpf_cifrado
       FROM contas_motoboy WHERE id = $1`, [moto.contaId]);
  assert.equal(depoisEditar.rows[0].placa, "XYZ9K87");
  assert.equal(depoisEditar.rows[0].data_nascimento_cifrada, nascCorrompido,
    "nascimento ilegível preservado byte a byte");
  assert.equal(depoisEditar.rows[0].endereco_cifrado, endCorrompido,
    "endereço ilegível preservado byte a byte");
  assert.equal(decifrar(depoisEditar.rows[0].cpf_cifrado), cpfTeste("529982247"),
    "CPF legível continua legível (placeholder de validação não é gravado)");
});

test("DATA-01 telas: marcadores de ilegível nas três telas", () => {
  const painel = readFileSync(join(process.cwd(), "web/painel.html"), "utf8");
  const plataforma = readFileSync(join(process.cwd(), "web/plataforma.html"), "utf8");
  const motoboy = readFileSync(join(process.cwd(), "web/motoboy.html"), "utf8");
  assert.match(painel, /localizadorIlegivel/);
  assert.match(painel, /Localizador do pedido <b>ilegível<\/b>/);
  assert.match(plataforma, /avisoBusca/);
  assert.match(motoboy, /código identificador está <b>ilegível<\/b>/);
});

// Fases 3+4+5 das auditorias (v1.26): performance sem trava na
// leitura, segurança média e layout. Payloads no formato real do
// cliente (APK com Bearer e sem header novo inclusive).
process.env.NODE_ENV = "test";
process.env.ROTACERTA_LOGIN_ATRASO_BASE_MS = "5";
import { test, before, after } from "node:test";
import { lerTelaCompleta } from "./tela-completa.js";
import assert from "node:assert/strict";
import { createCipheriv, createHash, createHmac, randomBytes, scryptSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import * as dom from "../src/dominio.js";
import * as mb from "../src/motoboys.js";
import { criarServidor } from "../src/server.js";
import {
  SCRYPT, _resetChaveDados, cifrar, decifrar, hashSenha, hashSensivel,
  hashSensivelV1, hashesSensivel, verificarSenha,
} from "../src/seguranca.js";
import { agora, novoId } from "../src/util.js";
import { LOJA_DEMO_ID, cpfTeste, semearTeste, vincularMotoboyTeste } from "./seed.js";

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";
let tokenLoja = "";
let moto: { id: string; token: string; codigo: string; contaId: string };

const chamar = async (
  caminho: string,
  opcoes: { metodo?: string; token?: string; corpo?: unknown; headers?: Record<string, string> } = {},
) => {
  const r = await fetch(base + caminho, {
    method: opcoes.metodo ?? "GET",
    headers: {
      "Content-Type": "application/json", "X-RotaCerta": "1",
      ...(opcoes.token ? { Authorization: `Bearer ${opcoes.token}` } : {}),
      ...(opcoes.headers ?? {}),
    },
    body: opcoes.corpo === undefined ? undefined : JSON.stringify(opcoes.corpo),
  });
  const texto = await r.text();
  let dados: any = {};
  try { dados = JSON.parse(texto || "{}"); } catch { dados = { texto }; }
  return { status: r.status, dados, headers: r.headers };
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
    nome: "Motoboy Fase", telefone: "61988887777",
    senha: "senhaMotoboy123", cpfBase: "529982247",
  });
});
after(async () => {
  servidor.close();
  await pool.end?.();
});

// ------------------------------------------------------------ Fase 4
test("P2-2 scrypt: custo novo N=32768, hash antigo verifica e teto rejeita gigante", () => {
  assert.equal(SCRYPT.N, 32768);
  const novo = hashSenha("senha-forte-123");
  assert.match(novo, /^scrypt\$32768\$8\$1\$/);
  assert.equal(verificarSenha("senha-forte-123", novo), true);
  assert.equal(verificarSenha("errada-123", novo), false);
  // Hash antigo N=16384 (formato de produção pré-v1.26) continua válido.
  const salt = randomBytes(16);
  const antigo = ["scrypt", 16384, 8, 1, salt.toString("base64"),
    scryptSync("senha-forte-123", salt, 64, { N: 16384, r: 8, p: 1 }).toString("base64")].join("$");
  assert.equal(verificarSenha("senha-forte-123", antigo), true);
  // Parâmetro adulterado gigante: recusado sem tentar derivar.
  const gigante = antigo.replace("$16384$", "$131072$");
  assert.equal(verificarSenha("senha-forte-123", gigante), false);
});

test("P2-2 login antigo entra e hash é regravado no custo novo", async () => {
  const salt = randomBytes(16);
  const antigo = ["scrypt", 16384, 8, 1, salt.toString("base64"),
    scryptSync("admin123", salt, 64, { N: 16384, r: 8, p: 1 }).toString("base64")].join("$");
  await pool.query("UPDATE usuarios SET senha_hash = $1 WHERE login = 'admin@loja.demo'", [antigo]);
  const login = await chamar("/api/login", {
    metodo: "POST", corpo: { login: "admin@loja.demo", senha: "admin123" },
  });
  assert.equal(login.status, 200, "login antigo não quebra");
  const { rows } = await pool.query(
    "SELECT senha_hash FROM usuarios WHERE login = 'admin@loja.demo'");
  assert.match(rows[0].senha_hash, /^scrypt\$32768\$/, "regravado no custo novo");
  tokenLoja = login.dados.token;
});

test("P2-3 HKDF v2: escrita v2, leitura dual v1, índice v2 com busca dual", () => {
  const cifrado = cifrar("52998224725");
  assert.ok(cifrado.startsWith("v2."), "escrita nova é v2");
  assert.equal(decifrar(cifrado), "52998224725");
  // Registro v1 antigo: AES-GCM com a chave-mestra derivada de dev/teste.
  const mestra = createHash("sha256")
    .update("rotacerta-dados:dev-apenas-nao-usar-em-producao").digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", mestra, iv, { authTagLength: 16 });
  const dados = Buffer.concat([cipher.update("52998224725", "utf8"), cipher.final()]);
  const v1 = ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"),
    dados.toString("base64")].join(".");
  assert.equal(decifrar(v1), "52998224725", "CPF cifrado v1 continua legível");
  assert.ok(hashSensivel("52998224725", "cpf").startsWith("v2:"));
  assert.equal(
    hashSensivelV1("52998224725", "cpf"),
    createHmac("sha256", mestra).update("rotacerta:cpf:52998224725").digest("hex"));
  assert.equal(hashesSensivel("52998224725", "cpf").length, 2);
  assert.notEqual(hashSensivel("52998224725", "cpf").slice(3),
    hashSensivelV1("52998224725", "cpf"), "subchave de índice difere da mestra");
});

test("P2-3 migração de índices: conta v1 vira v2 e continua pesquisável", async () => {
  const cpf = cpfTeste("390533447");
  const codigo = "RC-ABCD-EFGH";
  const id = novoId();
  // Conta como estava antes da v1.26: cifrado v1 + índices v1.
  const mestra = createHash("sha256")
    .update("rotacerta-dados:dev-apenas-nao-usar-em-producao").digest();
  const cifrarV1 = (texto: string) => {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", mestra, iv, { authTagLength: 16 });
    const d = Buffer.concat([c.update(texto, "utf8"), c.final()]);
    return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"),
      d.toString("base64")].join(".");
  };
  await pool.query(
    `INSERT INTO contas_motoboy (id, nome, telefone, senha_hash, cpf_cifrado,
       cpf_hash, placa, codigo_hash, codigo_cifrado, criado_em, atualizado_em)
     VALUES ($1,'Legado Teste','61977776666','x',$2,$3,'ABC1D23',$4,$5,$6,$6)`,
    [id, cifrarV1(cpf), hashSensivelV1(cpf, "cpf"),
     hashSensivelV1(codigo, "codigo"), cifrarV1(codigo), agora()],
  );
  // Antes da migração, a busca dual já acha pelo código.
  assert.equal((await mb.buscarContaPorCodigo(pool, codigo))?.id, id);
  const resultado = await db.migrarIndicesHmacV2(pool);
  assert.ok(resultado.migrados >= 1);
  const { rows } = await pool.query(
    "SELECT cpf_hash, codigo_hash, cpf_cifrado FROM contas_motoboy WHERE id = $1", [id]);
  assert.ok(rows[0].cpf_hash.startsWith("v2:"));
  assert.ok(rows[0].codigo_hash.startsWith("v2:"));
  assert.equal(decifrar(rows[0].cpf_cifrado), cpf, "CPF antigo legível após migração");
  assert.equal((await mb.buscarContaPorCodigo(pool, codigo))?.id, id,
    "pesquisável pelo código após migração");
  const lista = await mb.listarMotoboysPlataforma(pool, cpf);
  assert.ok(lista.some((c: any) => c.id === id), "pesquisável pelo CPF após migração");
  // Idempotente: rodar de novo não migra nada.
  assert.equal((await db.migrarIndicesHmacV2(pool)).migrados, 0);
});

test("P2-3 sem chave e NODE_ENV não explícito: falha fechado", () => {
  const envAntes = process.env.NODE_ENV;
  const chaveAntes = process.env.DATA_ENCRYPTION_KEY;
  delete process.env.DATA_ENCRYPTION_KEY;
  process.env.NODE_ENV = "staging";
  _resetChaveDados();
  try {
    assert.throws(() => cifrar("segredo"), /falha fechado|NODE_ENV/);
  } finally {
    process.env.NODE_ENV = envAntes;
    if (chaveAntes) process.env.DATA_ENCRYPTION_KEY = chaveAntes;
    _resetChaveDados();
  }
  assert.ok(cifrar("segredo").startsWith("v2."), "volta a cifrar em test");
});

test("P2-4 cadastro duplicado: resposta genérica indistinguível", async () => {
  // Loja: e-mail duplicado x merchantId duplicado = mesma resposta.
  await pool.query(
    "UPDATE lojas SET ifood_merchant_id = 'merchant-duplicado-teste' WHERE id = $1",
    [LOJA_DEMO_ID]);
  const corpoLoja = {
    nomeLoja: "Loja Nova", nomeAdmin: "Admin Novo",
    senhaAdmin: "senhaForte123", lat: -15.8, lng: -48.1,
  };
  const dupEmail = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-29-v4", ...corpoLoja, emailAdmin: "admin@loja.demo" },
  });
  const dupMerchant = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-29-v4",
      ...corpoLoja, emailAdmin: "novo-admin@teste.local",
      ifoodMerchantId: "merchant-duplicado-teste",
    },
  });
  assert.equal(dupEmail.status, 409);
  assert.deepEqual(dupEmail.dados, dupMerchant.dados,
    "não dá para saber qual dado já existe");
  assert.match(dupEmail.dados.erro, /faça login/);
  assert.doesNotMatch(dupEmail.dados.erro, /já existe conta com|Este .* já|vinculado a outra/);
  // Motoboy: telefone duplicado x CPF duplicado = mesma resposta.
  const baseMoto = {
    nome: "Outro Motoboy", dataNascimento: "1995-04-12",
    endereco: {
      logradouro: "Rua X", numero: "1", bairro: "Centro",
      cidade: "Brasília", uf: "DF", cep: "70000000",
    },
    placa: "XYZ9K87", senha: "senhaForte123", aceiteTermos: true, versaoDocumentos: "2026-12-29-v4",
  };
  const dupTel = await chamar("/api/motoboy/cadastro", {
    metodo: "POST",
    corpo: { ...baseMoto, telefone: "61988887777", cpf: cpfTeste("111444777") },
  });
  const dupCpf = await chamar("/api/motoboy/cadastro", {
    metodo: "POST",
    corpo: { ...baseMoto, telefone: "61966665555", cpf: cpfTeste("529982247") },
  });
  assert.equal(dupTel.status, 409);
  assert.deepEqual(dupTel.dados, dupCpf.dados);
});

test("P1-2 atraso por conta: progressivo, persistido, dono entra após atraso", async () => {
  assert.equal(db.atrasoLoginContaMs(2), 0);
  assert.equal(db.atrasoLoginContaMs(3), 5);
  assert.equal(db.atrasoLoginContaMs(4), 10);
  assert.equal(db.atrasoLoginContaMs(50), 150, "teto de 30x a base (30s no padrão)");
  // Falhas de IPs variados somam na conta (contador no banco).
  for (let i = 0; i < 3; i++) {
    const r = await chamar("/api/login", {
      metodo: "POST", corpo: { login: "61988887777", senha: "errada123" },
    });
    assert.equal(r.status, 401);
  }
  assert.equal(await db.falhasContaLogin(pool, "61988887777"), 3,
    "persistido no banco: deploy não zera");
  const t0 = Date.now();
  const dono = await chamar("/api/login", {
    metodo: "POST", corpo: { login: "61988887777", senha: "senhaMotoboy123" },
  });
  assert.equal(dono.status, 200, "dono com senha certa entra (sem lockout permanente)");
  assert.ok(Date.now() - t0 >= 5, "esperou o atraso progressivo");
  assert.equal(await db.falhasContaLogin(pool, "61988887777"), 0,
    "sucesso limpa o contador da conta");
  moto = { ...moto, token: dono.dados.token };
});

test("P2-5 webhook fora do limite geral e cota por sessão", async () => {
  // v1.29 A/N5: token falso não ganha cota própria (era o buraco);
  // a cota de 300/min vale para a sessão VALIDADA, por família.
  const falso = await chamar("/api/estado", { token: "token-falso-cota" });
  assert.equal(falso.status, 401, "token falso não autentica nem ganha cota");
  const loginCota = await chamar("/api/login", {
    metodo: "POST", corpo: { login: "admin@loja.demo", senha: "admin123" },
  });
  assert.equal(loginCota.status, 200);
  let ultimoStatus = 0;
  for (let i = 0; i < 305; i++) {
    const r = await chamar("/api/estado", { token: loginCota.dados.token });
    ultimoStatus = r.status;
    if (ultimoStatus === 429) break;
  }
  assert.equal(ultimoStatus, 429, "cota por sessão validada estourou");
  const outraSessao = await chamar("/api/estado", { token: tokenLoja });
  assert.equal(outraSessao.status, 200, "outra sessão no mesmo IP não divide cota");
  const webhook = await chamar("/api/ifood/webhook", {
    metodo: "POST", corpo: { id: "ev-teste" },
  });
  assert.notEqual(webhook.status, 429,
    "webhook tem cota própria, fora do limite geral");
});

test("P2-1 curto: MapLibre local, CSP sem domínio externo de script/style", async () => {
  const painel = await fetch(`${base}/painel`);
  const csp = painel.headers.get("content-security-policy") ?? "";
  assert.doesNotMatch(csp, /unpkg/);
  assert.match(csp, /script-src 'self';/);
  const html = await painel.text();
  assert.ok(html.includes('src="vendor/maplibre-gl-4.7.1.js"'));
  assert.ok(!html.includes("unpkg.com") && !html.includes("leaflet"));
  const js = await fetch(`${base}/vendor/maplibre-gl-4.7.1.js`);
  assert.equal(js.status, 200);
  assert.match(await js.text(), /MapLibre GL JS/);
  const worker = await fetch(`${base}/vendor/maplibre-gl-worker-4.7.1.js`);
  assert.equal(worker.status, 200, "worker local do MapLibre (build CSP)");
  const css = await fetch(`${base}/vendor/maplibre-gl-4.7.1.css`);
  assert.equal(css.status, 200);
  const fora = await fetch(`${base}/vendor/nao-existe.js`);
  assert.equal(fora.status, 404, "vendor é lista fechada");
});

// ------------------------------------------------------------ Fase 3
test("P1-3 equivalência: histórico grande, totais SUM idênticos, extrato paginado", async () => {
  // Histórico antigo grande: 2.000 lançamentos + pedidos entregues
  // velhos + valor a devolver pendente antigo.
  const antigo = new Date(Date.now() - 200 * 24 * 3600_000).toISOString();
  let brutoEsperado = 0;
  let rotasEsperadas = 0;
  const valores: unknown[] = [];
  const tuplas: string[] = [];
  for (let i = 0; i < 2000; i++) {
    const taxa = i % 4 !== 0;
    const valor = taxa ? 10.25 : 80;
    brutoEsperado += valor;
    if (taxa) rotasEsperadas += 1;
    const baseIdx = valores.length;
    tuplas.push(`($${baseIdx + 1},$${baseIdx + 2},$${baseIdx + 3},$${baseIdx + 4},$${baseIdx + 5},$${baseIdx + 6},$${baseIdx + 7},$${baseIdx + 8})`);
    valores.push(novoId(), LOJA_DEMO_ID, moto.id, taxa ? "taxa_entrega" : "diaria",
      valor, `histórico ${i}`, antigo, "teste");
  }
  await pool.query(
    `INSERT INTO lancamentos (id, loja_id, motoboy_id, tipo, valor, descricao, criado_em, autor)
     VALUES ${tuplas.join(",")}`, valores);
  await pool.query(
    `INSERT INTO saldos_a_devolver (id, loja_id, motoboy_id, pedido_id, pedido_codigo,
       valor, forma, status, criado_em)
     VALUES ($1,$2,$3,'ped-antigo','9001',65,'dinheiro','pendente',$4)`,
    [novoId(), LOJA_DEMO_ID, moto.id, antigo]);
  const saldoEsperado = Math.round((brutoEsperado - 65) * 100) / 100;

  // Estado enxuto (tela atual): resumo por SUM bate com a soma manual.
  const enxuto = await chamar("/api/estado", {
    token: tokenLoja, headers: { "X-RotaCerta-Estado": "2" },
  });
  assert.equal(enxuto.status, 200);
  assert.equal(enxuto.dados.resumo.saldoPorMotoboy[moto.id], saldoEsperado);
  assert.equal(enxuto.dados.resumo.rotasPorMotoboy[moto.id], rotasEsperadas);
  assert.equal(enxuto.dados.resumo.caixaPorMotoboy[moto.id], 65);
  assert.ok(enxuto.dados.lancamentos.length < 100,
    "refresh não carrega o histórico inteiro");
  assert.ok(enxuto.dados.saldosADevolver.some((x: any) => x.valor === 65),
    "valor a devolver antigo pendente continua visível");

  // Cliente antigo sem header: histórico completo, como sempre.
  const completo = await chamar("/api/estado", { token: tokenLoja });
  assert.ok(completo.dados.lancamentos.length >= 2000,
    "APK antigo continua recebendo o histórico completo");

  // Visão do motoboy enxuta: saldo idêntico.
  const meu = await chamar("/api/meu", {
    token: moto.token, headers: { "X-RotaCerta-Estado": "2" },
  });
  assert.equal(meu.dados.saldo, saldoEsperado);
  assert.equal(meu.dados.entregasTotal, rotasEsperadas);
  assert.equal(meu.dados.totalADevolver, 65);

  // Extrato paginado por período antigo: total do período bate e
  // histórico continua alcançável página a página.
  const diaAntigo = new Date(Date.parse(antigo) - 3*3600_000).toISOString().slice(0, 10); // dia em America/Sao_Paulo (N3)
  const pagina = await chamar(
    `/api/motoboy/faturamento/${moto.id}?inicio=${diaAntigo}&fim=${diaAntigo}&limite=50`,
    { token: moto.token });
  assert.equal(pagina.status, 200);
  assert.equal(pagina.dados.lancamentos.length, 50);
  assert.equal(pagina.dados.paginacao.totalLancamentosPeriodo, 2000);
  assert.equal(pagina.dados.paginacao.totalPeriodo,
    Math.round(brutoEsperado * 100) / 100);
  assert.equal(pagina.dados.paginacao.temMais, true);
  assert.equal(pagina.dados.vinculo.saldo, saldoEsperado,
    "saldo do histórico inteiro não some na paginação");
  const ultima = await chamar(
    `/api/motoboy/faturamento/${moto.id}?inicio=${diaAntigo}&fim=${diaAntigo}&limite=50&deslocamento=1950`,
    { token: moto.token });
  assert.equal(ultima.dados.lancamentos.length, 50);
  assert.equal(ultima.dados.paginacao.temMais, false);
});

test("P1-3 chat e GPS por SQL direto, marcar-lido conta certo", async () => {
  const msg = await chamar("/api/chat", {
    metodo: "POST", token: tokenLoja,
    corpo: { motoboyId: moto.id, texto: "mensagem fase 3" },
  });
  assert.equal(msg.status, 201);
  const meu = await chamar("/api/meu", {
    token: moto.token, headers: { "X-RotaCerta-Estado": "2" },
  });
  assert.ok(meu.dados.mensagens.some((m: any) => m.texto === "mensagem fase 3"));
  assert.ok(meu.dados.chatNaoLidas >= 1);
  const lido = await chamar("/api/chat/marcar-lido", {
    metodo: "POST", token: moto.token, corpo: {},
  });
  assert.equal(lido.status, 200);
  assert.ok(lido.dados.marcadas >= 1);
  const gps = await chamar("/api/meu/localizacao", {
    metodo: "POST", token: moto.token, corpo: { lat: -15.82, lng: -48.11 },
  });
  assert.equal(gps.status, 200);
  const estado = await chamar("/api/estado", {
    token: tokenLoja, headers: { "X-RotaCerta-Estado": "2" },
  });
  const eu = estado.dados.motoboys.find((m: any) => m.id === moto.id);
  assert.equal(eu.localizacao.lat, -15.82);
});

test("P1-3c verificarPrazos: só loja com devolução vencida é listada", async () => {
  assert.deepEqual(await db.lojasComDevolucaoVencida(pool), []);
  const b = await db.lerLoja(pool, LOJA_DEMO_ID);
  const pedido = b.pedidos.find((p) => p.status === "pronto")!;
  await pool.query(
    `UPDATE pedidos SET status = 'devolucao_pendente', motoboy_id = $2,
       pagamento_rota_cancelada = $3 WHERE id = $1`,
    [pedido.id, moto.id, JSON.stringify({
      status: "pendente",
      canceladoEm: new Date(Date.now() - 25 * 3600_000).toISOString(),
    })],
  );
  assert.deepEqual(await db.lojasComDevolucaoVencida(pool), [LOJA_DEMO_ID]);
  // Abrir o estado fecha a vencida sem desconto (comportamento de sempre).
  const estado = await chamar("/api/estado", {
    token: tokenLoja, headers: { "X-RotaCerta-Estado": "2" },
  });
  assert.equal(estado.status, 200);
  const { rows } = await pool.query(
    "SELECT status, nao_devolucao FROM pedidos WHERE id = $1", [pedido.id]);
  assert.equal(rows[0].status, "nao_devolvido");
  const nd = typeof rows[0].nao_devolucao === "string"
    ? JSON.parse(rows[0].nao_devolucao) : rows[0].nao_devolucao;
  assert.equal(nd.valorDescontado, 0, "encerra sem desconto");
  assert.deepEqual(await db.lojasComDevolucaoVencida(pool), []);
});

test("corrida invariantes: despacho repetido recusa, CHEGUEI/entrega não duplicam taxa", async () => {
  // Corrida de verdade (transações simultâneas) roda na suíte
  // Postgres real; aqui os invariantes que a trava protege.
  const b = await db.lerLoja(pool, LOJA_DEMO_ID);
  const pedido = b.pedidos.find((p) => p.status === "confirmado")!;
  const despacho = await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja,
    corpo: { pedidoIds: [pedido.id], motoboyId: moto.id },
  });
  assert.equal(despacho.status, 200);
  const deNovo = await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja,
    corpo: { pedidoIds: [pedido.id], motoboyId: moto.id },
  });
  assert.notEqual(deNovo.status, 200, "segundo despacho do mesmo pedido recusa");
  const cheguei1 = await chamar(`/api/pedidos/${pedido.id}/cheguei`, {
    metodo: "POST", token: moto.token, corpo: {},
  });
  const cheguei2 = await chamar(`/api/pedidos/${pedido.id}/cheguei`, {
    metodo: "POST", token: moto.token, corpo: {},
  });
  assert.equal(cheguei1.status, 200);
  assert.equal(cheguei2.status, 200, "CHEGUEI repetido é idempotente");
  const { rows } = await pool.query(
    "SELECT COUNT(*) AS n FROM lancamentos WHERE pedido_id = $1 AND tipo = 'taxa_entrega'",
    [pedido.id]);
  assert.ok(Number(rows[0].n) <= 1, "nenhuma taxa duplicada");
});

// ------------------------------------------------------------ Fase 5
test("Fase 5 telas: Ajustes, Sair fora do topo, Aparência no fim, alvos 44px", () => {
  const ler = (arq: string) =>
    readFileSync(join(process.cwd(), "web", arq), "utf8");
  const painel = lerTelaCompleta("painel");
  const motoboy = lerTelaCompleta("motoboy");
  const plataforma = lerTelaCompleta("plataforma");
  for (const html of [painel, motoboy, plataforma]) {
    assert.ok(html.includes("button.mini{min-height:44px"), "mini >= 44px");
    assert.ok(!html.includes("button.mini{min-height:38px}"), "sem mini de 38px valendo");
  }
  assert.ok(painel.includes("Ajustes</button>"), "aba curta Ajustes");
  assert.ok(!painel.includes("Configurações</button>"));
  const topoPainel = painel.slice(painel.indexOf('<header class="topo"'),
    painel.indexOf("</header>"));
  assert.ok(!topoPainel.includes("sair()"), "Sair saiu do cabeçalho do painel");
  assert.ok(painel.includes('<h3>Sessão</h3>'), "Sair mora em Ajustes");
  assert.ok(painel.includes("padding:14px 92px 14px 16px"),
    "chat flutuante não cobre Despachar para");
  assert.ok(painel.includes('class="rotulo-campo" for="loginUsuario"'),
    "rótulo visível no login do painel");
  const topoPlat = plataforma.slice(plataforma.indexOf('<header class="topo"'),
    plataforma.indexOf("</header>"));
  assert.ok(!topoPlat.includes("sair()"), "Sair saiu do cabeçalho da plataforma");
  assert.ok(plataforma.indexOf("<h2>Aparência</h2>") >
    plataforma.indexOf("<h2>Motoboys"), "Aparência no fim da plataforma");
  assert.ok(plataforma.includes('placeholder="Buscar…"'), "placeholder curto");
  assert.ok(!plataforma.includes('placeholder="Buscar por nome'),
    "placeholder longo removido");
  assert.ok(motoboy.includes("Ajustes</button>"));
  assert.ok(motoboy.includes("limite=50"), "extrato paginado na tela do motoboy");
});

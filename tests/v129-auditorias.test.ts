// v1.29 — correções das duas auditorias do Claude (N1-N15 / A-M).
process.env.NODE_ENV = "test";
process.env.ROTACERTA_LOGIN_ATRASO_BASE_MS = "1";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import * as dom from "../src/dominio.js";
import { chaveFalhaLogin, criarServidor } from "../src/server.js";
import { Limitador, hashSensivel, hashToken } from "../src/seguranca.js";
import { DOCUMENTOS_VERSAO, hashDocumentos, infoDocumentos } from "../src/documentos-legais.js";
import { registrarPagamentoERenovar } from "../src/assinatura.js";
import { extratoVinculo } from "../src/motoboys.js";
import { bancoSeed, cpfTeste, LOJA_DEMO_ID, semearTeste } from "./seed.js";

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
after(async () => { servidor.close(); await pool.end?.(); });

async function chamar(caminho: string, { metodo = "GET", token, corpo, headers }: any = {}) {
  const r = await fetch(base + caminho, {
    method: metodo,
    headers: { "Content-Type": "application/json", "X-RotaCerta": "1",
      ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(headers ?? {}) },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  return { status: r.status, dados: await r.json().catch(() => ({})) };
}

test("B/N4: chave normaliza letras e login com letra não entra nem escapa do contador", async () => {
  for (const v of ["61999990001", "a61999990001", "b61999990001", "zz61999990001",
    "61999990001a", "x+55 61 99999-0001", "(61) 99999-0001"])
    assert.equal(chaveFalhaLogin(v), "61999990001", v);
  assert.equal(chaveFalhaLogin("Admin@Loja.com"), "admin@loja.com");
  // senha certa com prefixo de letra: recusado (telefone com letras é inválido)
  const comLetra = await chamar("/api/login", { metodo: "POST",
    corpo: { login: "zz61999990001", senha: "1234" } });
  assert.equal(comLetra.status, 401);
  // variações somam: 4 falhas com letras + esta = bloqueio na próxima
  for (const v of ["a61999990001", "b61999990001", "c61999990001", "d61999990001"]) {
    const r = await chamar("/api/login", { metodo: "POST", corpo: { login: v, senha: "errada" } });
    assert.equal(r.status, 401, v);
  }
  const bloqueado = await chamar("/api/login", { metodo: "POST",
    corpo: { login: "61999990001", senha: "1234" } });
  assert.equal(bloqueado.status, 429, "contador somou as variações com letras");
});

test("A/N5: Limitador tem teto de chaves e poda barata", () => {
  const lim = new Limitador(5, 60_000, 100);
  for (let i = 0; i < 5000; i++) lim.permitir(`k${i}`, 1000 + i);
  assert.ok((lim as any).janelas.size <= 100, `size=${(lim as any).janelas.size}`);
});


test("C/N1: nao_devolvido não reabre por conclusão nem cancelamento tardios", () => {
  const b = bancoSeed();
  const p = b.pedidos[1];
  p.status = "despachado"; p.motoboyId = b.motoboys[0].id; p.valorRota = 20;
  dom.cancelarPedido(b, p.id, "iFood");
  dom.encerrarNaoDevolvido(b, p.id, "parcial", "loja", 80);
  assert.equal(p.status, "nao_devolvido");
  const lancAntes = b.lancamentos.length;
  dom.concluirPedidoIfood(b, p.id);
  assert.equal(p.status, "nao_devolvido", "CONCLUDED tardio não reabre");
  assert.equal(b.lancamentos.length, lancAntes, "sem lançamento novo");
  assert.throws(() => dom.cancelarPedido(b, p.id, "iFood"), /nao_devolvido|já está/);
  assert.equal(p.status, "nao_devolvido");
  assert.equal(b.lancamentos.length, lancAntes);
  assert.equal(dom.ehStatusFinalPedido("nao_devolvido"), true);
});

test("D/N2: valor a cobrar prevalece; declarado registrado e divergência sinalizada", () => {
  const b = bancoSeed();
  const mk = (codigo: string, esperado?: number, declarado?: number) => {
    const p: any = { ...b.pedidos[1], id: `p-${codigo}`, codigo, status: "despachado",
      motoboyId: b.motoboys[0].id, valorRota: 10, pagamento: "dinheiro",
      valorACobrar: esperado, valorRecebido: declarado, tentativasCodigo: 0 };
    b.pedidos.push(p);
    dom.concluirPedidoIfood(b, p.id);
    return b.saldosADevolver.find((s) => s.pedidoId === p.id);
  };
  const sub = mk("2001", 100, 0.01);
  assert.equal(sub?.valor, 100, "subdeclaração não reduz o devido");
  assert.equal((sub as any)?.valorDeclarado, 0.01);
  assert.equal((sub as any)?.valorEsperado, 100);
  assert.equal((sub as any)?.divergencia, true);
  const maior = mk("2002", 50, 100); // troco/nota: não vira dívida maior
  assert.equal(maior?.valor, 50);
  assert.equal((maior as any)?.divergencia, true);
  const semEsperado = mk("2003", undefined, 33.5);
  assert.equal(semEsperado?.valor, 33.5, "sem esperado usa declarado");
  assert.equal((semEsperado as any)?.divergencia, false);
  const igual = mk("2004", 40, 40);
  assert.equal(igual?.valor, 40);
  assert.equal((igual as any)?.divergencia, false);
});

test("E: aceite conferido por versão+hash; preencher identificação re-consulta", async () => {
  const loja = await chamar("/api/lojas/cadastro", { metodo: "POST", corpo: {
    nomeLoja: "Loja E", nomeAdmin: "Admin", emailAdmin: "e@loja.com",
    senhaAdmin: "senhaForte123", lat: -15.82, lng: -48.1,
    aceiteDocumentos: true, versaoDocumentos: DOCUMENTOS_VERSAO } });
  assert.equal(loja.status, 201, JSON.stringify(loja.dados));
  const uid = loja.dados.usuario.id;
  assert.equal(await db.aceitouDocumentos(pool, { usuarioId: uid },
    DOCUMENTOS_VERSAO, infoDocumentos().hash), true);
  assert.equal(await db.aceitouDocumentos(pool, { usuarioId: uid },
    DOCUMENTOS_VERSAO, "hash-de-texto-preenchido"), false,
    "hash diferente (identificação preenchida) exige novo aceite");
  // novo aceite do novo hash coexiste com o antigo (registro íntegro)
  await db.registrarAceiteDocumentos(pool, { perfil: "loja", usuarioId: uid,
    lojaId: loja.dados.lojaId, versao: DOCUMENTOS_VERSAO,
    hashDocumentos: "hash-de-texto-preenchido" });
  const { rows } = await pool.query(
    "SELECT hash_documentos FROM aceites_documentos WHERE usuario_id=$1", [uid]);
  assert.equal(rows.length, 2);
  assert.equal(infoDocumentos().identificacaoPendente, true,
    "sem env, identificação pendente sinalizada");
  const preenchido = infoDocumentos({ ROTACERTA_CONTROLADOR_NOME: "X",
    ROTACERTA_CONTROLADOR_DOCUMENTO: "1", ROTACERTA_CONTROLADOR_ENDERECO: "Rua",
    ROTACERTA_ENCARREGADO_NOME: "Y", ROTACERTA_ENCARREGADO_EMAIL: "y@x.com",
    ROTACERTA_CONTATO_EMAIL: "c@x.com" } as any);
  assert.equal(preenchido.identificacaoPendente, false);
  assert.notEqual(preenchido.hash, infoDocumentos().hash);
});

test("L: IP do aceite gravado com HMAC, não SHA-256 puro", async () => {
  const { rows } = await pool.query(
    "SELECT ip_hash FROM aceites_documentos WHERE ip_hash IS NOT NULL LIMIT 1");
  assert.ok(rows.length);
  assert.ok([hashSensivel("127.0.0.1", "aceite-ip"),
    hashSensivel("::ffff:127.0.0.1", "aceite-ip")].includes(rows[0].ip_hash),
    rows[0].ip_hash);
  assert.notEqual(rows[0].ip_hash, hashToken("127.0.0.1"));
});

test("K/N12: assinatura '149.90' não vira 14990; pt-BR continua certo", async () => {
  const loja = await chamar("/api/lojas/cadastro", { metodo: "POST", corpo: {
    nomeLoja: "Loja K", nomeAdmin: "Admin", emailAdmin: "k@loja.com",
    senhaAdmin: "senhaForte123", lat: -15.82, lng: -48.1 } });
  const r1 = await registrarPagamentoERenovar(pool, loja.dados.lojaId,
    { id: "admin", nome: "Admin" }, { valor: "149.90" } as any);
  assert.equal(r1.assinatura?.valor, 149.9);
  const r2 = await registrarPagamentoERenovar(pool, loja.dados.lojaId,
    { id: "admin", nome: "Admin" }, { valor: "1.234,56" } as any);
  assert.equal(r2.assinatura?.valor, 1234.56);
  const r3 = await registrarPagamentoERenovar(pool, loja.dados.lojaId,
    { id: "admin", nome: "Admin" }, { valor: 149.9 } as any);
  assert.equal(r3.assinatura?.valor, 149.9);
});

test("N3: extrato por data usa America/Sao_Paulo (lançamento 22h local fica no dia)", async () => {
  // conta+vinculo mínimos via cadastro/convite seria longo; usa SQL direto
  const vinculoId = "vinculo-n3";
  const cad = await chamar("/api/motoboy/cadastro", { metodo: "POST", corpo: {
    nome: "Teste N3", telefone: "61977770001", senha: "senhaForte123",
    cpf: cpfTeste("123456789"), dataNascimento: "1995-04-12", placa: "ABC1D23",
    endereco: { logradouro: "Rua", numero: "1", bairro: "Centro",
      cidade: "Brasília", uf: "DF", cep: "70000000" },
    aceiteTermos: true, versaoDocumentos: DOCUMENTOS_VERSAO } });
  assert.equal(cad.status, 201, JSON.stringify(cad.dados));
  const contaId = cad.dados.conta.id;
  await pool.query(`INSERT INTO motoboys (id, loja_id, nome, telefone, conta_id, status_vinculo)
    VALUES ($1,$2,'Teste N3','61977770001',$3,'ativo') ON CONFLICT DO NOTHING`,
    [vinculoId, LOJA_DEMO_ID, contaId]);
  // 2026-12-20 22:30 em SP = 2026-12-21T01:30Z
  await pool.query(`INSERT INTO lancamentos (id, loja_id, motoboy_id, tipo, valor, descricao, criado_em, autor)
    VALUES ('lanc-n3',$1,$2,'taxa_entrega',10,'rota','2026-12-21T01:30:00.000Z','teste')
    ON CONFLICT DO NOTHING`, [LOJA_DEMO_ID, vinculoId]);
  const ext = await extratoVinculo(pool, contaId, vinculoId,
    { inicio: "2026-12-20", fim: "2026-12-20" });
  assert.ok(ext);
  assert.equal(ext!.lancamentos.length, 1, "22h30 local pertence ao dia 20");
  const ext21 = await extratoVinculo(pool, contaId, vinculoId,
    { inicio: "2026-12-21", fim: "2026-12-21" });
  assert.equal(ext21!.lancamentos.length, 0);
});

test("N6: reserva atômica antes de verificar — paralelas recebem contagens distintas", async () => {
  const rs = await Promise.all(Array.from({ length: 10 }, () =>
    db.reservarTentativaContaLogin(pool, "conta-paralela")));
  assert.deepEqual([...rs].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  await db.limparFalhasContaLogin(pool, "conta-paralela");
  assert.equal(await db.reservarTentativaContaLogin(pool, "conta-paralela"), 1);
});

test("A/N5: token falso rotativo recebe 429 pelo teto de IP", async () => {
  let ultimo = 0;
  for (let i = 0; i < 1600; i++) {
    const r = await fetch(base + "/api/estado", {
      headers: { Authorization: `Bearer falso-${i}-${Math.random()}` } });
    ultimo = r.status;
    await r.text();
    if (ultimo === 429) break;
  }
  assert.equal(ultimo, 429);
});

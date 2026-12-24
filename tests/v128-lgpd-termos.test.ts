// v1.28 LGPD/Termos: documentos públicos versionados (/termos,
// /privacidade), aceite obrigatório antes de operar (loja e motoboy),
// registro auditável (quem/quando/versão/hash), extrato/saldo sempre
// visíveis sem aceite, rota já despachada conclui, APK antigo recusado
// com caminho de aceite (sem beco), nova versão exige novo aceite.
process.env.NODE_ENV = "test";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";
import {
  DOCUMENTOS_VERSAO, hashDocumentos, infoDocumentos,
} from "../src/documentos-legais.js";
import { cpfTeste } from "./seed.js";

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

async function chamar(caminho: string, { metodo = "GET", token, corpo }: {
  metodo?: string; token?: string; corpo?: unknown;
} = {}) {
  const r = await fetch(base + caminho, {
    method: metodo,
    headers: {
      "Content-Type": "application/json", "X-RotaCerta": "1",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  return { status: r.status, dados: await r.json().catch(() => ({})) };
}

const pedidoManual = (codigo: string) => ({
  codigo, cliente: "Cliente", itensResumo: "1x item",
  endereco: "Rua A, 1", bairro: "Centro", lat: -15.83, lng: -48.12,
  pagamento: "dinheiro", valorPedido: 60,
});

let tokenLoja = "", lojaId = "", tokenMoto = "", vinculoId = "", contaMotoId = "";

test("documentos públicos sem login: /termos, /privacidade e info versionada", async () => {
  for (const [rota, titulo] of [["/termos", "Termos de Uso"],
    ["/privacidade", "Aviso de Privacidade"]] as const) {
    const r = await fetch(base + rota);
    assert.equal(r.status, 200, rota);
    const html = await r.text();
    assert.match(html, new RegExp(titulo));
    assert.match(html, new RegExp(DOCUMENTOS_VERSAO));
    assert.match(html, /viewport/, "legível no celular");
    assert.match(html, /href="\/termos"/);
    assert.match(html, /href="\/privacidade"/);
  }
  const info = await chamar("/api/documentos-legais");
  assert.equal(info.status, 200);
  assert.equal(info.dados.versao, DOCUMENTOS_VERSAO);
  assert.equal(info.dados.hash, hashDocumentos());
  assert.equal(info.dados.termosUrl, "/termos");
  assert.equal(info.dados.privacidadeUrl, "/privacidade");
  // Sem env preenchida, marcador honesto — nunca CNPJ/e-mail inventado.
  const termos = await (await fetch(base + "/termos")).text();
  assert.match(termos, /a preencher pelo responsável|Controlador/);
  assert.doesNotMatch(termos, /blindagem total|risco zero/i);
});

test("loja antiga (payload sem aceite): lê extrato, não opera, aceita e opera", async () => {
  const loja = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { nomeLoja: "Loja LGPD", nomeAdmin: "Admin",
      emailAdmin: "lgpd@loja.com", senhaAdmin: "senhaForte123",
      lat: -15.82, lng: -48.1 },
  });
  assert.equal(loja.status, 201, JSON.stringify(loja.dados));
  assert.equal(loja.dados.documentosLegais.aceito, false);
  tokenLoja = loja.dados.token;
  lojaId = loja.dados.lojaId;

  // Aceite de versão antiga registrado NÃO libera a vigente.
  await db.registrarAceiteDocumentos(pool, {
    perfil: "loja", usuarioId: loja.dados.usuario.id, lojaId,
    versao: "2026-12-17-v2", hashDocumentos: "hash-antigo",
  });

  const estado = await chamar("/api/estado", { token: tokenLoja });
  assert.equal(estado.status, 200, "leitura/extrato visíveis sem aceite");
  assert.equal(estado.dados.documentosLegais.aceito, false);
  assert.equal(estado.dados.documentosLegais.versao, DOCUMENTOS_VERSAO);

  const bloqueado = await chamar("/api/pedidos", {
    metodo: "POST", token: tokenLoja, corpo: pedidoManual("9101"),
  });
  assert.equal(bloqueado.status, 403);
  assert.equal(bloqueado.dados.aceiteDocumentosPendente, true);
  assert.match(bloqueado.dados.erro, /\/termos/);
  assert.match(bloqueado.dados.erro, /extrato/);

  const versaoErrada = await chamar("/api/aceite-documentos", {
    metodo: "POST", token: tokenLoja,
    corpo: { aceite: true, versao: "2026-12-17-v2" },
  });
  assert.equal(versaoErrada.status, 400, "versão antiga não aceita");

  const aceite = await chamar("/api/aceite-documentos", {
    metodo: "POST", token: tokenLoja,
    corpo: { aceite: true, versao: DOCUMENTOS_VERSAO },
  });
  assert.equal(aceite.status, 200, JSON.stringify(aceite.dados));
  assert.equal(aceite.dados.documentosLegais.aceito, true);

  // Registro auditável: quem, quando, versão, hash do texto aceito.
  const { rows } = await pool.query(
    `SELECT * FROM aceites_documentos WHERE versao = $1`, [DOCUMENTOS_VERSAO]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].perfil, "loja");
  assert.equal(rows[0].usuario_id, loja.dados.usuario.id);
  assert.equal(rows[0].loja_id, lojaId);
  assert.equal(rows[0].hash_documentos, infoDocumentos().hash);
  assert.ok(rows[0].aceito_em, "quando registrado");
  assert.ok(!String(rows[0].ip_hash ?? "").includes("127.0.0.1"),
    "IP só como hash");

  // Idempotente: aceitar de novo não muda o horário original.
  const deNovo = await chamar("/api/aceite-documentos", {
    metodo: "POST", token: tokenLoja,
    corpo: { aceite: true, versao: DOCUMENTOS_VERSAO },
  });
  assert.equal(deNovo.status, 200);
  const depois = await pool.query(
    `SELECT aceito_em FROM aceites_documentos WHERE versao = $1`,
    [DOCUMENTOS_VERSAO]);
  assert.equal(depois.rows.length, 1);
  assert.equal(String(depois.rows[0].aceito_em), String(rows[0].aceito_em));

  const criado = await chamar("/api/pedidos", {
    metodo: "POST", token: tokenLoja, corpo: pedidoManual("9101"),
  });
  assert.equal(criado.status, 201, "operação liberada após aceite");
});

test("motoboy antigo: convite não aceita sem aceite; recusar pode; depois aceita e vincula", async () => {
  const cadastro = await chamar("/api/motoboy/cadastro", {
    metodo: "POST",
    corpo: {
      nome: "João LGPD", telefone: "61988882222", cpf: cpfTeste("987654321"),
      dataNascimento: "1995-04-12",
      endereco: { logradouro: "Rua de Teste", numero: "1", bairro: "Centro",
        cidade: "Brasília", uf: "DF", cep: "70000000" },
      placa: "ABC1D23", senha: "senhaForte123", aceiteTermos: true,
      // sem versaoDocumentos: payload de APK antigo
    },
  });
  assert.equal(cadastro.status, 201, JSON.stringify(cadastro.dados));
  assert.equal(cadastro.dados.documentosLegais.aceito, false);
  tokenMoto = cadastro.dados.token;
  contaMotoId = cadastro.dados.conta.id;

  const meu = await chamar("/api/meu", { token: tokenMoto });
  assert.equal(meu.status, 200, "saldo/extrato visíveis sem aceite");
  assert.equal(meu.dados.documentosLegais.aceito, false);

  const convite = await chamar("/api/loja/motoboys/convidar", {
    metodo: "POST", token: tokenLoja,
    corpo: { codigo: cadastro.dados.codigoIdentificador, diaria: 80 },
  });
  assert.equal(convite.status, 201, JSON.stringify(convite.dados));
  vinculoId = convite.dados.vinculoId;

  const aceitarSemAceite = await chamar(
    `/api/motoboy/convites/${vinculoId}/responder`,
    { metodo: "POST", token: tokenMoto, corpo: { aceitar: true } });
  assert.equal(aceitarSemAceite.status, 403);
  assert.equal(aceitarSemAceite.dados.aceiteDocumentosPendente, true);
  assert.match(aceitarSemAceite.dados.erro, /\/privacidade/);

  // Recusar continua possível (sem beco, sem apagar conta/saldo).
  const recusar = await chamar(
    `/api/motoboy/convites/${vinculoId}/responder`,
    { metodo: "POST", token: tokenMoto, corpo: { resposta: "recusar" } });
  assert.equal(recusar.status, 200, JSON.stringify(recusar.dados));

  const aceite = await chamar("/api/aceite-documentos", {
    metodo: "POST", token: tokenMoto,
    corpo: { aceite: true, versao: DOCUMENTOS_VERSAO },
  });
  assert.equal(aceite.status, 200);

  const reconvite = await chamar("/api/loja/motoboys/convidar", {
    metodo: "POST", token: tokenLoja,
    corpo: { codigo: cadastro.dados.codigoIdentificador, diaria: 80 },
  });
  assert.equal(reconvite.status, 201, "sem cooldown de reconvite");
  vinculoId = reconvite.dados.vinculoId;
  const aceitar = await chamar(
    `/api/motoboy/convites/${vinculoId}/responder`,
    { metodo: "POST", token: tokenMoto, corpo: { aceitar: true } });
  assert.equal(aceitar.status, 200, JSON.stringify(aceitar.dados));
  const ativar = await chamar("/api/motoboy/loja-ativa", {
    metodo: "POST", token: tokenMoto, corpo: { vinculoId },
  });
  assert.equal(ativar.status, 200);
});

test("nova versão (aceite apagado): rota despachada conclui, despacho novo é recusado", async () => {
  const criado = await chamar("/api/pedidos", {
    metodo: "POST", token: tokenLoja, corpo: pedidoManual("9102"),
  });
  assert.equal(criado.status, 201);
  const pedidoId = criado.dados.pedido.id;
  const desp = await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja,
    corpo: { pedidoIds: [pedidoId], motoboyId: vinculoId },
  });
  assert.equal(desp.status, 200, JSON.stringify(desp.dados));

  // Simula publicação de nova versão: aceite vigente deixa de valer.
  await pool.query(
    `DELETE FROM aceites_documentos WHERE conta_motoboy_id = $1`,
    [contaMotoId]);

  // Rota já despachada completa sem aceite (CHEGUEI + confirmar).
  const cheguei = await chamar(`/api/pedidos/${pedidoId}/cheguei`, {
    metodo: "POST", token: tokenMoto, corpo: {},
  });
  assert.equal(cheguei.status, 200, JSON.stringify(cheguei.dados));
  const entrega = await chamar(`/api/pedidos/${pedidoId}/confirmar-entrega`, {
    metodo: "POST", token: tokenMoto,
    corpo: { codigoCliente: "4321", valorRecebido: 60 },
  });
  assert.equal(entrega.status, 200, JSON.stringify(entrega.dados));

  // Extrato continua visível; despacho novo para ele é recusado.
  const fat = await chamar(`/api/motoboy/faturamento/${vinculoId}`,
    { token: tokenMoto });
  assert.equal(fat.status, 200);
  assert.ok(fat.dados.lancamentos.length >= 1, "extrato preservado");

  const criado2 = await chamar("/api/pedidos", {
    metodo: "POST", token: tokenLoja, corpo: pedidoManual("9103"),
  });
  const desp2 = await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja,
    corpo: { pedidoIds: [criado2.dados.pedido.id], motoboyId: vinculoId },
  });
  assert.equal(desp2.status, 403);
  assert.equal(desp2.dados.aceiteDocumentosPendente, true);

  // Aceitar de novo destrava o despacho (recusa não apagou nada).
  const aceite = await chamar("/api/aceite-documentos", {
    metodo: "POST", token: tokenMoto,
    corpo: { aceite: true, versao: DOCUMENTOS_VERSAO },
  });
  assert.equal(aceite.status, 200);
  const desp3 = await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja,
    corpo: { pedidoIds: [criado2.dados.pedido.id], motoboyId: vinculoId },
  });
  assert.equal(desp3.status, 200, JSON.stringify(desp3.dados));
});

test("cadastro novo com a versão vigente já nasce aceito (loja e motoboy)", async () => {
  const loja = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { nomeLoja: "Loja Nova", nomeAdmin: "Admin",
      emailAdmin: "nova@loja.com", senhaAdmin: "senhaForte123",
      lat: -15.82, lng: -48.1,
      aceiteDocumentos: true, versaoDocumentos: DOCUMENTOS_VERSAO },
  });
  assert.equal(loja.status, 201);
  assert.equal(loja.dados.documentosLegais.aceito, true);
  const criado = await chamar("/api/pedidos", {
    metodo: "POST", token: loja.dados.token, corpo: pedidoManual("9104"),
  });
  assert.equal(criado.status, 201, "opera direto, sem tela extra");

  const moto = await chamar("/api/motoboy/cadastro", {
    metodo: "POST",
    corpo: {
      nome: "Maria Nova", telefone: "61988883333", cpf: cpfTeste("111222333"),
      dataNascimento: "1996-05-10",
      endereco: { logradouro: "Rua de Teste", numero: "2", bairro: "Centro",
        cidade: "Brasília", uf: "DF", cep: "70000000" },
      placa: "XYZ9K87", senha: "senhaForte123", aceiteTermos: true,
      versaoDocumentos: DOCUMENTOS_VERSAO,
    },
  });
  assert.equal(moto.status, 201, JSON.stringify(moto.dados));
  assert.equal(moto.dados.documentosLegais.aceito, true);
});

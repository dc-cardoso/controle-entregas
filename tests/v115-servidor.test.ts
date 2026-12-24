// Auditoria v1.15 — regressões do servidor:
// 1) completar identificação de conta migrada (bug do nome completo
//    invisível): formulário antigo não enviava nome/CPF e o servidor
//    exigia os dois; agora nome/CPF guardados valem como reserva e o
//    formulário novo envia os campos. Aceite de termos é exigido.
// 2) login do motoboy com +55 normaliza igual ao cadastro.
// 3) step-up de senha para criar usuário.
// 4) convite expirado não aparece mais em /api/meu.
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

let tokenLoja = "", tokenMoto = "", codigo = "";

test("preparação: loja e motoboy vinculado", async () => {
  const loja = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3", nomeLoja: "Loja V115", nomeAdmin: "Admin",
      emailAdmin: "v115@loja.com", senhaAdmin: "senhaForte123",
      lat: -15.82, lng: -48.1 },
  });
  assert.equal(loja.status, 201, JSON.stringify(loja.dados));
  tokenLoja = loja.dados.token;
  const moto = await vincularMotoboyTeste(chamar, tokenLoja, {
    nome: "João V115", telefone: "61988883333", senha: "senhaForte123",
    cpfBase: "123456789", diaria: 80,
  });
  tokenMoto = moto.token; codigo = moto.codigo;
});

test("login do motoboy com +55 funciona", async () => {
  const r = await chamar("/api/login", {
    metodo: "POST", corpo: { login: "+5561988883333", senha: "senhaForte123" },
  });
  assert.equal(r.status, 200, JSON.stringify(r.dados));
});

test("completar identificação: migrado sem nome/CPF no corpo não fica em beco", async () => {
  // Simula conta migrada: pendente e só primeiro nome guardado.
  await pool.query(
    "UPDATE contas_motoboy SET identificacao_pendente = true, nome = 'João' WHERE telefone = '61988883333'",
  );
  const corpoBase = {
    dataNascimento: "1990-05-10",
    endereco: { logradouro: "Rua A", numero: "10", bairro: "Centro",
      cidade: "Brasília", uf: "DF", cep: "72220000" },
    placa: "ABC1D23",
  };
  // Sem aceite: recusado (antes o aceite era ignorado).
  const semAceite = await chamar("/api/motoboy/conta/completar-identificacao", {
    metodo: "POST", token: tokenMoto,
    corpo: { ...corpoBase, nome: "João V115", aceiteTermos: false },
  });
  assert.equal(semAceite.status, 400);
  // Formulário novo: envia nome completo, CPF vazio (vale o guardado).
  const ok = await chamar("/api/motoboy/conta/completar-identificacao", {
    metodo: "POST", token: tokenMoto,
    corpo: { ...corpoBase, nome: "João V115", cpf: "", aceiteTermos: true },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.dados));
  const meu = await chamar("/api/meu", { token: tokenMoto });
  assert.equal(meu.dados.identificacaoPendente, false);
});

test("criar usuário exige confirmação de senha do admin", async () => {
  const sem = await chamar("/api/usuarios", {
    metodo: "POST", token: tokenLoja,
    corpo: { nome: "Extra", login: "extra@v115.com",
      perfil: "administrador", senhaTemporaria: "temporaria123" },
  });
  assert.equal(sem.status, 401);
  const com = await chamar("/api/usuarios", {
    metodo: "POST", token: tokenLoja,
    corpo: { nome: "Extra", login: "extra@v115.com",
      perfil: "administrador", senhaTemporaria: "temporaria123",
      senhaConfirmacao: "senhaForte123" },
  });
  assert.equal(com.status, 201, JSON.stringify(com.dados));
});

test("convite expirado some de /api/meu e prévia avisa vínculo", async () => {
  const previa = await chamar("/api/motoboys/convidar/previa", {
    metodo: "POST", token: tokenLoja, corpo: { codigo },
  });
  assert.equal(previa.status, 200, JSON.stringify(previa.dados));
  assert.equal(previa.dados.previa.jaVinculado, true);
  // Desliga e reconvida, depois expira o convite no banco.
  const estado = await chamar("/api/estado", { token: tokenLoja });
  const vinculo = estado.dados.motoboys[0];
  const desligar = await chamar(`/api/motoboys/${vinculo.id}/desligar`, {
    metodo: "POST", token: tokenLoja,
    corpo: { senhaConfirmacao: "senhaForte123" },
  });
  assert.equal(desligar.status, 200, JSON.stringify(desligar.dados));
  const convite = await chamar("/api/motoboys/convidar", {
    metodo: "POST", token: tokenLoja, corpo: { codigo, diaria: 80 },
  });
  assert.equal(convite.status, 201, JSON.stringify(convite.dados));
  await pool.query(
    "UPDATE motoboys SET convite_expira_em = '2020-01-01T00:00:00.000Z' WHERE id = $1",
    [vinculo.id],
  );
  const meu = await chamar("/api/meu", { token: tokenMoto });
  assert.equal((meu.dados.convites ?? []).length, 0);
});

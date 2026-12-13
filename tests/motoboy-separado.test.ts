// Motoboy separado da loja (7 etapas): conta global com identificação
// completa (D3 alterada), convite pelo código, loja ativa/isolamento,
// faturamento por loja, lojas trabalhadas, desvinculo de 15 dias,
// plataforma com busca/ficha e migração sem relogin. Despachante fora.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import * as mb from "../src/motoboys.js";
import { criarServidor } from "../src/server.js";
import { hashSenha, hashToken, cpfValido } from "../src/seguranca.js";
import { semearTeste } from "./seed.js";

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
const login = (login_: string, senha: string) =>
  chamar("/api/login", { metodo: "POST", corpo: { login: login_, senha } });

const identificacao = (extra: Record<string, unknown> = {}) => ({
  nome: "Carlos Eduardo Silva",
  telefone: "61988887777",
  cpf: "529.982.247-25", // CPF fictício válido (dígitos verificadores)
  dataNascimento: "1995-04-12",
  endereco: {
    logradouro: "QNM 05, Conjunto A", numero: "12", bairro: "Ceilândia",
    cidade: "Brasília", uf: "DF", cep: "72215-000",
  },
  placa: "ABC1D23",
  cnh: { numero: "12345678901", categoria: "AB", validade: "2030-01-01" },
  senha: "senhaForte123",
  aceiteTermos: true,
  ...extra,
});

let tokenLojaA = "", tokenLojaB = "", tokenMoto = "", codigo = "";
let vinculoA = "", vinculoB = "", contaId = "";

test("migração: motoboy antigo vira conta sem relogin e saldo intacto", async () => {
  await semearTeste(pool);
  // Sessão antiga (token conhecido) de um motoboy do seed, já migrado na
  // gravação: login pela conta funciona com a mesma senha de antes.
  const r = await login("61999990001", "1234");
  assert.equal(r.status, 200);
  assert.equal(r.dados.usuario.perfil, "motoboy");
  const meu = await chamar("/api/meu", { token: r.dados.token });
  assert.equal(meu.status, 200);
  assert.equal(meu.dados.loja.nome, "Sushi Demo (fictícia)");
  assert.match(meu.dados.codigoIdentificador, /^RC-/);
  assert.equal(meu.dados.identificacaoPendente, true);
});

test("despachante eliminado: login encerrado e rota some", async () => {
  const r = await login("despacho@loja.demo", "despacho123");
  assert.equal(r.status, 403);
  assert.match(r.dados.erro, /despachante não existe mais/);
  const pagina = await fetch(base + "/despachante");
  assert.equal(pagina.status, 404);
  const admin = await login("admin@loja.demo", "admin123");
  const estado = await chamar("/api/loja/estado", { token: admin.dados.token });
  assert.equal(estado.status, 200);
  assert.ok(estado.dados.usuarios.every((u: any) => u.perfil === "administrador"));
  const criar = await chamar("/api/usuarios", {
    metodo: "POST", token: admin.dados.token,
    corpo: { nome: "X", login: "x@loja.demo", perfil: "despachante", senhaTemporaria: "senhaForte123" },
  });
  assert.equal(criar.status, 400);
});

test("cadastro único: identificação completa, CPF validado e único", async () => {
  assert.equal(cpfValido("52998224725"), true);
  assert.equal(cpfValido("52998224726"), false);
  assert.equal(cpfValido("11111111111"), false);
  const semAceite = await chamar("/api/motoboy/cadastro", {
    metodo: "POST", corpo: identificacao({ aceiteTermos: false }),
  });
  assert.equal(semAceite.status, 400);
  const cpfRuim = await chamar("/api/motoboy/cadastro", {
    metodo: "POST", corpo: identificacao({ cpf: "529.982.247-26" }),
  });
  assert.equal(cpfRuim.status, 400);
  assert.match(cpfRuim.dados.erro, /CPF inválido/);
  const semCnh = await chamar("/api/motoboy/cadastro", {
    metodo: "POST", corpo: identificacao({ cnh: { numero: "123", categoria: "B", validade: "2030-01-01" } }),
  });
  assert.equal(semCnh.status, 400);
  const ok = await chamar("/api/motoboy/cadastro", {
    metodo: "POST", corpo: identificacao(),
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.dados));
  tokenMoto = ok.dados.token;
  codigo = ok.dados.codigoIdentificador;
  contaId = ok.dados.conta.id;
  assert.match(codigo, /^RC-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const dupTel = await chamar("/api/motoboy/cadastro", {
    metodo: "POST", corpo: identificacao({ cpf: "111.444.777-35" }),
  });
  assert.equal(dupTel.status, 409);
  const dupCpf = await chamar("/api/motoboy/cadastro", {
    metodo: "POST", corpo: identificacao({ telefone: "61977776666" }),
  });
  assert.equal(dupCpf.status, 409);
  // Sem vínculo: conta funciona, sem loja ativa.
  const meu = await chamar("/api/meu", { token: tokenMoto });
  assert.equal(meu.dados.semLojaAtiva, true);
  assert.deepEqual(meu.dados.vinculos, []);
});

test("lojas A e B convidam pelo código; aceite cria os dois vínculos", async () => {
  for (const [nome, email] of [["Loja A", "a@loja.com"], ["Loja B", "b@loja.com"]] as const) {
    const r = await chamar("/api/lojas/cadastro", {
      metodo: "POST",
      corpo: { nomeLoja: nome, nomeAdmin: "Admin", emailAdmin: email,
        senhaAdmin: "senhaForte123", lat: -15.82, lng: -48.1 },
    });
    assert.equal(r.status, 201, JSON.stringify(r.dados));
    if (nome === "Loja A") tokenLojaA = r.dados.token; else tokenLojaB = r.dados.token;
  }
  const errada = await chamar("/api/loja/motoboys/convidar/previa", {
    metodo: "POST", token: tokenLojaA, corpo: { codigo: "RC-AAAA-AAAA" },
  });
  assert.equal(errada.status, 404);
  const previa = await chamar("/api/loja/motoboys/convidar/previa", {
    metodo: "POST", token: tokenLojaA, corpo: { codigo },
  });
  assert.equal(previa.status, 200);
  assert.equal(previa.dados.previa.nome, "Carlos S.");
  assert.ok(!JSON.stringify(previa.dados).includes("529"));
  for (const [token, diaria] of [[tokenLojaA, 80], [tokenLojaB, 70]] as const) {
    const convite = await chamar("/api/loja/motoboys/convidar", {
      metodo: "POST", token, corpo: { codigo, diaria },
    });
    assert.equal(convite.status, 201, JSON.stringify(convite.dados));
  }
  const conta = await chamar("/api/motoboy/conta", { token: tokenMoto });
  assert.equal(conta.dados.convites.length, 2);
  for (const convite of conta.dados.convites) {
    const aceite = await chamar(`/api/motoboy/convites/${convite.vinculoId}/responder`, {
      metodo: "POST", token: tokenMoto, corpo: { aceitar: true },
    });
    assert.equal(aceite.status, 200, JSON.stringify(aceite.dados));
    if (convite.lojaNome === "Loja A") vinculoA = convite.vinculoId;
    else vinculoB = convite.vinculoId;
  }
  // Loja não cadastra nem reseta senha do motoboy.
  const cadastroLoja = await chamar("/api/motoboys", {
    metodo: "POST", token: tokenLojaA, corpo: {},
  });
  assert.equal(cadastroLoja.status, 400);
  const reset = await chamar(`/api/loja/motoboys/${vinculoA}/redefinir-senha`, {
    metodo: "POST", token: tokenLojaA, corpo: { senhaTemporaria: "senhaForte123" },
  });
  assert.equal(reset.status, 403);
});

test("loja ativa: escala ao selecionar, isolamento e troca bloqueada em rota", async () => {
  const ativar = await chamar("/api/motoboy/loja-ativa", {
    metodo: "POST", token: tokenMoto, corpo: { vinculoId: vinculoA },
  });
  assert.equal(ativar.status, 200, JSON.stringify(ativar.dados));
  const estadoA = await chamar("/api/estado", { token: tokenLojaA });
  const mA = estadoA.dados.motoboys.find((m: any) => m.id === vinculoA);
  assert.equal(mA.ativoHoje, true); // D1
  assert.equal(mA.presenca, "nesta_loja");
  assert.match(mA.cpf, /^\*\*\*/); // mascarado por padrão
  // Pedido nas duas lojas; despacha o da A.
  const pedido = async (token: string, codigoPedido: string) => {
    const r = await chamar("/api/pedidos", {
      metodo: "POST", token,
      corpo: { codigo: codigoPedido, cliente: "Cliente", itensResumo: "1x combo",
        endereco: "Rua 1", bairro: "Centro", lat: -15.821, lng: -48.101,
        pagamento: "online", valorPedido: 50, codigoClienteEsperado: "4321" },
    });
    assert.equal(r.status, 201, JSON.stringify(r.dados));
    return r.dados.pedido.id;
  };
  const pedidoA = await pedido(tokenLojaA, "A1");
  const pedidoB = await pedido(tokenLojaB, "B1");
  const despA = await chamar("/api/despachar", {
    metodo: "POST", token: tokenLojaA, corpo: { pedidoIds: [pedidoA], motoboyId: vinculoA },
  });
  assert.equal(despA.status, 200, JSON.stringify(despA.dados));
  // B marca escala, mas ele está ativo na A: despacho recusado sem revelar onde.
  await chamar(`/api/motoboys/${vinculoB}/ativo`, {
    metodo: "POST", token: tokenLojaB, corpo: { ativo: true },
  });
  const despB = await chamar("/api/despachar", {
    metodo: "POST", token: tokenLojaB, corpo: { pedidoIds: [pedidoB], motoboyId: vinculoB },
  });
  assert.equal(despB.status, 400);
  assert.match(despB.dados.erro, /indisponível agora/);
  // Motoboy só vê pedido da loja ativa.
  const meu = await chamar("/api/meu", { token: tokenMoto });
  assert.deepEqual(meu.dados.pedidos.map((p: any) => p.codigo), ["A1"]);
  // Troca bloqueada em rota.
  const troca = await chamar("/api/motoboy/loja-ativa", {
    metodo: "POST", token: tokenMoto, corpo: { vinculoId: vinculoB },
  });
  assert.equal(troca.status, 400);
  assert.match(troca.dados.erro, /em rota/);
  // Entrega e troca livre; sai da escala da A.
  const entrega = await chamar(`/api/motoboy/pedidos/${pedidoA}/confirmar-entrega`, {
    metodo: "POST", token: tokenMoto, corpo: { codigoCliente: "4321" },
  });
  assert.equal(entrega.status, 200, JSON.stringify(entrega.dados));
  const troca2 = await chamar("/api/motoboy/loja-ativa", {
    metodo: "POST", token: tokenMoto, corpo: { vinculoId: vinculoB },
  });
  assert.equal(troca2.status, 200, JSON.stringify(troca2.dados));
  const estadoA2 = await chamar("/api/estado", { token: tokenLojaA });
  assert.equal(estadoA2.dados.motoboys.find((m: any) => m.id === vinculoA).presenca,
    "indisponivel_agora");
  // Namespaces isolados.
  assert.equal((await chamar("/api/loja/estado", { token: tokenMoto })).status, 403);
  assert.equal((await chamar("/api/motoboy/conta", { token: tokenLojaA })).status, 403);
});

test("faturamento por loja e identificação completa auditada", async () => {
  const fat = await chamar("/api/motoboy/faturamento", { token: tokenMoto });
  assert.equal(fat.dados.lojas.length, 2);
  const lojaA = fat.dados.lojas.find((l: any) => l.lojaNome === "Loja A");
  assert.ok(lojaA.saldo > 0);
  const extrato = await chamar(`/api/motoboy/faturamento/${vinculoA}`, { token: tokenMoto });
  assert.equal(extrato.status, 200);
  assert.ok(extrato.dados.lancamentos.length >= 1);
  // Identificação: exige motivo + senha, audita sem gravar o CPF.
  const semMotivo = await chamar(`/api/loja/motoboys/${vinculoA}/identificacao`, {
    metodo: "POST", token: tokenLojaA, corpo: { senhaConfirmacao: "senhaForte123" },
  });
  assert.equal(semMotivo.status, 400);
  const completa = await chamar(`/api/loja/motoboys/${vinculoA}/identificacao`, {
    metodo: "POST", token: tokenLojaA,
    corpo: { senhaConfirmacao: "senhaForte123", motivo: "Conferência para pagamento" },
  });
  assert.equal(completa.status, 200, JSON.stringify(completa.dados));
  assert.equal(completa.dados.identificacao.cpf, "52998224725");
  assert.equal(completa.dados.identificacao.endereco.cidade, "Brasília");
  const { rows } = await pool.query(
    "SELECT detalhe FROM auditoria WHERE acao = 'loja.motoboy_identificacao_visualizada'",
  );
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows[0].detalhe).includes("52998224725"));
});

test("plataforma: busca por nome/telefone/CPF, ficha e dados sensíveis", async () => {
  await db.garantirAdminPlataforma(pool, {
    PLATAFORMA_ADMIN_USUARIO: "daniel@rotacerta.com",
    PLATAFORMA_ADMIN_SENHA: "senhaPlataforma123",
    PLATAFORMA_ADMIN_NOME: "Daniel",
  });
  const loginPlat = await chamar("/api/plataforma/login", {
    metodo: "POST", corpo: { login: "daniel@rotacerta.com", senha: "senhaPlataforma123" },
  });
  assert.equal(loginPlat.status, 200);
  const tokenPlat = loginPlat.dados.token;
  for (const busca of ["Carlos Eduardo", "6198888", "529.982.247-25"]) {
    const r = await chamar(`/api/plataforma/motoboys?busca=${encodeURIComponent(busca)}`,
      { token: tokenPlat });
    assert.equal(r.status, 200);
    assert.ok(r.dados.motoboys.some((m: any) => m.id === contaId), busca);
    assert.ok(!JSON.stringify(r.dados).includes("52998224725"));
  }
  const ficha = await chamar(`/api/plataforma/motoboys/${contaId}`, { token: tokenPlat });
  assert.equal(ficha.status, 200);
  assert.equal(ficha.dados.vinculos.length, 2);
  assert.ok(ficha.dados.historico.totalRotas >= 1);
  const sensiveis = await chamar(`/api/plataforma/motoboys/${contaId}/dados-sensiveis`, {
    metodo: "POST", token: tokenPlat,
    corpo: { senhaConfirmacao: "senhaPlataforma123", motivo: "Suporte ao cadastro" },
  });
  assert.equal(sensiveis.status, 200);
  assert.equal(sensiveis.dados.motoboy.cpf, "52998224725");
  const { rows } = await pool.query(
    "SELECT id FROM auditoria WHERE acao = 'plataforma.motoboy_dados_sensiveis_visualizados'",
  );
  assert.equal(rows.length, 1);
});

test("desligar mantém extrato/chat de acerto; saldo final classificado", async () => {
  // Solicitação de pagamento na A, desligamento e acerto depois.
  const fat = await chamar("/api/motoboy/faturamento", { token: tokenMoto });
  const saldoA = fat.dados.lojas.find((l: any) => l.lojaNome === "Loja A").saldo;
  const solic = await chamar("/api/financeiro/solicitar", {
    metodo: "POST", token: tokenLojaA,
    corpo: { motoboyId: vinculoA, tipo: "pagamento", valor: saldoA },
  });
  assert.equal(solic.status, 201, JSON.stringify(solic.dados));
  const desligar = await chamar(`/api/loja/motoboys/${vinculoA}/desligar`, {
    metodo: "POST", token: tokenLojaA, corpo: { senhaConfirmacao: "senhaForte123" },
  });
  assert.equal(desligar.status, 200, JSON.stringify(desligar.dados));
  const conta = await chamar("/api/motoboy/conta", { token: tokenMoto });
  const trabalhada = conta.dados.lojasTrabalhadas.find((v: any) => v.vinculoId === vinculoA);
  assert.equal(trabalhada.saldoFinal, "a_receber");
  // Chat de acerto aberto e resolução da solicitação pelo vínculo.
  const chat = await chamar("/api/motoboy/chat", {
    metodo: "POST", token: tokenMoto,
    corpo: { vinculoId: vinculoA, texto: "Quando acerta o saldo?" },
  });
  assert.equal(chat.status, 201, JSON.stringify(chat.dados));
  const resolver = await chamar(
    `/api/motoboy/financeiro/${solic.dados.solicitacao.id}/resolver`,
    { metodo: "POST", token: tokenMoto, corpo: { vinculoId: vinculoA, aceitar: true } },
  );
  assert.equal(resolver.status, 200, JSON.stringify(resolver.dados));
  assert.equal(resolver.dados.saldo, 0);
  const conta2 = await chamar("/api/motoboy/conta", { token: tokenMoto });
  assert.equal(
    conta2.dados.lojasTrabalhadas.find((v: any) => v.vinculoId === vinculoA).saldoFinal,
    "zerado",
  );
  // Sem pendência, chat fecha (D5).
  const chatFechado = await chamar("/api/motoboy/chat", {
    metodo: "POST", token: tokenMoto, corpo: { vinculoId: vinculoA, texto: "oi" },
  });
  assert.equal(chatFechado.status, 403);
});

test("desvinculo automático de 15 dias com aviso e renovação", async () => {
  const trezeDias = new Date(Date.now() - 13 * 24 * 3600_000).toISOString();
  await pool.query("UPDATE motoboys SET ultima_atividade_em = $2, aviso_15_dias_em = NULL WHERE id = $1",
    [vinculoB, trezeDias]);
  let r = await mb.processarDesvinculosAutomaticos(pool);
  assert.equal(r.avisos, 1);
  assert.equal(r.desvinculados, 0);
  const conta = await chamar("/api/motoboy/conta", { token: tokenMoto });
  assert.ok(conta.dados.vinculos[0].diasParaDesvinculo <= 3);
  // Loja renova (D4): relógio zera.
  const renovar = await chamar(`/api/loja/motoboys/${vinculoB}/renovar`, {
    metodo: "POST", token: tokenLojaB, corpo: {},
  });
  assert.equal(renovar.status, 200);
  const dezesseis = new Date(Date.now() - 16 * 24 * 3600_000).toISOString();
  await pool.query("UPDATE motoboys SET ultima_atividade_em = $2 WHERE id = $1",
    [vinculoB, dezesseis]);
  r = await mb.processarDesvinculosAutomaticos(pool);
  assert.equal(r.desvinculados, 1);
  const conta2 = await chamar("/api/motoboy/conta", { token: tokenMoto });
  assert.equal(conta2.dados.vinculos.length, 0);
  assert.equal(conta2.dados.lojasTrabalhadas.length, 2);
  const meu = await chamar("/api/meu", { token: tokenMoto });
  assert.equal(meu.dados.semLojaAtiva, true); // sessão continua, sem loja ativa
});

test("código regenerável e reset de senha pelo suporte", async () => {
  const regen = await chamar("/api/motoboy/codigo/regenerar", {
    metodo: "POST", token: tokenMoto, corpo: { senhaAtual: "senhaForte123" },
  });
  assert.equal(regen.status, 200);
  assert.notEqual(regen.dados.codigoIdentificador, codigo);
  const antiga = await chamar("/api/loja/motoboys/convidar/previa", {
    metodo: "POST", token: tokenLojaA, corpo: { codigo },
  });
  assert.equal(antiga.status, 404);
  const loginPlat = await chamar("/api/plataforma/login", {
    metodo: "POST", corpo: { login: "daniel@rotacerta.com", senha: "senhaPlataforma123" },
  });
  const reset = await chamar(`/api/plataforma/motoboys/${contaId}/redefinir-senha`, {
    metodo: "POST", token: loginPlat.dados.token,
    corpo: { senhaConfirmacao: "senhaPlataforma123" },
  });
  assert.equal(reset.status, 200);
  const loginTemp = await login("61988887777", reset.dados.senhaTemporaria);
  assert.equal(loginTemp.status, 200);
  assert.equal(loginTemp.dados.trocarSenhaObrigatoria, true);
  const troca = await chamar("/api/motoboy/minha-senha", {
    metodo: "POST", token: loginTemp.dados.token,
    corpo: { senhaAtual: reset.dados.senhaTemporaria, novaSenha: "novaSenha123" },
  });
  assert.equal(troca.status, 200, JSON.stringify(troca.dados));
});

test("sessão antiga migrada continua válida (token de antes da virada)", async () => {
  // Usuário-motoboy legado + sessão viva, como no banco hospedado.
  const loja = await db.criarLoja(pool, {
    nomeLoja: "Loja Legada", nomeAdmin: "Admin", emailAdmin: "legada@loja.com",
    senhaAdmin: "senhaForte123", lat: -15.8, lng: -48.1,
  });
  const vinculoId = "vinculo-legado-1";
  const usuarioId = "usuario-legado-1";
  await pool.query(
    `INSERT INTO motoboys (id, loja_id, nome, telefone, placa, cpf_cifrado,
       ativo_hoje, status, ordem_fila, diaria)
     VALUES ($1,$2,'Legado Silva','61966665555','XYZ9K87','',true,'na_loja',1,80)`,
    [vinculoId, loja.lojaId],
  );
  await pool.query(
    `INSERT INTO usuarios (id, loja_id, nome, login, senha_hash, perfil,
       motoboy_id, criado_em, ativo, senha_temporaria)
     VALUES ($1,$2,'Legado Silva','61966665555',$3,'motoboy',$4,$5,true,false)`,
    [usuarioId, loja.lojaId, hashSenha("1234"), vinculoId, new Date().toISOString()],
  );
  await pool.query(
    `INSERT INTO lancamentos (id, loja_id, motoboy_id, tipo, valor, descricao,
       criado_em, autor) VALUES ('lanc-legado',$1,$2,'diaria',80,'Diária antiga',$3,'sistema')`,
    [loja.lojaId, vinculoId, new Date().toISOString()],
  );
  const tokenAntigo = "token-antigo-do-apk-instalado";
  const agoraIso = new Date().toISOString();
  const expira = new Date(Date.now() + 30 * 24 * 3600_000).toISOString();
  await pool.query(
    `INSERT INTO sessoes (token_hash, usuario_id, loja_id, criada_em, expira_em,
       ultimo_uso_em, id, familia_id, manter_conectado, token_emitido_em, autenticado_em)
     VALUES ($1,$2,$3,$4,$5,$4,'sessao-legada','sessao-legada',true,$4,$4)`,
    [hashToken(tokenAntigo), usuarioId, loja.lojaId, agoraIso, expira],
  );
  const migracao = await db.migrarMotoboysLegados(pool);
  assert.ok(migracao.contasCriadas >= 1);
  const meu = await chamar("/api/meu", { token: tokenAntigo });
  assert.equal(meu.status, 200, JSON.stringify(meu.dados));
  assert.equal(meu.dados.loja.nome, "Loja Legada");
  assert.equal(meu.dados.saldo, 80);
  // Idempotente: rodar de novo não cria outra conta.
  const deNovo = await db.migrarMotoboysLegados(pool);
  assert.equal(deNovo.contasCriadas, 0);
});

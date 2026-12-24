// v1.23 — teste do Daniel no aparelho (23/12/2026):
// 1) app do motoboy pedindo login e senha a toda hora: tela e serviço
//    Android de eventos guardavam o MESMO token em lugares diferentes e
//    a rotação diária de um revogava a família inteira por "reuso"
//    (reproduzido antes da correção: /api/meu e eventos 401). Correção:
//    sessão própria do serviço (escopo 'eventos', só long-poll) + token
//    anterior dentro da graça autentica SEM girar de novo (sem cascata).
// 2) Bloqueio de motoboy pela plataforma: login com senha correta vê
//    "conta bloqueada" + mensagem ao suporte registrada e visível ao
//    admin; bloqueio no servidor (sessões caem, sem despacho novo),
//    extrato/saldo/histórico preservados; desbloquear restaura.
//    Rota em andamento no bloqueio: fica despachada, a loja pode
//    retornar à fila; ao desbloquear ele volta a ver/concluir.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";
import { hashToken } from "../src/seguranca.js";
import { semearTeste, vincularMotoboyTeste } from "./seed.js";

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";

before(async () => {
  await db.migrar(pool);
  await semearTeste(pool);
  await db.garantirAdminPlataforma(pool, {
    PLATAFORMA_ADMIN_USUARIO: "admin@plataforma.demo",
    PLATAFORMA_ADMIN_SENHA: "senhaPlataforma123",
    PLATAFORMA_ADMIN_NOME: "Admin Plataforma",
  });
  await new Promise<void>((r) => servidor.listen(0, r));
  base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
});
after(async () => {
  servidor.close();
  await pool.end?.();
});

async function chamar(
  caminho: string,
  { metodo = "GET", token, corpo }: {
    metodo?: string; token?: string; corpo?: unknown;
  } = {},
) {
  const r = await fetch(base + caminho, {
    method: metodo,
    headers: {
      "Content-Type": "application/json",
      "X-RotaCerta": "1",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  return {
    status: r.status,
    dados: await r.json().catch(() => ({})),
    headers: r.headers,
  };
}
const loginLoja = async () =>
  (await chamar("/api/login", {
    metodo: "POST", corpo: { login: "admin@loja.demo", senha: "admin123" },
  })).dados.token as string;
const loginPlat = async () =>
  (await chamar("/api/plataforma/login", {
    metodo: "POST",
    corpo: { login: "admin@plataforma.demo", senha: "senhaPlataforma123" },
  })).dados.token as string;

test("sessão do serviço é separada: rotação dele não derruba a tela (e vice-versa)", async () => {
  const tokenLoja = await loginLoja();
  const moto = await vincularMotoboyTeste(chamar, tokenLoja, {
    nome: "Sessao Separada", telefone: "61977770001",
    senha: "senhaMoto123", cpfBase: "529982247",
  });
  // Formato real do APK novo: tela pede token do serviço com a sessão dela.
  const emissao = await chamar("/api/sessao/servico-eventos", {
    metodo: "POST", token: moto.token,
    corpo: { aparelhoId: "aparelho-teste-v123" },
  });
  assert.equal(emissao.status, 200);
  const tokenServico = emissao.dados.token as string;
  assert.ok(tokenServico && tokenServico !== moto.token);
  // Escopo: serviço só aguarda eventos; não lê operação nem extrato.
  assert.equal(
    (await chamar("/api/eventos/aguardar?desde=0&espera=0", { token: tokenServico })).status,
    200);
  assert.equal((await chamar("/api/meu", { token: tokenServico })).status, 403);
  assert.equal(
    (await chamar("/api/motoboy/faturamento", { token: tokenServico })).status, 403);
  // 25h depois o serviço gira o token DELE em segundo plano...
  await pool.query(
    "UPDATE sessoes SET token_emitido_em = $2 WHERE token_hash = $1",
    [hashToken(tokenServico),
     new Date(Date.now() - 25 * 3600_000).toISOString()],
  );
  const ev = await chamar("/api/eventos/aguardar?desde=0&espera=0",
    { token: tokenServico });
  assert.equal(ev.status, 200);
  const tokenServico2 = ev.headers.get("x-rotacerta-novo-token");
  assert.ok(tokenServico2 && tokenServico2 !== tokenServico);
  // ...e a tela reabre horas depois SEM pedir login (era o defeito).
  assert.equal((await chamar("/api/meu", { token: moto.token })).status, 200);
  // E a rotação da tela não derruba o serviço.
  await pool.query(
    "UPDATE sessoes SET token_emitido_em = $2 WHERE token_hash = $1",
    [hashToken(moto.token),
     new Date(Date.now() - 25 * 3600_000).toISOString()],
  );
  const meu = await chamar("/api/meu", { token: moto.token });
  assert.equal(meu.status, 200);
  assert.ok(meu.headers.get("x-rotacerta-novo-token"));
  assert.equal(
    (await chamar("/api/eventos/aguardar?desde=0&espera=0",
      { token: tokenServico2! })).status, 200);
  // Emitir nova sessão do serviço revoga a anterior (um serviço por conta).
  const tokenTelaAtual = meu.headers.get("x-rotacerta-novo-token")!;
  const emissao2 = await chamar("/api/sessao/servico-eventos", {
    metodo: "POST", token: tokenTelaAtual, corpo: {},
  });
  assert.equal(emissao2.status, 200);
  assert.equal(
    (await chamar("/api/eventos/aguardar?desde=0&espera=0",
      { token: tokenServico2! })).status, 401);
  // Logout da tela derruba também o serviço de notificações.
  assert.equal(
    (await chamar("/api/logout", { metodo: "POST", token: tokenTelaAtual, corpo: {} })).status,
    200);
  assert.equal(
    (await chamar("/api/eventos/aguardar?desde=0&espera=0",
      { token: emissao2.dados.token })).status, 401);
});

test("APK antigo (token compartilhado): anterior na graça não gira em cascata nem revoga", async () => {
  const login = await chamar("/api/login", {
    metodo: "POST",
    corpo: { login: "61999990001", senha: "1234", manterConectado: true },
  });
  assert.equal(login.status, 200);
  const tokenTela = login.dados.token as string;
  // Serviço antigo gira o mesmo token em segundo plano (25h depois).
  await pool.query(
    "UPDATE sessoes SET token_emitido_em = $2 WHERE token_hash = $1",
    [hashToken(tokenTela),
     new Date(Date.now() - 25 * 3600_000).toISOString()],
  );
  const ev = await chamar("/api/eventos/aguardar?desde=0&espera=0",
    { token: tokenTela });
  const tokenServico = ev.headers.get("x-rotacerta-novo-token")!;
  assert.ok(tokenServico);
  // Tela reabre 2h depois com o token anterior: entra, SEM girar de novo
  // (sem cascata) e sem revogar a família.
  const meu = await chamar("/api/meu", { token: tokenTela });
  assert.equal(meu.status, 200);
  assert.equal(meu.headers.get("x-rotacerta-novo-token"), null);
  assert.equal(
    (await chamar("/api/eventos/aguardar?desde=0&espera=0",
      { token: tokenServico })).status, 200);
});

test("bloquear motoboy: login bloqueado, suporte, sem despacho, extrato preservado, desbloquear restaura", async () => {
  const tokenLoja = await loginLoja();
  const tokenPlat = await loginPlat();
  const moto = await vincularMotoboyTeste(chamar, tokenLoja, {
    nome: "Bloqueio Teste", telefone: "61977770002",
    senha: "senhaMoto123", cpfBase: "390533447",
  });
  // Pedido manual despachado para ele (rota em andamento no bloqueio).
  const pedido = await chamar("/api/pedidos", {
    metodo: "POST", token: tokenLoja,
    corpo: {
      codigo: "9101", cliente: "Cliente Bloqueio", itensResumo: "1x combo",
      endereco: "Rua B, 2", bairro: "Centro", lat: -15.82, lng: -48.1,
      pagamento: "online", valorPedido: 50, codigoClienteEsperado: "4321",
    },
  });
  assert.equal(pedido.status, 201, JSON.stringify(pedido.dados));
  const pedidoId = pedido.dados.pedido.id as string;
  const despacho = await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja,
    corpo: { pedidoIds: [pedidoId], motoboyId: moto.id },
  });
  assert.equal(despacho.status, 200, JSON.stringify(despacho.dados));
  const meuAntes = await chamar("/api/meu", { token: moto.token });
  assert.equal(meuAntes.status, 200);
  const saldoAntes = meuAntes.dados.saldo;

  // Bloquear exige senha da plataforma (step-up).
  const semSenha = await chamar(
    `/api/plataforma/motoboys/${moto.contaId}/bloquear`,
    { metodo: "POST", token: tokenPlat, corpo: {} });
  assert.equal(semSenha.status, 401);
  const bloqueio = await chamar(
    `/api/plataforma/motoboys/${moto.contaId}/bloquear`,
    { metodo: "POST", token: tokenPlat,
      corpo: { senhaConfirmacao: "senhaPlataforma123", motivo: "teste v1.23" } });
  assert.equal(bloqueio.status, 200, JSON.stringify(bloqueio.dados));
  assert.equal(bloqueio.dados.bloqueado, true);
  assert.equal(bloqueio.dados.rotasEmAndamento, 1);

  // Sessão existente cai na hora.
  assert.equal((await chamar("/api/meu", { token: moto.token })).status, 401);
  // Senha errada: erro genérico, sem revelar bloqueio/existência.
  const errada = await chamar("/api/login", {
    metodo: "POST", corpo: { login: "61977770002", senha: "senhaErrada123" },
  });
  assert.equal(errada.status, 401);
  assert.equal(errada.dados.erro, "Login ou senha incorretos");
  assert.equal(errada.dados.contaBloqueada, undefined);
  // Senha correta: conta bloqueada + canal de suporte, sem sessão.
  const bloqueado = await chamar("/api/login", {
    metodo: "POST", corpo: { login: "61977770002", senha: "senhaMoto123" },
  });
  assert.equal(bloqueado.status, 403);
  assert.equal(bloqueado.dados.contaBloqueada, true);
  assert.match(bloqueado.dados.erro, /Conta bloqueada/);
  assert.ok(bloqueado.dados.suporteToken);
  assert.equal(bloqueado.dados.token, undefined);
  // Mensagem ao suporte registrada; token inválido recusado.
  const msg = await chamar("/api/suporte/mensagem", {
    metodo: "POST",
    corpo: { suporteToken: bloqueado.dados.suporteToken,
             texto: "Fui bloqueado e preciso trabalhar, revisem por favor." },
  });
  assert.equal(msg.status, 201, JSON.stringify(msg.dados));
  assert.equal((await chamar("/api/suporte/mensagem", {
    metodo: "POST", corpo: { suporteToken: "token-invalido", texto: "oi" },
  })).status, 401);
  // Admin vê a mensagem (quem/quando) e marca como lida.
  const lista = await chamar("/api/plataforma/suporte/mensagens",
    { token: tokenPlat });
  assert.equal(lista.status, 200);
  const minha = lista.dados.mensagens.find(
    (m: any) => m.contaMotoboyId === moto.contaId);
  assert.ok(minha, "mensagem visível ao admin");
  assert.match(minha.texto, /revisem por favor/);
  assert.equal(minha.contaBloqueada, true);
  assert.ok(minha.criadaEm && minha.nome);
  assert.equal((await chamar(
    `/api/plataforma/suporte/mensagens/${minha.id}/lida`,
    { metodo: "POST", token: tokenPlat, corpo: {} })).status, 200);

  // Despacho novo para bloqueado é recusado no servidor.
  const pedido2 = await chamar("/api/pedidos", {
    metodo: "POST", token: tokenLoja,
    corpo: {
      codigo: "9102", cliente: "Cliente Dois", itensResumo: "1x combo",
      endereco: "Rua C, 3", bairro: "Centro", lat: -15.82, lng: -48.1,
      pagamento: "online", valorPedido: 40,
    },
  });
  const despachoBloqueado = await chamar("/api/despachar", {
    metodo: "POST", token: tokenLoja,
    corpo: { pedidoIds: [pedido2.dados.pedido.id], motoboyId: moto.id },
  });
  assert.equal(despachoBloqueado.status, 403);
  assert.equal(despachoBloqueado.dados.contaBloqueada, true);
  // Loja continua vendo o motoboy/acerto (nada some) e pode retornar a
  // rota em andamento à fila.
  const estado = await chamar("/api/estado", { token: tokenLoja });
  assert.ok(estado.dados.motoboys.some((m: any) => m.id === moto.id));
  const retorno = await chamar(`/api/pedidos/${pedidoId}/retornar`, {
    metodo: "POST", token: tokenLoja, corpo: {},
  });
  assert.equal(retorno.status, 200, JSON.stringify(retorno.dados));

  // Desbloquear exige senha e restaura acesso com mesmo saldo/histórico.
  assert.equal((await chamar(
    `/api/plataforma/motoboys/${moto.contaId}/desbloquear`,
    { metodo: "POST", token: tokenPlat, corpo: {} })).status, 401);
  const desbloqueio = await chamar(
    `/api/plataforma/motoboys/${moto.contaId}/desbloquear`,
    { metodo: "POST", token: tokenPlat,
      corpo: { senhaConfirmacao: "senhaPlataforma123" } });
  assert.equal(desbloqueio.status, 200);
  assert.equal(desbloqueio.dados.bloqueado, false);
  const loginDepois = await chamar("/api/login", {
    metodo: "POST", corpo: { login: "61977770002", senha: "senhaMoto123" },
  });
  assert.equal(loginDepois.status, 200, JSON.stringify(loginDepois.dados));
  const meuDepois = await chamar("/api/meu", { token: loginDepois.dados.token });
  assert.equal(meuDepois.status, 200);
  assert.equal(meuDepois.dados.saldo, saldoAntes);
  // Token de suporte morre no desbloqueio.
  assert.equal((await chamar("/api/suporte/mensagem", {
    metodo: "POST",
    corpo: { suporteToken: bloqueado.dados.suporteToken, texto: "ainda aí?" },
  })).status, 401);
  // Auditoria registrou bloquear/desbloquear/mensagem.
  const { rows } = await pool.query(
    `SELECT acao FROM auditoria WHERE acao IN
       ('plataforma.motoboy_bloqueado','plataforma.motoboy_desbloqueado',
        'suporte.mensagem_bloqueado','login.conta_bloqueada')`);
  assert.equal(rows.length, 4);
});

// v1.24 — Fase 1 das auditorias GPT+Claude (urgente):
// P0-1 URL inválida não derruba o servidor; P0-2 pool com ouvinte de
// erro; P1-1 contador de login normalizado por formato; P1-4/D2
// cadastro público fechado em produção; P2-8 pausa falhando fechado
// (extrato/rota pré-pausa intactos); marcadores de tela P2-11/P3-2.
import { test, before, after } from "node:test";
import { lerTelaCompleta } from "./tela-completa.js";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { chaveFalhaLogin, criarServidor, VERSAO_APLICACAO } from "../src/server.js";
import { sanitizarMensagemErro } from "../src/util.js";
import { vincularMotoboyTeste } from "./seed.js";

delete process.env.CADASTRO_PUBLICO_LOJAS;
delete process.env.PERMITIR_CADASTRO_LOJAS;
process.env.NODE_ENV = "test";

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const poolReal = new Pool() as unknown as db.PoolMinimo;
// Falha transitória simulada SÓ na leitura da assinatura / na aplicação
// da pausa automática — o resto do banco responde normalmente, que é
// exatamente a brecha do P2-8 (1 query falha, as outras passam).
let falharLeituraAssinatura = false;
let falharPausaAutomatica = false;
const pool: db.PoolMinimo = {
  query: async (texto: string, params?: unknown[]) => {
    if (falharLeituraAssinatura && texto.includes("SELECT assinatura_inicio"))
      throw new Error(
        "falha transitória simulada postgres://usuario:segredo123@host/banco password=abc123",
      );
    if (falharPausaAutomatica && texto.includes("assinatura_pausa_automatica = true"))
      throw new Error("falha transitória simulada ao aplicar pausa");
    return poolReal.query(texto, params);
  },
  connect: () => poolReal.connect(),
  end: () => poolReal.end?.() ?? Promise.resolve(),
};
const servidor = criarServidor({ pool });
let base = "";
let porta = 0;
let lojaId = "", tokenLoja = "", tokenMoto = "", vinculoMoto = "";
let tokenMoto2 = "", vinculoMoto2 = "", pedidoId = "";

before(async () => {
  await db.migrar(pool);
  await new Promise<void>((r) => servidor.listen(0, "127.0.0.1", r));
  porta = (servidor.address() as { port: number }).port;
  base = `http://127.0.0.1:${porta}`;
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

function requisicaoCrua(texto: string): Promise<string> {
  return new Promise((resolve) => {
    const s = connect(porta, "127.0.0.1", () => s.write(texto));
    let dados = "";
    s.on("data", (d) => { dados += d.toString(); });
    s.on("end", () => resolve(dados));
    s.on("error", () => resolve(dados));
    setTimeout(() => { s.destroy(); resolve(dados); }, 3000);
  });
}

test("P0-1: URL inválida por socket cru responde 400 e o servidor continua", async () => {
  const invalida = await requisicaoCrua(
    "GET //[" + " HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
  );
  assert.match(invalida, /^HTTP\/1\.1 400 /);
  assert.match(invalida, /URL inválida/);
  // Mesmo processo, logo depois: saúde responde 200 na versão nova.
  const saude = await requisicaoCrua(
    "GET /api/saude HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
  );
  assert.match(saude, /^HTTP\/1\.1 200 /);
  assert.ok(saude.includes(`"versao":"${VERSAO_APLICACAO}"`), "saúde na versão do package.json");
});

test("P0-2: erro ocioso do pool loga sanitizado e não encerra o processo", async () => {
  const urlAntes = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgres://usuario:segredo123@localhost:5432/banco";
  const logs: string[] = [];
  const erroOriginal = console.error;
  console.error = (...args: unknown[]) => { logs.push(args.join(" ")); };
  try {
    const poolTeste = db.criarPool() as unknown as {
      emit: (evento: string, erro: Error) => boolean;
      end: () => Promise<void>;
    };
    // Sem o ouvinte, este emit lançaria e mataria o processo de teste.
    poolTeste.emit("error", new Error(
      "conexão caiu postgres://usuario:segredo123@host/banco password=abc123"));
    await poolTeste.end();
  } finally {
    console.error = erroOriginal;
    if (urlAntes === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = urlAntes;
  }
  assert.equal(logs.length, 1);
  assert.match(logs[0], /pool do banco/);
  assert.ok(!logs[0].includes("segredo123"), "log não vaza a senha da URL");
  assert.ok(!logs[0].includes("abc123"), "log não vaza password=");
  assert.ok(!sanitizarMensagemErro(new Error("x token=zzz")).includes("zzz"));
});

test("P1-1: chaveFalhaLogin normaliza telefone e e-mail", () => {
  for (const formato of [
    "61977776666", "(61) 97777-6666", "+55 61 97777-6666",
    "+5561977776666", "55 61 97777 6666", "61 97777-6666",
  ]) assert.equal(chaveFalhaLogin(formato), "61977776666", formato);
  assert.equal(chaveFalhaLogin("  Admin@Loja.COM "), "admin@loja.com");
  assert.equal(chaveFalhaLogin("plataforma@rotacerta.com"), "plataforma@rotacerta.com");
});

test("P1-4/D2: produção sem superadmin e sem variável = fechado; sempre abre", async () => {
  process.env.NODE_ENV = "production";
  delete process.env.CADASTRO_PUBLICO_LOJAS;
  delete process.env.PERMITIR_CADASTRO_LOJAS;
  try {
    const cfg = await chamar("/api/config-publica");
    assert.equal(cfg.dados.cadastroLojasAberto, false);
    const fechado = await chamar("/api/lojas/cadastro", {
      metodo: "POST",
      corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3", nomeLoja: "Loja Fase1", nomeAdmin: "Ana", emailAdmin: "ana@fase1.com",
        senhaAdmin: "senhaForte123", lat: -15.82, lng: -48.1 },
    });
    assert.equal(fechado.status, 403);
    assert.match(fechado.dados.erro, /Cadastro público fechado/);
    // Nome antigo não abre em produção.
    process.env.PERMITIR_CADASTRO_LOJAS = "1";
    assert.equal((await chamar("/api/config-publica")).dados.cadastroLojasAberto, false);
    delete process.env.PERMITIR_CADASTRO_LOJAS;
    // Só "sempre" abre — e a loja criada aqui vira a loja do restante.
    process.env.CADASTRO_PUBLICO_LOJAS = "sempre";
    assert.equal((await chamar("/api/config-publica")).dados.cadastroLojasAberto, true);
    const aberta = await chamar("/api/lojas/cadastro", {
      metodo: "POST",
      corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3", nomeLoja: "Loja Fase1", nomeAdmin: "Ana", emailAdmin: "ana@fase1.com",
        senhaAdmin: "senhaForte123", lat: -15.82, lng: -48.1 },
    });
    assert.equal(aberta.status, 201, JSON.stringify(aberta.dados));
    lojaId = aberta.dados.lojaId; tokenLoja = aberta.dados.token;
  } finally {
    process.env.NODE_ENV = "test";
    delete process.env.CADASTRO_PUBLICO_LOJAS;
    delete process.env.PERMITIR_CADASTRO_LOJAS;
  }
});

test("preparação: motoboys vinculados e rota despachada", async () => {
  const moto = await vincularMotoboyTeste(chamar, tokenLoja, {
    nome: "Carlos Fase Um", telefone: "61988881111", senha: "senhaForte123",
    cpfBase: "123456789", diaria: 80,
  });
  tokenMoto = moto.token; vinculoMoto = moto.id;
  const moto2 = await vincularMotoboyTeste(chamar, tokenLoja, {
    nome: "Rafael Fase Um", telefone: "61977776666", senha: "senhaForte123",
    cpfBase: "987654321", diaria: 80,
  });
  tokenMoto2 = moto2.token; vinculoMoto2 = moto2.id;
  const pedido = await chamar("/api/loja/pedidos", {
    metodo: "POST", token: tokenLoja,
    corpo: { codigo: "2401", cliente: "Cliente Fase1", itensResumo: "1x combo",
      endereco: "Rua A, 1", bairro: "Centro", lat: -15.82, lng: -48.1,
      pagamento: "online", valorPedido: 50, codigoClienteEsperado: "1234" },
  });
  assert.equal(pedido.status, 201, JSON.stringify(pedido.dados));
  pedidoId = pedido.dados.pedido.id;
  const despacho = await chamar("/api/loja/despachar", {
    metodo: "POST", token: tokenLoja,
    corpo: { pedidoIds: [pedidoId], motoboyId: vinculoMoto },
  });
  assert.equal(despacho.status, 200, JSON.stringify(despacho.dados));
});

test("P1-1: formatos variados somam, login certo limpa, 5ª falha bloqueia", async () => {
  // Payload no formato do APK instalado: login é o texto cru digitado.
  const tentar = (login: string, senha: string) => chamar("/api/login", {
    metodo: "POST",
    corpo: { login, senha, manterConectado: true,
      aparelhoId: "apk-antigo-teste", aparelhoNome: "Aplicativo do motoboy" },
  });
  assert.equal((await tentar("(61) 97777-6666", "senhaErrada123")).status, 401);
  assert.equal((await tentar("+55 61 97777-6666", "senhaErrada123")).status, 401);
  // Login certo (outro formato) limpa o contador.
  assert.equal((await tentar("61977776666", "senhaForte123")).status, 200);
  // 4 falhas em formatos variados: ainda não bloqueia (limpou antes).
  for (const formato of ["+5561977776666", "55 61 97777 6666", "(61)97777-6666", "61 97777-6666"])
    assert.equal((await tentar(formato, "senhaErrada123")).status, 401, formato);
  assert.equal((await tentar("61977776666", "senhaForte123")).status, 200);
  // 5 falhas somando formatos: a 5ª bloqueia e nem a senha certa entra.
  for (const formato of ["61977776666", "(61) 97777-6666", "+55 61 97777-6666",
    "+5561977776666", "55 61 97777 6666"])
    assert.equal((await tentar(formato, "senhaErrada123")).status, 401, formato);
  const bloqueado = await tentar("(61) 97777-6666", "senhaForte123");
  assert.equal(bloqueado.status, 429);
  assert.match(bloqueado.dados.erro, /bloqueado/);
});

test("P2-8: falha transitória com loja pausada recusa operação, extrato segue", async () => {
  await poolReal.query(
    "UPDATE lojas SET servico_pausado_em = $2, servico_pausado_motivo = 'teste v1.24' WHERE id = $1",
    [lojaId, new Date().toISOString()],
  );
  const logs: string[] = [];
  const erroOriginal = console.error;
  console.error = (...args: unknown[]) => { logs.push(args.join(" ")); };
  falharLeituraAssinatura = true;
  try {
    // Loja: operação nova recusada (503), nunca liberada.
    const novoPedido = await chamar("/api/loja/pedidos", {
      metodo: "POST", token: tokenLoja,
      corpo: { codigo: "2402", cliente: "Cliente", itensResumo: "1x",
        endereco: "Rua B, 2", bairro: "Centro", lat: -15.82, lng: -48.1,
        pagamento: "online", valorPedido: 50 },
    });
    assert.equal(novoPedido.status, 503, JSON.stringify(novoPedido.dados));
    assert.equal(novoPedido.dados.assinaturaIndisponivel, true);
    // Estado mínimo, sem vazar operação da loja pausada.
    const estado = await chamar("/api/estado", { token: tokenLoja });
    assert.equal(estado.status, 200);
    assert.equal(estado.dados.assinaturaIndisponivel, true);
    assert.deepEqual(estado.dados.pedidos, []);
    // Motoboy: extrato/saldo/rota despachada visíveis mesmo com a falha.
    const meu = await chamar("/api/meu", { token: tokenMoto });
    assert.equal(meu.status, 200, JSON.stringify(meu.dados));
    assert.equal(meu.dados.lojaPausada, true);
    assert.equal(meu.dados.assinaturaIndisponivel, true);
    assert.ok(meu.dados.pedidos.some((p: any) => p.id === pedidoId));
    assert.equal(typeof meu.dados.saldo, "number");
    assert.ok(Array.isArray(meu.dados.lancamentos));
    // GPS operacional recusado.
    const gps = await chamar("/api/motoboy/localizacao", {
      metodo: "POST", token: tokenMoto, corpo: { lat: -15.82, lng: -48.1 },
    });
    assert.equal(gps.status, 503);
    assert.equal(gps.dados.assinaturaIndisponivel, true);
    // Chat operacional (sem rota/acerto) recusado...
    const chatOperacional = await chamar("/api/chat", {
      metodo: "POST", token: tokenMoto2, corpo: { texto: "oi, tem rota?" },
    });
    assert.equal(chatOperacional.status, 400, JSON.stringify(chatOperacional.dados));
    assert.match(chatOperacional.dados.erro, /confirmar o estado do serviço/);
    // ...mas chat da rota em andamento continua.
    const chatRota = await chamar("/api/chat", {
      metodo: "POST", token: tokenMoto, corpo: { texto: "estou a caminho" },
    });
    assert.equal(chatRota.status, 201, JSON.stringify(chatRota.dados));
    // Rota despachada antes da pausa conclui e acerta mesmo com a falha.
    const cheguei = await chamar(`/api/pedidos/${pedidoId}/cheguei`, {
      metodo: "POST", token: tokenMoto, corpo: { gps: { lat: -15.82, lng: -48.1 } },
    });
    assert.equal(cheguei.status, 200, JSON.stringify(cheguei.dados));
    const entrega = await chamar(`/api/pedidos/${pedidoId}/confirmar-entrega`, {
      metodo: "POST", token: tokenMoto,
      corpo: { codigoCliente: "1234", gps: { lat: -15.82, lng: -48.1 } },
    });
    assert.equal(entrega.status, 200, JSON.stringify(entrega.dados));
    const meuDepois = await chamar("/api/meu", { token: tokenMoto });
    assert.ok(meuDepois.dados.saldo > 0, "acerto da rota pré-pausa entrou no saldo");
    assert.ok(meuDepois.dados.lancamentos.length > 0, "extrato visível");
  } finally {
    falharLeituraAssinatura = false;
    console.error = erroOriginal;
  }
  // Falha logada e sanitizada (nada de segredo da connection string).
  assert.ok(logs.some((l) => l.includes("ler assinatura")), logs.join(" | "));
  assert.ok(!logs.join(" ").includes("segredo123"));
  assert.ok(!logs.join(" ").includes("abc123"));

  // Sem a falha, loja pausada conhecida: 403 servicoPausado (v1.20 intacto).
  const pausada = await chamar("/api/loja/pedidos", {
    metodo: "POST", token: tokenLoja,
    corpo: { codigo: "2403", cliente: "Cliente", itensResumo: "1x",
      endereco: "Rua B, 2", bairro: "Centro", lat: -15.82, lng: -48.1,
      pagamento: "online", valorPedido: 50 },
  });
  assert.equal(pausada.status, 403);
  assert.equal(pausada.dados.servicoPausado, true);

  // Falha ao APLICAR a pausa automática também falha fechado.
  await poolReal.query(
    "UPDATE lojas SET servico_pausado_em = NULL WHERE id = $1", [lojaId]);
  falharPausaAutomatica = true;
  try {
    const recusado = await chamar("/api/loja/pedidos", {
      metodo: "POST", token: tokenLoja,
      corpo: { codigo: "2404", cliente: "Cliente", itensResumo: "1x",
        endereco: "Rua B, 2", bairro: "Centro", lat: -15.82, lng: -48.1,
        pagamento: "online", valorPedido: 50 },
    });
    assert.equal(recusado.status, 503, JSON.stringify(recusado.dados));
    assert.equal(recusado.dados.assinaturaIndisponivel, true);
  } finally {
    falharPausaAutomatica = false;
  }
  // Recuperou: operação volta a passar.
  const ok = await chamar("/api/loja/pedidos", {
    metodo: "POST", token: tokenLoja,
    corpo: { codigo: "2405", cliente: "Cliente", itensResumo: "1x",
      endereco: "Rua B, 2", bairro: "Centro", lat: -15.82, lng: -48.1,
      pagamento: "online", valorPedido: 50 },
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.dados));
});

test("telas v1.24: [hidden] nas 3, coordenadas sem valor pré-preenchido", async () => {
  const [painel, motoboy, plataforma] = await Promise.all(
    ["/painel", "/motoboy", "/plataforma"].map(async (caminho) => {
      const r = await fetch(base + caminho);
      assert.equal(r.status, 200, caminho);
      return r.text();
    }),
  );
  for (const html of [painel, motoboy, plataforma])
    assert.ok(html.includes('href="comum/base.css"'), "base comum ligada");
  for (const nome of ["painel", "motoboy", "plataforma"] as const)
    assert.ok(lerTelaCompleta(nome).includes("[hidden]{display:none!important}"));
  // P2-11: nenhum campo de coordenada nasce com valor de Ceilândia.
  assert.ok(!painel.includes('value="-15.819000"'));
  assert.ok(!painel.includes('value="-48.108000"'));
  assert.ok(!painel.includes('value="-15.819"'));
  assert.ok(!painel.includes('value="-48.108"'));
  assert.ok(!plataforma.includes('value="-15.819000"'));
  assert.ok(!plataforma.includes('value="-48.108000"'));
  assert.ok(lerTelaCompleta("painel").includes("exigirMarcacao:true"));
  assert.ok(lerTelaCompleta("plataforma").includes("exigirMarcacao:true"));
  assert.ok(lerTelaCompleta("painel").includes("sem coordenada marcada o pedido manual não é lançado"));
  // Sessão do serviço e bloqueio da v1.23 intactos nas telas.
  assert.ok(lerTelaCompleta("motoboy").includes("Conta bloqueada"));
});

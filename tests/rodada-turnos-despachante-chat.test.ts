// Rodada de alterações: diária por turno, retornar pedido despachado,
// permissões do despachante e chat com não-lidas.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import * as dom from "../src/dominio.js";
import { criarServidor } from "../src/server.js";
import { bancoSeed, semearTeste } from "./seed.js";

process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

// ---------------------------------------------------------- domínio: turnos
function cenarioTurnos() {
  const b = bancoSeed();
  b.loja.turnos = [
    { id: "manha", nome: "Manhã", ativo: true, inicio: "06:00", fim: "12:00" },
    { id: "tarde", nome: "Tarde", ativo: true, inicio: "12:00", fim: "18:00", valorDiaria: 60 },
    { id: "noite", nome: "Noite", ativo: true, inicio: "18:00", fim: "02:00" },
  ];
  const carlos = b.motoboys[0];
  dom.definirAtivoHoje(b, carlos.id, true, "teste");
  return { b, carlos };
}

// Despacha e força o horário de recebimento (despachadoEm) p/ o cenário.
// Fuso America/Sao_Paulo = UTC-3: 14:00Z = 11:00 local.
function rotaRecebida(b: any, carlos: any, codigo: string, despachadoEmIso: string) {
  const p = dom.criarPedido(b, {
    codigo, cliente: "Cliente", itensResumo: "1x item", endereco: "Rua A",
    bairro: "Centro", lat: -15.83, lng: -48.12, pagamento: "online",
    valorPedido: 50, status: "pronto",
  });
  dom.despachar(b, [p.id], carlos.id);
  p.despachadoEm = despachadoEmIso;
  return p;
}

test("diária por turno: 1ª rota concluída do turno; mesmo turno não repete", () => {
  const { b, carlos } = cenarioTurnos();
  assert.equal(b.lancamentos.filter((l: any) => l.tipo === "diaria").length, 0,
    "ativar na escala não lança diária");
  const p1 = rotaRecebida(b, carlos, "2001", "2026-12-13T14:00:00.000Z"); // 11:00 manhã
  dom.confirmarEntrega(b, p1.id, carlos.id, "4321");
  const diarias = b.lancamentos.filter((l: any) => l.tipo === "diaria");
  assert.equal(diarias.length, 1);
  assert.equal(diarias[0].valor, carlos.diaria);
  assert.equal(diarias[0].turnoId, "manha");
  assert.equal(diarias[0].turnoData, "2026-12-13");
  assert.equal(diarias[0].pedidoId, p1.id);

  const p2 = rotaRecebida(b, carlos, "2002", "2026-12-13T14:30:00.000Z"); // 11:30 manhã
  dom.confirmarEntrega(b, p2.id, carlos.id, "4321");
  assert.equal(b.lancamentos.filter((l: any) => l.tipo === "diaria").length, 1,
    "mesmo turno não contabiliza de novo");
});

test("rota recebida antes do turno e concluída depois não gera nova diária", () => {
  const { b, carlos } = cenarioTurnos();
  const p1 = rotaRecebida(b, carlos, "2003", "2026-12-13T14:50:00.000Z"); // 11:50 manhã
  dom.confirmarEntrega(b, p1.id, carlos.id, "4321"); // conclui já na tarde
  assert.deepEqual(
    b.lancamentos.filter((l: any) => l.tipo === "diaria").map((l: any) => l.turnoId),
    ["manha"],
  );
  // Primeira rota RECEBIDA já dentro da tarde: nova diária, valor do turno.
  const p2 = rotaRecebida(b, carlos, "2004", "2026-12-13T15:05:00.000Z"); // 12:05 tarde
  dom.confirmarEntrega(b, p2.id, carlos.id, "4321");
  const diarias = b.lancamentos.filter((l: any) => l.tipo === "diaria");
  assert.deepEqual(diarias.map((l: any) => [l.turnoId, l.valor]), [["manha", 80], ["tarde", 60]]);
});

test("turno que cruza a meia-noite pertence à data de início", () => {
  const { b, carlos } = cenarioTurnos();
  // 04:00Z de 14/12 = 01:00 local de 14/12, dentro da noite de 13/12.
  const p = rotaRecebida(b, carlos, "2005", "2026-12-14T04:00:00.000Z");
  dom.confirmarEntrega(b, p.id, carlos.id, "4321");
  const diaria = b.lancamentos.find((l: any) => l.tipo === "diaria");
  assert.equal(diaria?.turnoId, "noite");
  assert.equal(diaria?.turnoData, "2026-12-13");
});

test("fora de turno ativo não há diária; configuração é validada", () => {
  const { b, carlos } = cenarioTurnos();
  dom.atualizarTurnosLoja(b, [
    { id: "manha", ativo: true, inicio: "06:00", fim: "12:00" },
    { id: "tarde", ativo: false, inicio: "12:00", fim: "18:00" },
    { id: "noite", ativo: false, inicio: "18:00", fim: "02:00" },
  ]);
  const p = rotaRecebida(b, carlos, "2006", "2026-12-13T18:00:00.000Z"); // 15:00 tarde inativa
  dom.confirmarEntrega(b, p.id, carlos.id, "4321");
  assert.equal(b.lancamentos.some((l: any) => l.tipo === "diaria"), false);
  assert.throws(() => dom.atualizarTurnosLoja(b, [
    { id: "manha", ativo: true, inicio: "06:00", fim: "06:00" },
    { id: "tarde", ativo: true, inicio: "12:00", fim: "18:00" },
    { id: "noite", ativo: true, inicio: "18:00", fim: "02:00" },
  ]), /iguais/);
  assert.throws(() => dom.atualizarTurnosLoja(b, [
    { id: "manha", ativo: true, inicio: "25:00", fim: "12:00" },
    { id: "tarde", ativo: true, inicio: "12:00", fim: "18:00" },
    { id: "noite", ativo: true, inicio: "18:00", fim: "02:00" },
  ]), /HH:MM/);
});

test("retornar pedido despachado: volta à fila, sem taxa/diária, auditável", () => {
  const { b, carlos } = cenarioTurnos();
  const rafael = b.motoboys[1];
  dom.definirAtivoHoje(b, rafael.id, true, "teste");
  const [p] = dom.despachar(b, [b.pedidos[0].id], carlos.id);
  dom.retornarPedidoDespachado(b, p.id, "Despachante Teste");
  assert.equal(p.status, "pronto");
  assert.equal(p.motoboyId, undefined);
  assert.equal(p.despachadoEm, undefined);
  assert.equal(p.retornosDespacho?.length, 1);
  assert.equal(p.retornosDespacho?.[0].motoboyAnteriorId, carlos.id);
  assert.equal(p.retornosDespacho?.[0].autor, "Despachante Teste");
  assert.equal(b.lancamentos.length, 0, "despacho desfeito não gera taxa nem diária");
  assert.equal(carlos.status, "na_loja");
  // Redespacha para o motoboy certo e conclui normalmente.
  dom.despachar(b, [p.id], rafael.id);
  dom.confirmarEntrega(b, p.id, rafael.id, "4321");
  assert.equal(p.status, "entregue");
  assert.throws(() => dom.retornarPedidoDespachado(b, p.id, "loja"), /despachado/);
});

// ------------------------------------------------- servidor: despachante/chat
const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";
const fetchOriginal = globalThis.fetch;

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
  { metodo = "GET", token, corpo }: { metodo?: string; token?: string; corpo?: unknown } = {},
) {
  const r = await fetchOriginal(base + caminho, {
    method: metodo,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  return { status: r.status, dados: await r.json().catch(() => ({})) };
}
const login = async (usuario: string, senha: string) =>
  (await chamar("/api/login", { metodo: "POST", corpo: { login: usuario, senha } })).dados.token as string;

test("despachante: controla pedidos/motoboys, sem valores/config/faturamento", async () => {
  const tokenDesp = await login("despacho@loja.demo", "despacho123");
  const tokenAdmin = await login("admin@loja.demo", "admin123");
  const estado = await chamar("/api/estado", { token: tokenDesp });
  assert.equal(estado.status, 200);
  assert.equal(estado.dados.eu.perfil, "despachante");
  // Payload enxuto: nada de valores/configuração/faturamento.
  for (const campo of ["tabela", "lancamentos", "solicitacoes", "usuarios", "integracaoIfood", "resumo"]) {
    assert.equal(estado.dados[campo], undefined, `despachante não recebe ${campo}`);
  }
  assert.ok(estado.dados.motoboys.every((m: any) => m.diaria === undefined));
  assert.ok(estado.dados.pedidos.every((p: any) => p.valorRota === undefined));

  // Ações proibidas (servidor impõe, não só a tela).
  const pedido = estado.dados.pedidos.find((p: any) => p.status === "pronto");
  const proibidas: [string, unknown][] = [
    ["/api/loja/turnos", { turnos: [] }],
    ["/api/loja/configuracoes", { nome: "X" }],
    ["/api/loja/aberta", { aberta: false }],
    ["/api/tabela", { faixas: [], regioes: [] }],
    ["/api/usuarios", { nome: "X", login: "x@x.example", perfil: "despachante", senhaTemporaria: "temporaria123" }],
    ["/api/motoboys", { nome: "X", telefone: "61977776666", senhaTemporaria: "temporaria123" }],
    ["/api/ifood/atualizar-pedidos", {}],
    ["/api/ifood/conectar/iniciar", {}],
    ["/api/financeiro/solicitar", { motoboyId: "x", tipo: "vale", valor: 10 }],
    [`/api/pedidos/${pedido.id}/encerrar-preso`, { confirmar: true }],
    [`/api/pedidos/${pedido.id}/decidir-pagamento-cancelamento`, { opcao: "integral" }],
    [`/api/pedidos/${pedido.id}/aprovar-localizacao`, { aprovar: true }],
  ];
  for (const [caminho, corpo] of proibidas) {
    const r = await chamar(caminho, { metodo: "POST", token: tokenDesp, corpo });
    assert.equal(r.status, 403, `${caminho} deveria ser 403 p/ despachante`);
  }

  // Permitido: despachar, retornar, gerar código de devolução, chat.
  const motoboy = estado.dados.motoboys.find((m: any) => m.ativoHoje);
  const desp = await chamar("/api/despachar", {
    metodo: "POST", token: tokenDesp,
    corpo: { pedidoIds: [pedido.id], motoboyId: motoboy.id },
  });
  assert.equal(desp.status, 200, JSON.stringify(desp.dados));
  const ret = await chamar(`/api/pedidos/${pedido.id}/retornar`, {
    metodo: "POST", token: tokenDesp, corpo: {},
  });
  assert.equal(ret.status, 200, JSON.stringify(ret.dados));
  assert.equal(ret.dados.pedido.status, "pronto");
  assert.equal(ret.dados.pedido.retornosDespacho.length, 1);

  // Motoboy não retorna pedido.
  const tokenMoto = await login("61999990001", "1234");
  const desp2 = await chamar("/api/despachar", {
    metodo: "POST", token: tokenAdmin,
    corpo: { pedidoIds: [pedido.id], motoboyId: motoboy.id },
  });
  assert.equal(desp2.status, 200);
  const retMoto = await chamar(`/api/pedidos/${pedido.id}/retornar`, {
    metodo: "POST", token: tokenMoto, corpo: {},
  });
  assert.equal(retMoto.status, 403);
});

test("chat: não-lidas por conversa, bolinha some ao ler, sem vazar entre motoboys", async () => {
  const tokenDesp = await login("despacho@loja.demo", "despacho123");
  const tokenMoto = await login("61999990001", "1234");
  const estado = await chamar("/api/estado", { token: tokenDesp });
  const carlos = estado.dados.motoboys.find((m: any) => m.nome.includes("Carlos"));
  const rafael = estado.dados.motoboys.find((m: any) => m.nome.includes("Rafael"));

  await chamar("/api/chat", { metodo: "POST", token: tokenMoto, corpo: { texto: "cheguei na loja" } });
  let estado2 = await chamar("/api/estado", { token: tokenDesp });
  assert.equal(estado2.dados.chatNaoLidasPorMotoboy[carlos.id], 1);
  assert.equal(estado2.dados.chatNaoLidas, 1);

  // Loja responde; motoboy vê não-lida, abre e some.
  await chamar("/api/chat", {
    metodo: "POST", token: tokenDesp,
    corpo: { motoboyId: carlos.id, texto: "pode sair com o próximo" },
  });
  let meu = await chamar("/api/meu", { token: tokenMoto });
  assert.equal(meu.dados.chatNaoLidas, 1);
  await chamar("/api/chat/marcar-lido", { metodo: "POST", token: tokenMoto, corpo: {} });
  meu = await chamar("/api/meu", { token: tokenMoto });
  assert.equal(meu.dados.chatNaoLidas, 0);

  // Conversa de outro motoboy não aparece para o Carlos.
  await chamar("/api/chat", {
    metodo: "POST", token: tokenDesp,
    corpo: { motoboyId: rafael.id, texto: "recado só do Rafael" },
  });
  meu = await chamar("/api/meu", { token: tokenMoto });
  assert.ok(!JSON.stringify(meu.dados.mensagens).includes("recado só do Rafael"));

  // Despachante abre a conversa do Carlos: não-lida dele some.
  await chamar("/api/chat/marcar-lido", {
    metodo: "POST", token: tokenDesp, corpo: { motoboyId: carlos.id },
  });
  estado2 = await chamar("/api/estado", { token: tokenDesp });
  assert.equal(estado2.dados.chatNaoLidasPorMotoboy[carlos.id] ?? 0, 0);
});

test("turnos pela API: só admin salva e estado do admin traz a configuração", async () => {
  const tokenAdmin = await login("admin@loja.demo", "admin123");
  const turnos = [
    { id: "manha", ativo: true, inicio: "07:00", fim: "11:00" },
    { id: "tarde", ativo: true, inicio: "11:00", fim: "17:00", valorDiaria: 55 },
    { id: "noite", ativo: true, inicio: "17:00", fim: "01:00" },
  ];
  const r = await chamar("/api/loja/turnos", { metodo: "POST", token: tokenAdmin, corpo: { turnos } });
  assert.equal(r.status, 200, JSON.stringify(r.dados));
  const estado = await chamar("/api/estado", { token: tokenAdmin });
  assert.deepEqual(
    estado.dados.loja.turnos.map((t: any) => [t.id, t.inicio, t.fim, t.valorDiaria ?? null]),
    [["manha", "07:00", "11:00", null], ["tarde", "11:00", "17:00", 55], ["noite", "17:00", "01:00", null]],
  );
});

test("saldo a devolver: nasce na entrega, desconta do saldo e confirma com nome/horário", async () => {
  const tokenAdmin = await login("admin@loja.demo", "admin123");
  const tokenDesp = await login("despacho@loja.demo", "despacho123");
  const tokenMoto = await login("61999990001", "1234");
  const estado = await chamar("/api/estado", { token: tokenAdmin });
  const carlos = estado.dados.motoboys.find((m: any) => m.nome.includes("Carlos"));
  const meuAntes = await chamar("/api/meu", { token: tokenMoto });

  // Pedido manual em dinheiro: valor a cobrar = valor do pedido.
  const criado = await chamar("/api/pedidos", {
    metodo: "POST", token: tokenAdmin,
    corpo: {
      codigo: "3001", cliente: "Cliente Dinheiro", itensResumo: "1x item",
      endereco: "Rua C", bairro: "Centro", lat: -15.83, lng: -48.12,
      pagamento: "dinheiro", valorPedido: 65.5,
    },
  });
  assert.equal(criado.status, 201, JSON.stringify(criado.dados));
  await chamar("/api/despachar", {
    metodo: "POST", token: tokenAdmin,
    corpo: { pedidoIds: [criado.dados.pedido.id], motoboyId: carlos.id },
  });
  const entrega = await chamar(`/api/pedidos/${criado.dados.pedido.id}/confirmar-entrega`, {
    metodo: "POST", token: tokenMoto,
    corpo: { codigoCliente: "4321", valorRecebido: 65.5 },
  });
  assert.equal(entrega.status, 200, JSON.stringify(entrega.dados));

  // Nasceu pendente, identificado pelo pedido, e desconta do saldo.
  const meu = await chamar("/api/meu", { token: tokenMoto });
  const saldo = meu.dados.saldosADevolver.find((x: any) => x.pedidoCodigo === "3001");
  assert.ok(saldo, "saldo a devolver criado");
  assert.equal(saldo.valor, 65.5);
  assert.equal(saldo.forma, "dinheiro");
  assert.equal(saldo.status, "pendente");
  assert.equal(meu.dados.totalADevolver, 65.5);
  assert.equal(
    Math.round((meu.dados.saldoBruto - meu.dados.totalADevolver) * 100) / 100,
    meu.dados.saldo,
  );

  // Motoboy não confirma o próprio valor; despachante PODE receber
  // (o nome dele aparece como quem confirmou — testado abaixo).
  const rMoto = await chamar(`/api/saldos-a-devolver/${saldo.id}/confirmar`, {
    metodo: "POST", token: tokenMoto, corpo: {},
  });
  assert.equal(rMoto.status, 403);
  const estadoDesp = await chamar("/api/estado", { token: tokenDesp });
  assert.ok(Array.isArray(estadoDesp.dados.saldosADevolver));

  // Despachante confirma o recebimento: nome dele fica registrado.
  const conf = await chamar(`/api/saldos-a-devolver/${saldo.id}/confirmar`, {
    metodo: "POST", token: tokenDesp, corpo: {},
  });
  assert.equal(conf.status, 200, JSON.stringify(conf.dados));
  assert.equal(conf.dados.saldo.status, "devolvido");
  assert.ok(conf.dados.saldo.confirmadoPor);
  assert.ok(conf.dados.saldo.confirmadoEm);
  // Clique repetido: idempotente, mesmo registro.
  const conf2 = await chamar(`/api/saldos-a-devolver/${saldo.id}/confirmar`, {
    metodo: "POST", token: tokenAdmin, corpo: {},
  });
  assert.equal(conf2.dados.saldo.confirmadoEm, conf.dados.saldo.confirmadoEm);

  const meu2 = await chamar("/api/meu", { token: tokenMoto });
  assert.equal(meu2.dados.totalADevolver, 0);
  assert.equal(meu2.dados.saldo, meu2.dados.saldoBruto);
  const historico = meu2.dados.saldosADevolver.find((x: any) => x.id === saldo.id);
  assert.equal(historico.status, "devolvido");
  assert.equal(historico.confirmadoPor, conf.dados.saldo.confirmadoPor);
});

test("não devolvido: decisão da loja (metade) desconta, some das telas, fica no extrato", async () => {
  const tokenAdmin = await login("admin@loja.demo", "admin123");
  const tokenDesp = await login("despacho@loja.demo", "despacho123");
  const tokenMoto = await login("61999990001", "1234");
  const estado = await chamar("/api/estado", { token: tokenAdmin });
  const carlos = estado.dados.motoboys.find((m: any) => m.nome.includes("Carlos"));

  async function pedidoCanceladoDespachado(codigo: string, valor: number) {
    const criado = await chamar("/api/pedidos", {
      metodo: "POST", token: tokenAdmin,
      corpo: {
        codigo, cliente: "Cliente", itensResumo: "1x item", endereco: "Rua D",
        bairro: "Centro", lat: -15.83, lng: -48.12,
        pagamento: "online", valorPedido: valor,
      },
    });
    await chamar("/api/despachar", {
      metodo: "POST", token: tokenAdmin,
      corpo: { pedidoIds: [criado.dados.pedido.id], motoboyId: carlos.id },
    });
    // Cancelamento vindo do iFood (domínio, como na ingestão).
    await db.comLoja(pool, (await chamar("/api/estado", { token: tokenAdmin })).dados.loja.id,
      (b) => dom.cancelarPedido(b, criado.dados.pedido.id, "iFood"));
    return criado.dados.pedido.id as string;
  }

  const idMetade = await pedidoCanceladoDespachado("4001", 80);
  // Despachante não decide desconto (só loja).
  const negado = await chamar(`/api/pedidos/${idMetade}/nao-devolvido`, {
    metodo: "POST", token: tokenDesp, corpo: { opcao: "total" },
  });
  assert.equal(negado.status, 403);

  const meuAntes = await chamar("/api/meu", { token: tokenMoto });
  assert.ok(meuAntes.dados.pedidos.some((p: any) => p.id === idMetade));
  const decisao = await chamar(`/api/pedidos/${idMetade}/nao-devolvido`, {
    metodo: "POST", token: tokenAdmin, corpo: { opcao: "parcial" },
  });
  assert.equal(decisao.status, 200, JSON.stringify(decisao.dados));
  assert.equal(decisao.dados.pedido.status, "nao_devolvido");
  assert.equal(decisao.dados.pedido.naoDevolucao.valorDescontado, 40);
  // Idempotente: repetir não desconta de novo.
  const repetido = await chamar(`/api/pedidos/${idMetade}/nao-devolvido`, {
    metodo: "POST", token: tokenAdmin, corpo: { opcao: "total" },
  });
  assert.equal(repetido.dados.pedido.naoDevolucao.valorDescontado, 40);

  const meu = await chamar("/api/meu", { token: tokenMoto });
  assert.ok(!meu.dados.pedidos.some((p: any) => p.id === idMetade), "some da tela do motoboy");
  const desconto = meu.dados.lancamentos.find(
    (l: any) => l.tipo === "desconto_nao_devolucao" && l.pedidoCodigo === "4001",
  );
  assert.ok(desconto, "desconto no extrato com número do pedido");
  assert.equal(desconto.valor, -40);
  assert.equal(meu.dados.saldoBruto, meuAntes.dados.saldoBruto - 40);

  // Opções nenhum e total.
  const idNenhum = await pedidoCanceladoDespachado("4002", 50);
  const dNenhum = await chamar(`/api/pedidos/${idNenhum}/nao-devolvido`, {
    metodo: "POST", token: tokenAdmin, corpo: { opcao: "nenhum" },
  });
  assert.equal(dNenhum.dados.pedido.naoDevolucao.valorDescontado, 0);
  const idTotal = await pedidoCanceladoDespachado("4003", 50);
  const dTotal = await chamar(`/api/pedidos/${idTotal}/nao-devolvido`, {
    metodo: "POST", token: tokenAdmin, corpo: { opcao: "total" },
  });
  assert.equal(dTotal.dados.pedido.naoDevolucao.valorDescontado, 50);
});

test("não devolvido: 24h vencidas encerra automático sem desconto ao carregar", async () => {
  const tokenAdmin = await login("admin@loja.demo", "admin123");
  const tokenMoto = await login("61999990001", "1234");
  const estado = await chamar("/api/estado", { token: tokenAdmin });
  const carlos = estado.dados.motoboys.find((m: any) => m.nome.includes("Carlos"));
  const criado = await chamar("/api/pedidos", {
    metodo: "POST", token: tokenAdmin,
    corpo: {
      codigo: "4004", cliente: "Cliente", itensResumo: "1x item", endereco: "Rua E",
      bairro: "Centro", lat: -15.83, lng: -48.12, pagamento: "online", valorPedido: 90,
    },
  });
  await chamar("/api/despachar", {
    metodo: "POST", token: tokenAdmin,
    corpo: { pedidoIds: [criado.dados.pedido.id], motoboyId: carlos.id },
  });
  await db.comLoja(pool, estado.dados.loja.id, (b) => {
    const p = dom.cancelarPedido(b, criado.dados.pedido.id, "iFood");
    // Cancelamento há 25h: prazo vencido.
    p.pagamentoRotaCancelada!.canceladoEm = new Date(Date.now() - 25 * 3600_000).toISOString();
  });
  const meuAntes = await chamar("/api/meu", { token: tokenMoto });
  // Ao carregar o estado, o prazo é verificado e encerra sem desconto.
  const estado2 = await chamar("/api/estado", { token: tokenAdmin });
  const p = estado2.dados.pedidos.find((x: any) => x.id === criado.dados.pedido.id);
  assert.ok(!p || p.status === "nao_devolvido");
  const meu = await chamar("/api/meu", { token: tokenMoto });
  assert.ok(!meu.dados.pedidos.some((x: any) => x.id === criado.dados.pedido.id));
  assert.ok(!meu.dados.lancamentos.some(
    (l: any) => l.tipo === "desconto_nao_devolucao" && l.pedidoCodigo === "4004",
  ), "automático não desconta");
  assert.equal(meu.dados.saldoBruto, meuAntes.dados.saldoBruto);
});

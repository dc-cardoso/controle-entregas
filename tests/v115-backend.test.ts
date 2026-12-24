// v1.15 backend (auditoria 17/12/2026): A1 ajuste de localização sem
// dobro, A2 saldo a devolver em toda conclusão, A4/A5 salvarLoja sem
// reverter escrita direta, M2 eventos só acordam o filtro certo, M6
// solicitação financeira idempotente, M8 chave de dados validada e
// decifrar logando, M9 migration transacional/idempotente com merchant
// único protegido, M10 expurgo sem apagar pendência, e baixos
// (ORDER_PATCHED valorACobrar, lockout, arredondamentos).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import * as dom from "../src/dominio.js";
import { aguardarEventos, publicarEvento, seqEventosAtual } from "../src/eventos.js";
import { cifrar, decifrar, erroDataEncryptionKey } from "../src/seguranca.js";
import { totaisExtrato } from "../src/extrato-pdf.js";
import { processarEventoIfood } from "../src/ifood/ingestao.js";
import { bancoSeed, semearTeste, LOJA_DEMO_ID } from "./seed.js";

process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 11).toString("base64");
process.env.IFOOD_CLIENT_ID = "client-id-v115";
process.env.IFOOD_CLIENT_SECRET = "segredo-v115";

function novoPool(): db.PoolMinimo {
  const memoria = newDb();
  const { Pool } = memoria.adapters.createPg();
  return new Pool() as unknown as db.PoolMinimo;
}

const pool = novoPool();
before(async () => {
  await db.migrar(pool);
  await semearTeste(pool);
});
after(async () => {
  await pool.end?.();
});

// --------------------------------------------------------------- A1
test("A1: aprovar localização ANTES da entrega só recalcula a rota, sem ajuste (sem dobro)", () => {
  const b = bancoSeed();
  const m = b.motoboys[0];
  const p0 = b.pedidos[0];
  p0.lat = b.loja.lat;
  p0.lng = b.loja.lng;
  const [p] = dom.despachar(b, [p0.id], m.id);
  assert.equal(p.valorRota, 7);
  dom.relatarLocalizacaoErrada(b, p.id, m.id, -15.842, -48.028); // região R$ 15
  dom.aprovarLocalizacaoErrada(b, p.id, true, "loja");
  assert.equal(p.valorRota, 15);
  assert.equal(p.lat, -15.842);
  assert.equal(
    b.lancamentos.filter((l) => l.tipo === "ajuste_localizacao").length,
    0,
    "antes da entrega nenhum ajuste pode ser lançado",
  );
  dom.confirmarEntrega(b, p.id, m.id, "4321");
  const taxas = b.lancamentos.filter((l) => l.tipo === "taxa_entrega");
  assert.deepEqual(taxas.map((l) => l.valor), [15], "taxa nasce uma vez, com o valor novo");
  // 15 de taxa + 80 de diária do turno = 95 (o bug creditava 103).
  assert.equal(dom.saldoBrutoMotoboy(b, m.id), 95);
});

test("A1: aprovar localização DEPOIS da entrega lança o ajuste da diferença", () => {
  const b = bancoSeed();
  const m = b.motoboys[0];
  const p0 = b.pedidos[0];
  p0.lat = b.loja.lat;
  p0.lng = b.loja.lng;
  const [p] = dom.despachar(b, [p0.id], m.id); // rota 7
  dom.relatarLocalizacaoErrada(b, p.id, m.id, -15.842, -48.028); // correta: 15
  dom.confirmarEntrega(b, p.id, m.id, "4321"); // taxa 7 lançada
  dom.aprovarLocalizacaoErrada(b, p.id, true, "loja");
  assert.equal(p.valorRota, 15);
  const ajustes = b.lancamentos.filter((l) => l.tipo === "ajuste_localizacao");
  assert.deepEqual(ajustes.map((l) => l.valor), [8]);
  assert.equal(dom.saldoBrutoMotoboy(b, m.id), 95); // 7 + 8 + diária 80
});

test("A1: rota cancelada — pendente atualiza o valor congelado; decidido parcial ajusta metade", () => {
  const b = bancoSeed();
  const m = b.motoboys[0];
  const p0 = b.pedidos[0];
  p0.lat = b.loja.lat;
  p0.lng = b.loja.lng;
  const [p] = dom.despachar(b, [p0.id], m.id); // rota 7
  dom.relatarLocalizacaoErrada(b, p.id, m.id, -15.842, -48.028);
  dom.cancelarPedido(b, p.id, "iFood"); // devolução pendente, decisão pendente
  dom.aprovarLocalizacaoErrada(b, p.id, true, "loja");
  assert.equal(p.pagamentoRotaCancelada?.valorRota, 15, "decisão usa o valor recalculado");
  assert.equal(b.lancamentos.length, 0, "sem lançamento antes da decisão da loja");
  dom.decidirPagamentoRotaCancelada(b, p.id, "parcial", "loja");
  assert.equal(dom.saldoBrutoMotoboy(b, m.id), 7.5);

  // Decisão tomada ANTES da aprovação: ajuste proporcional (metade de 8).
  const b2 = bancoSeed();
  const m2 = b2.motoboys[0];
  const q0 = b2.pedidos[0];
  q0.lat = b2.loja.lat;
  q0.lng = b2.loja.lng;
  const [q] = dom.despachar(b2, [q0.id], m2.id);
  dom.relatarLocalizacaoErrada(b2, q.id, m2.id, -15.842, -48.028);
  dom.cancelarPedido(b2, q.id, "iFood");
  dom.decidirPagamentoRotaCancelada(b2, q.id, "parcial", "loja"); // metade de 7
  dom.aprovarLocalizacaoErrada(b2, q.id, true, "loja");
  assert.equal(dom.saldoBrutoMotoboy(b2, m2.id), 7.5); // 3,5 + ajuste 4
});

// --------------------------------------------------------------- A2
test("A2: concluirPedidoIfood e encerrarPedidoPreso geram saldo a devolver (idempotente)", () => {
  for (const via of ["ifood", "preso"] as const) {
    const b = bancoSeed();
    const m = b.motoboys[0];
    const p0 = b.pedidos[1]; // dinheiro
    p0.valorACobrar = 64;
    const [p] = dom.despachar(b, [p0.id], m.id);
    if (via === "ifood") {
      dom.concluirPedidoIfood(b, p.id);
      dom.concluirPedidoIfood(b, p.id); // repetição do evento
    } else {
      dom.encerrarPedidoPreso(b, p.id, "loja");
      dom.encerrarPedidoPreso(b, p.id, "loja"); // já terminal
    }
    assert.equal(p.status, "entregue", via);
    assert.equal(b.saldosADevolver?.length, 1, `${via}: um saldo a devolver`);
    assert.equal(b.saldosADevolver?.[0].valor, 64, via);
    assert.equal(b.saldosADevolver?.[0].forma, "dinheiro", via);
    assert.equal(b.saldosADevolver?.[0].status, "pendente", via);
    assert.equal(dom.totalADevolverMotoboy(b, m.id), 64, via);
  }
  // Maquininha via iFood e online sem saldo.
  const b = bancoSeed();
  const m = b.motoboys[0];
  const p0 = b.pedidos[2]; // maquininha
  p0.valorACobrar = 149.9;
  const [p] = dom.despachar(b, [p0.id], m.id);
  dom.concluirPedidoIfood(b, p.id);
  assert.equal(b.saldosADevolver?.[0]?.forma, "maquininha");
  assert.equal(b.saldosADevolver?.[0]?.valor, 149.9);
  const b2 = bancoSeed();
  const m2 = b2.motoboys[0];
  const [q] = dom.despachar(b2, [b2.pedidos[0].id], m2.id); // online
  dom.encerrarPedidoPreso(b2, q.id, "loja");
  assert.equal(b2.saldosADevolver?.length, 0, "online não gera saldo a devolver");
});

// --------------------------------------------------------------- M6
test("M6: clique duplo em solicitar financeiro não duplica a pendência", () => {
  const b = bancoSeed();
  const m = b.motoboys[0];
  const s1 = dom.solicitarFinanceiro(b, m.id, "pagamento", 50);
  const s2 = dom.solicitarFinanceiro(b, m.id, "pagamento", 50);
  assert.equal(s2.id, s1.id, "segunda solicitação idêntica devolve a existente");
  assert.equal(b.solicitacoes.length, 1);
  // Valor ou tipo diferente é solicitação nova de verdade.
  dom.solicitarFinanceiro(b, m.id, "pagamento", 60);
  dom.solicitarFinanceiro(b, m.id, "vale", 50);
  assert.equal(b.solicitacoes.length, 3);
  // Depois de resolvida, solicitar igual de novo cria outra.
  dom.resolverFinanceiro(b, s1.id, m.id, true, "motoboy");
  const s3 = dom.solicitarFinanceiro(b, m.id, "pagamento", 50);
  assert.notEqual(s3.id, s1.id);
  assert.equal(b.solicitacoes.filter((s) => s.status === "pendente").length, 3);
});

// --------------------------------------------------------------- M2
test("M2: evento de outro filtro não acorda o long-poll; o próprio acorda na hora", async () => {
  const desde = seqEventosAtual();
  const inicio = Date.now();
  const aguardando = aguardarEventos((ev) => ev.lojaId === "loja-v115-a", desde, 900);
  setTimeout(
    () =>
      publicarEvento({
        tipo: "chat", lojaId: "loja-v115-b", destino: "loja",
        titulo: "outra loja", texto: "não é para acordar",
      }),
    50,
  );
  setTimeout(
    () =>
      publicarEvento({
        tipo: "chat", lojaId: "loja-v115-a", destino: "loja",
        titulo: "minha loja", texto: "acorda agora",
      }),
    300,
  );
  const r = await aguardando;
  const decorrido = Date.now() - inicio;
  assert.equal(r.eventos.length, 1);
  assert.equal(r.eventos[0].lojaId, "loja-v115-a");
  assert.ok(decorrido >= 250, `não acordou com evento alheio (${decorrido}ms)`);
  assert.ok(decorrido < 700, `acordou rápido com o próprio (${decorrido}ms)`);
});

test("M2: sem evento próprio, espera o prazo inteiro e responde vazio", async () => {
  const desde = seqEventosAtual();
  const inicio = Date.now();
  const aguardando = aguardarEventos((ev) => ev.lojaId === "loja-v115-c", desde, 200);
  setTimeout(
    () =>
      publicarEvento({
        tipo: "atualizar", lojaId: "loja-v115-d", destino: "loja",
        titulo: "alheio", texto: "alheio",
      }),
    30,
  );
  const r = await aguardando;
  assert.deepEqual(r.eventos, []);
  assert.ok(Date.now() - inicio >= 180, "esperou o prazo, sem rajada de reconexão");
});

// --------------------------------------------------------------- M8
test("M8: validação da DATA_ENCRYPTION_KEY (32 bytes) e decifrar logando sem vazar", () => {
  assert.equal(erroDataEncryptionKey(Buffer.alloc(32, 1).toString("base64")), null);
  assert.equal(erroDataEncryptionKey(), null, "sem argumento lê o ambiente (válido no teste)");
  assert.match(erroDataEncryptionKey("") ?? "", /DATA_ENCRYPTION_KEY/);
  assert.match(erroDataEncryptionKey(Buffer.alloc(16, 1).toString("base64")) ?? "", /32 bytes/);
  assert.match(erroDataEncryptionKey("não é base64!!") ?? "", /inválida/);

  assert.equal(decifrar(cifrar("segredo-de-teste")), "segredo-de-teste");
  const erros: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => erros.push(args.join(" "));
  try {
    assert.equal(decifrar("v1.lixo"), "");
    assert.equal(decifrar("v1.AAAA.AAAA.AAAA"), "");
  } finally {
    console.error = original;
  }
  assert.ok(erros.length >= 1, "falha ao decifrar é logada, não silêncio total");
  assert.ok(!erros.join(" ").includes("lixo"), "log não vaza o conteúdo cifrado");
});

// ----------------------------------------------------- arredondamento
test("baixos: saldo bruto e totais do extrato arredondam a centavos", () => {
  const b = bancoSeed();
  const m = b.motoboys[0];
  b.lancamentos.push(
    { id: "l1", motoboyId: m.id, tipo: "taxa_entrega", valor: 0.1, descricao: "", criadoEm: "", autor: "" },
    { id: "l2", motoboyId: m.id, tipo: "taxa_entrega", valor: 0.2, descricao: "", criadoEm: "", autor: "" },
  );
  assert.equal(dom.saldoBrutoMotoboy(b, m.id), 0.3);
  const totais = totaisExtrato([
    { pedidoCodigo: "1", motoboyNome: "A", motoboyDesligado: false, pagamento: "dinheiro", valorRota: 0.1, valorRecebido: 0.1 },
    { pedidoCodigo: "2", motoboyNome: "A", motoboyDesligado: false, pagamento: "dinheiro", valorRota: 0.2, valorRecebido: 0.2 },
  ]);
  assert.equal(totais.valorRotas, 0.3);
  assert.equal(totais.porForma.dinheiro.valorRotas, 0.3);
  assert.equal(totais.valorRecebido, 0.3);
});

// --------------------------------------------------------------- M9/A4
test("M9: migrar é idempotente (segunda subida não reaplica nem quebra)", async () => {
  const p = novoPool();
  await db.migrar(p);
  await db.migrar(p);
  const { rows } = await p.query("SELECT versao FROM schema_migracoes ORDER BY versao");
  assert.equal(rows.length, db.MIGRACOES.length);
  assert.equal(Number(rows.at(-1).versao), 22); // v1.26: migração 22 (índices leitura + atraso por conta)
  await p.end?.();
});

test("A4/M9: merchant duplicado não derruba a migration; resolvido, o índice único nasce", async () => {
  const p = novoPool();
  await db.migrar(p);
  // Simula produção legada: sem o índice e com merchant duplicado.
  await p.query("DROP INDEX idx_lojas_ifood_merchant_unico");
  const inserirLoja = (id: string, merchant: string | null) =>
    p.query(
      `INSERT INTO lojas (id, nome, lat, lng, ifood_merchant_id, criada_em)
       VALUES ($1, $2, -15.8, -48.1, $3, '2026-12-01T00:00:00.000Z')`,
      [id, `Loja ${id}`, merchant],
    );
  await inserirLoja("loja-dup-1", "merchant-dup");
  await inserirLoja("loja-dup-2", "merchant-dup");
  await p.query("DELETE FROM schema_migracoes WHERE versao = 16");
  const erros: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => erros.push(args.join(" "));
  try {
    await db.migrar(p); // não pode lançar
  } finally {
    console.error = original;
  }
  assert.ok(erros.some((e) => e.includes("merchantId")), "duplicidade registrada em log");
  const auditoria = await p.query(
    "SELECT acao FROM auditoria WHERE acao = 'migracao.merchant_duplicado_sem_indice'",
  );
  assert.equal(auditoria.rows.length, 1, "duplicidade registrada em auditoria");
  // Sem índice ainda: terceiro vínculo duplicado entra (nada foi apagado).
  await inserirLoja("loja-dup-3", "merchant-dup");
  // Plataforma resolve a duplicidade; próxima subida cria o índice.
  await p.query("UPDATE lojas SET ifood_merchant_id = NULL WHERE id IN ('loja-dup-2','loja-dup-3')");
  await db.migrar(p);
  await assert.rejects(
    inserirLoja("loja-dup-4", "merchant-dup"),
    "índice único parcial barra o mesmo merchant em duas lojas",
  );
  await inserirLoja("loja-sem-merchant-1", null);
  await inserirLoja("loja-sem-merchant-2", null); // NULL não colide
  await p.end?.();
});

// --------------------------------------------------------------- A4/A5
test("A4/A5: salvarLoja não reverte merchant/status/localização de escrita direta", async () => {
  const estado = await db.carregarLoja(pool, LOJA_DEMO_ID);
  assert.ok(estado);
  const motoboyId = estado.motoboys[0].id;

  await db.emTransacao(pool, async (tx) => {
    const b = await db.carregarLoja(tx, LOJA_DEMO_ID, { travar: true });
    assert.ok(b);
    // Estado como foi carregado ANTES do aceite: convite pendente,
    // localização mascarada (loja não ativa) e sem merchant.
    const mVelho = b.motoboys.find((x) => x.id === motoboyId)!;
    mVelho.statusVinculo = "pendente";
    mVelho.localizacao = undefined;
    b.loja.ifoodMerchantId = undefined;
    const antes = db.fotografarLoja(b);
    // Escrita direta concorrente (aceite de convite + localização +
    // vínculo iFood) depois da fotografia, com o estado já velho.
    await tx.query(
      `UPDATE motoboys SET status_vinculo = 'ativo',
         localizacao = $2::jsonb WHERE id = $1`,
      [motoboyId, JSON.stringify({ lat: -15.8, lng: -48.1, em: "2026-12-17T00:00:00.000Z" })],
    );
    await tx.query("UPDATE lojas SET ifood_merchant_id = 'merchant-direto' WHERE id = $1", [
      LOJA_DEMO_ID,
    ]);
    // Operação no estado velho: muda nome da loja e diária do motoboy;
    // status/localização/merchant do estado continuam os velhos.
    mVelho.diaria = 91;
    b.loja.nome = "Nome Novo V115";
    await db.salvarLoja(tx, b, antes);
  });

  const loja = (await pool.query("SELECT nome, ifood_merchant_id FROM lojas WHERE id = $1", [LOJA_DEMO_ID])).rows[0];
  assert.equal(loja.nome, "Nome Novo V115", "mudança da operação gravou");
  assert.equal(loja.ifood_merchant_id, "merchant-direto", "merchant de escrita direta preservado");
  const vinculo = (await pool.query(
    "SELECT status_vinculo, localizacao, diaria FROM motoboys WHERE id = $1",
    [motoboyId],
  )).rows[0];
  assert.equal(vinculo.status_vinculo, "ativo", "aceite concorrente não foi revertido");
  assert.ok(vinculo.localizacao, "localização não virou NULL");
  assert.equal(Number(vinculo.diaria), 91, "diária da operação gravou");

  // Mudança INTENCIONAL de merchant pela operação (configurações) grava.
  await db.comLoja(pool, LOJA_DEMO_ID, (b) => {
    b.loja.ifoodMerchantId = "merchant-config";
  });
  const depois = (await pool.query("SELECT ifood_merchant_id FROM lojas WHERE id = $1", [LOJA_DEMO_ID])).rows[0];
  assert.equal(depois.ifood_merchant_id, "merchant-config");
  await pool.query("UPDATE lojas SET ifood_merchant_id = NULL WHERE id = $1", [LOJA_DEMO_ID]);
});

// --------------------------------------------------------------- M10
test("M10: expurgo anonimiza nao_devolvido e preserva chat com pendência financeira", async () => {
  const estado = await db.carregarLoja(pool, LOJA_DEMO_ID);
  assert.ok(estado);
  const [comPendencia, semPendencia] = estado.motoboys;
  const antiga = new Date(Date.now() - 200 * 24 * 3600_000).toISOString();
  await pool.query(
    `INSERT INTO pedidos (id, loja_id, codigo, cliente, endereco, bairro, lat, lng,
       pagamento, status, criado_em, nao_devolucao)
     VALUES ('pedido-nao-dev-v115', $1, 'ND115', 'Cliente Antigo', 'Rua X', 'Centro',
       -15.8, -48.1, 'dinheiro', 'nao_devolvido', $2, $3::jsonb)`,
    [LOJA_DEMO_ID, antiga, JSON.stringify({ opcao: "total", valorPedido: 50, valorDescontado: 50 })],
  );
  await pool.query(
    `INSERT INTO saldos_a_devolver (id, loja_id, motoboy_id, pedido_id, pedido_codigo,
       valor, forma, status, criado_em)
     VALUES ('saldo-v115', $1, $2, 'pedido-x', 'X1', 40, 'dinheiro', 'pendente', $3)`,
    [LOJA_DEMO_ID, comPendencia.id, antiga],
  );
  for (const [id, motoboyId] of [["msg-v115-pend", comPendencia.id], ["msg-v115-livre", semPendencia.id]] as const) {
    await pool.query(
      `INSERT INTO mensagens (id, loja_id, motoboy_id, de, autor_nome, texto, criado_em)
       VALUES ($1, $2, $3, 'loja', 'Loja', 'conversa antiga', $4)`,
      [id, LOJA_DEMO_ID, motoboyId, antiga],
    );
  }
  await db.expurgarDadosAntigos(pool, 90, 180, LOJA_DEMO_ID);
  const pedido = (await pool.query(
    "SELECT cliente, endereco, nao_devolucao FROM pedidos WHERE id = 'pedido-nao-dev-v115'",
  )).rows[0];
  assert.equal(pedido.cliente, "(removido)", "nao_devolvido entra na anonimização");
  assert.equal(pedido.endereco, "");
  assert.ok(pedido.nao_devolucao, "histórico financeiro do desconto fica");
  const msgs = (await pool.query(
    "SELECT id FROM mensagens WHERE id IN ('msg-v115-pend','msg-v115-livre')",
  )).rows.map((r) => r.id);
  assert.deepEqual(msgs, ["msg-v115-pend"], "chat com saldo pendente preservado; o livre apaga");
});

// --------------------------------------------------------------- lockout
test("baixo: lockout zera tentativas depois que o bloqueio expira", async () => {
  for (let i = 0; i < 5; i++) await db.registrarFalhaLogin(pool, "v115@loja.com", "10.0.0.9");
  assert.equal(await db.loginBloqueado(pool, "v115@loja.com", "10.0.0.9"), true);
  await pool.query(
    "UPDATE login_falhas SET bloqueado_ate = $1 WHERE login = 'v115@loja.com'",
    [new Date(Date.now() - 1000).toISOString()],
  );
  assert.equal(await db.loginBloqueado(pool, "v115@loja.com", "10.0.0.9"), false);
  let linha = (await pool.query(
    "SELECT tentativas, bloqueado_ate FROM login_falhas WHERE login = 'v115@loja.com'",
  )).rows[0];
  assert.equal(Number(linha.tentativas), 0, "contador zerado no vencimento");
  assert.equal(linha.bloqueado_ate, null);
  await db.registrarFalhaLogin(pool, "v115@loja.com", "10.0.0.9");
  linha = (await pool.query(
    "SELECT tentativas, bloqueado_ate FROM login_falhas WHERE login = 'v115@loja.com'",
  )).rows[0];
  assert.equal(Number(linha.tentativas), 1, "primeira falha nova conta 1, não rebloqueia");
  assert.equal(linha.bloqueado_ate, null);
});

// --------------------------------------------------------------- ORDER_PATCHED
test("baixo: ORDER_PATCHED atualiza valorACobrar (antes e depois do despacho)", async () => {
  const { lojaId } = await db.criarLoja(pool, {
    nomeLoja: "Loja Patch V115", nomeAdmin: "Admin Patch",
    emailAdmin: "patch@v115.example", senhaAdmin: "senhaForte123",
    lat: -15.82, lng: -48.1, ifoodMerchantId: "merchant-patch-v115",
  });
  let pendente = 45;
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (!url.includes("/order/v1.0/orders/order-patch-v115")) {
      return new Response("não mockado", { status: 404 });
    }
    return Response.json({
      id: "order-patch-v115", displayId: "P115",
      createdAt: "2026-12-17T00:00:00.000Z",
      merchant: { id: "merchant-patch-v115" },
      customer: { name: "Cliente Patch", phone: { localizer: "12345678" } },
      items: [{ id: "item-1", name: "Combo", quantity: 1, index: 0 }],
      total: { orderAmount: 65 },
      payments: {
        prepaid: 65 - pendente, pending: pendente,
        methods: [{ value: pendente, type: "OFFLINE", method: "CASH", cash: { changeFor: 100 } }],
      },
      delivery: {
        deliveryAddress: {
          formattedAddress: "Rua P, 1", neighborhood: "Centro", city: "Brasília",
          coordinates: { latitude: -15.83, longitude: -48.12 },
        },
      },
    });
  }) as typeof fetch;
  try {
    const evento = (codigo: string) => ({
      id: `ev-${codigo}-${pendente}`, code: codigo,
      orderId: "order-patch-v115", merchantId: "merchant-patch-v115",
      createdAt: "2026-12-17T00:00:00.000Z",
    });
    await processarEventoIfood(pool, evento("PLACED"), { origem: "webhook", token: "token-v115" });
    let estado = await db.carregarLoja(pool, lojaId);
    assert.equal(estado?.pedidos[0]?.valorACobrar, 45);

    pendente = 60;
    await processarEventoIfood(pool, evento("ORDER_PATCHED"), { origem: "webhook", token: "token-v115" });
    estado = await db.carregarLoja(pool, lojaId);
    assert.equal(estado?.pedidos[0]?.valorACobrar, 60, "patch antes do despacho atualiza");

    // Despacha e corrige de novo: valor a cobrar segue o patch.
    await db.comLoja(pool, lojaId, (b) => {
      b.motoboys.push({
        id: "motoboy-patch-v115", nome: "Motoboy Patch", telefone: "61977770001",
        placa: "ABC1D23", cpf: "", ativoHoje: true, status: "na_loja",
        ordemFila: 1, diaria: 80, statusVinculo: "ativo",
      });
      b.pedidos[0].status = "pronto";
      dom.despachar(b, [b.pedidos[0].id], "motoboy-patch-v115");
    });
    pendente = 75;
    await processarEventoIfood(pool, evento("ORDER_PATCHED"), { origem: "webhook", token: "token-v115" });
    estado = await db.carregarLoja(pool, lojaId);
    assert.equal(estado?.pedidos[0]?.status, "despachado");
    assert.equal(estado?.pedidos[0]?.valorACobrar, 75, "patch depois do despacho atualiza");
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

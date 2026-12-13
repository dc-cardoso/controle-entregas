// Testes de integração: PostgreSQL (pg-mem, sem nuvem) + servidor HTTP real.
// Cobrem multi-loja, autorização, login/bloqueio, headers, validação e LGPD.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import { createHmac } from "node:crypto";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";
import { hashSenha, verificarSenha, cifrar, decifrar } from "../src/seguranca.js";
import { semearTeste } from "./seed.js";

process.env.PERMITIR_SIMULADOR = "1";
process.env.IFOOD_WEBHOOK_SECRET = "segredo-de-teste-webhook";

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";

before(async () => {
  await db.migrar(pool);
  await semearTeste(pool);
  await new Promise<void>((r) => servidor.listen(0, r));
  const endereco = servidor.address() as { port: number };
  base = `http://127.0.0.1:${endereco.port}`;
});
after(async () => {
  servidor.close();
  await pool.end?.();
});

async function chamar(
  caminho: string,
  { metodo = "GET", token, corpo, headers = {} }: {
    metodo?: string;
    token?: string;
    corpo?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  const r = await fetch(base + caminho, {
    method: metodo,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  const dados = await r.json().catch(() => ({}));
  return { status: r.status, dados, headers: r.headers };
}
const login = async (usuario: string, senha: string) =>
  chamar("/api/login", { metodo: "POST", corpo: { login: usuario, senha } });

test("senha: scrypt com salt, nunca texto puro, verificação correta", async () => {
  const h1 = hashSenha("senha-forte-123");
  const h2 = hashSenha("senha-forte-123");
  assert.match(h1, /^scrypt\$/);
  assert.notEqual(h1, h2); // salt diferente
  assert.ok(!h1.includes("senha-forte"));
  assert.ok(verificarSenha("senha-forte-123", h1));
  assert.ok(!verificarSenha("errada", h1));
  const { rows } = await pool.query("SELECT senha_hash FROM usuarios");
  for (const r of rows) assert.match(r.senha_hash, /^scrypt\$/);
});

test("campos sensíveis cifrados no banco (CPF/localizador não aparecem)", async () => {
  const texto = cifrar("12345678901");
  assert.ok(!texto.includes("12345678901"));
  assert.equal(decifrar(texto), "12345678901");
  const motoboys = await pool.query("SELECT cpf_cifrado FROM motoboys");
  for (const r of motoboys.rows) assert.ok(!String(r.cpf_cifrado).includes("12345678901"));
  const pedidos = await pool.query("SELECT localizador_cifrado FROM pedidos");
  for (const r of pedidos.rows) assert.ok(!String(r.localizador_cifrado).includes("LOC"));
});

test("login emite cookie httpOnly e headers de segurança; sem login = 401", async () => {
  const sem = await chamar("/api/estado");
  assert.equal(sem.status, 401);
  const r = await login("admin@loja.demo", "admin123");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("set-cookie") ?? "", /HttpOnly/);
  assert.match(r.headers.get("set-cookie") ?? "", /SameSite=Strict/);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(r.headers.get("x-frame-options"), "DENY");
  assert.match(r.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  // CSP libera só o unpkg (Leaflet do seletor de localização), nada além disso
  assert.match(r.headers.get("content-security-policy") ?? "", /script-src 'self' 'unsafe-inline' https:\/\/unpkg\.com/);
  assert.match(r.headers.get("content-security-policy") ?? "", /style-src 'self' 'unsafe-inline' https:\/\/unpkg\.com/);
  // CORS não reflete origem estranha
  const cors = await chamar("/api/saude", { headers: { Origin: "https://site-malicioso.example" } });
  assert.equal(cors.headers.get("access-control-allow-origin"), null);
});

test("multi-loja: loja B não vê nem força IDs da loja A", async () => {
  const cadastro = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: {
      nomeLoja: "Pizzaria B (teste)",
      nomeAdmin: "Admin B",
      emailAdmin: "admin@pizzaria-b.example",
      senhaAdmin: "senha-forte-456",
      lat: -15.8,
      lng: -48.1,
    },
  });
  assert.equal(cadastro.status, 201);
  const loginB = await login("admin@pizzaria-b.example", "senha-forte-456");
  assert.equal(loginB.status, 200);
  const tokenB = loginB.dados.token as string;

  const estadoB = await chamar("/api/estado", { token: tokenB });
  assert.equal(estadoB.dados.loja.nome, "Pizzaria B (teste)");
  assert.equal(estadoB.dados.pedidos.length, 0);
  assert.equal(estadoB.dados.motoboys.length, 0);

  // IDs reais da loja demo, forçados com o token da loja B:
  const loginA = await login("admin@loja.demo", "admin123");
  const estadoA = await chamar("/api/estado", { token: loginA.dados.token });
  const pedidoA = estadoA.dados.pedidos[0];
  const motoboyA = estadoA.dados.motoboys[0];
  const forcar = await chamar(`/api/pedidos/${pedidoA.id}/retornar`, { metodo: "POST", token: tokenB, corpo: {} });
  assert.equal(forcar.status, 400); // não encontrado no estado da loja B
  const forcarDiaria = await chamar(`/api/motoboys/${motoboyA.id}/diaria`, {
    metodo: "POST",
    token: tokenB,
    corpo: { diaria: 1 },
  });
  assert.equal(forcarDiaria.status, 400);
  const forcarChat = await chamar("/api/chat", {
    metodo: "POST",
    token: tokenB,
    corpo: { motoboyId: motoboyA.id, texto: "oi" },
  });
  assert.equal(forcarChat.status, 400);
  // Pedido da loja A continua intacto
  const estadoA2 = await chamar("/api/estado", { token: loginA.dados.token });
  assert.equal(estadoA2.dados.pedidos.find((p: any) => p.id === pedidoA.id).status, pedidoA.status);
  // Localizador nunca vai para a tela, nem da própria loja
  assert.ok(!JSON.stringify(estadoA2.dados).includes("localizador"));
  assert.ok(!JSON.stringify(estadoA2.dados).includes("12345678901")); // CPF completo
});

test("autorização por perfil: motoboy não acessa painel; despachante não altera valores", async () => {
  const motoboy = await login("61999990001", "1234");
  assert.equal((await chamar("/api/estado", { token: motoboy.dados.token })).status, 403);
  assert.equal(
    (await chamar("/api/financeiro/solicitar", {
      metodo: "POST",
      token: motoboy.dados.token,
      corpo: { motoboyId: "x", tipo: "vale", valor: 10 },
    })).status,
    403,
  );
  const despacho = await login("despacho@loja.demo", "despacho123");
  const tokenD = despacho.dados.token;
  assert.equal((await chamar("/api/estado", { token: tokenD })).status, 200); // painel sim
  assert.equal(
    (await chamar("/api/tabela", { metodo: "POST", token: tokenD, corpo: { faixas: [], regioes: [] } })).status,
    403,
  );
  assert.equal(
    (await chamar("/api/loja/aberta", { metodo: "POST", token: tokenD, corpo: { aberta: false } })).status,
    403,
  );
  const estado = await chamar("/api/estado", { token: tokenD });
  const motoboyId = estado.dados.motoboys[0].id;
  assert.equal(
    (await chamar(`/api/motoboys/${motoboyId}/diaria`, { metodo: "POST", token: tokenD, corpo: { diaria: 1 } })).status,
    403,
  );
});

test("localização da loja: só administrador altera, com validação de faixa", async () => {
  const despacho = await login("despacho@loja.demo", "despacho123");
  assert.equal(
    (await chamar("/api/loja/localizacao", {
      metodo: "POST", token: despacho.dados.token, corpo: { lat: -15.83, lng: -48.12 },
    })).status,
    403,
  );
  const admin = await login("admin@loja.demo", "admin123");
  const token = admin.dados.token;
  const antes = await chamar("/api/estado", { token });
  const invalida = await chamar("/api/loja/localizacao", {
    metodo: "POST", token, corpo: { lat: -91, lng: -48.12 },
  });
  assert.equal(invalida.status, 400);
  const ok = await chamar("/api/loja/localizacao", {
    metodo: "POST", token, corpo: { lat: -15.830123, lng: -48.120456 },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.dados.loja.lat, -15.830123);
  assert.equal(ok.dados.loja.lng, -48.120456);
  const depois = await chamar("/api/estado", { token });
  assert.equal(depois.dados.loja.lat, -15.830123);
  // restaura o ponto original p/ não afetar os demais testes
  await chamar("/api/loja/localizacao", {
    metodo: "POST", token,
    corpo: { lat: antes.dados.loja.lat, lng: antes.dados.loja.lng },
  });
});

test("validação rejeita payload malicioso e payload gigante", async () => {
  const admin = await login("admin@loja.demo", "admin123");
  const token = admin.dados.token;
  const injecao = await chamar("/api/pedidos", {
    metodo: "POST",
    token,
    corpo: {
      codigo: "9001",
      cliente: "'; DROP TABLE pedidos; --",
      lat: "não-é-numero",
      lng: -48,
      pagamento: "online",
    },
  });
  assert.equal(injecao.status, 400);
  const proto = await fetch(base + "/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: '{"__proto__":{"poluido":true},"texto":"oi","motoboyId":"x"}',
  });
  assert.equal(proto.status, 400);
  const gigante = await fetch(base + "/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ texto: "a".repeat(200_000), motoboyId: "x" }),
  });
  assert.equal(gigante.status, 413);
  // Tabela continua existindo depois da tentativa de injeção
  assert.equal((await chamar("/api/estado", { token })).status, 200);
});

test("login: bloqueio após 5 falhas e senha fraca recusada no cadastro", async () => {
  for (let i = 0; i < 5; i++) {
    assert.equal((await login("admin@loja.demo", "senha-errada")).status, 401);
  }
  const bloqueado = await login("admin@loja.demo", "admin123"); // nem a certa entra
  assert.equal(bloqueado.status, 429);
  const fraca = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: {
      nomeLoja: "Loja Fraca",
      nomeAdmin: "Admin",
      emailAdmin: "fraca@example.com",
      senhaAdmin: "123",
      lat: 0,
      lng: 0,
    },
  });
  assert.equal(fraca.status, 400);
});

test("webhook iFood: sem assinatura válida é recusado; com HMAC é aceito", async () => {
  const corpo = JSON.stringify({ code: "CONFIRMED", orderId: "pedido-teste-1" });
  const semAssinatura = await fetch(base + "/api/ifood/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: corpo,
  });
  assert.equal(semAssinatura.status, 401);
  const assinatura = createHmac("sha256", "segredo-de-teste-webhook").update(corpo).digest("hex");
  const comAssinatura = await fetch(base + "/api/ifood/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-ifood-signature": assinatura },
    body: corpo,
  });
  assert.equal(comAssinatura.status, 202);
});

test("fluxo completo hospedado: despachar e confirmar persiste no PostgreSQL", async () => {
  // Loja B (admin não bloqueado) cria motoboy, ativa, pedido, despacha.
  const adminB = await login("admin@pizzaria-b.example", "senha-forte-456");
  const tokenB = adminB.dados.token;
  const criado = await chamar("/api/motoboys", {
    metodo: "POST",
    token: tokenB,
    corpo: {
      nome: "Motoboy B",
      telefone: "61988887777",
      placa: "BRA2E19",
      cpf: "11144477735",
      diaria: 90,
      senhaTemporaria: "temp-motoboy-789",
    },
  });
  assert.equal(criado.status, 201);
  assert.equal(criado.dados.motoboy.cpf, "***.***.777-**");
  const motoboyId = criado.dados.motoboy.id;
  await chamar(`/api/motoboys/${motoboyId}/ativo`, { metodo: "POST", token: tokenB, corpo: { ativo: true } });
  // Turnos cobrindo o dia todo: a diária do turno entra a qualquer hora.
  await chamar("/api/loja/turnos", {
    metodo: "POST", token: tokenB,
    corpo: { turnos: [
      { id: "manha", ativo: true, inicio: "00:00", fim: "08:00" },
      { id: "tarde", ativo: true, inicio: "08:00", fim: "16:00" },
      { id: "noite", ativo: true, inicio: "16:00", fim: "00:00" },
    ] },
  });
  const pedido = await chamar("/api/pedidos", {
    metodo: "POST",
    token: tokenB,
    corpo: {
      codigo: "2001",
      cliente: "Cliente B",
      itensResumo: "1x Pizza",
      endereco: "Rua B",
      bairro: "Centro",
      lat: -15.801,
      lng: -48.101,
      pagamento: "dinheiro",
      trocoPara: 100,
      valorPedido: 70,
    },
  });
  assert.equal(pedido.status, 201);
  const despacho = await chamar("/api/despachar", {
    metodo: "POST",
    token: tokenB,
    corpo: { pedidoIds: [pedido.dados.pedido.id], motoboyId },
  });
  assert.equal(despacho.status, 200);
  const motoboyTemp = await login("61988887777", "temp-motoboy-789");
  assert.equal(motoboyTemp.dados.trocarSenhaObrigatoria, true);
  const trocaMb = await chamar("/api/minha-senha", {
    metodo: "POST", token: motoboyTemp.dados.token,
    corpo: { senhaAtual: "temp-motoboy-789", novaSenha: "senha-motoboy-789" },
  });
  assert.equal(trocaMb.status, 200);
  const motoboy = { dados: { token: trocaMb.dados.token } };
  const meu = await chamar("/api/meu", { token: motoboy.dados.token });
  assert.equal(meu.dados.pedidos.length, 1);
  assert.ok(!JSON.stringify(meu.dados).includes("localizador"));
  const confirmacao = await chamar(`/api/pedidos/${pedido.dados.pedido.id}/confirmar-entrega`, {
    metodo: "POST",
    token: motoboy.dados.token,
    corpo: { codigoCliente: "4321", gps: { lat: -15.801, lng: -48.101 }, valorRecebido: 70 },
  });
  assert.equal(confirmacao.status, 200);
  const meu2 = await chamar("/api/meu", { token: motoboy.dados.token });
  assert.ok(meu2.dados.saldoBruto > 90); // diária do turno + taxa
  assert.equal(meu2.dados.totalADevolver, 70); // dinheiro recebido a devolver
  assert.equal(meu2.dados.saldo, meu2.dados.saldoBruto - 70);
  // Auditoria registrou sem código do cliente
  const { rows } = await pool.query("SELECT acao, detalhe FROM auditoria");
  assert.ok(rows.some((r) => r.acao === "pedido.entregue"));
  assert.ok(!JSON.stringify(rows).includes("4321"));
});

test("expurgo LGPD anonimiza pedido antigo e apaga sessão expirada", async () => {
  await pool.query(
    "UPDATE pedidos SET criado_em = $1 WHERE codigo = '1001'",
    [new Date(Date.now() - 200 * 24 * 3600_000).toISOString()],
  );
  await pool.query("UPDATE pedidos SET status = 'entregue' WHERE codigo = '1001'");
  const resultado = await db.expurgarDadosAntigos(pool);
  assert.ok(resultado.pedidosAnonimizados >= 1);
  const { rows } = await pool.query("SELECT cliente, endereco FROM pedidos WHERE codigo = '1001'");
  assert.equal(rows[0].cliente, "(removido)");
  assert.equal(rows[0].endereco, "");
});

test("configurações: admin salva nome e merchantId; despachante só consulta status", async () => {
  // Loja própria do teste (o admin demo fica bloqueado no teste de bloqueio).
  const cadastro = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: {
      nomeLoja: "Loja Config (teste)", nomeAdmin: "Admin Config",
      emailAdmin: "admin@loja-config.example", senhaAdmin: "senha-forte-111",
      lat: -15.8, lng: -48.1,
    },
  });
  assert.equal(cadastro.status, 201);
  const token = cadastro.dados.token;
  const estado = await chamar("/api/estado", { token });
  assert.equal(estado.dados.integracaoIfood.ligado, false);
  assert.match(estado.dados.integracaoIfood.webhookUrl, /\/api\/ifood\/webhook$/);
  assert.ok(!JSON.stringify(estado.dados.integracaoIfood).includes("SECRET"));

  await chamar("/api/usuarios", {
    metodo: "POST", token,
    corpo: { nome: "Despacho Config", login: "despacho@loja-config.example",
             senhaTemporaria: "temp-despacho-111", perfil: "despachante" },
  });
  const despachoTemp = await login("despacho@loja-config.example", "temp-despacho-111");
  assert.equal(despachoTemp.dados.trocarSenhaObrigatoria, true);
  const trocaDesp = await chamar("/api/minha-senha", {
    metodo: "POST", token: despachoTemp.dados.token,
    corpo: { senhaAtual: "temp-despacho-111", novaSenha: "despacho-forte-111" },
  });
  const despacho = { dados: { token: trocaDesp.dados.token } };
  assert.equal(
    (await chamar("/api/loja/configuracoes", {
      metodo: "POST", token: despacho.dados.token, corpo: { ifoodMerchantId: "merchant-x" },
    })).status,
    403,
  );
  assert.equal(
    (await chamar("/api/ifood/testar-conexao", {
      metodo: "POST", token: despacho.dados.token, corpo: {},
    })).status,
    403,
  );

  const invalido = await chamar("/api/loja/configuracoes", {
    metodo: "POST", token, corpo: { ifoodMerchantId: "id com espaços!" },
  });
  assert.equal(invalido.status, 400);

  const ok = await chamar("/api/loja/configuracoes", {
    metodo: "POST", token,
    corpo: { nome: "Loja Config Renomeada", ifoodMerchantId: "merchant-config-123" },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.dados.loja.nome, "Loja Config Renomeada");
  assert.equal(ok.dados.loja.ifoodMerchantId, "merchant-config-123");
  const depois = await chamar("/api/estado", { token });
  assert.equal(depois.dados.integracaoIfood.merchantId, "merchant-config-123");

  // Mesmo merchantId em outra loja: recusado (roteamento não pode confundir).
  const cadastroD = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: {
      nomeLoja: "Loja D (teste)", nomeAdmin: "Admin D",
      emailAdmin: "admin@loja-d.example", senhaAdmin: "senha-forte-222",
      lat: -15.8, lng: -48.1,
    },
  });
  assert.equal(cadastroD.status, 201);
  const duplicado = await chamar("/api/loja/configuracoes", {
    metodo: "POST", token: cadastroD.dados.token,
    corpo: { ifoodMerchantId: "merchant-config-123" },
  });
  assert.equal(duplicado.status, 409);

  // Testar conexão sem credenciais no ambiente: estado claro, sem valores.
  const teste = await chamar("/api/ifood/testar-conexao", {
    metodo: "POST", token, corpo: {},
  });
  assert.equal(teste.status, 200);
  assert.equal(teste.dados.ligado, false);
  assert.equal(teste.dados.ok, false);
  assert.match(teste.dados.mensagem, /IFOOD_CLIENT_ID/);
});

test("testar conexão iFood: lista lojas autorizadas, erros claros e nenhum segredo", async () => {
  const admin = await login("admin@loja-config.example", "senha-forte-111");
  assert.equal(admin.status, 200);
  const token = admin.dados.token;
  const despacho = await login("despacho@loja-config.example", "despacho-forte-111");
  assert.equal(
    (await chamar("/api/ifood/testar-conexao", {
      metodo: "POST", token: despacho.dados.token, corpo: {},
    })).status,
    403,
    "despachante não testa conexão nem vê lojas autorizadas",
  );

  const fetchOriginal = globalThis.fetch;
  const segredoFalso = "segredo-falso-nao-vazar";
  const tokenFalso = "token-falso-nao-vazar";
  let modo: "lista" | "vazia" | "auth-recusada" | "api-fora" = "lista";
  process.env.IFOOD_CLIENT_ID = "client-id-falso";
  process.env.IFOOD_CLIENT_SECRET = segredoFalso;
  globalThis.fetch = (async (input: unknown, init?: unknown) => {
    const url = String(input);
    if (!url.startsWith("https://merchant-api.ifood.com.br/")) {
      return (fetchOriginal as Function)(input, init);
    }
    if (url.includes("/authentication/v1.0/oauth/token")) {
      if (modo === "auth-recusada")
        return new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 });
      return Response.json({ accessToken: tokenFalso, expiresIn: 3600 });
    }
    if (url.includes("/merchant/v1.0/merchants")) {
      if (modo === "api-fora") return new Response("erro", { status: 503 });
      if (modo === "vazia") return Response.json([]);
      return Response.json([
        { id: "merchant-teste-1", name: "Loja Teste Um", corporateName: "LTU LTDA",
          address: { street: "Rua Secreta, 1" }, taxId: "00.000.000/0001-00" },
        { id: "merchant-teste-2", corporateName: "Loja Teste Dois LTDA" },
        { name: "Sem ID, ignorar" },
      ]);
    }
    return new Response("não mockado", { status: 404 });
  }) as typeof fetch;
  try {
    const lista = await chamar("/api/ifood/testar-conexao", {
      metodo: "POST", token, corpo: {},
    });
    assert.equal(lista.status, 200);
    assert.equal(lista.dados.ok, true);
    assert.deepEqual(lista.dados.lojasAutorizadas, [
      { id: "merchant-teste-1", nome: "Loja Teste Um" },
      { id: "merchant-teste-2", nome: "Loja Teste Dois LTDA" },
    ]);
    const textoLista = JSON.stringify(lista.dados);
    assert.ok(!textoLista.includes(segredoFalso), "client_secret nunca na resposta");
    assert.ok(!textoLista.includes(tokenFalso), "token nunca na resposta");
    assert.ok(!textoLista.includes("Rua Secreta"), "só id e nome, nada além");

    modo = "vazia";
    const vazia = await chamar("/api/ifood/testar-conexao", {
      metodo: "POST", token, corpo: {},
    });
    assert.equal(vazia.dados.ok, true);
    assert.deepEqual(vazia.dados.lojasAutorizadas, []);
    assert.match(vazia.dados.mensagem, /nenhuma loja autorizou/i);
    assert.match(vazia.dados.mensagem, /autorize a loja de teste/i);

    modo = "api-fora";
    process.env.IFOOD_CLIENT_SECRET = segredoFalso + "-2"; // força reautenticar
    const fora = await chamar("/api/ifood/testar-conexao", {
      metodo: "POST", token, corpo: {},
    });
    assert.equal(fora.dados.ok, false);
    assert.match(fora.dados.mensagem, /não respondeu ao listar/i);

    modo = "auth-recusada";
    process.env.IFOOD_CLIENT_SECRET = segredoFalso + "-3"; // força reautenticar
    const recusada = await chamar("/api/ifood/testar-conexao", {
      metodo: "POST", token, corpo: {},
    });
    assert.equal(recusada.dados.ok, false);
    assert.match(recusada.dados.mensagem, /recusou as credenciais/i);
    assert.ok(!JSON.stringify(recusada.dados).includes(segredoFalso));
  } finally {
    globalThis.fetch = fetchOriginal;
    delete process.env.IFOOD_CLIENT_ID;
    delete process.env.IFOOD_CLIENT_SECRET;
  }
});

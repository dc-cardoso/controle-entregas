// Log de diagnóstico da integração iFood: cada falha relevante gravada com
// operação, endpoint, status HTTP e código/mensagem SANITIZADOS do iFood.
// Provamos que token/segredo/código/dado pessoal que venham no corpo do
// erro NUNCA chegam ao banco nem à tela, a retenção de 200 por loja, a
// coalescência de repetições e que despachante não vê o detalhe técnico.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";
import { criarSincronizadorIfood } from "../src/ifood/ingestao.js";
import { _limparCacheTokensLoja } from "../src/ifood/conexao.js";
import { sanitizarTextoErroIfood } from "../src/ifood/cliente.js";

process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.IFOOD_CLIENT_ID = "client-id-diag";
process.env.IFOOD_CLIENT_SECRET = "segredo-diag-nao-vazar";
process.env.IFOOD_WEBHOOK_SECRET = "segredo-webhook-diag";

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";

const fetchOriginal = globalThis.fetch;
// Cenário controlado por teste: status que o polling devolve.
let statusPolling = 200;
let refreshRecusado = false;
const SEGREDOS = [
  "segredo-diag-nao-vazar",
  "access-token-secreto-123",
  "refresh-secreto-456",
  "CODIGO-AUTORIZACAO-SECRETO",
  "cliente.secreto@exemplo.com",
  "123.456.789-09",
];

function mockIfood() {
  globalThis.fetch = (async (input: unknown, init?: any) => {
    const url = String(input);
    if (!url.startsWith("https://merchant-api.ifood.com.br/")) {
      return (fetchOriginal as Function)(input, init);
    }
    const corpo = init?.body ? String(init.body) : "";
    if (url.includes("/authentication/v1.0/oauth/token")) {
      const params = new URLSearchParams(corpo);
      if (params.get("grantType") === "refresh_token") {
        if (refreshRecusado) {
          return Response.json(
            {
              code: "invalid_grant",
              message:
                "refreshToken=refresh-secreto-456 clientSecret=segredo-diag-nao-vazar " +
                "authorizationCode=CODIGO-AUTORIZACAO-SECRETO",
            },
            { status: 401 },
          );
        }
        return Response.json({
          accessToken: "access-diag", refreshToken: "refresh-diag",
          expiresIn: 21600,
        });
      }
      return Response.json({ accessToken: "access-central-diag", expiresIn: 21600 });
    }
    if (url.includes("/events/v1.0/events:polling")) {
      if (statusPolling === 200) return Response.json([]);
      return Response.json(
        {
          code: `ERRO_${statusPolling}`,
          message:
            `Falha simulada ${statusPolling} Bearer access-token-secreto-123 ` +
            "cliente.secreto@exemplo.com 123.456.789-09",
          unauthorizedMerchants: ["merchant-diag"],
          customer: { name: "Cliente Secreto", phone: "61999990000" },
        },
        {
          status: statusPolling,
          headers: statusPolling === 429 ? { "retry-after": "90" } : undefined,
        },
      );
    }
    if (url.includes("/merchant/v1.0/merchants")) {
      return Response.json([{ id: "merchant-diag", name: "Loja Diag" }]);
    }
    return new Response("não mockado", { status: 404 });
  }) as typeof fetch;
}

before(async () => {
  await db.migrar(pool);
  await new Promise<void>((r) => servidor.listen(0, r));
  base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
  mockIfood();
});
after(async () => {
  globalThis.fetch = fetchOriginal;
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

let loja: { lojaId: string; token: string };
const sincronizador = criarSincronizadorIfood(pool, { log: () => {} });

test("sanitização remove token, segredo, código, e-mail e CPF do texto do erro", () => {
  const limpo = sanitizarTextoErroIfood(
    "Bearer abc.def.ghi clientSecret=xyz123 authorizationCode=CODIGO " +
      "refreshToken=refresh-secreto-456 cliente.secreto@exemplo.com 123.456.789-09",
  )!;
  for (const segredo of ["abc.def.ghi", "xyz123", "CODIGO", "refresh-secreto-456",
    "cliente.secreto@exemplo.com", "123.456.789-09"]) {
    assert.ok(!limpo.includes(segredo), `não vaza ${segredo}`);
  }
});

test("polling 403/429/500 gera log sanitizado com operação, endpoint, status e código", async () => {
  const cadastro = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: {
      nomeLoja: "Loja Diag", nomeAdmin: "Admin Diag",
      emailAdmin: "admin@diag.example", senhaAdmin: "senha-forte-123",
      lat: -15.82, lng: -48.11,
    },
  });
  assert.equal(cadastro.status, 201, JSON.stringify(cadastro.dados));
  loja = { lojaId: cadastro.dados.lojaId, token: cadastro.dados.token };
  await db.salvarConexaoIfood(pool, loja.lojaId, {
    refreshToken: "refresh-diag", merchantId: "merchant-diag",
  });
  await db.definirMerchantIdLoja(pool, loja.lojaId, "merchant-diag");
  _limparCacheTokensLoja();

  for (const status of [403, 429, 500]) {
    statusPolling = status;
    _limparCacheTokensLoja();
    const ciclo = await sincronizador.executarCiclo(Date.now(), { forcar: true });
    assert.ok(ciclo.falhas >= 1, `polling ${status} conta como falha`);
  }
  statusPolling = 200;

  const erros = await db.listarErrosIntegracaoIfood(pool, loja.lojaId, 20);
  const polling = erros.filter((e) => e.operacao === "polling_eventos");
  assert.deepEqual(
    polling.map((e) => e.statusHttp).sort(),
    [403, 429, 500],
    "um registro por status, com a operação certa",
  );
  for (const erro of polling) {
    assert.equal(erro.endpoint, "/events/v1.0/events:polling");
    assert.equal(erro.metodo, "GET");
    assert.equal(erro.codigoErro, `ERRO_${erro.statusHttp}`);
    assert.ok(erro.mensagemSimples.length > 10, "mensagem simples presente");
    assert.ok(erro.tentativa !== null && erro.tentativa >= 1, "tentativa registrada");
  }
  const bruto = JSON.stringify(erros);
  for (const segredo of SEGREDOS) {
    assert.ok(!bruto.includes(segredo), `log não contém ${segredo}`);
  }
  assert.ok(!bruto.includes("Cliente Secreto"), "dado do cliente fora do log");
  assert.ok(!bruto.includes("61999990000"), "telefone fora do log");

  // Mensagem de sincronização diz a causa provável (último erro: 500).
  const estado = await chamar("/api/estado", { token: loja.token });
  assert.match(
    estado.dados.integracaoIfood.sincronizacao.ultimoErro,
    /fora do ar ou instável \(500\)/,
  );
  // Diagnóstico visível para o administrador no estado.
  assert.ok(estado.dados.integracaoIfood.diagnostico.length >= 3);
  assert.ok(!JSON.stringify(estado.dados).includes("access-token-secreto-123"));
});

test("erro idêntico repetido coalesce (repeticoes) em vez de inundar o log", async () => {
  statusPolling = 403;
  const antes = (await db.listarErrosIntegracaoIfood(pool, loja.lojaId, 50))
    .filter((e) => e.operacao === "polling_eventos" && e.statusHttp === 403);
  assert.equal(antes.length, 1);
  const repeticoesAntes = antes[0].repeticoes;
  _limparCacheTokensLoja();
  await sincronizador.executarCiclo(Date.now(), { forcar: true });
  statusPolling = 200;
  const depois = (await db.listarErrosIntegracaoIfood(pool, loja.lojaId, 50))
    .filter((e) => e.operacao === "polling_eventos" && e.statusHttp === 403);
  assert.equal(depois.length, 1, "sem linha nova para o mesmo erro");
  assert.equal(depois[0].repeticoes, repeticoesAntes + 1);
});

test("refresh recusado (401) é registrado e a mensagem manda reconectar", async () => {
  refreshRecusado = true;
  _limparCacheTokensLoja();
  const ciclo = await sincronizador.executarCiclo(Date.now(), { forcar: true });
  refreshRecusado = false;
  assert.ok(ciclo.falhas >= 1);
  const erros = await db.listarErrosIntegracaoIfood(pool, loja.lojaId, 50);
  const refresh = erros.find((e) => e.operacao === "refresh_token");
  assert.ok(refresh, "falha de refresh registrada");
  assert.equal(refresh.statusHttp, 401);
  assert.equal(refresh.codigoErro, "invalid_grant");
  assert.match(refresh.mensagemSimples, /reconecte a loja/i);
  const bruto = JSON.stringify(erros);
  for (const segredo of SEGREDOS) assert.ok(!bruto.includes(segredo));
  const estado = await chamar("/api/estado", { token: loja.token });
  assert.match(
    estado.dados.integracaoIfood.sincronizacao.ultimoErro,
    /recusou a renovação do acesso.*401.*reconecte/i,
  );
});

test("retenção: mantém só os últimos 200 erros por loja", async () => {
  for (let i = 0; i < 210; i++) {
    await db.registrarErroIntegracaoIfood(pool, {
      lojaId: loja.lojaId,
      operacao: "polling_eventos",
      endpoint: "/events/v1.0/events:polling",
      metodo: "GET",
      statusHttp: 500,
      codigoErro: `RETENCAO_${i}`,
      mensagemIfood: "erro de retenção",
      mensagemSimples: "Erro de retenção.",
      tentativa: 1,
    });
  }
  const { rows } = await pool.query(
    "SELECT COUNT(*) AS n FROM ifood_erros_integracao WHERE loja_id = $1",
    [loja.lojaId],
  );
  assert.equal(Number(rows[0].n), db.RETENCAO_ERROS_IFOOD_POR_LOJA);
  const recentes = await db.listarErrosIntegracaoIfood(pool, loja.lojaId, 5);
  assert.equal(recentes[0].codigoErro, "RETENCAO_209", "os mais recentes ficam");
});

test("despachante não vê o diagnóstico técnico; verificar sincronização usa o token da loja", async () => {
  // Cria despachante na loja e confere o estado dele.
  const criacao = await chamar("/api/usuarios", {
    metodo: "POST",
    token: loja.token,
    corpo: {
      nome: "Despachante Diag", login: "desp@diag.example",
      senhaTemporaria: "temp-diag-12345", perfil: "despachante",
    },
  });
  assert.ok([200, 201].includes(criacao.status), JSON.stringify(criacao.dados));
  const loginTemp = await chamar("/api/login", {
    metodo: "POST",
    corpo: { login: "desp@diag.example", senha: "temp-diag-12345" },
  });
  assert.equal(loginTemp.status, 200, JSON.stringify(loginTemp.dados));
  const troca = await chamar("/api/minha-senha", {
    metodo: "POST", token: loginTemp.dados.token,
    corpo: { senhaAtual: "temp-diag-12345", novaSenha: "senha-forte-123" },
  });
  const login = { dados: { token: troca.dados.token } };
  const estadoDesp = await chamar("/api/estado", { token: login.dados.token });
  assert.equal(
    estadoDesp.dados.integracaoIfood, undefined,
    "despachante sem integração/diagnóstico no estado",
  );
  const verificarDesp = await chamar("/api/ifood/verificar-sincronizacao", {
    metodo: "POST", token: login.dados.token, corpo: {},
  });
  assert.equal(verificarDesp.status, 403, "despachante não verifica sincronização");

  _limparCacheTokensLoja();
  const verificar = await chamar("/api/ifood/verificar-sincronizacao", {
    metodo: "POST", token: loja.token, corpo: {},
  });
  assert.equal(verificar.status, 200, JSON.stringify(verificar.dados));
  assert.equal(verificar.dados.ok, true);
  assert.match(verificar.dados.mensagem, /Sincronização verificada/);
});

test("webhook com assinatura inválida também entra no log (sem payload)", async () => {
  const r = await fetchOriginal(base + "/api/ifood/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-ifood-signature": "errada" },
    body: JSON.stringify({ segredo: "access-token-secreto-123" }),
  });
  assert.equal(r.status, 401);
  const { rows } = await pool.query(
    "SELECT * FROM ifood_erros_integracao WHERE operacao = 'webhook'",
  );
  assert.ok(rows.length >= 1);
  assert.ok(!JSON.stringify(rows).includes("access-token-secreto-123"));
});

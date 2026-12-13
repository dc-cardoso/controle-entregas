// Autorização iFood distribuída (multi-loja): userCode -> loja autoriza no
// Portal do Parceiro -> authorizationCode colado no painel -> access+refresh
// token da loja (refresh cifrado), vínculo automático do merchantId,
// renovação por refresh, desconexão e isolamento entre lojas.
// API do iFood totalmente mockada; nenhuma credencial real.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";
import {
  _limparCacheTokensLoja,
  despacharDaLoja,
  eventosDaLoja,
  tokenDaLoja,
  tokenParaLoja,
} from "../src/ifood/conexao.js";

process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.IFOOD_CLIENT_ID = "client-id-falso";
process.env.IFOOD_CLIENT_SECRET = "client-secret-falso-nao-vazar";

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";

const VERIFIER = "verifier-secreto-nao-vazar";
const chamadasIfood: { url: string; corpo: string; auth: string }[] = [];
let refreshRecusado = false;
const fetchOriginal = globalThis.fetch;

function mockIfood() {
  globalThis.fetch = (async (input: unknown, init?: any) => {
    const url = String(input);
    if (!url.startsWith("https://merchant-api.ifood.com.br/")) {
      return (fetchOriginal as Function)(input, init);
    }
    const corpo = init?.body ? String(init.body) : "";
    const auth = String(init?.headers?.Authorization ?? "");
    chamadasIfood.push({ url, corpo, auth });
    const params = new URLSearchParams(corpo);
    if (url.includes("/authentication/v1.0/oauth/userCode")) {
      assert.equal(params.get("clientId"), "client-id-falso");
      return Response.json({
        userCode: "ABCD-EFGH",
        authorizationCodeVerifier: VERIFIER,
        verificationUrl: "https://portal.ifood.com.br/apps/code",
        verificationUrlComplete: "https://portal.ifood.com.br/apps/code?c=ABCD-EFGH",
        expiresIn: 600,
      });
    }
    if (url.includes("/authentication/v1.0/oauth/token")) {
      const grant = params.get("grantType");
      if (grant === "client_credentials")
        return Response.json({ accessToken: "access-central", expiresIn: 21600 });
      if (grant === "authorization_code") {
        assert.equal(params.get("authorizationCodeVerifier"), VERIFIER);
        if (params.get("authorizationCode") === "CODIGO-LOJA-A")
          return Response.json({
            accessToken: "access-loja-a",
            refreshToken: "refresh-loja-a-1",
            type: "bearer",
            expiresIn: 21600,
          });
        if (params.get("authorizationCode") === "CODIGO-MULTI")
          return Response.json({
            accessToken: "access-loja-c",
            refreshToken: "refresh-loja-c",
            type: "bearer",
            expiresIn: 21600,
          });
        return new Response(JSON.stringify({ error: { code: "Unauthorized" } }), { status: 401 });
      }
      if (grant === "refresh_token") {
        if (refreshRecusado)
          return new Response(JSON.stringify({ error: { code: "Unauthorized" } }), { status: 401 });
        if (params.get("refreshToken") === "refresh-loja-a-1")
          return Response.json({
            accessToken: "access-loja-a-2",
            refreshToken: "refresh-loja-a-2", // rotação do refresh
            type: "bearer",
            expiresIn: 21600,
          });
        if (params.get("refreshToken") === "refresh-loja-c")
          // Sem refreshToken na resposta: o atual continua valendo.
          return Response.json({ accessToken: "access-loja-c-2", type: "bearer", expiresIn: 21600 });
        return new Response("refresh desconhecido", { status: 401 });
      }
    }
    if (url.includes("/merchant/v1.0/merchants")) {
      if (auth === "Bearer access-loja-a" || auth === "Bearer access-loja-a-2")
        return Response.json([{ id: "merchant-loja-a", name: "Loja A no iFood" }]);
      if (auth === "Bearer access-loja-c" || auth === "Bearer access-loja-c-2")
        return Response.json([
          { id: "merchant-c-1", name: "Unidade C Um" },
          { id: "merchant-c-2", name: "Unidade C Dois" },
        ]);
      return Response.json([]);
    }
    if (url.includes("/events/v1.0/events:polling")) return Response.json([]);
    if (url.includes("/dispatch")) return new Response(null, { status: 202 });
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
const login = async (usuario: string, senha: string) =>
  chamar("/api/login", { metodo: "POST", corpo: { login: usuario, senha } });

async function criarLoja(nome: string, email: string) {
  const cadastro = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: {
      nomeLoja: nome, nomeAdmin: "Admin " + nome, emailAdmin: email,
      senhaAdmin: "senha-forte-123", lat: -15.8, lng: -48.1,
    },
  });
  assert.equal(cadastro.status, 201, JSON.stringify(cadastro.dados));
  return { lojaId: cadastro.dados.lojaId as string, token: cadastro.dados.token as string };
}

let lojaA: { lojaId: string; token: string };
let lojaB: { lojaId: string; token: string };
let lojaC: { lojaId: string; token: string };

test("fluxo distribuído: userCode, autorização, vínculo automático e segredos guardados", async () => {
  lojaA = await criarLoja("Loja A Distribuída", "admin@loja-a-dist.example");
  lojaB = await criarLoja("Loja B Distribuída", "admin@loja-b-dist.example");

  // Despachante não conecta/desconecta.
  await chamar("/api/usuarios", {
    metodo: "POST", token: lojaA.token,
    corpo: { nome: "Despacho A", login: "despacho@loja-a-dist.example",
             senhaTemporaria: "temp-despacho-123", perfil: "despachante" },
  });
  const despachoTemp = await login("despacho@loja-a-dist.example", "temp-despacho-123");
  const trocaDesp = await chamar("/api/minha-senha", {
    metodo: "POST", token: despachoTemp.dados.token,
    corpo: { senhaAtual: "temp-despacho-123", novaSenha: "despacho-forte-123" },
  });
  const despacho = { dados: { token: trocaDesp.dados.token } };
  for (const rota of [
    "/api/ifood/conectar/iniciar",
    "/api/ifood/conectar/concluir",
    "/api/ifood/conectar/escolher-loja",
    "/api/ifood/desconectar",
  ]) {
    const r = await chamar(rota, {
      metodo: "POST", token: despacho.dados.token,
      corpo: { authorizationCode: "x", merchantId: "merchant-loja-a" },
    });
    assert.equal(r.status, 403, rota);
  }

  const inicio = await chamar("/api/ifood/conectar/iniciar", {
    metodo: "POST", token: lojaA.token, corpo: {},
  });
  assert.equal(inicio.status, 200, JSON.stringify(inicio.dados));
  assert.equal(inicio.dados.userCode, "ABCD-EFGH");
  assert.match(inicio.dados.verificationUrlComplete, /portal\.ifood\.com\.br/);
  assert.ok(!JSON.stringify(inicio.dados).includes(VERIFIER), "verifier nunca vai para a tela");
  const pendente = await pool.query(
    "SELECT verifier_cifrado FROM ifood_autorizacoes_pendentes WHERE loja_id = $1",
    [lojaA.lojaId],
  );
  assert.equal(pendente.rows.length, 1);
  assert.ok(!String(pendente.rows[0].verifier_cifrado).includes(VERIFIER), "verifier cifrado no banco");

  // Código errado: recusado com orientação, vínculo continua pendente.
  const errado = await chamar("/api/ifood/conectar/concluir", {
    metodo: "POST", token: lojaA.token, corpo: { authorizationCode: "CODIGO-ERRADO" },
  });
  assert.equal(errado.status, 400);
  assert.match(errado.dados.erro, /recusou esse código/i);

  // Loja B não conclui com o vínculo da loja A (isolamento).
  const cruzado = await chamar("/api/ifood/conectar/concluir", {
    metodo: "POST", token: lojaB.token, corpo: { authorizationCode: "CODIGO-LOJA-A" },
  });
  assert.equal(cruzado.status, 400);
  assert.match(cruzado.dados.erro, /expirou|gere um novo/i);

  const fim = await chamar("/api/ifood/conectar/concluir", {
    metodo: "POST", token: lojaA.token, corpo: { authorizationCode: "CODIGO-LOJA-A" },
  });
  assert.equal(fim.status, 200, JSON.stringify(fim.dados));
  assert.equal(fim.dados.conectado, true);
  assert.equal(fim.dados.merchantId, "merchant-loja-a", "merchantId vinculado automaticamente");
  const textoFim = JSON.stringify(fim.dados);
  for (const segredo of [VERIFIER, "access-loja-a", "refresh-loja-a-1", "client-secret-falso-nao-vazar"])
    assert.ok(!textoFim.includes(segredo), `segredo não vaza: ${segredo}`);

  const conexao = await pool.query(
    "SELECT refresh_token_cifrado, merchant_id, status FROM ifood_conexoes WHERE loja_id = $1",
    [lojaA.lojaId],
  );
  assert.equal(conexao.rows.length, 1);
  assert.ok(!String(conexao.rows[0].refresh_token_cifrado).includes("refresh-loja-a-1"),
    "refresh token cifrado no banco");
  assert.equal(conexao.rows[0].merchant_id, "merchant-loja-a");
  const pendenteDepois = await pool.query(
    "SELECT * FROM ifood_autorizacoes_pendentes WHERE loja_id = $1", [lojaA.lojaId],
  );
  assert.equal(pendenteDepois.rows.length, 0, "vínculo pendente apagado após concluir");

  const estadoA = await chamar("/api/estado", { token: lojaA.token });
  assert.equal(estadoA.dados.integracaoIfood.distribuido.conectado, true);
  assert.equal(estadoA.dados.integracaoIfood.merchantId, "merchant-loja-a");
  assert.ok(!JSON.stringify(estadoA.dados).includes("refresh-loja"));
  const estadoB = await chamar("/api/estado", { token: lojaB.token });
  assert.equal(estadoB.dados.integracaoIfood.distribuido.conectado, false);
});

test("chamadas da loja usam o token dela; refresh renova e gira; outra loja usa o central", async () => {
  chamadasIfood.length = 0;
  await despacharDaLoja(pool, lojaA.lojaId, "order-a-1");
  const dispatch = chamadasIfood.find((c) => c.url.includes("/dispatch"));
  assert.equal(dispatch?.auth, "Bearer access-loja-a");

  // Cache limpo (ex.: servidor reiniciou): renova via refresh_token e
  // guarda o refresh girado, cifrado.
  _limparCacheTokensLoja();
  chamadasIfood.length = 0;
  await eventosDaLoja(pool, lojaA.lojaId);
  const renovacao = chamadasIfood.find((c) => c.corpo.includes("grantType=refresh_token"));
  assert.ok(renovacao, "renovou com refresh_token");
  assert.ok(renovacao!.corpo.includes("refreshToken=refresh-loja-a-1"));
  const polling = chamadasIfood.find((c) => c.url.includes("events:polling"));
  assert.equal(polling?.auth, "Bearer access-loja-a-2");
  const guardado = await db.buscarConexaoIfood(pool, lojaA.lojaId);
  assert.equal(guardado?.refreshToken, "refresh-loja-a-2", "refresh girado guardado");

  // Loja B sem autorização: token centralizado, nunca o da loja A.
  assert.equal(await tokenDaLoja(pool, lojaB.lojaId), null);
  assert.equal(await tokenParaLoja(pool, lojaB.lojaId), "access-central");
});

test("código de vínculo expirado pede gerar outro", async () => {
  const inicio = await chamar("/api/ifood/conectar/iniciar", {
    metodo: "POST", token: lojaB.token, corpo: {},
  });
  assert.equal(inicio.status, 200);
  await pool.query(
    "UPDATE ifood_autorizacoes_pendentes SET expira_em = $2 WHERE loja_id = $1",
    [lojaB.lojaId, new Date(Date.now() - 1000).toISOString()],
  );
  const fim = await chamar("/api/ifood/conectar/concluir", {
    metodo: "POST", token: lojaB.token, corpo: { authorizationCode: "CODIGO-LOJA-A" },
  });
  assert.equal(fim.status, 400);
  assert.match(fim.dados.erro, /expirou/i);
});

test("autorização com várias lojas: administrador escolhe qual é esta loja", async () => {
  lojaC = await criarLoja("Loja C Distribuída", "admin@loja-c-dist.example");
  await chamar("/api/ifood/conectar/iniciar", { metodo: "POST", token: lojaC.token, corpo: {} });
  const fim = await chamar("/api/ifood/conectar/concluir", {
    metodo: "POST", token: lojaC.token, corpo: { authorizationCode: "CODIGO-MULTI" },
  });
  assert.equal(fim.status, 200, JSON.stringify(fim.dados));
  assert.equal(fim.dados.conectado, true);
  assert.equal(fim.dados.precisaEscolherLoja, true);
  assert.deepEqual(
    fim.dados.lojasAutorizadas.map((l: any) => l.id),
    ["merchant-c-1", "merchant-c-2"],
  );

  const foraDaLista = await chamar("/api/ifood/conectar/escolher-loja", {
    metodo: "POST", token: lojaC.token, corpo: { merchantId: "merchant-loja-a" },
  });
  assert.equal(foraDaLista.status, 400, "não escolhe loja fora da autorização");

  const escolha = await chamar("/api/ifood/conectar/escolher-loja", {
    metodo: "POST", token: lojaC.token, corpo: { merchantId: "merchant-c-2" },
  });
  assert.equal(escolha.status, 200, JSON.stringify(escolha.dados));
  assert.equal(escolha.dados.merchantId, "merchant-c-2");
  const estadoC = await chamar("/api/estado", { token: lojaC.token });
  assert.equal(estadoC.dados.integracaoIfood.merchantId, "merchant-c-2");
  assert.equal(estadoC.dados.integracaoIfood.distribuido.conectado, true);
});

test("refresh recusado marca precisa reconectar; desconectar apaga tokens e mantém merchantId", async () => {
  refreshRecusado = true;
  _limparCacheTokensLoja();
  await assert.rejects(() => tokenDaLoja(pool, lojaC.lojaId));
  refreshRecusado = false;
  const estadoC = await chamar("/api/estado", { token: lojaC.token });
  assert.equal(estadoC.dados.integracaoIfood.distribuido.conectado, false);
  assert.equal(estadoC.dados.integracaoIfood.distribuido.precisaReconectar, true);

  const desconectar = await chamar("/api/ifood/desconectar", {
    metodo: "POST", token: lojaA.token, corpo: {},
  });
  assert.equal(desconectar.status, 200);
  assert.match(desconectar.dados.mensagem, /merchantId foi mantido/i);
  const conexoes = await pool.query(
    "SELECT * FROM ifood_conexoes WHERE loja_id = $1", [lojaA.lojaId],
  );
  assert.equal(conexoes.rows.length, 0, "tokens apagados");
  const estadoA = await chamar("/api/estado", { token: lojaA.token });
  assert.equal(estadoA.dados.integracaoIfood.distribuido.conectado, false);
  assert.equal(estadoA.dados.integracaoIfood.merchantId, "merchant-loja-a",
    "merchantId mantido após desconectar");

  // Auditoria sem segredos em nenhum evento do fluxo.
  const auditoria = await pool.query(
    "SELECT acao, detalhe FROM auditoria WHERE acao LIKE 'ifood.%'",
  );
  assert.ok(auditoria.rows.length >= 5);
  const texto = JSON.stringify(auditoria.rows);
  for (const segredo of [VERIFIER, "refresh-loja", "access-loja", "client-secret-falso"])
    assert.ok(!texto.includes(segredo), `auditoria sem segredo: ${segredo}`);
});

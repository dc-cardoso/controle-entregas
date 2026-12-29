// v1.31 — refatoração etapa 0 (plano aprovado pelo Daniel em
// 25/12/2026): rede de segurança + encanamento, SEM mover código de
// tela e sem mudar comportamento. Travas de contagem que só descem,
// inventário fechado de rotas, web/comum servido por lista fechada.
// Tetos medidos no código da v1.30 (não copiados da auditoria):
// onclick 197, on*= 243, style= 184, !important 21, CSS comum às
// três telas 281 linhas distintas, funções JS nas três telas 26.
process.env.NODE_ENV = "test";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";
import { lerTelaCompleta } from "./tela-completa.js";
import { readdirSync } from "node:fs";

const ler = (caminho: string) => readFileSync(join(process.cwd(), caminho), "utf8");
// Pós-etapas 1-8: tela completa = HTML + CSS/JS externos.
const telas = {
  painel: lerTelaCompleta("painel"),
  motoboy: lerTelaCompleta("motoboy"),
  plataforma: lerTelaCompleta("plataforma"),
};
const contar = (texto: string, padrao: RegExp) => (texto.match(padrao) || []).length;

const poolFalso = {
  query: async () => ({ rows: [] }),
  connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
  end: async () => {},
} as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool: poolFalso });
let base = "";
before(async () => {
  await new Promise<void>((r) => servidor.listen(0, r));
  base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
});
after(async () => { servidor.close(); });

test("etapa 0: contagens inline só descem a partir da v1.30", () => {
  const tetos: Record<string, { onclick: number; on: number; style: number; imp: number }> = {
    painel: { onclick: 90, on: 114, style: 99, imp: 8 },
    motoboy: { onclick: 55, on: 68, style: 48, imp: 6 },
    plataforma: { onclick: 52, on: 61, style: 37, imp: 7 },
  };
  for (const [nome, html] of Object.entries(telas)) {
    const teto = tetos[nome];
    assert.ok(contar(html, /onclick=/g) <= teto.onclick, `${nome}: onclick subiu`);
    assert.ok(contar(html, /\son[a-z]+=/g) <= teto.on, `${nome}: on*= subiu`);
    assert.ok(contar(html, /\sstyle=/g) <= teto.style, `${nome}: style= subiu`);
    assert.ok(contar(html, /!important/g) <= teto.imp, `${nome}: !important subiu`);
  }
});

test("etapa 0: duplicação CSS/JS entre as três telas só desce", () => {
  const linhasCss = Object.values(telas).map((html) => {
    const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
    return new Set(css.split("\n").map((l) => l.trim()).filter(Boolean));
  });
  const comum = [...linhasCss[0]].filter((l) => linhasCss[1].has(l) && linhasCss[2].has(l));
  assert.ok(comum.length <= 281, `CSS comum subiu: ${comum.length} > 281`);
  // Duplicação = definida no JS de cada tela (comum é compartilhado).
  const funcoes = ["painel", "motoboy", "plataforma"].map((nome) =>
    new Set([...ler(`web/${nome}/${nome}.js`).matchAll(/(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1])));
  const nasTres = [...funcoes[0]].filter((f) => funcoes[1].has(f) && funcoes[2].has(f));
  assert.ok(nasTres.length <= 15, `funções duplicadas nas três telas subiram: ${nasTres.length} > 15`);
});

test("etapa 0: inventário fechado de rotas método+caminho", () => {
  // Pós-etapas 9-10: rotas moram em src/rotas/; inventário varre tudo.
  const servidorTs = [ler("src/server.ts"),
    ...readdirSync(join(process.cwd(), "src/rotas")).map((f) => ler(`src/rotas/${f}`)),
    ...readdirSync(join(process.cwd(), "src/http")).map((f) => ler(`src/http/${f}`)),
  ].join("\n");
  const encontradas = new Set<string>();
  for (const m of servidorTs.matchAll(/metodo === "(GET|POST)" && (?:caminho|rota) === "([^"]+)"/g))
    encontradas.add(`${m[1]} ${m[2]}`);
  const esperadas = new Set([
  "GET /api/config-publica",
  "GET /api/documentos-legais",
  "GET /api/estado",
  "GET /api/eventos/aguardar",
  "GET /api/meu",
  "GET /api/motoboy/conta",
  "GET /api/motoboy/conta/exportar",
  "GET /api/motoboy/faturamento",
  "GET /api/plataforma/estado",
  "GET /api/plataforma/motoboys",
  "GET /api/plataforma/pagamentos",
  "GET /api/plataforma/rotas-por-loja",
  "GET /api/plataforma/suporte/mensagens",
  "GET /api/saude",
  "GET /api/usuarios",
  "GET /despachante",
  "GET /motoboy",
  "GET /plataforma",
  "POST /api/aceite-documentos",
  "POST /api/admin/exportar",
  "POST /api/admin/expurgo",
  "POST /api/chat",
  "POST /api/chat/marcar-lido",
  "POST /api/despachar",
  "POST /api/financeiro/solicitar",
  "POST /api/ifood/atualizar-pedidos",
  "POST /api/ifood/conectar/concluir",
  "POST /api/ifood/conectar/escolher-loja",
  "POST /api/ifood/conectar/iniciar",
  "POST /api/ifood/desconectar",
  "POST /api/ifood/testar-conexao",
  "POST /api/ifood/verificar-sincronizacao",
  "POST /api/ifood/webhook",
  "POST /api/login",
  "POST /api/logout",
  "POST /api/logout/todos",
  "POST /api/loja/aberta",
  "POST /api/loja/configuracoes",
  "POST /api/loja/localizacao",
  "POST /api/loja/turnos",
  "POST /api/lojas/cadastro",
  "POST /api/meu/localizacao",
  "POST /api/meu/reordenar",
  "POST /api/minha-senha",
  "POST /api/motoboy/cadastro",
  "POST /api/motoboy/codigo/regenerar",
  "POST /api/motoboy/conta/completar-identificacao",
  "POST /api/motoboy/conta/editar",
  "POST /api/motoboy/loja-ativa",
  "POST /api/motoboys",
  "POST /api/motoboys/convidar",
  "POST /api/motoboys/convidar/previa",
  "POST /api/pedidos",
  "POST /api/plataforma/login",
  "POST /api/plataforma/logout",
  "POST /api/plataforma/logout/todos",
  "POST /api/plataforma/lojas",
  "POST /api/plataforma/minha-senha",
  "POST /api/plataforma/motoboys/exportar",
  "POST /api/plataforma/pagamentos/exportar",
  "POST /api/sessao/servico-eventos",
  "POST /api/suporte/mensagem",
  "POST /api/tabela",
  "POST /api/usuarios",
  ]);
  assert.deepEqual([...encontradas].sort(), [...esperadas].sort(),
    "rota nova, perdida ou renomeada sem atualizar o inventário");
  // Rotas em forma composta (||) e dinâmicas (regex): presença + contagem.
  for (const trecho of [
    'caminho === "/" || caminho === "/painel"',
    'caminho === "/termos" || caminho === "/privacidade"',
    'rota === "/api/loja/extrato-geral" || rota === "/api/loja/extrato-geral.pdf"',
    'caminho.startsWith("/vendor/")',
    'caminho.startsWith("/comum/")',
    'caminho.startsWith("/api/plataforma/")',
  ]) assert.ok(servidorTs.includes(trecho), `sumiu do servidor: ${trecho}`);
  const dinamicas = [
    String.raw`/^\/api\/plataforma\/lojas\/([^/]+)\/(desativar|reativar)$/`,
    String.raw`/^\/api\/plataforma\/lojas\/([^/]+)\/administradores$/`,
    String.raw`/^\/api\/plataforma\/lojas\/([^/]+)\/administradores\/([^/]+)\/(redefinir-senha|desativar|reativar)$/`,
    String.raw`/^\/api\/plataforma\/lojas\/([^/]+)\/assinatura(?:\/(confirmar-pagamento|pausar|reativar|pausa-automatica))?$/`,
    String.raw`/^\/api\/plataforma\/suporte\/mensagens\/([^/]+)\/lida$/`,
    String.raw`/^\/api\/plataforma\/motoboys\/([^/]+)(?:\/(dados-sensiveis|redefinir-senha|desativar|reativar|telefone|anonimizar|bloquear|desbloquear))?$/`,
    String.raw`/^\/api\/usuarios\/([^/]+)\/(desativar|reativar|redefinir-senha|sessoes\/encerrar)$/`,
    String.raw`/^\/api\/motoboys\/([^/]+)\/(desativar|reativar|suspender|desligar|renovar|cancelar-convite|identificacao|redefinir-senha|sessoes\/encerrar)$/`,
    String.raw`/^\/api\/motoboys\/([^/]+)\/ativo$/`,
    String.raw`/^\/api\/motoboys\/([^/]+)\/diaria$/`,
    String.raw`/^\/api\/saldos-a-devolver\/([^/]+)\/confirmar$/`,
    String.raw`/^\/api\/pedidos\/([^/]+)\/([a-z-]+)$/`,
    String.raw`/^\/api\/motoboy\/convites\/([^/]+)\/responder$/`,
    String.raw`/^\/api\/motoboy\/vinculos\/([^/]+)\/sair$/`,
    String.raw`/^\/api\/motoboy\/faturamento\/([^/]+)$/`,
    String.raw`/^\/api\/financeiro\/([^/]+)\/resolver$/`,
  ];
  for (const padrao of dinamicas)
    assert.ok(servidorTs.includes(padrao), `rota dinâmica sumiu: ${padrao}`);
});

test("etapa 0: /comum/ servido por lista fechada, traversal é 404", async () => {
  const r = await fetch(base + "/comum/README.md");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type") || "", /^text\/plain; charset=utf-8/);
  assert.equal(r.headers.get("cache-control"), "no-cache");
  const etag = r.headers.get("etag") || "";
  assert.match(etag, /^"[0-9a-f]{32}"$/);
  assert.match(await r.text(), /web\/comum/);
  const revalidado = await fetch(base + "/comum/README.md", { headers: { "if-none-match": etag } });
  assert.equal(revalidado.status, 304, "ETag revalida sem baixar de novo");
  for (const caminho of ["/comum/nao-existe.css", "/comum/%2e%2e%2fpainel.html",
                         "/comum/server.ts"]) {
    const negado = await fetch(base + caminho);
    assert.equal(negado.status, 404, `${caminho} fora da lista tem de ser 404`);
  }
  // Traversal cru (fetch normaliza "../" no cliente): socket direto.
  const statusCru = await new Promise<number>((resolve, reject) => {
    const u = new URL(base);
    const req = request(
      { host: u.hostname, port: u.port, path: "/comum/../painel.html" }, (res) => {
      res.resume(); res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject); req.end();
  });
  assert.equal(statusCru, 404, "/comum/../painel.html cru tem de ser 404");
  // Vendor continua igual (cache longo), telas continuam servindo.
  const vendor = await fetch(base + "/vendor/maplibre-gl-4.7.1.css");
  assert.equal(vendor.status, 200);
  assert.equal(vendor.headers.get("cache-control"), "public, max-age=604800");
  for (const caminho of ["/painel", "/motoboy", "/plataforma"]) {
    const tela = await fetch(base + caminho);
    assert.equal(tela.status, 200, caminho);
    assert.match(tela.headers.get("content-type") || "", /^text\/html/);
  }
});

test("etapas 1-8: as três telas usam web/comum (CSS/JS externos)", () => {
  for (const nome of ["painel", "motoboy", "plataforma"]) {
    const html = ler(`web/${nome}.html`);
    assert.ok(html.includes("comum/tokens.css"), `${nome}: tokens comum`);
    assert.ok(html.includes("comum/util.js"), `${nome}: util comum`);
    assert.ok(!html.includes("<style>"), `${nome}: sem CSS inline`);
  }
});

// v1.30 — auditoria externa v1.29: S2 (zero diálogo nativo, senha
// mascarada no painel), U1 (checkbox login), U2 (cabeçalho celular),
// U3 (barra de despacho), U4 (sem infra p/ lojista), Termos legíveis
// sem mudar texto/hash, S3 (CSP connect-src fechado), O2 (encerramento
// gracioso). Sem migração, sem mudança de payload/rota.
process.env.NODE_ENV = "test";
import { test, before, after } from "node:test";
import { lerTelaCompleta } from "./tela-completa.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as db from "../src/db.js";
import {
  criarControladorEncerramento, criarServidor, registrarHandlersProcesso,
} from "../src/server.js";
import {
  DOCUMENTOS_VERSAO, hashDocumentos, htmlPrivacidade, htmlTermos,
  textoPrivacidade, textoTermos,
} from "../src/documentos-legais.js";

const ler = (caminho: string) => readFileSync(join(process.cwd(), caminho), "utf8");
const painel = lerTelaCompleta("painel");
const moto = lerTelaCompleta("motoboy");
const plat = lerTelaCompleta("plataforma");

// Pool falso mínimo: /termos e /painel não consultam o banco.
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

test("S2: zero diálogo nativo nas três telas; painel ganhou o modal", () => {
  for (const [nome, html] of [["painel", painel], ["motoboy", moto], ["plataforma", plat]] as const) {
    assert.doesNotMatch(html, /(?<![\w.])prompt\(/, `${nome}: sem prompt nativo`);
    assert.doesNotMatch(html, /(?<![\w.])confirm\(/, `${nome}: sem confirm nativo`);
    assert.doesNotMatch(html, /(?<![\w.])alert\(/, `${nome}: sem alert nativo`);
    assert.match(html, /<dialog id="modalDialogo"/, `${nome}: modal próprio`);
    assert.match(html, /id="modalCampo" type="password"/, `${nome}: senha mascarada`);
  }
  // 8 senhas do painel no modal (desconectar/exportar/expurgar/desativar
  // usuário/desligar/ver identificação/criar/resetar) + motivo e escolha.
  assert.equal((painel.match(/await pedirSenhaModal\(/g) || []).length, 8);
  assert.match(painel, /await pedirTextoModal\(/);
  assert.match(painel, /await escolherModal\(/);
  assert.match(painel, /1 = não descontar do motoboy/);
  assert.match(painel, /2 = descontar metade/);
  assert.match(painel, /3 = descontar o valor total/);
  // Plataforma: motivo/telefone em campo próprio, telefone com tipo tel.
  assert.match(plat, /tipoCampo:'tel'/);
  assert.equal((plat.match(/await pedirSenhaModal\(/g) || []).length, 14);
});

test("U1: checkbox 22px dentro do #login nas três telas", () => {
  for (const [nome, html] of [["painel", painel], ["motoboy", moto], ["plataforma", plat]] as const)
    assert.match(html, /#login \.manter-conectado input\{width:22px;height:22px/,
      `${nome}: especificidade vence #login input{width:100%}`);
});

test("U2/U3 painel: cabeçalho quebra em 2 linhas; barra só com seleção, 1 linha no celular", () => {
  assert.match(painel, /@media\(max-width:760px\)\{\s*header\.topo\{flex-wrap:wrap\}/);
  assert.match(painel, /header\.topo \.marca\{flex:1 0 auto\}/);
  assert.match(painel, /#lojaInfo\{order:5;flex-basis:100%;max-width:100%\}/);
  assert.match(painel, /<div class="barra-despacho" id="barraDespacho" hidden>/);
  assert.match(painel, /barra\.hidden = n===0/);
  assert.match(painel, /\.barra-despacho\{flex-wrap:nowrap;padding:10px 76px 10px 12px/);
  assert.match(painel, /#pedidos\{padding-bottom:88px\}/);
  assert.match(painel, /aria-label="Despachar para"/);
});

test("U4 painel: sem Render/variáveis/passo a passo; conectar e diagnóstico ficam", () => {
  assert.doesNotMatch(painel, /Render|IFOOD_|client_secret|passo a passo|cfgWebhookUrl/);
  assert.match(painel, /Conectar loja ao iFood/);
  assert.match(painel, /id="btnDesconectarIfood"/);
  assert.match(painel, /Diagnóstico da integração/);
  assert.match(painel, /id="cfgStatusIfood"/);
});

test("S3: CSP connect-src fechado (self + ViaCEP + OpenFreeMap exatos)", async () => {
  const r = await fetch(base + "/termos");
  const csp = r.headers.get("content-security-policy") || "";
  assert.match(csp, /connect-src 'self' https:\/\/viacep\.com\.br https:\/\/tiles\.openfreemap\.org;/);
  assert.doesNotMatch(csp, /connect-src[^;]*\bhttps:(\s|;)/, "sem https: genérico");
  assert.doesNotMatch(csp, /capacitor:/);
  assert.match(csp, /img-src 'self' data: blob: https:\/\/tiles\.openfreemap\.org;/);
  assert.match(csp, /worker-src 'self';/);
  assert.doesNotMatch(csp, /tile\.openstreetmap\.org/, "OSM raster fora (403)");
  // unsafe-inline removido na refatoração etapa 8 (v1.39 local).
  assert.match(csp, /script-src 'self';/);
  // O ViaCEP é mesmo chamado do cliente (motoboy) — por isso o host exato.
  assert.match(moto, /fetch\('https:\/\/viacep\.com\.br\/ws\/'/);
});

test("Termos/Privacidade legíveis sem mudar texto, versão nem hash", () => {
  for (const [html, texto] of [[htmlTermos({}), textoTermos({})],
                               [htmlPrivacidade({}), textoPrivacidade({})]] as const) {
    assert.match(html, /<h1>/);
    assert.ok((html.match(/<h2>/g) || []).length >= 9, "títulos numerados em h2");
    assert.ok((html.match(/<li>/g) || []).length >= 15, "itens em lista");
    assert.doesNotMatch(html, /<br>/, "frase não quebra no meio");
    assert.match(html, /max-width:68ch/);
    assert.match(html, /← Voltar/);
    assert.match(html, new RegExp(DOCUMENTOS_VERSAO));
    // Toda palavra do texto canônico continua na página (só apresentação).
    const palavras = texto.replace(/^- /gm, "").split(/\s+/).filter(Boolean);
    const visivel = html.replace(/<style>[\s\S]*?<\/style>/, "")
      .replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&amp;/g, "&")
      .replace(/\s+/g, " ");
    for (const palavra of palavras.slice(0, 400))
      assert.ok(visivel.includes(palavra), `palavra sumiu da página: ${palavra}`);
  }
  assert.equal(DOCUMENTOS_VERSAO, "2026-12-29-v4", "versão não muda por renderização");
  assert.match(hashDocumentos({}), /^[0-9a-f]{64}$/);
});

test("O2: encerramento gracioso fecha servidor e pool, sai 0", async () => {
  const eventos: string[] = [];
  let codigo: number | null = null;
  const controlador = criarControladorEncerramento({
    servidor: {
      close: (cb) => { eventos.push("close"); setTimeout(() => cb(), 5); },
      closeIdleConnections: () => eventos.push("idle"),
    },
    intervalos: [setInterval(() => {}, 60_000).unref()],
    pararPolling: () => eventos.push("polling"),
    pool: { end: async () => { eventos.push("pool"); } },
  }, { prazoMs: 1_000, sair: (c) => { codigo = c; }, log: () => {} });
  await controlador.encerrar("SIGTERM");
  assert.deepEqual(eventos, ["polling", "close", "idle", "pool"]);
  assert.equal(codigo, 0);
});

test("O2: teto força e segundo sinal força na hora (exit 1)", async () => {
  let saidas: number[] = [];
  const controlador = criarControladorEncerramento({
    servidor: { close: () => { /* nunca fecha: long-poll preso */ },
      closeAllConnections: () => saidas.push(-1) },
    pool: { end: async () => {} },
  }, { prazoMs: 30, sair: (c) => saidas.push(c), log: () => {} });
  const promessa = controlador.encerrar("SIGTERM");
  void controlador.encerrar("SIGTERM"); // segundo sinal: força já
  assert.deepEqual(saidas, [1]);
  await promessa;
  assert.deepEqual(saidas, [1, -1, 0], "teto derruba conexões e conclui");
});

test("O2: handlers só no principal; rejection não derruba, uncaught encerra 1", async () => {
  const antes = process.listenerCount("SIGTERM");
  const outro = criarServidor({ pool: poolFalso });
  outro.close();
  assert.equal(process.listenerCount("SIGTERM"), antes,
    "criarServidor (teste) não registra handler");

  const ouvintes = new Map<string, (arg?: unknown) => void>();
  const processoFalso = { on: (ev: string, fn: (arg?: unknown) => void) => {
    ouvintes.set(ev, fn); return processoFalso;
  } } as unknown as Pick<NodeJS.Process, "on">;
  const motivos: Array<[string, number | undefined]> = [];
  registrarHandlersProcesso(
    { encerrar: async (motivo, codigo) => { motivos.push([motivo, codigo]); } },
    processoFalso);
  ouvintes.get("unhandledRejection")!(new Error("senha=segredo-nao-vaza"));
  assert.deepEqual(motivos, [], "rejection só loga sanitizado, processo segue");
  ouvintes.get("uncaughtException")!(new Error("boom"));
  assert.deepEqual(motivos, [["exceção não tratada", 1]]);
  ouvintes.get("SIGINT")!();
  assert.deepEqual(motivos[1], ["SIGINT", undefined]);
});

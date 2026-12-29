// Infraestrutura HTTP do RotaCerta — refatoração etapa 9.
// Headers/CSP, limites de corpo, servir HTML/estáticos por lista
// fechada, resposta JSON com gzip. Sem regra de negócio: mover daqui
// não muda número, texto de header nem ordem de checagem.
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ErroValidacao, corpoObjeto } from "../seguranca.js";

// Raiz do projeto achada subindo até package.json+web: funciona em
// src/ (dev/teste), src/http/ e no bundle dist/server.js.
function acharRaiz(): string {
  let pasta = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    try {
      readFileSync(join(pasta, "package.json"), "utf8");
      statSync(join(pasta, "web"));
      return pasta;
    } catch { pasta = join(pasta, ".."); }
  }
  return pasta;
}
export const pastaRaiz = acharRaiz();
export const pastaWeb = join(pastaRaiz, "web");
// Fonte única da versão: package.json. /api/saude expõe "1.45" a
// partir de "1.45.0" — ninguém edita versão em dois lugares.
export const VERSAO_APLICACAO: string = (() => {
  const bruto = JSON.parse(
    readFileSync(join(pastaRaiz, "package.json"), "utf8"),
  ).version as string;
  return bruto.split(".").slice(0, 2).join(".");
})();
export const PRODUCAO = process.env.NODE_ENV === "production";
export const LIMITE_CORPO = 64 * 1024; // 64 KB — pedido/chat são pequenos

export const origensPermitidas = (): string[] =>
  (process.env.CORS_ORIGENS ?? "capacitor://localhost,http://localhost,https://localhost")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);

export function ipDaRequisicao(req: IncomingMessage): string {
  if (process.env.TRUST_PROXY === "1") {
    const xff = req.headers["x-forwarded-for"];
    // Último endereço da cadeia: é o que o proxy confiável (Render)
    // acrescentou. O primeiro pode ser forjado pelo cliente para furar
    // rate limit e o bloqueio de login por IP.
    if (typeof xff === "string" && xff) {
      const partes = xff.split(",").map((x) => x.trim()).filter(Boolean);
      if (partes.length) return partes[partes.length - 1].slice(0, 64);
    }
  }
  return req.socket.remoteAddress ?? "desconhecido";
}

export function aplicarHeadersSeguranca(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "geolocation=(self), camera=(), microphone=()");
  res.setHeader(
    "Content-Security-Policy",
    // MapLibre GL servido LOCALMENTE (web/vendor, v1.46): nenhum
    // domínio externo em script/style. Tiles vetoriais/estilo/fontes
    // do OpenFreeMap (sem chave, sem exigir referrer — o tile raster
    // do OSM respondia 403 com o no-referrer acima) são fetch no
    // domínio exato (connect-src) e sprite/raster em img-src; o
    // worker é arquivo local (worker-src 'self', build CSP), sem
    // blob:. Saída de dados
    // (connect-src) fechada: só a própria origem — API e long-poll de
    // eventos são 'self' — mais o ViaCEP exato, que a tela do motoboy
    // consulta no cliente p/ preencher o endereço pelo CEP (sem ele, o
    // cadastro cairia p/ preenchimento manual). O APK carrega as
    // telas localmente (www do Capacitor, sem CSP do servidor) e fala
    // com a API hospedada: capacitor: aqui não é necessário.
    // Sem 'unsafe-inline' (refatoração etapa 8): CSS/JS externos,
    // handlers via data-acao, style= zerado. XSS injetado não executa.
    "default-src 'self'; script-src 'self'; " +
      "style-src 'self'; " +
      "img-src 'self' data: blob: https://tiles.openfreemap.org; " +
      "connect-src 'self' https://viacep.com.br https://tiles.openfreemap.org; " +
      "font-src 'self'; worker-src 'self'; " +
      "frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  );
  if (PRODUCAO || req.headers["x-forwarded-proto"] === "https") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  // CORS restrito: só origens da lista (APK Capacitor + painel). Sem "*".
  // Falso positivo do Semgrep: a origem refletida já passou pela
  // lista de permissões acima; não é reflexão livre de qualquer Origin.
  const origem = req.headers.origin;
  if (origem && origensPermitidas().includes(origem)) {
    // nosemgrep: javascript.express.security.cors-misconfiguration.cors-misconfiguration
    res.setHeader("Access-Control-Allow-Origin", origem);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Vary", "Origin");
  }
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-RotaCerta, X-RotaCerta-Estado",
  );
  // O APK lê daqui o token girado silenciosamente (rotação diária).
  res.setHeader(
    "Access-Control-Expose-Headers",
    "X-RotaCerta-Novo-Token, X-RotaCerta-Sessao-Expira",
  );
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Max-Age", "600");
}

// Quem aceita gzip (navegador/APK sempre): registrado por resposta no
// início do handler. JSON do estado e HTML encolhem ~4x — em rede móvel
// isso é a diferença entre "lento" e instantâneo. Sem dependência nova:
// zlib é do próprio Node.
export const aceitaGzip = new WeakMap<ServerResponse, boolean>();

export function responder(res: ServerResponse, status: number, corpo: unknown): boolean {
  const texto = JSON.stringify(corpo);
  const varyAnterior = res.getHeader("Vary");
  const cabecalhos: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Vary: varyAnterior ? `${varyAnterior}, Accept-Encoding` : "Accept-Encoding",
  };
  if (aceitaGzip.get(res) && texto.length > 1024) {
    const comprimido = gzipSync(texto);
    if (comprimido.length < texto.length) {
      cabecalhos["Content-Encoding"] = "gzip";
      res.writeHead(status, cabecalhos);
      res.end(comprimido); return true;
    }
  }
  res.writeHead(status, cabecalhos);
  res.end(texto);
  return true;
}

// HTML das telas: lido do disco uma vez (recarrega se o arquivo mudar,
// ex.: deploy/dev), servido com gzip pré-computado e ETag para o
// navegador revalidar com 304 sem baixar os ~135 KB do painel de novo.
// O HTML não tem dado de usuário/sessão — cache é seguro.
export interface HtmlCacheado {
  mtimeMs: number;
  bruto: Buffer;
  gzip: Buffer;
  etag: string;
}
export const cacheHtml = new Map<string, HtmlCacheado>();
export function servirHtml(req: IncomingMessage, res: ServerResponse, arquivo: string): boolean {
  const caminhoArquivo = join(pastaWeb, arquivo);
  const mtimeMs = statSync(caminhoArquivo).mtimeMs;
  let entrada = cacheHtml.get(arquivo);
  if (!entrada || entrada.mtimeMs !== mtimeMs) {
    const bruto = readFileSync(caminhoArquivo);
    entrada = {
      mtimeMs,
      bruto,
      gzip: gzipSync(bruto),
      etag: `"${createHash("sha256").update(bruto).digest("hex").slice(0, 32)}"`,
    };
    cacheHtml.set(arquivo, entrada);
  }
  const varyAnterior = res.getHeader("Vary");
  const cabecalhos: Record<string, string> = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache",
    ETag: entrada.etag,
    Vary: varyAnterior ? `${varyAnterior}, Accept-Encoding` : "Accept-Encoding",
  };
  if (req.headers["if-none-match"] === entrada.etag) {
    res.writeHead(304, cabecalhos);
    res.end();
    return true;
  }
  if (aceitaGzip.get(res)) {
    cabecalhos["Content-Encoding"] = "gzip";
    res.writeHead(200, cabecalhos);
    res.end(entrada.gzip);
    return true;
  }
  res.writeHead(200, cabecalhos);
  res.end(entrada.bruto);
  return true;
}

// Arquivos estáticos por LISTA FECHADA, sem caminho do usuário no
// disco: só o caminho exato da lista é servido; qualquer outro
// (inclusive "../") não existe aqui e vira 404. Dois conjuntos:
//  - web/vendor (MapLibre local): cache longo + ETag (nome de arquivo
//    versionado: trocar a lib troca o nome, sem cache velho).
//  - web/comum (refatoração etapa 0, v1.31): CSS/JS compartilhados
//    das três telas chegam nas etapas seguintes; por ora só o
//    encanamento e o README. Cache no-cache + ETag, igual ao HTML:
//    arquivo comum muda a cada versão e o navegador revalida (304).
export const ARQUIVOS_VENDOR: Record<string, string> = {
  "/vendor/maplibre-gl-4.7.1.js": "text/javascript; charset=utf-8",
  "/vendor/maplibre-gl-worker-4.7.1.js": "text/javascript; charset=utf-8",
  "/vendor/maplibre-gl-4.7.1.css": "text/css; charset=utf-8",
};
export const ARQUIVOS_COMUM: Record<string, string> = {
  "/comum/README.md": "text/plain; charset=utf-8",
  "/comum/tokens.css": "text/css; charset=utf-8",
  "/comum/base.css": "text/css; charset=utf-8",
  "/comum/componentes.css": "text/css; charset=utf-8",
  "/comum/tema-inicial.js": "text/javascript; charset=utf-8",
  "/comum/util.js": "text/javascript; charset=utf-8",
  "/comum/modal.js": "text/javascript; charset=utf-8",
  "/comum/acoes.js": "text/javascript; charset=utf-8",
  "/comum/mapa.js": "text/javascript; charset=utf-8",
};
// CSS/JS específicos de cada tela (refatoração etapas 1-5): mesma
// lista fechada — arquivo fora da lista é 404, nunca leitura livre.
export const ARQUIVOS_TELAS: Record<string, string> = {
  "/painel/painel.css": "text/css; charset=utf-8",
  "/painel/ajustes.css": "text/css; charset=utf-8",
  "/painel/painel.js": "text/javascript; charset=utf-8",
  "/motoboy/motoboy.css": "text/css; charset=utf-8",
  "/motoboy/ajustes.css": "text/css; charset=utf-8",
  "/motoboy/motoboy.js": "text/javascript; charset=utf-8",
  "/plataforma/plataforma.css": "text/css; charset=utf-8",
  "/plataforma/ajustes.css": "text/css; charset=utf-8",
  "/plataforma/plataforma.js": "text/javascript; charset=utf-8",
};
export function servirEstatico(
  req: IncomingMessage, res: ServerResponse, caminho: string,
  lista: Record<string, string>, cacheControl: string,
): boolean {
  const tipo = lista[caminho];
  if (!tipo) return false;
  const arquivo = join(pastaWeb, caminho.replace(/^\//, ""));
  let bruto: Buffer;
  try { bruto = readFileSync(arquivo); } catch { return false; }
  const etag = `"${createHash("sha256").update(bruto).digest("hex").slice(0, 32)}"`;
  const cab: Record<string, string> = {
    "Content-Type": tipo,
    "Cache-Control": cacheControl,
    ETag: etag,
  };
  if (req.headers["if-none-match"] === etag) { res.writeHead(304, cab); res.end(); return true; }
  if (aceitaGzip.get(res) && tipo.startsWith("text/")) {
    cab["Content-Encoding"] = "gzip";
    cab.Vary = "Accept-Encoding";
    res.writeHead(200, cab); res.end(gzipSync(bruto)); return true;
  }
  res.writeHead(200, cab); res.end(bruto); return true;
}
export function servirVendor(req: IncomingMessage, res: ServerResponse, caminho: string): boolean {
  return servirEstatico(req, res, caminho, ARQUIVOS_VENDOR, "public, max-age=604800");
}
export function servirComum(req: IncomingMessage, res: ServerResponse, caminho: string): boolean {
  return servirEstatico(req, res, caminho, ARQUIVOS_COMUM, "no-cache");
}
export function servirTela(req: IncomingMessage, res: ServerResponse, caminho: string): boolean {
  return servirEstatico(req, res, caminho, ARQUIVOS_TELAS, "no-cache");
}

export class ErroHttp extends Error {
  constructor(
    public status: number,
    mensagem: string,
  ) {
    super(mensagem);
  }
}

export async function lerCorpoBruto(req: IncomingMessage): Promise<Buffer> {
  const partes: Buffer[] = [];
  let total = 0;
  for await (const p of req) {
    total += (p as Buffer).length;
    if (total > LIMITE_CORPO) throw new ErroHttp(413, "Requisição grande demais");
    partes.push(p as Buffer);
  }
  return Buffer.concat(partes);
}

export async function lerCorpo(req: IncomingMessage): Promise<Record<string, unknown>> {
  const bruto = await lerCorpoBruto(req);
  if (bruto.length === 0) return {};
  const tipo = String(req.headers["content-type"] ?? "");
  if (!tipo.includes("application/json")) throw new ErroHttp(415, "Envie JSON");
  try {
    return corpoObjeto(JSON.parse(bruto.toString("utf8")));
  } catch (e) {
    if (e instanceof ErroValidacao) throw e;
    throw new ErroValidacao("JSON inválido");
  }
}


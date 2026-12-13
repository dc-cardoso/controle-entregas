// Servidor da nossa API + arquivos web (painel da loja e visão do motoboy).
//
// Multi-loja com PostgreSQL (src/db.ts) e segurança em camadas:
//  - senha com scrypt + política + bloqueio de login após falhas;
//  - sessão longa com renovação silenciosa: expira só após 30 dias sem uso
//    ("manter conectado", padrão) ou 12h sem uso; token opaco com hash no
//    banco gira 1x/dia sem pedir senha, com detecção de reuso do anterior;
//    cookie httpOnly+SameSite p/ web, Bearer no APK, revogação imediata;
//  - autorização por perfil conferida em TODAS as rotas, no servidor;
//  - isolamento por loja: só se carrega o estado da loja do usuário;
//  - headers de segurança, CORS por lista de origens, limite de payload,
//    validação de toda entrada, rate limiting, CSRF p/ cookie;
//  - logs e auditoria sem dados sensíveis; localizador/CPF/códigos nunca
//    vão para a tela (CPF só mascarado).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as dom from "./dominio.js";
import * as db from "./db.js";
import { bancoSeed, LOJA_DEMO_ID } from "./banco.js";
import {
  ErroIfood,
  erroCodigoEntregaRecusado,
  erroPedeItensCancelamento,
  ifoodLigado,
  listarLojasAutorizadasIfood,
  solicitarCodigoVinculoIfood,
  statusIntegracaoIfood,
  testarConexaoIfood,
  trocarCodigoAutorizacaoIfood,
} from "./ifood/cliente.js";
import {
  confirmarEntregaDaLoja,
  despacharDaLoja,
  esquecerTokenLoja,
  guardarAccessTokenLoja,
  marcarProntoDaLoja,
  detalhesPedidoDaLoja,
  motivosCancelamentoDaLoja,
  solicitarCancelamentoDaLoja,
  tokenDaLoja,
} from "./ifood/conexao.js";
import { pedidoSimulado } from "./ifood/simulador.js";
import {
  criarSincronizadorIfood,
  extrairItensIfood,
  processarEventoIfood,
  type SincronizadorIfood,
} from "./ifood/ingestao.js";
import {
  mensagemSimplesErroIfood,
  registrarErroIfood,
  registrarErroManualIfood,
} from "./ifood/diagnostico.js";
import type { Banco, ItemPedidoIfood, Usuario } from "./tipos.js";
import { agora, mascararCpf, novoId } from "./util.js";
import {
  ErroValidacao,
  HASH_DUMMY,
  Limitador,
  assinaturaValida,
  corpoObjeto,
  gerarSenhaTemporaria,
  hashSenhaAsync,
  listaIdsValida,
  novoTokenSessao,
  numeroValido,
  opcaoValida,
  senhaAceitavel,
  textoValido,
  verificarSenhaAsync,
} from "./seguranca.js";

const pastaWeb = join(dirname(fileURLToPath(import.meta.url)), "..", "web");
const PRODUCAO = process.env.NODE_ENV === "production";
const LIMITE_CORPO = 64 * 1024; // 64 KB — pedido/chat são pequenos

// Em produção, segredos fracos/ausentes impedem a subida (falhar fechado).
export function conferirAmbienteProducao(): void {
  if (!PRODUCAO) return;
  const faltas: string[] = [];
  if (!process.env.DATABASE_URL) faltas.push("DATABASE_URL");
  if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32)
    faltas.push("SESSION_SECRET (mín. 32 caracteres)");
  if (!process.env.DATA_ENCRYPTION_KEY) faltas.push("DATA_ENCRYPTION_KEY (32 bytes base64)");
  if (process.env.SEED_DEMO === "1") faltas.push("SEED_DEMO deve ficar desligado em produção");
  if (faltas.length) throw new Error(`Ambiente de produção incompleto: ${faltas.join(", ")}`);
}

const origensPermitidas = (): string[] =>
  (process.env.CORS_ORIGENS ?? "capacitor://localhost,http://localhost,https://localhost")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);

function ipDaRequisicao(req: IncomingMessage): string {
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

function aplicarHeadersSeguranca(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "geolocation=(self), camera=(), microphone=()");
  res.setHeader(
    "Content-Security-Policy",
    // unpkg só p/ Leaflet (seletor de localização da loja); tiles do
    // OpenStreetMap já cabem em img-src https:. Nada mais foi afrouxado.
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://unpkg.com; " +
      "style-src 'self' 'unsafe-inline' https://unpkg.com; " +
      "img-src 'self' data: https:; connect-src 'self' https: capacitor:; font-src 'self'; " +
      "frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  );
  if (PRODUCAO || req.headers["x-forwarded-proto"] === "https") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  // CORS restrito: só origens da lista (APK Capacitor + painel). Sem "*".
  const origem = req.headers.origin;
  if (origem && origensPermitidas().includes(origem)) {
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
const aceitaGzip = new WeakMap<ServerResponse, boolean>();

function responder(res: ServerResponse, status: number, corpo: unknown) {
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
      return res.end(comprimido);
    }
  }
  res.writeHead(status, cabecalhos);
  res.end(texto);
}

// HTML das telas: lido do disco uma vez (recarrega se o arquivo mudar,
// ex.: deploy/dev), servido com gzip pré-computado e ETag para o
// navegador revalidar com 304 sem baixar os ~135 KB do painel de novo.
// O HTML não tem dado de usuário/sessão — cache é seguro.
interface HtmlCacheado {
  mtimeMs: number;
  bruto: Buffer;
  gzip: Buffer;
  etag: string;
}
const cacheHtml = new Map<string, HtmlCacheado>();
function servirHtml(req: IncomingMessage, res: ServerResponse, arquivo: string): void {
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
    return;
  }
  if (aceitaGzip.get(res)) {
    cabecalhos["Content-Encoding"] = "gzip";
    res.writeHead(200, cabecalhos);
    res.end(entrada.gzip);
    return;
  }
  res.writeHead(200, cabecalhos);
  res.end(entrada.bruto);
}

class ErroHttp extends Error {
  constructor(
    public status: number,
    mensagem: string,
  ) {
    super(mensagem);
  }
}

async function lerCorpoBruto(req: IncomingMessage): Promise<Buffer> {
  const partes: Buffer[] = [];
  let total = 0;
  for await (const p of req) {
    total += (p as Buffer).length;
    if (total > LIMITE_CORPO) throw new ErroHttp(413, "Requisição grande demais");
    partes.push(p as Buffer);
  }
  return Buffer.concat(partes);
}

async function lerCorpo(req: IncomingMessage): Promise<Record<string, unknown>> {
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

function tokenDaRequisicao(
  req: IncomingMessage,
  nomeCookie = "rotacerta_sessao",
): { token: string; viaCookie: boolean } {
  const auth = req.headers.authorization ?? "";
  if (auth.startsWith("Bearer ") && auth.length > 7) {
    return { token: auth.slice(7).trim(), viaCookie: false };
  }
  const cookie = req.headers.cookie ?? "";
  const m = cookie.match(new RegExp(`(?:^|;\\s*)${nomeCookie}=([^;]+)`));
  let tokenCookie = "";
  try { tokenCookie = m ? decodeURIComponent(m[1]) : ""; } catch { tokenCookie = ""; }
  return { token: tokenCookie, viaCookie: true };
}

// Visões seguras: nunca expor senhaHash, localizador, código do cliente nem
// CPF completo; código de devolução só para a loja.
const motoboyPublico = (m: Banco["motoboys"][number]) => ({ ...m, cpf: mascararCpf(m.cpf) });
const pedidoParaLoja = (p: Banco["pedidos"][number]) => {
  const {
    localizador: _l, codigoClienteDigitado: _c, codigoClienteEsperado: _e, ...resto
  } = p;
  return resto;
};
const pedidoParaMotoboy = (p: Banco["pedidos"][number]) => {
  const {
    localizador: _l, codigoClienteDigitado: _c, codigoClienteEsperado: _e,
    codigoDevolucao: _d, itensIfood: _i, ...resto
  } = p;
  return resto;
};
// Estado enxuto (v2, opt-in pelo header X-RotaCerta-Estado: 2): o refresh
// de 8s não precisa do histórico inteiro — pedidos encerrados, extrato
// antigo e chat antigo ficam no banco (exportação continua completa) e os
// totais que a tela mostra (saldo, rotas, caixa) vão como agregados
// calculados no servidor, com o MESMO valor de antes. Cliente antigo
// (APK instalado) sem o header recebe o payload completo de sempre.
const ultimosPorMotoboy = <T extends { motoboyId: string }>(itens: T[], limite: number): T[] => {
  const contagem = new Map<string, number>();
  const manter = new Set<T>();
  for (let i = itens.length - 1; i >= 0; i--) {
    const n = (contagem.get(itens[i].motoboyId) ?? 0) + 1;
    contagem.set(itens[i].motoboyId, n);
    if (n <= limite) manter.add(itens[i]);
  }
  return itens.filter((item) => manter.has(item));
};
const solicitacaoRecente = (s: Banco["solicitacoes"][number]): boolean =>
  s.status === "pendente" ||
  Date.parse(s.criadoEm) >= Date.now() - 7 * 24 * 3600_000;

// Senha temporária DIGITADA por quem cadastra/reseta (motoboy e usuários da
// loja): validada com mensagem que aponta o campo exato da tela. Nunca vai
// para log/auditoria; troca obrigatória no primeiro login.
function senhaTemporariaDigitada(valor: unknown): string {
  const erro = senhaAceitavel(valor);
  if (erro) {
    throw new ErroValidacao(
      erro.replace("A senha", "A senha temporária") +
        " — confira o campo \"Senha temporária\" do formulário",
    );
  }
  return String(valor);
}
const usuarioPublico = (u: Usuario) => ({
  id: u.id,
  nome: u.nome,
  login: u.login,
  perfil: u.perfil,
  motoboyId: u.motoboyId,
  lojaId: u.lojaId,
  ativo: u.ativo !== false,
  senhaTemporaria: u.senhaTemporaria === true,
});

// Cookie da sessão web. Com "manter conectado", Max-Age de 30 dias (renovado
// a cada rotação/uso); sem, cookie só da sessão do navegador — fechou, saiu.
function definirCookieSessao(
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  manterConectado: boolean,
  nomeCookie = "rotacerta_sessao",
): void {
  const seguro = PRODUCAO || req.headers["x-forwarded-proto"] === "https";
  res.setHeader(
    "Set-Cookie",
    `${nomeCookie}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/` +
      (manterConectado ? `; Max-Age=${30 * 24 * 3600}` : "") +
      (seguro ? "; Secure" : ""),
  );
}
const limparCookieSessao = (res: ServerResponse, nomeCookie = "rotacerta_sessao"): void => {
  res.setHeader(
    "Set-Cookie",
    `${nomeCookie}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` +
      (PRODUCAO ? "; Secure" : ""),
  );
};

// Cadastro público de lojas: "auto" (padrão) = aberto até existir o
// superadministrador da plataforma; depois, novas lojas só pelo painel da
// plataforma (provisionamento na venda). CADASTRO_PUBLICO_LOJAS=sempre|nunca
// força o comportamento; PERMITIR_CADASTRO_LOJAS=0/1 é o nome antigo.
async function cadastroPublicoLojasAberto(pool: db.PoolMinimo): Promise<boolean> {
  const modo = (process.env.CADASTRO_PUBLICO_LOJAS ?? "").toLowerCase();
  if (modo === "sempre" || process.env.PERMITIR_CADASTRO_LOJAS === "1") return true;
  if (modo === "nunca" || process.env.PERMITIR_CADASTRO_LOJAS === "0") return false;
  return !(await db.existeAdminPlataforma(pool));
}

// URL pública deste serviço (para mostrar a URL do webhook nas
// Configurações). Host validado para não refletir header forjado.
function urlPublica(req: IncomingMessage): string {
  const host = String(req.headers.host ?? "");
  if (!/^[a-z0-9.-]+(:\d+)?$/i.test(host)) return "";
  const proto =
    process.env.TRUST_PROXY === "1" && req.headers["x-forwarded-proto"] === "https"
      ? "https"
      : PRODUCAO
        ? "https"
        : "http";
  return `${proto}://${host}`;
}

export interface OpcoesServidor {
  pool: db.PoolMinimo;
  sincronizadorIfood?: SincronizadorIfood;
}

export function criarServidor({ pool, sincronizadorIfood }: OpcoesServidor) {
  // Mesmo sincronizador do polling automático (botão "Atualizar pedidos"
  // compartilha trava, intervalo oficial e backoff com o ciclo de 30s).
  const sincronizador = sincronizadorIfood ?? criarSincronizadorIfood(pool);
  const limiteGeral = new Limitador(300, 60_000); // 300 req/min por IP
  const limiteLogin = new Limitador(20, 15 * 60_000);
  const limiteCadastro = new Limitador(5, 60 * 60_000);
  // Autorização iFood distribuída: gerar código e concluir são ações raras;
  // limite por loja contra abuso/erro em loop.
  const limiteIfoodIniciar = new Limitador(10, 60 * 60_000);
  const limiteIfoodConcluir = new Limitador(20, 60 * 60_000);
  const limiteAtualizarPedidos = new Limitador(12, 60_000); // por loja/min
  // Confirmação de senha (exportar/desativar/trocar): sem limite próprio,
  // uma sessão roubada poderia testar senhas a 300/min (limite geral).
  const limiteConfirmacaoSenha = new Limitador(20, 15 * 60_000);
  // Código de devolução tem 4 dígitos: limitar tentativas por pedido.
  const limiteCodigoDevolucao = new Limitador(10, 15 * 60_000);

  const servidor = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const caminho = url.pathname;
    const metodo = req.method ?? "GET";
    const ip = ipDaRequisicao(req);
    aceitaGzip.set(res, /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? "")));
    aplicarHeadersSeguranca(req, res);
    if (metodo === "OPTIONS") {
      res.writeHead(204);
      return res.end();
    }
    if (!limiteGeral.permitir(ip))
      return responder(res, 429, { erro: "Muitas requisições, tente em instantes" });

    try {
      // ---- arquivos web ----
      if (metodo === "GET" && (caminho === "/" || caminho === "/painel")) {
        return servirHtml(req, res, "painel.html");
      }
      if (metodo === "GET" && caminho === "/plataforma") {
        return servirHtml(req, res, "plataforma.html");
      }
      if (metodo === "GET" && caminho === "/api/config-publica") {
        return responder(res, 200, {
          cadastroLojasAberto: await cadastroPublicoLojasAberto(pool),
        });
      }
      if (metodo === "GET" && caminho === "/motoboy") {
        return servirHtml(req, res, "motoboy.html");
      }
      if (metodo === "GET" && caminho === "/api/saude") {
        // Liveness rápida: responde sem tocar no banco (health check do
        // Render não acorda o Neon nem espera RTT). ?detalhe=1 também
        // testa o banco, para diagnóstico manual.
        if (url.searchParams.get("detalhe") === "1") {
          await pool.query("SELECT 1");
          return responder(res, 200, { ok: true, banco: true, ifoodLigado: ifoodLigado(), em: agora() });
        }
        return responder(res, 200, { ok: true, ifoodLigado: ifoodLigado(), em: agora() });
      }

      // ---- webhook iFood (assinatura HMAC; sem segredo = desligado) ----
      if (metodo === "POST" && caminho === "/api/ifood/webhook") {
        const segredo = process.env.IFOOD_WEBHOOK_SECRET ?? "";
        if (!segredo) {
          await registrarErroManualIfood(pool, {
            lojaId: null, operacao: "webhook", endpoint: "/api/ifood/webhook",
            metodo: "POST", statusHttp: 503, codigoErro: "webhook_sem_segredo",
            mensagemSimples: "Webhook chamado, mas IFOOD_WEBHOOK_SECRET não está no servidor (Render → Environment).",
          });
          return responder(res, 503, { erro: "Webhook não configurado" });
        }
        const bruto = await lerCorpoBruto(req);
        const assinatura = String(req.headers["x-ifood-signature"] ?? "");
        if (!assinaturaValida(bruto, assinatura, segredo)) {
          await registrarErroManualIfood(pool, {
            lojaId: null, operacao: "webhook", endpoint: "/api/ifood/webhook",
            metodo: "POST", statusHttp: 401, codigoErro: "assinatura_invalida",
            mensagemSimples: "Webhook recusado: assinatura inválida. Confira se o segredo cadastrado no portal do iFood é o mesmo do Render.",
          });
          return responder(res, 401, { erro: "Assinatura inválida" });
        }
        let payload: unknown;
        try {
          payload = JSON.parse(bruto.toString("utf8"));
        } catch {
          await registrarErroManualIfood(pool, {
            lojaId: null, operacao: "webhook", endpoint: "/api/ifood/webhook",
            metodo: "POST", statusHttp: 400, codigoErro: "json_invalido",
            mensagemSimples: "Webhook recusado: corpo não é JSON válido.",
          });
          throw new ErroValidacao("JSON inválido");
        }
        // Um evento só ou { events: [...] } (formas documentadas). Cada um
        // passa pelo MESMO caminho idempotente do polling: merchantId
        // roteia para a loja dona, loja desativada só audita, merchant
        // desconhecido é ignorado com segurança e repetição não duplica.
        const eventos = Array.isArray(payload)
          ? payload
          : Array.isArray((payload as { events?: unknown })?.events)
            ? (payload as { events: unknown[] }).events
            : [corpoObjeto(payload)];
        let falhas = 0;
        for (const evento of eventos) {
          try {
            await processarEventoIfood(pool, evento, { origem: "webhook" });
          } catch {
            falhas += 1;
          }
        }
        // Falha transitória (detalhes/API): 502 para o iFood tentar de
        // novo; o polling de 30s também pega o evento sem ack.
        if (falhas) return responder(res, 502, { ok: false, falhas });
        return responder(res, 202, { ok: true, eventos: eventos.length });
      }

      // ---- cadastro de loja nova (loja + administrador) ----
      if (metodo === "POST" && caminho === "/api/lojas/cadastro") {
        if (!(await cadastroPublicoLojasAberto(pool))) {
          return responder(res, 403, {
            erro: "Cadastro público fechado: novas lojas são criadas pelo painel da plataforma.",
          });
        }
        if (!limiteCadastro.permitir(ip)) return responder(res, 429, { erro: "Muitas tentativas" });
        const corpo = await lerCorpo(req);
        const senhaErro = senhaAceitavel(corpo.senhaAdmin);
        if (senhaErro) throw new ErroValidacao(senhaErro);
        const email = textoValido(corpo.emailAdmin, "e-mail do administrador", { max: 160 }).toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ErroValidacao("E-mail inválido");
        const [jaUsuario, jaAdminPlat] = await Promise.all([
          db.buscarUsuarioPorLogin(pool, email),
          db.buscarAdminPlataformaPorLogin(pool, email),
        ]);
        if (jaUsuario || jaAdminPlat) {
          return responder(res, 409, { erro: "Já existe conta com este e-mail" });
        }
        let merchantCadastro: string | undefined;
        if (corpo.ifoodMerchantId !== undefined) {
          merchantCadastro =
            textoValido(corpo.ifoodMerchantId, "merchantId iFood", { max: 80, obrigatorio: false }) ||
            undefined;
          if (merchantCadastro && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(merchantCadastro))
            throw new ErroValidacao("ID da loja no iFood inválido: copie o merchantId exatamente como aparece no portal.");
          if (merchantCadastro && (await db.buscarLojaIdPorMerchantId(pool, merchantCadastro)))
            return responder(res, 409, { erro: "Este merchantId já está vinculado a outra loja no RotaCerta." });
        }
        const { lojaId, admin } = await db.criarLoja(pool, {
          nomeLoja: textoValido(corpo.nomeLoja, "nome da loja", { max: 120 }),
          nomeAdmin: textoValido(corpo.nomeAdmin, "nome do administrador", { max: 120 }),
          emailAdmin: email,
          senhaAdmin: String(corpo.senhaAdmin),
          lat: numeroValido(corpo.lat, "latitude da loja", { min: -90, max: 90 }),
          lng: numeroValido(corpo.lng, "longitude da loja", { min: -180, max: 180 }),
          ifoodMerchantId: merchantCadastro,
        });
        // Login automático: quem acabou de criar a loja já entra, com a
        // mesma sessão longa "manter conectado" do login normal — recarregar
        // a página não pede senha de novo.
        const token = novoTokenSessao();
        const sessao = await db.criarSessao(pool, token, admin, {
          manterConectado: true,
          aparelhoId:
            typeof corpo.aparelhoId === "string" ? corpo.aparelhoId.slice(0, 128) : undefined,
          aparelhoNome: "Painel da loja",
        });
        await db.auditar(pool, lojaId, admin.id, "loja.criada", {});
        definirCookieSessao(req, res, token, true);
        return responder(res, 201, {
          lojaId,
          token,
          expiraEm: sessao.expiraEm,
          usuario: usuarioPublico(admin),
        });
      }

      // ---- login ----
      if (metodo === "POST" && caminho === "/api/login") {
        if (!limiteLogin.permitir(ip)) return responder(res, 429, { erro: "Muitas tentativas de login" });
        const corpo = await lerCorpo(req);
        const login = textoValido(corpo.login, "login", { max: 160 }).toLowerCase();
        const senha = typeof corpo.senha === "string" ? corpo.senha : "";
        // Consultas independentes em paralelo (banco remoto: cada ida é um
        // RTT) e scrypt assíncrono (não trava as outras requisições).
        const [bloqueado, u] = await Promise.all([
          db.loginBloqueado(pool, login, ip),
          db.buscarUsuarioPorLogin(pool, login),
        ]);
        if (bloqueado) {
          return responder(res, 429, {
            erro: "Login temporariamente bloqueado por tentativas. Tente em 15 minutos.",
          });
        }
        // Verifica mesmo sem usuário (tempo constante) e não revela se existe
        // nem se a conta está desativada.
        const ok =
          (await verificarSenhaAsync(senha, u?.senhaHash ?? HASH_DUMMY)) &&
          Boolean(u) && u!.ativo !== false;
        if (!ok || !u) {
          await Promise.all([
            db.registrarFalhaLogin(pool, login, ip),
            db.auditar(pool, u?.lojaId ?? null, null, "login.falha", {}),
          ]);
          return responder(res, 401, { erro: "Login ou senha incorretos" });
        }
        if (!u.lojaAtiva) {
          await db.auditar(pool, u.lojaId, u.id, "login.loja_desativada", {});
          return responder(res, 403, {
            erro: "Esta loja está desativada no RotaCerta. Fale com a administração da plataforma.",
          });
        }
        // "Manter conectado" é o padrão (APK sempre; painel vem marcado):
        // só expira após 30 dias SEM uso. Desmarcar = 12h sem uso e cookie
        // só da sessão do navegador (computador compartilhado).
        const manterConectado = corpo.manterConectado !== false;
        const token = novoTokenSessao();
        const [sessao] = await Promise.all([
          db.criarSessao(pool, token, u, {
            manterConectado,
            aparelhoId:
              typeof corpo.aparelhoId === "string" ? corpo.aparelhoId.slice(0, 128) : undefined,
            aparelhoNome:
              typeof corpo.aparelhoNome === "string" ? corpo.aparelhoNome.slice(0, 80) : undefined,
          }),
          db.limparFalhasLogin(pool, login, ip),
        ]);
        await db.auditar(pool, u.lojaId, u.id, "login.sucesso", {
          perfil: u.perfil,
          manterConectado,
        });
        definirCookieSessao(req, res, token, manterConectado);
        // Token também no corpo para o APK (Bearer). A web usa o cookie.
        return responder(res, 200, {
          token,
          expiraEm: sessao.expiraEm,
          sessao: {
            manterConectado,
            expiraEm: sessao.expiraEm,
            expiraAposInatividade: manterConectado ? "30 dias" : "12 horas",
          },
          usuario: usuarioPublico(u),
          trocarSenhaObrigatoria: u.senhaTemporaria === true,
        });
      }

      // ---- painel da plataforma (superadministrador) ----
      // Acesso separado das lojas: cookie próprio, tabelas próprias. Quem é
      // de uma loja NÃO entra aqui; o superadmin NÃO usa endpoints de loja.
      if (metodo === "POST" && caminho === "/api/plataforma/login") {
        if (!limiteLogin.permitir(ip)) return responder(res, 429, { erro: "Muitas tentativas de login" });
        const corpo = await lerCorpo(req);
        const login = textoValido(corpo.login, "login", { max: 160 }).toLowerCase();
        const senha = typeof corpo.senha === "string" ? corpo.senha : "";
        const chaveFalha = `plataforma:${login}`;
        const [bloqueado, admin] = await Promise.all([
          db.loginBloqueado(pool, chaveFalha, ip),
          db.buscarAdminPlataformaPorLogin(pool, login),
        ]);
        if (bloqueado) {
          return responder(res, 429, {
            erro: "Login temporariamente bloqueado por tentativas. Tente em 15 minutos.",
          });
        }
        const ok =
          (await verificarSenhaAsync(senha, admin?.senhaHash ?? HASH_DUMMY)) && Boolean(admin);
        if (!ok || !admin) {
          await Promise.all([
            db.registrarFalhaLogin(pool, chaveFalha, ip),
            db.auditar(pool, null, null, "plataforma.login_falha", {}),
          ]);
          return responder(res, 401, { erro: "Login ou senha incorretos" });
        }
        const manterConectado = corpo.manterConectado !== false;
        const token = novoTokenSessao();
        const sessao = await db.criarSessaoPlataforma(pool, token, admin, {
          manterConectado,
          aparelhoId:
            typeof corpo.aparelhoId === "string" ? corpo.aparelhoId.slice(0, 128) : undefined,
          aparelhoNome: "Painel da plataforma",
        });
        await Promise.all([
          db.limparFalhasLogin(pool, chaveFalha, ip),
          db.auditar(pool, null, admin.id, "plataforma.login_sucesso", { manterConectado }),
        ]);
        definirCookieSessao(req, res, token, manterConectado, "rotacerta_plataforma");
        return responder(res, 200, {
          token,
          expiraEm: sessao.expiraEm,
          sessao: {
            manterConectado,
            expiraEm: sessao.expiraEm,
            expiraAposInatividade: manterConectado ? "30 dias" : "12 horas",
          },
          admin: { id: admin.id, nome: admin.nome, login: admin.login },
        });
      }
      if (caminho.startsWith("/api/plataforma/")) {
        const { token: tokenPlat, viaCookie: viaCookiePlat } = tokenDaRequisicao(
          req,
          "rotacerta_plataforma",
        );
        const sessaoPlat = await db.autenticarSessaoPlataforma(pool, tokenPlat);
        if (!sessaoPlat) return responder(res, 401, { erro: "Faça login na plataforma" });
        const adminPlat = sessaoPlat.admin;
        const tokenPlatAtual = sessaoPlat.novoToken ?? tokenPlat;
        if (sessaoPlat.novoToken) {
          if (viaCookiePlat)
            definirCookieSessao(req, res, sessaoPlat.novoToken, sessaoPlat.manterConectado, "rotacerta_plataforma");
          else res.setHeader("X-RotaCerta-Novo-Token", sessaoPlat.novoToken);
        }
        res.setHeader("X-RotaCerta-Sessao-Expira", sessaoPlat.expiraEm);
        if (viaCookiePlat && metodo === "POST" && req.headers["x-rotacerta"] !== "1") {
          return responder(res, 403, { erro: "Requisição recusada (CSRF)" });
        }
        const corpo = metodo === "POST" ? await lerCorpo(req) : {};
        const confirmarSenhaPlataforma = async () => {
          if (!limiteConfirmacaoSenha.permitir(`plataforma:${adminPlat.id}`))
            throw new ErroHttp(429, "Muitas tentativas de confirmação de senha. Tente em 15 minutos.");
          if (!(await verificarSenhaAsync(String(corpo.senhaConfirmacao ?? ""), adminPlat.senhaHash))) {
            throw new ErroHttp(401, "Confirme sua senha para continuar");
          }
        };
        const validarMerchantId = async (valor: unknown): Promise<string | undefined> => {
          if (valor === undefined) return undefined;
          const merchantId = textoValido(valor, "ID da loja no iFood (merchantId)", {
            max: 80,
            obrigatorio: false,
          });
          if (!merchantId) return undefined;
          if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(merchantId))
            throw new ErroValidacao(
              "ID da loja no iFood inválido: copie o merchantId exatamente como aparece no portal.",
            );
          if (await db.buscarLojaIdPorMerchantId(pool, merchantId))
            throw new ErroHttp(409, "Este merchantId já está vinculado a outra loja no RotaCerta.");
          return merchantId;
        };
        const validarEmailAdminLoja = async (valor: unknown): Promise<string> => {
          const email = textoValido(valor, "e-mail do administrador", { max: 160 }).toLowerCase();
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ErroValidacao("E-mail inválido");
          const [jaUsuario, jaAdminPlat] = await Promise.all([
            db.buscarUsuarioPorLogin(pool, email),
            db.buscarAdminPlataformaPorLogin(pool, email),
          ]);
          if (jaUsuario || jaAdminPlat)
            throw new ErroHttp(409, "Já existe conta com este e-mail");
          return email;
        };

        if (metodo === "GET" && caminho === "/api/plataforma/estado") {
          const [lojas, cadastroAberto] = await Promise.all([
            db.listarLojasPlataforma(pool),
            cadastroPublicoLojasAberto(pool),
          ]);
          return responder(res, 200, {
            eu: { id: adminPlat.id, nome: adminPlat.nome, login: adminPlat.login },
            lojas,
            ifoodLigado: ifoodLigado(),
            cadastroPublicoLojasAberto: cadastroAberto,
          });
        }
        if (metodo === "POST" && caminho === "/api/plataforma/logout") {
          await db.revogarSessaoPlataformaPorToken(pool, tokenPlatAtual, "logout");
          limparCookieSessao(res, "rotacerta_plataforma");
          return responder(res, 200, { ok: true });
        }
        if (metodo === "POST" && caminho === "/api/plataforma/logout/todos") {
          const revogadas = await db.revogarSessoesPlataforma(pool, adminPlat.id, {
            motivo: "logout_todos_aparelhos",
          });
          await db.auditar(pool, null, adminPlat.id, "plataforma.logout_todos", { revogadas });
          limparCookieSessao(res, "rotacerta_plataforma");
          return responder(res, 200, { ok: true, revogadas });
        }
        if (metodo === "POST" && caminho === "/api/plataforma/minha-senha") {
          const senhaErro = senhaAceitavel(corpo.novaSenha);
          if (senhaErro) throw new ErroValidacao(senhaErro);
          if (!limiteConfirmacaoSenha.permitir(`plataforma:${adminPlat.id}`))
            return responder(res, 429, { erro: "Muitas tentativas. Tente em 15 minutos." });
          if (!(await verificarSenhaAsync(String(corpo.senhaAtual ?? ""), adminPlat.senhaHash))) {
            return responder(res, 401, { erro: "Senha atual incorreta" });
          }
          if (String(corpo.novaSenha) === String(corpo.senhaAtual ?? ""))
            throw new ErroValidacao("A nova senha precisa ser diferente da atual");
          await pool.query("UPDATE plataforma_admins SET senha_hash = $2 WHERE id = $1", [
            adminPlat.id,
            await hashSenhaAsync(String(corpo.novaSenha)),
          ]);
          await db.auditar(pool, null, adminPlat.id, "plataforma.senha_alterada", {});
          await db.revogarSessoesPlataforma(pool, adminPlat.id, {
            excetoFamiliaId: sessaoPlat.familiaId,
            motivo: "troca_senha",
          });
          const renovada = await db.autenticarSessaoPlataforma(pool, tokenPlatAtual, Date.now(), {
            forcarRotacaoSemGraca: true,
          });
          if (renovada?.novoToken) {
            if (viaCookiePlat)
              definirCookieSessao(req, res, renovada.novoToken, renovada.manterConectado, "rotacerta_plataforma");
            else res.setHeader("X-RotaCerta-Novo-Token", renovada.novoToken);
          }
          return responder(res, 200, { ok: true, token: renovada?.novoToken, expiraEm: renovada?.expiraEm });
        }
        // Provisionamento: criar loja já com administrador inicial e senha
        // temporária (mostrada uma única vez, troca obrigatória no 1º login).
        if (metodo === "POST" && caminho === "/api/plataforma/lojas") {
          const email = await validarEmailAdminLoja(corpo.emailAdmin);
          const merchantId = await validarMerchantId(corpo.ifoodMerchantId);
          const senhaTemporaria = gerarSenhaTemporaria();
          const { lojaId, admin } = await db.criarLoja(pool, {
            nomeLoja: textoValido(corpo.nomeLoja, "nome da loja", { max: 120 }),
            nomeAdmin: textoValido(corpo.nomeAdmin, "nome do administrador", { max: 120 }),
            emailAdmin: email,
            senhaAdmin: senhaTemporaria,
            senhaAdminTemporaria: true,
            lat: numeroValido(corpo.lat, "latitude da loja", { min: -90, max: 90 }),
            lng: numeroValido(corpo.lng, "longitude da loja", { min: -180, max: 180 }),
            ifoodMerchantId: merchantId,
          });
          await db.auditar(pool, lojaId, adminPlat.id, "plataforma.loja_criada", {
            adminLogin: email,
            merchantIdDefinido: Boolean(merchantId),
          });
          return responder(res, 201, {
            lojaId,
            administrador: { id: admin.id, nome: admin.nome, login: admin.login },
            senhaTemporaria,
            aviso: "Anote e repasse a senha temporária: ela só aparece agora e a loja troca no primeiro login.",
          });
        }
        const rotaLojaPlat = caminho.match(/^\/api\/plataforma\/lojas\/([^/]+)\/(desativar|reativar)$/);
        if (metodo === "POST" && rotaLojaPlat) {
          const [, lojaAlvoId, acao] = rotaLojaPlat;
          if (acao === "desativar") {
            if (corpo.confirmar !== true)
              throw new ErroValidacao("Confirme a desativação da loja para continuar");
            await confirmarSenhaPlataforma();
          }
          const resultado = await db.definirLojaAtiva(pool, lojaAlvoId, acao === "reativar", adminPlat);
          if (!resultado.encontrada) return responder(res, 404, { erro: "Loja não encontrada" });
          return responder(res, 200, { ok: true, ...resultado });
        }
        const rotaAdminsPlat = caminho.match(/^\/api\/plataforma\/lojas\/([^/]+)\/administradores$/);
        if (metodo === "GET" && rotaAdminsPlat) {
          const lojas = await db.listarLojasPlataforma(pool);
          const loja = lojas.find((l) => l.id === rotaAdminsPlat[1]);
          if (!loja) return responder(res, 404, { erro: "Loja não encontrada" });
          return responder(res, 200, { administradores: loja.administradores });
        }
        if (metodo === "POST" && rotaAdminsPlat) {
          const lojaAlvoId = rotaAdminsPlat[1];
          const { rows: lojaRows } = await pool.query("SELECT id FROM lojas WHERE id = $1", [lojaAlvoId]);
          if (!lojaRows.length) return responder(res, 404, { erro: "Loja não encontrada" });
          const email = await validarEmailAdminLoja(corpo.login);
          const senhaTemporaria = gerarSenhaTemporaria();
          const novoAdmin: Usuario = {
            id: novoId(),
            lojaId: lojaAlvoId,
            nome: textoValido(corpo.nome, "nome", { max: 120 }),
            login: email,
            senhaHash: await hashSenhaAsync(senhaTemporaria),
            perfil: "administrador",
            ativo: true,
            senhaTemporaria: true,
          };
          await db.emTransacao(pool, async (tx) => {
            await tx.query(
              `INSERT INTO usuarios (id, loja_id, nome, login, senha_hash, perfil, motoboy_id,
                 criado_em, ativo, senha_temporaria)
               VALUES ($1,$2,$3,$4,$5,'administrador',NULL,$6,true,true)`,
              [novoAdmin.id, lojaAlvoId, novoAdmin.nome, email, novoAdmin.senhaHash, agora()],
            );
            await db.auditar(tx, lojaAlvoId, adminPlat.id, "plataforma.admin_loja_criado", {
              adminLogin: email,
            });
          });
          return responder(res, 201, {
            administrador: { id: novoAdmin.id, nome: novoAdmin.nome, login: email },
            senhaTemporaria,
            aviso: "Anote e repasse a senha temporária: ela só aparece agora e a loja troca no primeiro login.",
          });
        }
        const rotaAdminPlat = caminho.match(
          /^\/api\/plataforma\/lojas\/([^/]+)\/administradores\/([^/]+)\/(redefinir-senha|desativar|reativar)$/,
        );
        if (metodo === "POST" && rotaAdminPlat) {
          const [, lojaAlvoId, usuarioAlvoId, acao] = rotaAdminPlat;
          const resultado = await db.emTransacao(pool, async (tx) => {
            const { rows } = await tx.query(
              `SELECT id, nome, login, ativo FROM usuarios
                WHERE id = $1 AND loja_id = $2 AND perfil = 'administrador' FOR UPDATE`,
              [usuarioAlvoId, lojaAlvoId],
            );
            const alvo = rows[0];
            if (!alvo) return null;
            if (acao === "redefinir-senha") {
              const senhaTemporaria = gerarSenhaTemporaria();
              await tx.query(
                "UPDATE usuarios SET senha_hash = $2, senha_temporaria = true WHERE id = $1",
                [usuarioAlvoId, await hashSenhaAsync(senhaTemporaria)],
              );
              const revogadas = await db.revogarSessoesDoUsuario(tx, usuarioAlvoId, {
                motivo: "senha_redefinida_plataforma",
              });
              await db.auditar(tx, lojaAlvoId, adminPlat.id, "plataforma.admin_loja_senha_redefinida", {
                adminLogin: alvo.login,
                revogadas,
              });
              return {
                administrador: { id: alvo.id, nome: alvo.nome, login: alvo.login },
                senhaTemporaria,
                aviso: "Anote e repasse a senha temporária: ela só aparece agora e a loja troca no primeiro login.",
              };
            }
            const ativar = acao === "reativar";
            await tx.query(
              "UPDATE usuarios SET ativo = $2, desativado_em = $3, desativado_por = $4 WHERE id = $1",
              [usuarioAlvoId, ativar, ativar ? null : agora(), ativar ? null : adminPlat.nome],
            );
            const revogadas = ativar
              ? 0
              : await db.revogarSessoesDoUsuario(tx, usuarioAlvoId, {
                  motivo: "admin_desativado_plataforma",
                });
            await db.auditar(
              tx,
              lojaAlvoId,
              adminPlat.id,
              ativar ? "plataforma.admin_loja_reativado" : "plataforma.admin_loja_desativado",
              { adminLogin: alvo.login, revogadas },
            );
            return {
              administrador: { id: alvo.id, nome: alvo.nome, login: alvo.login, ativo: ativar },
              revogadas,
            };
          });
          if (!resultado) return responder(res, 404, { erro: "Administrador não encontrado nesta loja" });
          return responder(res, 200, { ok: true, ...resultado });
        }
        return responder(res, 404, { erro: "Rota não encontrada" });
      }

      // ---- daqui em diante exige sessão de loja/motoboy ----
      // autenticarSessao já renova em silêncio: desliza a expiração por
      // inatividade e gira o token 1x/dia. O token novo vai no cookie (web)
      // ou no header X-RotaCerta-Novo-Token (APK) — ninguém reloga no uso
      // normal, só após 30 dias sem usar (ou 12h sem "manter conectado").
      const { token, viaCookie } = tokenDaRequisicao(req);
      const sessao = await db.autenticarSessao(pool, token);
      if (!sessao) return responder(res, 401, { erro: "Faça login" });
      const usuario = sessao.usuario;
      const tokenAtual = sessao.novoToken ?? token;
      if (sessao.novoToken) {
        if (viaCookie) definirCookieSessao(req, res, sessao.novoToken, sessao.manterConectado);
        else res.setHeader("X-RotaCerta-Novo-Token", sessao.novoToken);
      }
      res.setHeader("X-RotaCerta-Sessao-Expira", sessao.expiraEm);
      // CSRF: requisição mutante autenticada por cookie exige header próprio
      // (site malicioso não consegue mandar header customizado sem CORS).
      if (viaCookie && metodo === "POST" && req.headers["x-rotacerta"] !== "1") {
        return responder(res, 403, { erro: "Requisição recusada (CSRF)" });
      }
      // Senha temporária (gerada pela plataforma): troca obrigatória antes
      // de qualquer uso — só trocar a senha e sair são permitidos.
      if (
        usuario.senhaTemporaria === true &&
        !(metodo === "POST" && ["/api/minha-senha", "/api/logout", "/api/logout/todos"].includes(caminho))
      ) {
        return responder(res, 403, {
          erro: "Troque a senha temporária para continuar.",
          trocarSenhaObrigatoria: true,
        });
      }
      const ehLoja = usuario.perfil !== "motoboy";
      const ehAdmin = usuario.perfil === "administrador";
      const corpo = metodo === "POST" ? await lerCorpo(req) : {};
      const lojaId = usuario.lojaId;
      const naLoja = <T,>(fn: (b: Banco, tx: db.Consultavel) => Promise<T> | T, gravar = true) =>
        db.comLoja(pool, lojaId, fn, { gravar });

      // Aviso oficial ao iFood (pronto/despacho/entrega) com o token DA
      // LOJA quando ela autorizou (distribuído); sem autorização, o do
      // aplicativo (centralizado). Melhor esforço: se o iFood falhar, a
      // operação local já registrada não é desfeita — fica na auditoria.
      const avisarIfood = async (
        acao: string,
        chamada: () => Promise<unknown>,
      ): Promise<boolean> => {
        if (!ifoodLigado()) return false;
        try {
          await chamada();
          await db.auditar(pool, lojaId, usuario.id, `ifood.${acao}`, { ok: true });
          return true;
        } catch (e) {
          await registrarErroIfood(pool, e, { lojaId, contexto: { acao } });
          await db
            .auditar(pool, lojaId, usuario.id, `ifood.${acao}`, { ok: false })
            .catch(() => {});
          return false;
        }
      };

      // Aviso ao iFood em segundo plano: o despacho local já está
      // gravado e a resposta ao painel NÃO espera a latência do iFood
      // (era a lentidão percebida ao despachar). Falha fica na
      // auditoria/diagnóstico, sem desfazer a operação local.
      const avisarIfoodEmSegundoPlano = (
        acao: string,
        chamada: () => Promise<unknown>,
      ): void => {
        if (!ifoodLigado()) return;
        setImmediate(() => {
          void avisarIfood(acao, chamada).catch(() => {});
        });
      };

      if (metodo === "POST" && caminho === "/api/logout") {
        await db.revogarSessaoPorToken(pool, tokenAtual, "logout");
        limparCookieSessao(res);
        return responder(res, 200, { ok: true });
      }

      // Sair de todos os aparelhos: revoga TODAS as sessões do usuário,
      // inclusive esta (celular perdido/roubado, troca de aparelho etc.).
      if (metodo === "POST" && caminho === "/api/logout/todos") {
        const revogadas = await db.revogarSessoesDoUsuario(pool, usuario.id, {
          motivo: "logout_todos_aparelhos",
        });
        await db.auditar(pool, lojaId, usuario.id, "sessao.logout_todos", { revogadas });
        limparCookieSessao(res);
        return responder(res, 200, { ok: true, revogadas });
      }

      if (metodo === "POST" && caminho === "/api/minha-senha") {
        const senhaErro = senhaAceitavel(corpo.novaSenha);
        if (senhaErro) throw new ErroValidacao(senhaErro);
        if (!limiteConfirmacaoSenha.permitir(`usuario:${usuario.id}`))
          return responder(res, 429, { erro: "Muitas tentativas. Tente em 15 minutos." });
        if (!(await verificarSenhaAsync(String(corpo.senhaAtual ?? ""), usuario.senhaHash))) {
          return responder(res, 401, { erro: "Senha atual incorreta" });
        }
        if (String(corpo.novaSenha) === String(corpo.senhaAtual ?? ""))
          throw new ErroValidacao(
            usuario.senhaTemporaria
              ? "Escolha uma senha nova, diferente da temporária que você recebeu"
              : "A nova senha precisa ser diferente da atual",
          );
        // Hash calculado ANTES de entrar na transação/trava da loja.
        const novaSenhaHash = await hashSenhaAsync(String(corpo.novaSenha));
        await naLoja(async (b, tx) => {
          const eu = b.usuarios.find((x) => x.id === usuario.id)!;
          eu.senhaHash = novaSenhaHash;
          eu.senhaTemporaria = false;
          await db.auditar(tx, lojaId, usuario.id, "usuario.senha_alterada", {});
        });
        // Trocar a senha derruba as outras sessões na hora e gira o token
        // desta sem janela de graça (o antigo morre imediatamente), sem
        // obrigar quem acabou de provar a senha a relogar.
        await db.revogarSessoesDoUsuario(pool, usuario.id, {
          excetoFamiliaId: sessao.familiaId,
          motivo: "troca_senha",
        });
        const renovada = await db.autenticarSessao(pool, tokenAtual, Date.now(), {
          forcarRotacaoSemGraca: true,
        });
        if (renovada?.novoToken) {
          if (viaCookie) definirCookieSessao(req, res, renovada.novoToken, renovada.manterConectado);
          else res.setHeader("X-RotaCerta-Novo-Token", renovada.novoToken);
        }
        return responder(res, 200, {
          ok: true,
          token: renovada?.novoToken,
          expiraEm: renovada?.expiraEm,
        });
      }

      // ---- estado geral (painel) ----
      if (metodo === "GET" && caminho === "/api/estado") {
        if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
        const enxuto = req.headers["x-rotacerta-estado"] === "2";
        // Consultas independentes em paralelo (antes: 3 idas sequenciais
        // ao banco remoto antes mesmo de carregar o estado).
        const [conexaoDistribuida, sincronizacaoIfood, diagnosticoIfood] =
          await Promise.all([
            db.statusConexaoIfoodLoja(pool, lojaId),
            db.statusSincronizacaoIfood(pool, lojaId),
            // Diagnóstico técnico (erros recentes sanitizados) só para o
            // administrador; despachante vê só o status simples.
            ehAdmin
              ? db.listarErrosIntegracaoIfood(pool, lojaId, 20).catch(() => [])
              : Promise.resolve([]),
          ]);
        const estado = await naLoja((b) => {
          db.garantirDiarias(b);
          // Agregados do histórico inteiro (só no v2): a tela mostra os
          // mesmos saldos/caixa de sempre sem baixar todas as linhas.
          const resumo = enxuto
            ? (() => {
                const saldoPorMotoboy: Record<string, number> = {};
                const rotasPorMotoboy: Record<string, number> = {};
                const caixaPorMotoboy: Record<string, number> = {};
                for (const l of b.lancamentos) {
                  saldoPorMotoboy[l.motoboyId] = (saldoPorMotoboy[l.motoboyId] ?? 0) + l.valor;
                  if (l.tipo === "taxa_entrega")
                    rotasPorMotoboy[l.motoboyId] = (rotasPorMotoboy[l.motoboyId] ?? 0) + 1;
                }
                for (const p of b.pedidos) {
                  if (p.motoboyId && p.valorRecebido)
                    caixaPorMotoboy[p.motoboyId] =
                      (caixaPorMotoboy[p.motoboyId] ?? 0) + p.valorRecebido;
                }
                return {
                  saldoTotal: Object.values(saldoPorMotoboy).reduce((a, v) => a + v, 0),
                  saldoPorMotoboy,
                  rotasPorMotoboy,
                  caixaPorMotoboy,
                };
              })()
            : undefined;
          return {
            eu: usuarioPublico(usuario),
            loja: b.loja,
            motoboys: b.motoboys.map(motoboyPublico),
            pedidos: (enxuto
              ? b.pedidos.filter(
                  (p) =>
                    (!["entregue", "cancelado", "devolvido"].includes(p.status) &&
                      !p.conclusaoIfood && !p.encerramentoManual) ||
                    p.pagamentoRotaCancelada?.status === "pendente",
                )
              : b.pedidos
            ).map(pedidoParaLoja),
            tabela: b.tabelas[b.tabelas.length - 1],
            lancamentos: enxuto ? ultimosPorMotoboy(b.lancamentos, 30) : b.lancamentos,
            solicitacoes: enxuto
              ? b.solicitacoes.filter(solicitacaoRecente)
              : b.solicitacoes,
            mensagens: enxuto ? ultimosPorMotoboy(b.mensagens, 100) : b.mensagens,
            ...(resumo ? { resumo } : {}),
            usuarios: ehAdmin ? b.usuarios.map(usuarioPublico) : [],
            ifoodLigado: ifoodLigado(),
            // Página de Configurações: status (sem valores de segredo),
            // merchantId desta loja e URL do webhook para o portal iFood.
            integracaoIfood: {
              ...statusIntegracaoIfood(),
              merchantId: b.loja.ifoodMerchantId ?? "",
              webhookUrl: `${urlPublica(req)}/api/ifood/webhook`,
              // Autorização distribuída desta loja (só status, nunca token).
              distribuido: conexaoDistribuida,
              // Última verificação/pedido/erro da ingestão (polling/webhook).
              sincronizacao: sincronizacaoIfood,
              diagnostico: diagnosticoIfood,
            },
          };
        });
        return responder(res, 200, estado);
      }

      // ---- loja aberta/fechada, tabela, usuários da loja ----
      if (metodo === "POST" && caminho === "/api/loja/aberta") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const loja = await naLoja(async (b, tx) => {
          b.loja.aberta = corpo.aberta === true;
          await db.auditar(tx, lojaId, usuario.id, b.loja.aberta ? "loja.abriu" : "loja.fechou", {});
          return b.loja;
        });
        return responder(res, 200, { loja });
      }
      if (metodo === "POST" && caminho === "/api/loja/localizacao") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const lat = numeroValido(corpo.lat, "latitude da loja", { min: -90, max: 90 });
        const lng = numeroValido(corpo.lng, "longitude da loja", { min: -180, max: 180 });
        const loja = await naLoja(async (b, tx) => {
          b.loja.lat = lat;
          b.loja.lng = lng;
          await db.auditar(tx, lojaId, usuario.id, "loja.localizacao_alterada", { lat, lng });
          return b.loja;
        });
        return responder(res, 200, { loja });
      }
      // ---- configurações da loja e integração iFood (administrador) ----
      if (metodo === "POST" && caminho === "/api/loja/configuracoes") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        let nome: string | undefined;
        let merchantId: string | undefined;
        if (corpo.nome !== undefined)
          nome = textoValido(corpo.nome, "nome da loja", { max: 120 });
        if (corpo.ifoodMerchantId !== undefined) {
          merchantId = textoValido(corpo.ifoodMerchantId, "ID da loja no iFood (merchantId)", {
            max: 80,
            obrigatorio: false,
          });
          if (merchantId && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(merchantId))
            throw new ErroValidacao(
              "ID da loja no iFood inválido: copie o merchantId exatamente como aparece no portal.",
            );
          if (merchantId) {
            const dona = await db.buscarLojaIdPorMerchantId(pool, merchantId);
            if (dona && dona !== lojaId)
              return responder(res, 409, {
                erro: "Este merchantId já está vinculado a outra loja no RotaCerta.",
              });
          }
        }
        const loja = await naLoja(async (b, tx) => {
          if (nome !== undefined) b.loja.nome = nome;
          if (merchantId !== undefined)
            b.loja.ifoodMerchantId = merchantId || undefined;
          await db.auditar(tx, lojaId, usuario.id, "loja.configuracoes_alteradas", {
            nomeAlterado: nome !== undefined,
            merchantIdDefinido: Boolean(b.loja.ifoodMerchantId),
          });
          return b.loja;
        });
        return responder(res, 200, { loja });
      }
      if (metodo === "POST" && caminho === "/api/ifood/testar-conexao") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const resultado = await testarConexaoIfood();
        if (!resultado.ok && resultado.diagnostico) {
          await registrarErroManualIfood(pool, {
            lojaId,
            operacao: resultado.diagnostico.operacao,
            endpoint: resultado.diagnostico.endpoint,
            metodo: resultado.diagnostico.metodo,
            statusHttp: resultado.diagnostico.statusHttp,
            codigoErro: resultado.diagnostico.codigoErro,
            mensagemIfood: resultado.diagnostico.mensagemIfood,
            mensagemSimples: resultado.mensagem,
            contexto: { ...resultado.diagnostico.contexto, origem: "testar_conexao" },
          });
        }
        // Multi-loja: não revelar merchantId/nome de lojas já vinculadas
        // a OUTRA loja do RotaCerta. A descoberta continua para IDs ainda
        // não vinculados e para o merchantId desta própria loja.
        const { rows: vinculadas } = await pool.query(
          "SELECT id, ifood_merchant_id FROM lojas WHERE ifood_merchant_id IS NOT NULL",
        );
        const deOutraLoja = new Set(
          vinculadas.filter((l) => l.id !== lojaId).map((l) => l.ifood_merchant_id),
        );
        const lojasVisiveis = resultado.lojasAutorizadas.filter((l) => !deOutraLoja.has(l.id));
        await db.auditar(pool, lojaId, usuario.id, "ifood.teste_conexao", {
          ligado: resultado.ligado,
          ok: resultado.ok,
          lojasAutorizadas: lojasVisiveis.length,
        });
        const { diagnostico: _diag, ...publico } = resultado;
        return responder(res, 200, { ...publico, lojasAutorizadas: lojasVisiveis });
      }
      // Loja já conectada (Distribuído): verificar a sincronização com o
      // token DELA — sem o teste centralizado que só gera erro confuso.
      // Confirma token válido + merchantId entre as lojas autorizadas.
      if (metodo === "POST" && caminho === "/api/ifood/verificar-sincronizacao") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const conexao = await db.statusConexaoIfoodLoja(pool, lojaId);
        if (!conexao.conectado && !conexao.precisaReconectar)
          return responder(res, 400, {
            ok: false,
            erro: "Esta loja ainda não conectou pelo fluxo Distribuído. Use “Conectar loja ao iFood”.",
          });
        try {
          const token = await tokenDaLoja(pool, lojaId);
          if (!token) throw new ErroIfood("autenticacao", 401, undefined, {
            operacao: "refresh_token", codigoErro: "sem_token_loja",
            mensagemIfood: "Loja sem token de acesso disponível.",
          });
          const lojasAutorizadas = await listarLojasAutorizadasIfood(token);
          const merchantAtual = await naLoja((b) => b.loja.ifoodMerchantId ?? "", false);
          const sincronizacao = await db.statusSincronizacaoIfood(pool, lojaId);
          const merchantOk = !merchantAtual ||
            lojasAutorizadas.some((l) => l.id === merchantAtual);
          if (!merchantOk) {
            await registrarErroManualIfood(pool, {
              lojaId, operacao: "listar_lojas",
              endpoint: "/merchant/v1.0/merchants", metodo: "GET",
              statusHttp: 403, codigoErro: "merchant_nao_autorizado",
              mensagemSimples: "A autorização desta loja não cobre o merchantId vinculado. Reconecte logado na loja certa do Portal do Parceiro.",
              contexto: { origem: "verificar_sincronizacao", lojasAutorizadas: lojasAutorizadas.length },
            });
          }
          await db.auditar(pool, lojaId, usuario.id, "ifood.verificar_sincronizacao", {
            ok: merchantOk, lojasAutorizadas: lojasAutorizadas.length,
          });
          return responder(res, 200, {
            ok: merchantOk,
            sincronizacao,
            mensagem: merchantOk
              ? "Sincronização verificada: o acesso desta loja está válido e o merchantId vinculado está entre as lojas autorizadas. Pedidos novos são consultados a cada ~30s."
              : "O acesso está válido, mas o merchantId vinculado não está entre as lojas autorizadas por esta conexão. Reconecte logado na loja certa do Portal do Parceiro.",
          });
        } catch (e) {
          await registrarErroIfood(pool, e, {
            lojaId, contexto: { origem: "verificar_sincronizacao" },
          });
          return responder(res, 200, {
            ok: false,
            sincronizacao: await db.statusSincronizacaoIfood(pool, lojaId),
            mensagem: mensagemSimplesErroIfood(e),
          });
        }
      }
      // Botão "Atualizar pedidos": verificação imediata no iFood, além do
      // ciclo automático de 30s. Respeita intervalo oficial/backoff no
      // sincronizador e não duplica (mesmo caminho idempotente).
      if (metodo === "POST" && caminho === "/api/ifood/atualizar-pedidos") {
        if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
        if (!limiteAtualizarPedidos.permitir(lojaId))
          return responder(res, 429, {
            erro: "Muitas atualizações seguidas. Aguarde alguns segundos — os pedidos também chegam sozinhos a cada ~30s.",
          });
        if (!ifoodLigado())
          return responder(res, 400, {
            erro: "Integração iFood desligada no servidor; não há pedidos para consultar.",
          });
        const resumo = await sincronizador.atualizarManual(lojaId);
        const sincronizacao = await db.statusSincronizacaoIfood(pool, lojaId);
        await db.auditar(pool, lojaId, usuario.id, "ifood.atualizar_pedidos_manual", {
          pulado: resumo.pulado === true,
          eventos: resumo.eventos,
          processados: resumo.processados,
          falhas: resumo.falhas,
        });
        const mensagem = resumo.pulado
          ? resumo.aguardarMs
            ? `Acabamos de consultar o iFood. Aguarde ${Math.ceil(resumo.aguardarMs / 1000)}s para consultar de novo (limite do iFood).`
            : "Já existe uma consulta em andamento; a tela atualiza em instantes."
          : resumo.falhas > 0 && resumo.lojasConsultadas === 0
            ? "A consulta ao iFood está em espera após uma falha recente; nova tentativa automática em instantes. Veja Configurações → Diagnóstico."
            : resumo.falhas > 0
              ? "Consultei o iFood, mas parte da consulta falhou. Veja Configurações → Diagnóstico da integração."
              : resumo.processados > 0
                ? `Pedidos atualizados: ${resumo.processados} novidade(s) do iFood.`
                : "Pedidos atualizados: nenhuma novidade no iFood agora.";
        return responder(res, 200, {
          ok: resumo.falhas === 0,
          resumo,
          sincronizacao,
          atualizadoEm: agora(),
          mensagem,
        });
      }
      // ---- autorização iFood distribuída (cada loja autoriza a sua) ----
      // Fluxo oficial: gerar userCode -> dono autoriza no Portal do
      // Parceiro e recebe um authorizationCode -> cola aqui -> servidor
      // troca por access+refresh token da loja (refresh cifrado no banco).
      // Verifier e tokens nunca aparecem em resposta, log ou auditoria.
      if (metodo === "POST" && caminho === "/api/ifood/conectar/iniciar") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        if (!limiteIfoodIniciar.permitir(lojaId))
          return responder(res, 429, { erro: "Muitas tentativas de conexão. Aguarde um pouco." });
        if (!ifoodLigado())
          return responder(res, 400, {
            erro: "Credenciais do aplicativo ainda não estão no servidor (IFOOD_CLIENT_ID e IFOOD_CLIENT_SECRET no Environment do Render).",
          });
        let vinculo;
        try {
          vinculo = await solicitarCodigoVinculoIfood();
        } catch (e) {
          await registrarErroIfood(pool, e, { lojaId });
          const recusado = e instanceof ErroIfood && e.status !== undefined && e.status < 500;
          await db.auditar(pool, lojaId, usuario.id, "ifood.conexao_iniciar_falha", {
            recusado,
          });
          return responder(res, recusado ? 400 : 502, {
            erro: recusado
              ? "O iFood recusou gerar o código de vínculo. Confira se as credenciais no Render são do aplicativo Distribuído."
              : "O iFood não respondeu ao gerar o código de vínculo. Tente de novo em instantes.",
          });
        }
        const expiraEm = new Date(Date.now() + vinculo.expiresIn * 1000).toISOString();
        await db.salvarAutorizacaoPendenteIfood(pool, lojaId, {
          userCode: vinculo.userCode,
          verifier: vinculo.authorizationCodeVerifier,
          expiraEm,
          criadoPor: usuario.id,
        });
        await db.auditar(pool, lojaId, usuario.id, "ifood.conexao_iniciada", {});
        return responder(res, 200, {
          userCode: vinculo.userCode,
          verificationUrl: vinculo.verificationUrl,
          verificationUrlComplete: vinculo.verificationUrlComplete,
          expiraEm,
          expiresIn: vinculo.expiresIn,
          mensagem:
            "Abra o link, entre no Portal do Parceiro logado como a loja, " +
            "autorize o aplicativo e copie o código de autorização que o " +
            "portal mostrar. Depois cole o código aqui — ele vale por " +
            `${Math.max(1, Math.round(vinculo.expiresIn / 60))} minutos.`,
        });
      }
      if (metodo === "POST" && caminho === "/api/ifood/conectar/concluir") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        if (!limiteIfoodConcluir.permitir(lojaId))
          return responder(res, 429, { erro: "Muitas tentativas. Aguarde um pouco." });
        const codigo = textoValido(corpo.authorizationCode, "código de autorização", {
          max: 200,
        });
        const pendente = await db.buscarAutorizacaoPendenteIfood(pool, lojaId);
        if (!pendente || new Date(pendente.expiraEm).getTime() <= Date.now()) {
          await db.apagarAutorizacaoPendenteIfood(pool, lojaId);
          return responder(res, 400, {
            erro: "O código de vínculo expirou (vale 10 minutos). Toque em “Conectar loja ao iFood” para gerar um novo e autorize de novo no portal.",
          });
        }
        let tokens;
        try {
          tokens = await trocarCodigoAutorizacaoIfood(codigo, pendente.verifier);
        } catch (e) {
          await registrarErroIfood(pool, e, { lojaId });
          const recusado = e instanceof ErroIfood && e.status !== undefined && e.status < 500;
          await db.auditar(pool, lojaId, usuario.id, "ifood.conexao_concluir_falha", {
            recusado,
          });
          return responder(res, recusado ? 400 : 502, {
            erro: recusado
              ? "O iFood recusou esse código de autorização. Confira se copiou o código inteiro do Portal do Parceiro e se ele ainda está dentro do prazo; se precisar, gere um código novo."
              : "O iFood não respondeu ao concluir a autorização. Tente de novo em instantes.",
          });
        }
        await db.apagarAutorizacaoPendenteIfood(pool, lojaId);
        if (!tokens.refreshToken) {
          // A documentação promete refresh token, mas não lista o campo da
          // resposta. Sem ele não há como manter a loja conectada.
          await db.auditar(pool, lojaId, usuario.id, "ifood.conexao_sem_refresh", {});
          return responder(res, 502, {
            erro: "O iFood autorizou, mas não devolveu o token de renovação (refresh token), então não deu para manter a loja conectada. Tente conectar de novo; se repetir, avise o suporte com o horário da tentativa.",
          });
        }
        // Descobre qual(is) loja(s) do iFood essa autorização cobre.
        let lojasAutorizadas: { id: string; nome: string }[] = [];
        try {
          lojasAutorizadas = await listarLojasAutorizadasIfood(tokens.accessToken);
        } catch (e) {
          await registrarErroIfood(pool, e, {
            lojaId, contexto: { origem: "conectar_concluir" },
          });
          lojasAutorizadas = [];
        }
        const merchantAtual = await naLoja((b) => b.loja.ifoodMerchantId ?? "", false);
        let merchantVinculado = "";
        let precisaEscolherLoja = false;
        let conflitoMerchant = false;
        const candidata =
          lojasAutorizadas.length === 1
            ? lojasAutorizadas[0]
            : lojasAutorizadas.find((l) => l.id === merchantAtual);
        if (candidata) {
          const dona = await db.buscarLojaIdPorMerchantId(pool, candidata.id);
          if (!dona || dona === lojaId) merchantVinculado = candidata.id;
          else conflitoMerchant = true;
        } else if (lojasAutorizadas.length > 1) {
          precisaEscolherLoja = true;
        }
        await db.salvarConexaoIfood(pool, lojaId, {
          refreshToken: tokens.refreshToken,
          merchantId: merchantVinculado || null,
        });
        if (merchantVinculado) await db.definirMerchantIdLoja(pool, lojaId, merchantVinculado);
        guardarAccessTokenLoja(lojaId, tokens.accessToken, tokens.expiresIn, tokens.refreshToken);
        await db.auditar(pool, lojaId, usuario.id, "ifood.conectado", {
          merchantVinculado: Boolean(merchantVinculado),
          lojasAutorizadas: lojasAutorizadas.length,
          precisaEscolherLoja,
          conflitoMerchant,
        });
        return responder(res, 200, {
          ok: true,
          conectado: true,
          merchantId: merchantVinculado || merchantAtual,
          lojasAutorizadas,
          precisaEscolherLoja,
          mensagem: conflitoMerchant
            ? "Loja autorizada no iFood, mas esse merchantId já está vinculado a outra loja no RotaCerta. Confira se autorizou logado na loja certa do Portal do Parceiro."
            : precisaEscolherLoja
              ? "Loja autorizada no iFood. A autorização cobre mais de uma loja: escolha abaixo qual delas é esta loja do RotaCerta."
              : merchantVinculado
                ? "Loja conectada ao iFood e merchantId vinculado automaticamente. Os pedidos desta loja passam a usar a autorização dela."
                : "Loja conectada ao iFood. Não consegui confirmar o merchantId agora; ele pode ser preenchido no campo acima.",
        });
      }
      if (metodo === "POST" && caminho === "/api/ifood/conectar/escolher-loja") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        if (!limiteIfoodConcluir.permitir(lojaId))
          return responder(res, 429, { erro: "Muitas tentativas. Aguarde um pouco." });
        const merchantId = textoValido(corpo.merchantId, "ID da loja no iFood (merchantId)", {
          max: 80,
        });
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(merchantId))
          throw new ErroValidacao("ID da loja no iFood inválido.");
        const token = await tokenDaLoja(pool, lojaId).catch(() => null);
        if (!token)
          return responder(res, 400, {
            erro: "Esta loja ainda não está conectada ao iFood. Use “Conectar loja ao iFood” primeiro.",
          });
        const lojasAutorizadas = await listarLojasAutorizadasIfood(token).catch(
          async (e) => {
            await registrarErroIfood(pool, e, {
              lojaId, contexto: { origem: "escolher_loja" },
            });
            return null;
          },
        );
        if (!lojasAutorizadas)
          return responder(res, 502, { erro: "O iFood não respondeu ao listar as lojas autorizadas." });
        if (!lojasAutorizadas.some((l) => l.id === merchantId))
          return responder(res, 400, {
            erro: "Essa loja não está entre as autorizadas por esta conexão. Escolha uma da lista.",
          });
        const dona = await db.buscarLojaIdPorMerchantId(pool, merchantId);
        if (dona && dona !== lojaId)
          return responder(res, 409, {
            erro: "Este merchantId já está vinculado a outra loja no RotaCerta.",
          });
        await db.definirMerchantIdLoja(pool, lojaId, merchantId);
        await db.auditar(pool, lojaId, usuario.id, "ifood.merchant_vinculado", {});
        return responder(res, 200, {
          ok: true,
          conectado: true,
          merchantId,
          mensagem: "MerchantId vinculado. Esta loja do RotaCerta agora representa a loja escolhida no iFood.",
        });
      }
      if (metodo === "POST" && caminho === "/api/ifood/desconectar") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const existia = await db.apagarConexaoIfood(pool, lojaId);
        esquecerTokenLoja(lojaId);
        await db.auditar(pool, lojaId, usuario.id, "ifood.desconectado", { existia });
        return responder(res, 200, {
          ok: true,
          conectado: false,
          mensagem: existia
            ? "Loja desconectada do iFood: os tokens foram apagados. O merchantId foi mantido para reconectar depois sem redescobrir o ID. Para revogar de verdade, o dono também pode remover o aplicativo no Portal do Parceiro."
            : "Esta loja já não estava conectada ao iFood.",
        });
      }
      if (metodo === "POST" && caminho === "/api/tabela") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        if (
          !Array.isArray(corpo.faixas) || corpo.faixas.length > 20 ||
          !Array.isArray(corpo.regioes) || corpo.regioes.length > 50
        ) {
          throw new ErroValidacao("Tabela inválida");
        }
        const tabela = await naLoja(async (b, tx) => {
          const t = dom.atualizarTabela(b, corpo.faixas as never, corpo.regioes as never);
          await db.auditar(tx, lojaId, usuario.id, "tabela.alterada", { versao: t.versao });
          return t;
        });
        return responder(res, 200, { tabela });
      }
      if (metodo === "POST" && caminho === "/api/usuarios") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        // Senha temporária digitada por quem cadastra (campo no formulário);
        // troca obrigatória no 1º login.
        const senhaTemporaria = senhaTemporariaDigitada(corpo.senhaTemporaria);
        const perfil = opcaoValida(corpo.perfil, "perfil", ["administrador", "despachante"] as const);
        const login = textoValido(corpo.login, "login", { max: 160 }).toLowerCase();
        const [jaUsuario, jaAdminPlat] = await Promise.all([
          db.buscarUsuarioPorLogin(pool, login),
          db.buscarAdminPlataformaPorLogin(pool, login),
        ]);
        if (jaUsuario || jaAdminPlat) {
          return responder(res, 409, { erro: "Já existe conta com este login" });
        }
        const senhaHash = await hashSenhaAsync(senhaTemporaria);
        const novo = await naLoja(async (b, tx) => {
          const u: Usuario = {
            id: novoId(),
            lojaId,
            nome: textoValido(corpo.nome, "nome", { max: 120 }),
            login,
            senhaHash,
            perfil,
            ativo: true,
            senhaTemporaria: true,
          };
          b.usuarios.push(u);
          await db.auditar(tx, lojaId, usuario.id, "usuario.criado", { perfil });
          return usuarioPublico(u);
        });
        return responder(res, 201, {
          usuario: novo,
          aviso: "Usuário criado com a senha temporária digitada; a pessoa troca no primeiro login.",
        });
      }

      // ---- sessões e contas (administrador) ----
      // Ações raras e sensíveis (desativar conta, exportar dados) pedem a
      // senha do administrador de novo — confirmação pontual, sem atrapalhar
      // o fluxo diário (despachar, decidir pagamento, tabela não pedem).
      const confirmarSenhaAdmin = async () => {
        if (!limiteConfirmacaoSenha.permitir(`usuario:${usuario.id}`))
          throw new ErroHttp(429, "Muitas tentativas de confirmação de senha. Tente em 15 minutos.");
        if (!(await verificarSenhaAsync(String(corpo.senhaConfirmacao ?? ""), usuario.senhaHash))) {
          throw new ErroHttp(401, "Confirme sua senha para continuar");
        }
      };
      if (metodo === "GET" && caminho === "/api/usuarios") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const [usuarios, sessoes] = await Promise.all([
          naLoja((b) => b.usuarios.map(usuarioPublico), false),
          db.listarSessoesDaLoja(pool, lojaId),
        ]);
        return responder(res, 200, {
          usuarios: usuarios.map((u) => ({
            ...u,
            sessoesAtivas: sessoes.filter((s) => s.usuarioId === u.id).length,
            ultimoUsoEm:
              sessoes.find((s) => s.usuarioId === u.id)?.ultimoUsoEm ?? null,
          })),
          sessoes,
        });
      }
      const rotaUsuarioAdmin = caminho.match(
        /^\/api\/usuarios\/([^/]+)\/(desativar|reativar|redefinir-senha|sessoes\/encerrar)$/,
      );
      if (metodo === "POST" && rotaUsuarioAdmin) {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const [, alvoId, acao] = rotaUsuarioAdmin;
        if (acao === "desativar") await confirmarSenhaAdmin();
        const resultado = await naLoja(async (b, tx) => {
          const alvo = b.usuarios.find((x) => x.id === alvoId);
          if (!alvo) throw new dom.ErroDominio("Usuário não encontrado");
          if (acao === "redefinir-senha") {
            if (alvo.id === usuario.id) {
              throw new dom.ErroDominio("Para trocar a sua própria senha, use a troca de senha da sua conta");
            }
            const senhaTemporaria = senhaTemporariaDigitada(corpo.senhaTemporaria);
            alvo.senhaHash = await hashSenhaAsync(senhaTemporaria);
            alvo.senhaTemporaria = true;
            const revogadas = await db.revogarSessoesDoUsuario(tx, alvo.id, {
              motivo: "senha_redefinida_admin",
            });
            await db.auditar(tx, lojaId, usuario.id, "usuario.senha_redefinida", {
              usuarioId: alvo.id,
              perfil: alvo.perfil,
              revogadas,
            });
            return {
              usuario: usuarioPublico(alvo),
              revogadas,
              aviso: "Senha resetada para a temporária digitada; as sessões caíram e a pessoa troca no próximo login.",
            };
          }
          if (acao === "desativar") {
            if (alvo.id === usuario.id) {
              throw new dom.ErroDominio("Você não pode desativar a própria conta");
            }
            if (
              alvo.perfil === "administrador" &&
              b.usuarios.filter((x) => x.perfil === "administrador" && x.ativo !== false)
                .length <= 1
            ) {
              throw new dom.ErroDominio("A loja precisa de ao menos um administrador ativo");
            }
            alvo.ativo = false;
            alvo.desativadoEm = agora();
            alvo.desativadoPor = usuario.nome;
            const m = alvo.motoboyId
              ? b.motoboys.find((x) => x.id === alvo.motoboyId)
              : undefined;
            if (m) {
              m.desativado = true;
              m.desativadoEm = alvo.desativadoEm;
              m.desativadoPor = usuario.nome;
              m.ativoHoje = false;
              m.status = "offline";
            }
            const revogadas = await db.revogarSessoesDoUsuario(tx, alvo.id, {
              motivo: "usuario_desativado",
            });
            await db.auditar(tx, lojaId, usuario.id, "usuario.desativado", {
              usuarioId: alvo.id,
              perfil: alvo.perfil,
              revogadas,
            });
            return { usuario: usuarioPublico(alvo), revogadas };
          }
          if (acao === "reativar") {
            alvo.ativo = true;
            alvo.desativadoEm = undefined;
            alvo.desativadoPor = undefined;
            const m = alvo.motoboyId
              ? b.motoboys.find((x) => x.id === alvo.motoboyId)
              : undefined;
            if (m) {
              m.desativado = false;
              m.desativadoEm = undefined;
              m.desativadoPor = undefined;
              m.ativoHoje = false;
              m.status = "offline";
            }
            await db.auditar(tx, lojaId, usuario.id, "usuario.reativado", {
              usuarioId: alvo.id,
              perfil: alvo.perfil,
            });
            return { usuario: usuarioPublico(alvo), revogadas: 0 };
          }
          const revogadas = await db.revogarSessoesDoUsuario(tx, alvo.id, {
            motivo: "encerrada_pelo_administrador",
          });
          await db.auditar(tx, lojaId, usuario.id, "sessao.encerradas_admin", {
            usuarioId: alvo.id,
            revogadas,
          });
          return { usuario: usuarioPublico(alvo), revogadas };
        });
        if (alvoId === usuario.id && acao === "sessoes/encerrar") limparCookieSessao(res);
        return responder(res, 200, { ok: true, ...resultado });
      }
      const rotaMotoboyAdmin = caminho.match(
        /^\/api\/motoboys\/([^/]+)\/(desativar|reativar|redefinir-senha|sessoes\/encerrar)$/,
      );
      if (metodo === "POST" && rotaMotoboyAdmin) {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const [, motoboyId, acao] = rotaMotoboyAdmin;
        if (acao === "desativar") await confirmarSenhaAdmin();
        const resultado = await naLoja(async (b, tx) => {
          const m = b.motoboys.find((x) => x.id === motoboyId);
          if (!m) throw new dom.ErroDominio("Motoboy não encontrado");
          const alvo = b.usuarios.find((x) => x.motoboyId === motoboyId);
          if (acao === "redefinir-senha") {
            if (!alvo) throw new dom.ErroDominio("Este motoboy não tem conta de acesso para redefinir");
            const senhaTemporaria = senhaTemporariaDigitada(corpo.senhaTemporaria);
            alvo.senhaHash = await hashSenhaAsync(senhaTemporaria);
            alvo.senhaTemporaria = true;
            const revogadas = await db.revogarSessoesDoUsuario(tx, alvo.id, {
              motivo: "senha_redefinida_admin",
            });
            await db.auditar(tx, lojaId, usuario.id, "motoboy.senha_redefinida", {
              motoboyId,
              revogadas,
            });
            return {
              motoboy: motoboyPublico(m),
              login: alvo.login,
              revogadas,
              aviso: "Senha resetada para a temporária digitada; as sessões caíram e o motoboy troca no próximo login.",
            };
          }
          if (acao === "desativar") {
            m.desativado = true;
            m.desativadoEm = agora();
            m.desativadoPor = usuario.nome;
            m.ativoHoje = false;
            m.status = "offline";
            if (alvo) {
              alvo.ativo = false;
              alvo.desativadoEm = m.desativadoEm;
              alvo.desativadoPor = usuario.nome;
            }
            const revogadas = alvo
              ? await db.revogarSessoesDoUsuario(tx, alvo.id, {
                  motivo: "motoboy_desativado",
                })
              : 0;
            await db.auditar(tx, lojaId, usuario.id, "motoboy.desativado", {
              motoboyId,
              revogadas,
            });
            return { motoboy: motoboyPublico(m), revogadas };
          }
          if (acao === "reativar") {
            m.desativado = false;
            m.desativadoEm = undefined;
            m.desativadoPor = undefined;
            m.ativoHoje = false;
            m.status = "offline";
            if (alvo) {
              alvo.ativo = true;
              alvo.desativadoEm = undefined;
              alvo.desativadoPor = undefined;
            }
            await db.auditar(tx, lojaId, usuario.id, "motoboy.reativado", { motoboyId });
            return { motoboy: motoboyPublico(m), revogadas: 0 };
          }
          const revogadas = alvo
            ? await db.revogarSessoesDoUsuario(tx, alvo.id, {
                motivo: "encerrada_pelo_administrador",
              })
            : 0;
          await db.auditar(tx, lojaId, usuario.id, "sessao.encerradas_admin", {
            motoboyId,
            revogadas,
          });
          return { motoboy: motoboyPublico(m), revogadas };
        });
        return responder(res, 200, { ok: true, ...resultado });
      }

      // ---- motoboys ----
      if (metodo === "POST" && caminho === "/api/motoboys") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        // Senha temporária digitada por quem cadastra (campo "Senha
        // temporária" no formulário); o motoboy troca pela dele no 1º login.
        const senhaTemporaria = senhaTemporariaDigitada(corpo.senhaTemporaria);
        const telefone = textoValido(corpo.telefone, "telefone (login do motoboy)", { max: 20 }).replace(/\D/g, "");
        if (telefone.length < 10 || telefone.length > 13) {
          throw new ErroValidacao("Telefone inválido: digite o telefone do motoboy com DDD (é o login dele no app)");
        }
        const cpf = String(corpo.cpf ?? "").replace(/\D/g, "");
        if (cpf && cpf.length !== 11) throw new ErroValidacao("CPF inválido: confira o campo CPF (11 dígitos) ou deixe em branco");
        const [jaTelefone, jaPlatTelefone] = await Promise.all([
          db.buscarUsuarioPorLogin(pool, telefone),
          db.buscarAdminPlataformaPorLogin(pool, telefone),
        ]);
        if (jaTelefone || jaPlatTelefone) {
          return responder(res, 409, { erro: "Já existe conta com este telefone" });
        }
        const senhaHash = await hashSenhaAsync(senhaTemporaria);
        const motoboy = await naLoja(async (b, tx) => {
          const m: Banco["motoboys"][number] = {
            id: novoId(),
            nome: textoValido(corpo.nome, "nome do motoboy", { max: 120 }),
            telefone,
            placa: textoValido(corpo.placa, "placa", { max: 10, obrigatorio: false }).toUpperCase(),
            cpf,
            ativoHoje: false,
            status: "offline",
            ordemFila: b.motoboys.length + 1,
            diaria: numeroValido(corpo.diaria ?? 80, "diária", { min: 0, max: 100_000 }),
          };
          b.motoboys.push(m);
          b.usuarios.push({
            id: novoId(),
            lojaId,
            nome: m.nome,
            login: telefone,
            senhaHash,
            perfil: "motoboy",
            motoboyId: m.id,
            ativo: true,
            senhaTemporaria: true,
          });
          await db.auditar(tx, lojaId, usuario.id, "motoboy.criado", { motoboyId: m.id });
          return motoboyPublico(m);
        });
        return responder(res, 201, {
          motoboy,
          login: telefone,
          aviso: "Motoboy cadastrado com a senha temporária digitada; ele troca no primeiro login.",
        });
      }
      const rotaAtivo = caminho.match(/^\/api\/motoboys\/([^/]+)\/ativo$/);
      if (metodo === "POST" && rotaAtivo) {
        if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
        const motoboy = await naLoja(async (b, tx) => {
          const m = dom.definirAtivoHoje(b, rotaAtivo[1], corpo.ativo === true, usuario.nome);
          await db.auditar(tx, lojaId, usuario.id, "motoboy.escala", { motoboyId: m.id, ativo: m.ativoHoje });
          return motoboyPublico(m);
        });
        return responder(res, 200, { motoboy });
      }
      const rotaDiaria = caminho.match(/^\/api\/motoboys\/([^/]+)\/diaria$/);
      if (metodo === "POST" && rotaDiaria) {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const motoboy = await naLoja(async (b, tx) => {
          const m = dom.alterarDiariaMotoboy(
            b,
            rotaDiaria[1],
            numeroValido(corpo.diaria, "diária", { min: 0, max: 100_000 }),
            usuario.nome,
          );
          await db.auditar(tx, lojaId, usuario.id, "motoboy.diaria_alterada", { motoboyId: m.id, diaria: m.diaria });
          return motoboyPublico(m);
        });
        return responder(res, 200, { motoboy });
      }

      // ---- pedidos ----
      const validarNovoPedido = (c: Record<string, unknown>): dom.NovoPedido => ({
        codigo: textoValido(c.codigo, "código do pedido", { max: 32 }),
        localizador:
          c.localizador === undefined
            ? undefined
            : textoValido(c.localizador, "localizador", { max: 64, obrigatorio: false }) || undefined,
        cliente: textoValido(c.cliente, "cliente", { max: 120 }),
        itensResumo: textoValido(c.itensResumo, "itens", { max: 500, obrigatorio: false }),
        endereco: textoValido(c.endereco, "endereço", { max: 300, obrigatorio: false }),
        bairro: textoValido(c.bairro, "bairro", { max: 80, obrigatorio: false }),
        lat: numeroValido(c.lat, "latitude", { min: -90, max: 90 }),
        lng: numeroValido(c.lng, "longitude", { min: -180, max: 180 }),
        pagamento: opcaoValida(c.pagamento, "pagamento", ["online", "dinheiro", "maquininha"] as const),
        trocoPara:
          c.trocoPara === undefined || c.trocoPara === null
            ? undefined
            : Math.round(numeroValido(c.trocoPara, "troco para", { min: 0, max: 100_000 }) * 100) / 100,
        valorPedido:
          Math.round(numeroValido(c.valorPedido ?? 0, "valor do pedido", { min: 0, max: 1_000_000 }) * 100) / 100,
        temBebida: typeof c.temBebida === "boolean" ? c.temBebida : undefined,
        observacaoCliente: textoValido(c.observacaoCliente, "observação do cliente", {
          max: 500,
          obrigatorio: false,
        }),
        // Pedido manual: código que o cliente informa na entrega, se a
        // loja quiser conferir localmente (guardado cifrado, sem tela).
        codigoClienteEsperado:
          c.codigoClienteEsperado === undefined || c.codigoClienteEsperado === ""
            ? undefined
            : dom.codigoEntregaValido(
                textoValido(c.codigoClienteEsperado, "código do cliente", { max: 32 }),
              ),
      });
      // Itens estruturados do pedido iFood para o cancelamento com
      // seleção: usa os guardados na ingestão; pedido antigo sem itens
      // busca os detalhes oficiais uma vez e persiste. Falha vira lista
      // vazia + diagnóstico (o modal avisa; nunca inventa item).
      const itensDoPedidoIfood = async (
        pedidoId: string,
        ifoodOrderId: string,
        guardados: ItemPedidoIfood[] | undefined,
      ): Promise<ItemPedidoIfood[]> => {
        if (guardados && guardados.length) return guardados;
        try {
          const detalhes = await detalhesPedidoDaLoja(pool, lojaId, ifoodOrderId);
          const itens = extrairItensIfood(detalhes);
          if (itens.length) {
            await naLoja((b) => {
              const p = b.pedidos.find((x) => x.id === pedidoId);
              if (p) p.itensIfood = itens;
            });
          }
          return itens;
        } catch (e) {
          await registrarErroIfood(pool, e, { lojaId, contexto: { origem: "itens_cancelamento" } });
          return [];
        }
      };
      if (metodo === "POST" && caminho === "/api/pedidos") {
        if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
        const pedido = await naLoja((b) => pedidoParaLoja(dom.criarPedido(b, validarNovoPedido(corpo))));
        return responder(res, 201, { pedido });
      }
      if (metodo === "POST" && caminho === "/api/pedidos/simulado") {
        if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
        // Simulador é só desenvolvimento/demonstração: em produção
        // hospedada fica desligado mesmo se a variável estiver ligada
        // (a aplicação já lê os pedidos reais do iFood).
        if (PRODUCAO || (process.env.SEED_DEMO !== "1" && process.env.PERMITIR_SIMULADOR !== "1")) {
          return responder(res, 403, { erro: "Simulador desligado neste ambiente" });
        }
        const pedido = await naLoja((b) => pedidoParaLoja(dom.criarPedido(b, pedidoSimulado())));
        return responder(res, 201, { pedido });
      }
      if (metodo === "POST" && caminho === "/api/despachar") {
        if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
        const pedidoIds = listaIdsValida(corpo.pedidoIds, "pedidos");
        const motoboyId = textoValido(corpo.motoboyId, "motoboy", { max: 64 });
        const { pedidos, orderIdsIfood } = await naLoja(async (b, tx) => {
          const despachados = dom.despachar(b, pedidoIds, motoboyId);
          await db.auditar(tx, lojaId, usuario.id, "pedidos.despachados", {
            motoboyId,
            codigos: despachados.map((p) => p.codigo),
          });
          return {
            pedidos: despachados.map(pedidoParaLoja),
            orderIdsIfood: despachados
              .map((p) => p.ifoodOrderId)
              .filter((x): x is string => Boolean(x)),
          };
        });
        // Dispatch oficial por pedido do iFood, com o token da loja, em
        // SEGUNDO PLANO: a resposta ao painel sai assim que o despacho
        // local grava, sem somar a latência do iFood (clique repetido
        // não duplica: o pedido já saiu do estado despachável).
        for (const orderId of orderIdsIfood) {
          avisarIfoodEmSegundoPlano("dispatch", () =>
            despacharDaLoja(pool, lojaId, orderId),
          );
        }
        return responder(res, 200, {
          pedidos,
          ifoodAviso: !orderIdsIfood.length
            ? "sem_pedidos_ifood"
            : ifoodLigado()
              ? "pendente"
              : "desligado",
        });
      }
      const rotaPedido = caminho.match(/^\/api\/pedidos\/([^/]+)\/([a-z-]+)$/);
      if (metodo === "POST" && rotaPedido) {
        const [, id, acao] = rotaPedido;
        // Cancelamento é decisão SÓ da loja (administrador/despachante):
        // motoboy nunca solicita — nem iFood, nem manual/local, nem
        // consulta motivos. Garantido no servidor, não só escondendo botão.
        if (
          usuario.perfil === "motoboy" &&
          ["cancelar", "motivos-cancelamento", "decidir-pagamento-cancelamento", "encerrar-preso"].includes(acao)
        ) {
          return responder(res, 403, {
            erro: "Só a loja pode solicitar o cancelamento de um pedido. Fale com a loja pelo chat.",
          });
        }
        if (acao === "encerrar-preso" && ehLoja) {
          // Saída manual de emergência: pedido despachado preso já
          // concluído/cancelado fora do app. Exige confirmação
          // explícita, encerra só localmente (sem chamar o iFood),
          // taxa uma vez e auditoria completa.
          if (corpo.confirmar !== true)
            return responder(res, 400, {
              erro: "Confirme o encerramento manual: use só se o pedido já foi concluído ou cancelado fora do app.",
            });
          const pedido = await naLoja(async (b, tx) => {
            const p = dom.encerrarPedidoPreso(b, id, usuario.nome);
            await db.auditar(tx, lojaId, usuario.id, "pedido.encerramento_manual", {
              codigo: p.codigo, statusAnterior: p.encerramentoManual?.statusAnterior,
            });
            return pedidoParaLoja(p);
          });
          return responder(res, 200, {
            pedido, removerDaTela: true,
            mensagem: "Pedido encerrado manualmente e removido da fila.",
          });
        }
        if (acao === "pronto" && ehLoja) {
          const { pedido, ifoodOrderId } = await naLoja((b) => {
            const p = dom.marcarPronto(b, id);
            return { pedido: pedidoParaLoja(p), ifoodOrderId: p.ifoodOrderId };
          });
          if (ifoodOrderId) {
            avisarIfoodEmSegundoPlano("ready_to_pickup", () =>
              marcarProntoDaLoja(pool, lojaId, ifoodOrderId),
            );
          }
          return responder(res, 200, {
            pedido,
            ifoodAviso: !ifoodOrderId
              ? "sem_pedidos_ifood"
              : ifoodLigado()
                ? "pendente"
                : "desligado",
          });
        }
        if (acao === "editar" && ehLoja) {
          const mudancas: { observacaoLoja?: string; temBebida?: boolean } = {};
          if (corpo.observacaoLoja !== undefined)
            mudancas.observacaoLoja = textoValido(corpo.observacaoLoja, "observação", {
              max: 500,
              obrigatorio: false,
            });
          if (corpo.temBebida !== undefined) {
            if (typeof corpo.temBebida !== "boolean") throw new ErroValidacao("temBebida inválido");
            mudancas.temBebida = corpo.temBebida;
          }
          return responder(res, 200, {
            pedido: await naLoja((b) => pedidoParaLoja(dom.editarAntesDoDespacho(b, id, mudancas, usuario.nome))),
          });
        }
        if (acao === "motivos-cancelamento" && ehLoja) {
          const alvo = await naLoja(
            (b) => b.pedidos.find((p) => p.id === id) ?? null,
            false,
          );
          if (!alvo) return responder(res, 404, { erro: "Pedido não encontrado" });
          if (!alvo.ifoodOrderId)
            return responder(res, 200, { ifood: false, motivos: [], itens: [] });
          if (["entregue", "cancelado", "devolvido", "devolucao_pendente"].includes(alvo.status))
            return responder(res, 409, {
              erro: "Este pedido já foi encerrado e não pode mais ser cancelado.",
            });
          try {
            const motivos = await motivosCancelamentoDaLoja(pool, lojaId, alvo.ifoodOrderId);
            const itens = motivos.some((m) => m.exigeItens)
              ? await itensDoPedidoIfood(alvo.id, alvo.ifoodOrderId, alvo.itensIfood)
              : (alvo.itensIfood ?? []);
            return responder(res, 200, {
              ifood: true,
              motivos,
              itens,
              mensagem: motivos.length
                ? "Escolha o motivo do cancelamento. O iFood ainda precisa confirmar."
                : "O iFood não oferece cancelamento para este pedido agora (pode ter passado do prazo ou já estar em andamento). Trate pelo Gestor se precisar.",
            });
          } catch (e) {
            await registrarErroIfood(pool, e, {
              lojaId, contexto: { pedidoCodigo: alvo.codigo },
            });
            return responder(res, 502, { erro: mensagemSimplesErroIfood(e) });
          }
        }
        if (acao === "cancelar" && ehLoja) {
          const alvo = await naLoja(
            (b) => b.pedidos.find((p) => p.id === id) ?? null,
            false,
          );
          if (!alvo) return responder(res, 404, { erro: "Pedido não encontrado" });
          if (!alvo.ifoodOrderId) {
            // Pedido manual/local: cancela aqui mesmo, como antes.
            const pedido = await naLoja(async (b, tx) => {
              const p = dom.cancelarPedido(b, id, usuario.nome);
              await db.auditar(tx, lojaId, usuario.id, "pedido.cancelado", { codigo: p.codigo, status: p.status });
              return pedidoParaLoja(p);
            });
            return responder(res, 200, {
              pedido,
              cancelamento: { status: "confirmado", mensagem: "Pedido cancelado." },
            });
          }
          // Pedido do iFood: cancelar SÓ pela API oficial, com motivo
          // válido para este pedido. Antes o botão cancelava só local —
          // o iFood nunca era avisado e o pedido continuava válido lá.
          if (["entregue", "cancelado", "devolvido", "devolucao_pendente"].includes(alvo.status))
            return responder(res, 409, {
              erro: "Este pedido já foi encerrado e não pode mais ser cancelado.",
            });
          if (["solicitado", "aguardando_cliente"].includes(alvo.cancelamentoIfood?.status ?? ""))
            return responder(res, 409, {
              erro: "Já existe um cancelamento em andamento para este pedido no iFood. Aguarde o resultado — a tela atualiza sozinha.",
            });
          const codigoMotivo = textoValido(corpo.motivoCodigo, "motivo do cancelamento", {
            max: 32,
          });
          let motivos;
          try {
            motivos = await motivosCancelamentoDaLoja(pool, lojaId, alvo.ifoodOrderId);
          } catch (e) {
            await registrarErroIfood(pool, e, {
              lojaId, contexto: { pedidoCodigo: alvo.codigo },
            });
            return responder(res, 502, { erro: mensagemSimplesErroIfood(e) });
          }
          const motivo = motivos.find((m) => m.codigo === codigoMotivo);
          if (!motivo) {
            await registrarErroManualIfood(pool, {
              lojaId, operacao: "solicitar_cancelamento",
              endpoint: "/order/v1.0/orders/{id}/requestCancellation",
              metodo: "POST", statusHttp: 400,
              codigoErro: motivos.length ? "motivo_invalido" : "sem_motivos_disponiveis",
              mensagemSimples: motivos.length
                ? "Motivo de cancelamento não está entre os válidos para este pedido."
                : "O iFood não oferece cancelamento para este pedido agora.",
              contexto: { pedidoCodigo: alvo.codigo },
            });
            return responder(res, 409, {
              erro: motivos.length
                ? "Esse motivo não vale para este pedido agora. Abra o cancelamento de novo e escolha um dos motivos da lista."
                : "O iFood não oferece cancelamento para este pedido agora (pode ter passado do prazo ou já estar em andamento). Trate pelo Gestor se precisar.",
            });
          }
          // Seleção de itens: obrigatória quando o motivo exige (ex.:
          // 503) ou quando a tela reenvia após um 400 pedindo itens.
          // Validada no servidor contra os itens reais do pedido —
          // item de outro pedido, duplicado ou quantidade inválida
          // nunca chega ao iFood.
          const brutoItens = Array.isArray(corpo.itensSelecionados)
            ? corpo.itensSelecionados : null;
          let itensSelecionados: ItemPedidoIfood[] = [];
          if (motivo.exigeItens || (brutoItens && brutoItens.length)) {
            const itensPedido = await itensDoPedidoIfood(
              alvo.id, alvo.ifoodOrderId, alvo.itensIfood,
            );
            if (!brutoItens || !brutoItens.length) {
              return responder(res, 400, {
                erro: "Este motivo exige selecionar os itens do pedido a cancelar. Marque ao menos um item e solicite de novo.",
                exigeItens: true,
                itens: itensPedido,
              });
            }
            if (brutoItens.length > 100)
              return responder(res, 400, { erro: "Itens selecionados demais para este pedido.", exigeItens: true, itens: itensPedido });
            const vistos = new Set<string>();
            for (const bruto of brutoItens) {
              const sel = (bruto && typeof bruto === "object")
                ? bruto as Record<string, unknown> : {};
              const chaveSel = String(sel.uniqueId ?? sel.id ?? "").trim();
              const item = itensPedido.find(
                (i) => chaveSel && (i.uniqueId === chaveSel || i.id === chaveSel),
              );
              if (!item) {
                return responder(res, 400, {
                  erro: "Um dos itens selecionados não pertence a este pedido. Atualize os pedidos e selecione de novo.",
                  exigeItens: true, itens: itensPedido,
                });
              }
              const chaveItem = item.uniqueId ?? item.id ?? item.nome;
              if (vistos.has(chaveItem))
                return responder(res, 400, { erro: "Item selecionado em duplicidade.", exigeItens: true, itens: itensPedido });
              vistos.add(chaveItem);
              const quantidade = sel.quantidade === undefined
                ? item.quantidade : Number(sel.quantidade);
              if (!Number.isFinite(quantidade) || quantidade <= 0 || quantidade > item.quantidade) {
                return responder(res, 400, {
                  erro: `Quantidade inválida para o item "${item.nome}": o pedido tem ${item.quantidade}.`,
                  exigeItens: true, itens: itensPedido,
                });
              }
              itensSelecionados.push({ ...item, quantidade });
            }
          }
          let statusHttp: number;
          try {
            ({ statusHttp } = await solicitarCancelamentoDaLoja(
              pool, lojaId, alvo.ifoodOrderId, motivo.codigo,
              itensSelecionados.length
                ? itensSelecionados.map((i) => ({
                    id: i.id, uniqueId: i.uniqueId, externalCode: i.externalCode,
                    quantity: i.quantidade, index: i.indice,
                  }))
                : undefined,
            ));
          } catch (e) {
            await registrarErroIfood(pool, e, {
              lojaId,
              contexto: {
                pedidoCodigo: alvo.codigo, motivoCodigo: motivo.codigo,
                itensSelecionados: itensSelecionados.length,
              },
            });
            await db.auditar(pool, lojaId, usuario.id, "pedido.cancelamento_ifood_falha", {
              codigo: alvo.codigo, motivoCodigo: motivo.codigo,
              itensSelecionados: itensSelecionados.length,
            }).catch(() => {});
            const recusado = e instanceof ErroIfood && e.status !== undefined && e.status < 500;
            return responder(res, recusado ? 400 : 502, {
              erro: mensagemSimplesErroIfood(e),
              // 400 pedindo itens: o modal revela a seleção e reenvia.
              ...(erroPedeItensCancelamento(e)
                ? {
                    exigeItens: true,
                    itens: await itensDoPedidoIfood(alvo.id, alvo.ifoodOrderId, alvo.itensIfood),
                  }
                : {}),
            });
          }
          if (statusHttp === 204) {
            // Documentado: nenhuma política de cancelamento para o pedido.
            await registrarErroManualIfood(pool, {
              lojaId, operacao: "solicitar_cancelamento",
              endpoint: "/order/v1.0/orders/{id}/requestCancellation",
              metodo: "POST", statusHttp: 204,
              codigoErro: "sem_politica_cancelamento",
              mensagemSimples: "O iFood respondeu que não há política de cancelamento para este pedido (204).",
              contexto: { pedidoCodigo: alvo.codigo, motivoCodigo: motivo.codigo },
            });
            const pedido = await naLoja(async (b, tx) => {
              const p = b.pedidos.find((x) => x.id === id)!;
              p.cancelamentoIfood = {
                status: "recusado",
                codigoMotivo: motivo.codigo,
                motivo: motivo.descricao,
                ...(itensSelecionados.length ? { itensSelecionados } : {}),
                solicitadoEm: agora(),
                solicitadoPor: usuario.nome,
                atualizadoEm: agora(),
                mensagem: "O iFood não permite cancelar este pedido pela API agora. Trate pelo Gestor se precisar.",
              };
              await db.auditar(tx, lojaId, usuario.id, "pedido.cancelamento_ifood_recusado", {
                codigo: p.codigo, motivoCodigo: motivo.codigo, statusHttp,
              });
              return pedidoParaLoja(p);
            });
            return responder(res, 409, {
              erro: "O iFood não permite cancelar este pedido pela API agora. Trate pelo Gestor se precisar.",
              pedido,
            });
          }
          // 202 = solicitação aceita, ainda NÃO cancelado. O status local
          // só muda quando o evento CANCELLED chegar (polling/webhook);
          // se vier CANCELLATION_REQUEST_FAILED, a tela mostra a recusa.
          const pedido = await naLoja(async (b, tx) => {
            const p = b.pedidos.find((x) => x.id === id)!;
            p.cancelamentoIfood = {
              status: "solicitado",
              codigoMotivo: motivo.codigo,
              motivo: motivo.descricao,
              ...(itensSelecionados.length ? { itensSelecionados } : {}),
              solicitadoEm: agora(),
              solicitadoPor: usuario.nome,
              atualizadoEm: agora(),
              mensagem:
                "Cancelamento solicitado ao iFood. Aguardando a confirmação — o pedido só cancela quando o iFood confirmar.",
            };
            await db.auditar(tx, lojaId, usuario.id, "pedido.cancelamento_ifood_solicitado", {
              codigo: p.codigo, motivoCodigo: motivo.codigo, status: p.status,
              itensSelecionados: itensSelecionados.length,
            });
            return pedidoParaLoja(p);
          });
          return responder(res, 202, {
            pedido,
            cancelamento: {
              status: "solicitado",
              mensagem:
                "Solicitação de cancelamento enviada ao iFood. Aguarde a confirmação — a tela atualiza sozinha quando o iFood responder.",
            },
          });
        }
        if (acao === "decidir-pagamento-cancelamento") {
          if (!ehAdmin)
            return responder(res, 403, { erro: "Só administrador decide o pagamento da rota cancelada" });
          const opcao = opcaoValida(corpo.opcao, "opção", ["integral", "parcial", "nenhum"] as const);
          const pedido = await naLoja(async (b, tx) => {
            const p = dom.decidirPagamentoRotaCancelada(b, id, opcao, usuario.nome);
            await db.auditar(tx, lojaId, usuario.id, "rota_cancelada.decisao", {
              codigo: p.codigo,
              opcao,
              valorPago: p.pagamentoRotaCancelada?.valorPago,
            });
            return pedidoParaLoja(p);
          });
          return responder(res, 200, { pedido });
        }
        if (acao === "gerar-codigo-devolucao" && ehLoja) {
          return responder(res, 200, {
            pedido: await naLoja((b) => pedidoParaLoja(dom.gerarCodigoDevolucao(b, id))),
          });
        }
        if (acao === "aprovar-localizacao" && ehLoja) {
          const pedido = await naLoja(async (b, tx) => {
            const p = dom.aprovarLocalizacaoErrada(b, id, corpo.aprovar === true, usuario.nome);
            await db.auditar(tx, lojaId, usuario.id, "localizacao.decisao", {
              codigo: p.codigo,
              aprovada: corpo.aprovar === true,
            });
            return pedidoParaLoja(p);
          });
          return responder(res, 200, { pedido });
        }
        if (usuario.perfil === "motoboy" && usuario.motoboyId) {
          const meuId = usuario.motoboyId;
          if (acao === "confirmar-entrega") {
            const codigoBruto = textoValido(corpo.codigoCliente, "código do cliente", { max: 32 });
            const gps =
              corpo.gps && typeof corpo.gps === "object"
                ? {
                    lat: numeroValido((corpo.gps as Record<string, unknown>).lat, "latitude", { min: -90, max: 90 }),
                    lng: numeroValido((corpo.gps as Record<string, unknown>).lng, "longitude", { min: -180, max: 180 }),
                  }
                : undefined;
            const valorRecebido =
              corpo.valorRecebido === undefined || corpo.valorRecebido === null
                ? undefined
                : numeroValido(corpo.valorRecebido, "valor recebido", { min: 0, max: 100_000 });

            // 1) Prepara: pedido em rota com este motoboy, formato do
            // código e bloqueio temporário. Grava já (ex.: bloqueio
            // vencido zerando o contador).
            const preparo = await naLoja((b) => {
              const { pedido: p, codigo } = dom.prepararConfirmacaoEntrega(b, id, meuId, codigoBruto);
              return {
                codigo,
                ifoodOrderId: p.ifoodOrderId,
                codigoEsperado: p.codigoClienteEsperado,
              };
            });
            const { codigo } = preparo;

            // Tentativa recusada: grava em transação PRÓPRIA (não se perde
            // no rollback do erro) e audita sem o código digitado.
            const registrarRecusa = async (origem: "ifood" | "local") =>
              naLoja(async (b, tx) => {
                const r = dom.registrarTentativaCodigoRecusada(b, id);
                const p = b.pedidos.find((x) => x.id === id)!;
                await db.auditar(tx, lojaId, usuario.id, "pedido.codigo_entrega_recusado", {
                  codigo: p.codigo, origem, tentativas: r.tentativas,
                  bloqueado: Boolean(r.bloqueadoAte),
                });
                return r;
              });
            const mensagemRecusa = (origem: "ifood" | "local", bloqueadoAte?: string) =>
              bloqueadoAte
                ? "Código recusado. Muitas tentativas neste pedido: aguarde 15 min ou fale com a loja pelo chat."
                : origem === "ifood"
                  ? "Código recusado pelo iFood. Confira o código com o cliente e tente novamente — o pedido continua em rota."
                  : "Código incorreto. Confira o código com o cliente e tente novamente — o pedido continua em rota.";

            // 2) Quem valida: pedido iFood -> o iFood, com EXATAMENTE o
            // código digitado (nunca o localizador). Só entrega/lança a
            // taxa se o iFood aceitar. Manual com código cadastrado ->
            // conferência local. Manual sem código -> prova interna.
            if (preparo.ifoodOrderId) {
              if (!ifoodLigado()) {
                return responder(res, 503, {
                  erro: "A integração com o iFood está desligada no servidor, então não consigo validar o código agora. O pedido continua em rota — fale com a loja.",
                });
              }
              try {
                await confirmarEntregaDaLoja(pool, lojaId, preparo.ifoodOrderId, codigo);
              } catch (e) {
                // Pedido JÁ CONCLUÍDO no iFood (concluído no Gestor, por
                // timeout ou outro caminho): o iFood recusa o código —
                // inclusive com 400 — mas isso NÃO é código errado.
                // Confere os detalhes primeiro: se concluiu, reconcilia
                // na hora, sai da tela do motoboy e não conta tentativa.
                let conferenciaFalhou = false;
                {
                  // Evidência de pedido já terminal: status nos
                  // detalhes (quando a API manda — a lista oficial de
                  // campos pode não trazer status) OU recusa por
                  // inelegibilidade/estado (404/409/412) OU mensagem
                  // de já concluído/verificado. Sem evidência e sem
                  // conseguir conferir, NÃO chamamos de código errado.
                  let jaConcluido = false;
                  const erroVerify = e as { status?: number; codigoErro?: string; mensagemIfood?: string };
                  const textoErro = `${erroVerify.codigoErro ?? ""} ${erroVerify.mensagemIfood ?? ""}`.toLowerCase();
                  if (
                    [404, 409, 412].includes(erroVerify.status ?? 0) ||
                    /already|concluded|delivered|verified|já conclu|ja conclu|finalizad/.test(textoErro)
                  ) jaConcluido = true;
                  if (!jaConcluido) {
                    try {
                      const detalhes = (await detalhesPedidoDaLoja(
                        pool, lojaId, preparo.ifoodOrderId,
                      )) as Record<string, unknown> | null;
                      const st = String(
                        detalhes?.orderStatus ?? detalhes?.status ?? detalhes?.state ??
                        (detalhes?.delivery as Record<string, unknown> | undefined)?.status ?? "",
                      ).toUpperCase();
                      jaConcluido = ["CONCLUDED", "DELIVERED", "CON", "DLV", "CANCELLED", "CAN"].includes(st);
                      if (!st) {
                        await db.auditar(pool, lojaId, usuario.id, "ifood.reconciliacao_sem_remocao", {
                          orderId: preparo.ifoodOrderId, origem: "confirmar_entrega",
                          statusDetalhes: null,
                          camposDetalhes: detalhes ? Object.keys(detalhes).slice(0, 40) : [],
                        }).catch(() => {});
                      }
                    } catch { conferenciaFalhou = true; }
                  }
                  if (jaConcluido) {
                    const pedido = await naLoja(async (b, tx) => {
                      const p = dom.concluirPedidoIfood(b, id);
                      if (!p.codigoClienteDigitado) p.codigoClienteDigitado = codigo;
                      if (valorRecebido !== undefined && p.valorRecebido === undefined)
                        p.valorRecebido = Math.round(valorRecebido * 100) / 100;
                      await db.auditar(tx, lojaId, usuario.id, "pedido.entregue", {
                        codigo: p.codigo, reconciliadoIfood: true,
                      });
                      return pedidoParaMotoboy(p);
                    });
                    await db.auditar(pool, lojaId, usuario.id, "ifood.verify_delivery_code", {
                      ok: true, reconciliado: true,
                    }).catch(() => {});
                    return responder(res, 200, {
                      pedido, ifoodAvisado: true, jaConcluidoNoIfood: true,
                      removerDaTela: true,
                      mensagem: "Este pedido já estava concluído no iFood. Ele foi removido da sua tela — boa rota!",
                    });
                  }
                }
                if (conferenciaFalhou && (e as { status?: number }).status !== 422) {
                  await registrarErroIfood(pool, e, {
                    lojaId, contexto: { origem: "confirmar_entrega", conferenciaFalhou: true },
                  });
                  return responder(res, 502, {
                    erro: "Não consegui confirmar com o iFood se este pedido já foi concluído, então não vou tratar como código errado. O pedido continua em rota — tente de novo em instantes ou peça para a loja verificar.",
                  });
                }
                if (erroCodigoEntregaRecusado(e)) {
                  const r = await registrarRecusa("ifood");
                  await registrarErroIfood(pool, e, {
                    lojaId, tentativa: r.tentativas,
                    contexto: { origem: "confirmar_entrega", tentativas: r.tentativas },
                  });
                  return responder(res, 422, {
                    erro: mensagemRecusa("ifood", r.bloqueadoAte),
                    tentativasCodigo: r.tentativas,
                    ...(r.bloqueadoAte ? { bloqueadoAte: r.bloqueadoAte } : {}),
                  });
                }
                // API fora/token/estado inválido: NÃO entrega, NÃO conta
                // como código errado. Diagnóstico sanitizado + mensagem
                // específica para o motoboy tentar de novo/falar com a loja.
                await registrarErroIfood(pool, e, {
                  lojaId, contexto: { origem: "confirmar_entrega" },
                });
                await db.auditar(pool, lojaId, usuario.id, "ifood.verify_delivery_code", {
                  ok: false,
                }).catch(() => {});
                return responder(res, 502, {
                  erro: `${mensagemSimplesErroIfood(e)} O pedido continua em rota — tente novamente ou fale com a loja pelo chat.`,
                });
              }
              await db.auditar(pool, lojaId, usuario.id, "ifood.verify_delivery_code", {
                ok: true,
              }).catch(() => {});
            } else if (preparo.codigoEsperado && codigo !== preparo.codigoEsperado) {
              const r = await registrarRecusa("local");
              return responder(res, 422, {
                erro: mensagemRecusa("local", r.bloqueadoAte),
                tentativasCodigo: r.tentativas,
                ...(r.bloqueadoAte ? { bloqueadoAte: r.bloqueadoAte } : {}),
              });
            }

            // 3) Validado: conclui localmente e lança a taxa uma vez.
            // Se o evento CONCLUDED chegou no meio, concluirEntregaLocal
            // é idempotente (já entregue = não lança de novo).
            const pedido = await naLoja(async (b, tx) => {
              const p = dom.concluirEntregaLocal(b, id, meuId, codigo, gps, valorRecebido);
              await db.auditar(tx, lojaId, usuario.id, "pedido.entregue", {
                codigo: p.codigo,
                distanciaM: p.distanciaConfirmacaoM ?? null,
                validacao: preparo.ifoodOrderId ? "ifood" : "local",
              });
              return pedidoParaMotoboy(p);
            });
            return responder(res, 200, {
              pedido,
              ifoodAvisado: Boolean(preparo.ifoodOrderId),
              removerDaTela: true,
              mensagem: "Entrega confirmada. Boa rota!",
            });
          }
          if (acao === "confirmar-devolucao") {
            if (!limiteCodigoDevolucao.permitir(`${usuario.id}:${id}`))
              return responder(res, 429, {
                erro: "Muitas tentativas de código de devolução. Fale com a loja pelo chat e tente em 15 minutos.",
              });
            const codigo = textoValido(corpo.codigo, "código de devolução", { max: 16 });
            return responder(res, 200, {
              pedido: await naLoja((b) => pedidoParaMotoboy(dom.confirmarDevolucao(b, id, meuId, codigo))),
            });
          }
          if (acao === "localizacao-errada") {
            const lat = numeroValido(corpo.lat, "latitude", { min: -90, max: 90 });
            const lng = numeroValido(corpo.lng, "longitude", { min: -180, max: 180 });
            return responder(res, 200, {
              pedido: await naLoja((b) => pedidoParaMotoboy(dom.relatarLocalizacaoErrada(b, id, meuId, lat, lng))),
            });
          }
        }
        return responder(res, 403, { erro: "Ação não permitida para este perfil" });
      }

      // ---- visão do motoboy (só os dados dele, só da loja dele) ----
      if (metodo === "GET" && caminho === "/api/meu") {
        if (usuario.perfil !== "motoboy" || !usuario.motoboyId) {
          return responder(res, 403, { erro: "Só motoboy" });
        }
        const id = usuario.motoboyId;
        const enxuto = req.headers["x-rotacerta-estado"] === "2";
        const meu = await naLoja((b) => {
          db.garantirDiarias(b);
          const eu = b.motoboys.find((m) => m.id === id);
          if (!eu) throw new ErroHttp(404, "Motoboy não encontrado");
          const meusLancamentos = b.lancamentos.filter((l) => l.motoboyId === id);
          return {
            loja: { nome: b.loja.nome, lat: b.loja.lat, lng: b.loja.lng },
            eu: motoboyPublico(eu),
            pedidos: b.pedidos
              .filter(
                (p) =>
                  p.motoboyId === id &&
                  !p.conclusaoIfood && !p.encerramentoManual &&
                  (["despachado", "devolucao_pendente"].includes(p.status) ||
                    p.pagamentoRotaCancelada?.status === "pendente"),
              )
              .sort((a, c) => (a.ordemEntrega ?? 99) - (c.ordemEntrega ?? 99))
              .map(pedidoParaMotoboy),
            tabela: b.tabelas[b.tabelas.length - 1],
            // v2: extrato/chat recentes + total de entregas agregado
            // (saldo já era agregado). Sem o header, histórico completo.
            lancamentos: enxuto ? meusLancamentos.slice(-100) : meusLancamentos,
            entregasTotal: meusLancamentos.filter((l) => l.tipo === "taxa_entrega").length,
            saldo: dom.saldoMotoboy(b, id),
            solicitacoes: b.solicitacoes.filter(
              (s) => s.motoboyId === id && (!enxuto || solicitacaoRecente(s)),
            ),
            mensagens: (() => {
              const minhas = b.mensagens.filter((m) => m.motoboyId === id);
              return enxuto ? minhas.slice(-100) : minhas;
            })(),
          };
        });
        return responder(res, 200, meu);
      }
      if (metodo === "POST" && caminho === "/api/meu/reordenar") {
        if (!usuario.motoboyId) return responder(res, 403, { erro: "Só motoboy" });
        const ids = listaIdsValida(corpo.pedidoIds, "pedidos");
        await naLoja((b) => dom.reordenarEntregas(b, usuario.motoboyId!, ids));
        return responder(res, 200, { ok: true });
      }
      if (metodo === "POST" && caminho === "/api/meu/localizacao") {
        if (!usuario.motoboyId) return responder(res, 403, { erro: "Só motoboy" });
        const lat = numeroValido(corpo.lat, "latitude", { min: -90, max: 90 });
        const lng = numeroValido(corpo.lng, "longitude", { min: -180, max: 180 });
        await naLoja((b) => {
          const m = b.motoboys.find((x) => x.id === usuario.motoboyId);
          if (m) m.localizacao = { lat, lng, em: agora() };
        });
        return responder(res, 200, { ok: true });
      }

      // ---- chat ----
      if (metodo === "POST" && caminho === "/api/chat") {
        const texto = textoValido(corpo.texto, "mensagem", { max: 500 });
        const motoboyId = ehLoja ? textoValido(corpo.motoboyId, "motoboy", { max: 64 }) : usuario.motoboyId!;
        const mensagem = await naLoja((b) => {
          if (!b.motoboys.some((m) => m.id === motoboyId)) throw new dom.ErroDominio("Motoboy não encontrado");
          const msg: Banco["mensagens"][number] = {
            id: novoId(),
            motoboyId,
            de: ehLoja ? "loja" : "motoboy",
            autorNome: usuario.nome,
            texto,
            criadoEm: agora(),
          };
          b.mensagens.push(msg);
          return msg;
        });
        return responder(res, 201, { mensagem });
      }

      // ---- faturamento: pagamento e vale ----
      if (metodo === "POST" && caminho === "/api/financeiro/solicitar") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const motoboyId = textoValido(corpo.motoboyId, "motoboy", { max: 64 });
        const tipo = opcaoValida(corpo.tipo, "tipo", ["pagamento", "vale"] as const);
        const valor = numeroValido(corpo.valor, "valor", { min: 0.01, max: 1_000_000 });
        const solicitacao = await naLoja(async (b, tx) => {
          if (!b.motoboys.some((m) => m.id === motoboyId)) throw new dom.ErroDominio("Motoboy não encontrado");
          const s = dom.solicitarFinanceiro(b, motoboyId, tipo, valor);
          await db.auditar(tx, lojaId, usuario.id, `financeiro.${tipo}_solicitado`, { motoboyId, valor });
          return s;
        });
        return responder(res, 201, { solicitacao });
      }
      const rotaFin = caminho.match(/^\/api\/financeiro\/([^/]+)\/resolver$/);
      if (metodo === "POST" && rotaFin) {
        if (!usuario.motoboyId) return responder(res, 403, { erro: "Só o motoboy confirma/aceita" });
        const resultado = await naLoja(async (b, tx) => {
          const s = dom.resolverFinanceiro(b, rotaFin[1], usuario.motoboyId!, corpo.aceitar === true, usuario.nome);
          await db.auditar(tx, lojaId, usuario.id, `financeiro.${s.tipo}_${s.status}`, { valor: s.valor });
          return { solicitacao: s, saldo: dom.saldoMotoboy(b, usuario.motoboyId!) };
        });
        return responder(res, 200, resultado);
      }

      // ---- administração: exportação e expurgo LGPD ----
      if (metodo === "POST" && caminho === "/api/admin/exportar") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        await confirmarSenhaAdmin();
        const dados = await naLoja(
          (b) => ({
            exportadoEm: agora(),
            loja: b.loja,
            motoboys: b.motoboys.map(motoboyPublico),
            // Exportação não leva código de devolução vigente nem
            // localizador/código do cliente (pedidoParaLoja já os tira).
            pedidos: b.pedidos.map((p) => {
              const { codigoDevolucao: _d, ...resto } = pedidoParaLoja(p);
              return resto;
            }),
            tabelas: b.tabelas,
            lancamentos: b.lancamentos,
            solicitacoes: b.solicitacoes,
          }),
          false,
        );
        await db.auditar(pool, lojaId, usuario.id, "lgpd.exportacao", {
          pedidos: dados.pedidos.length,
          motoboys: dados.motoboys.length,
        });
        return responder(res, 200, dados);
      }
      if (metodo === "POST" && caminho === "/api/admin/expurgo") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const resultado = await db.expurgarDadosAntigos(pool, 90, 180, lojaId);
        await db.auditar(pool, lojaId, usuario.id, "lgpd.expurgo", { ...resultado });
        return responder(res, 200, resultado);
      }

      // ---- recomeçar demonstração (só ambiente demo) ----
      if (metodo === "POST" && caminho === "/api/reiniciar") {
        if (process.env.SEED_DEMO !== "1") return responder(res, 403, { erro: "Só no ambiente de demonstração" });
        if (!ehAdmin || lojaId !== LOJA_DEMO_ID)
          return responder(res, 403, { erro: "Só administrador da loja demo" });
        await db.emTransacao(pool, async (tx) => {
          await tx.query("DELETE FROM sessoes WHERE loja_id = $1", [lojaId]);
          // Apaga as coleções antes de regravar o seed (IDs novos).
          for (const tabela of ["pedidos", "lancamentos", "solicitacoes", "mensagens", "motoboys", "tabelas_valores", "diarias_lancadas"]) {
            await tx.query(`DELETE FROM ${tabela} WHERE loja_id = $1`, [lojaId]);
          }
          await tx.query("DELETE FROM usuarios WHERE loja_id = $1", [lojaId]);
          await db.salvarLoja(tx, bancoSeed());
          await db.auditar(tx, lojaId, usuario.id, "demo.reiniciada", {});
        });
        return responder(res, 200, { ok: true, aviso: "Demonstração reiniciada; faça login de novo" });
      }

      return responder(res, 404, { erro: "Rota não encontrada" });
    } catch (e) {
      if (e instanceof ErroHttp) {
        if (e.status === 413) {
          // Corpo não consumido: fecha a conexão para não contaminar a próxima.
          res.setHeader("Connection", "close");
          res.on("finish", () => req.socket?.destroy());
        }
        return responder(res, e.status, { erro: e.message });
      }
      if (e instanceof ErroValidacao || e instanceof dom.ErroDominio) {
        return responder(res, 400, { erro: e.message });
      }
      if ((e as { code?: string })?.code === "23505") {
        // Corrida em cadastro simultâneo (login/merchantId duplicado).
        return responder(res, 409, { erro: "Já existe um registro com esses dados" });
      }
      // Log sem corpo/headers: nunca registrar senha, token ou dados do cliente.
      console.error("Erro interno", metodo, caminho, e instanceof Error ? e.message : "");
      return responder(res, 500, { erro: "Erro interno" });
    }
  });
  // Conexão lenta/pendurada não segura o processo: cabeçalho em 10s,
  // requisição inteira em 60s (cancelamento iFood faz até 3 chamadas).
  servidor.headersTimeout = 10_000;
  servidor.requestTimeout = 60_000;
  return servidor;
}

async function principal(): Promise<void> {
  conferirAmbienteProducao();
  const pool = db.criarPool();
  await db.migrar(pool);
  const plataforma = await db.garantirAdminPlataforma(pool);
  if (plataforma === "criado") console.log("Administrador da plataforma criado pelas variáveis de ambiente (/plataforma)");
  if (plataforma === "redefinido")
    console.log("Senha do administrador da plataforma redefinida pelas variáveis — remova PLATAFORMA_ADMIN_REDEFINIR");
  if (plataforma === "sem-variaveis" && PRODUCAO)
    console.log("Painel da plataforma indisponível: defina PLATAFORMA_ADMIN_USUARIO e PLATAFORMA_ADMIN_SENHA no ambiente");
  if (await db.semearDemoSePedido(pool)) console.log("Seed de demonstração criado (SEED_DEMO=1)");
  await db.expurgarDadosAntigos(pool).catch(() => undefined);
  setInterval(() => void db.expurgarDadosAntigos(pool).catch(() => undefined), 24 * 3600_000).unref();
  const porta = Number(process.env.PORT ?? 3333);
  // Polling de eventos do iFood (30s) só com a integração ligada; falha da
  // API nunca impede a subida nem derruba o servidor (backoff interno).
  const sincronizadorIfood = criarSincronizadorIfood(pool);
  const pollingIfood = sincronizadorIfood.iniciar();
  criarServidor({ pool, sincronizadorIfood }).listen(porta, () => {
    console.log(`RotaCerta em http://localhost:${porta} (painel /painel, motoboy /motoboy, plataforma /plataforma)`);
    console.log(
      `Integração iFood: ${ifoodLigado() ? "LIGADA" : "desligada (modo manual/simulador)"}` +
        (pollingIfood ? " · polling de eventos a cada 30s" : ""),
    );
    if (!existsSync(join(pastaWeb, "painel.html"))) console.warn("Aviso: web/painel.html não encontrado");
  });
}

const ehEntradaPrincipal =
  process.argv[1] !== undefined &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (process.env.SEM_SERVIDOR !== "1" && ehEntradaPrincipal) {
  principal().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}

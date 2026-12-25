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
import { fileURLToPath, pathToFileURL } from "node:url";
import * as dom from "./dominio.js";
import * as db from "./db.js";
import * as mb from "./motoboys.js";
import {
  DOCUMENTOS_VERSAO, htmlPrivacidade, htmlTermos, infoDocumentos,
} from "./documentos-legais.js";
import { gerarPdfExtratoGeral, totaisExtrato, type LinhaExtratoGeral } from "./extrato-pdf.js";
import {
  ErroIfood,
  erroCodigoEntregaRecusado,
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
  tokenDaLoja,
} from "./ifood/conexao.js";
import {
  criarSincronizadorIfood,
  processarEventoIfood,
  type SincronizadorIfood,
} from "./ifood/ingestao.js";
import {
  mensagemSimplesErroIfood,
  registrarErroIfood,
  registrarErroManualIfood,
} from "./ifood/diagnostico.js";
import { avancarLogistica, avancarLogisticaEmSegundoPlano } from "./ifood/logistica.js";
import type { Banco, Usuario } from "./tipos.js";
import { aguardarEventos, publicarEvento, publicarEventoAssinatura } from "./eventos.js";
import {
  aplicarPausasAutomaticas,
  assinaturaDaLoja,
  configurarPausaAutomatica,
  historicoPagamentos,
  pausarServico,
  reativarServico,
  registrarPagamentoERenovar,
} from "./assinatura.js";
import {
  extratoPagamentosPlataforma,
  gerarPdfExtratoPagamentos,
  gerarXlsxExtratoPagamentos,
  rotasPorLojaPlataforma,
} from "./relatorios-plataforma.js";
import {
  dadosExportacaoMotoboys,
  gerarPdfMotoboys,
  gerarXlsxMotoboys,
} from "./exportacao-motoboys.js";
import { agora, logErroSanitizado, mascararCpf, novoId } from "./util.js";
import {
  ErroValidacao,
  cifrar,
  cpfValido,
  erroDataEncryptionKey,
  MARCADOR_ILEGIVEL,
  decifrarOuIlegivel,
  decifrarResultado,
  gerarCodigoMotoboy,
  hashSensivel,
  hashIpAceite,
  hashesSensivel,
  hashSenhaDesatualizado,
  HASH_DUMMY,
  Limitador,
  assinaturaValida,
  corpoObjeto,
  gerarSenhaTemporaria,
  hashSenhaAsync,
  hashToken,
  listaIdsValida,
  novoTokenSessao,
  numeroValido,
  opcaoValida,
  senhaAceitavel,
  textoValido,
  verificarSenhaAsync,
} from "./seguranca.js";

const pastaWeb = join(dirname(fileURLToPath(import.meta.url)), "..", "web");
// Fonte única da versão: package.json (src/ em dev/teste e dist/ no
// build ficam um nível abaixo da raiz, então o caminho é o mesmo).
// /api/saude expõe "1.26" a partir de "1.26.0" — ninguém edita versão
// em dois lugares nem ela diverge do pacote publicado.
export const VERSAO_APLICACAO: string = (() => {
  const bruto = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"),
  ).version as string;
  return bruto.split(".").slice(0, 2).join(".");
})();
const PRODUCAO = process.env.NODE_ENV === "production";
const LIMITE_CORPO = 64 * 1024; // 64 KB — pedido/chat são pequenos

// Pausa automática aplicada + aviso imediato: quem aplica a
// pausa (leitura, timer do servidor) avisa loja e motoboys na hora pelo
// canal de eventos — ninguém espera o polling de 8s para refletir.
async function aplicarPausasComEvento(
  pool: Parameters<typeof aplicarPausasAutomaticas>[0],
  lojaId?: string,
): Promise<{ aplicadas: string[]; erro: boolean }> {
  // P2-8: falha ao aplicar pausa automática NÃO é engolida —
  // loga sanitizado e sinaliza erro para quem chama falhar fechado
  // (loja vencida além da carência não opera por falha transitória).
  let aplicadas: string[];
  try {
    aplicadas = await aplicarPausasAutomaticas(pool, lojaId);
  } catch (e) {
    logErroSanitizado("aplicar pausas automáticas", e);
    return { aplicadas: [], erro: true };
  }
  for (const id of aplicadas) {
    publicarEventoAssinatura(
      id,
      "Serviço pausado",
      "Favor entrar em contato com o administrador do RotaCerta para reativar.",
    );
  }
  return { aplicadas, erro: false };
}

// P2-8: ler a assinatura falhando fechado. Antes, erro na query
// virava null e a operação seguia como se a loja não estivesse pausada.
// Quem chama decide: operação nova recusa; extrato/rota já despachada
// continuam (regra da pausa).
async function lerAssinaturaFalhaFechada(
  pool: db.PoolMinimo,
  lojaId: string,
  contexto: string,
): Promise<{ assinatura: Awaited<ReturnType<typeof assinaturaDaLoja>>; erro: boolean }> {
  try {
    return { assinatura: await assinaturaDaLoja(pool, lojaId), erro: false };
  } catch (e) {
    logErroSanitizado(contexto, e);
    return { assinatura: null, erro: true };
  }
}

// Em produção, segredos fracos/ausentes impedem a subida (falhar fechado).
export function conferirAmbienteProducao(
  ambiente: NodeJS.ProcessEnv = process.env,
  producao: boolean = PRODUCAO,
): void {
  if (!producao) return;
  const faltas: string[] = [];
  if (!ambiente.DATABASE_URL) faltas.push("DATABASE_URL");
  if (!ambiente.SESSION_SECRET || ambiente.SESSION_SECRET.length < 32)
    faltas.push("SESSION_SECRET (mín. 32 caracteres)");
  // Mesma validação de quem cifra (src/seguranca.ts): uma regra só,
  // para a subida nunca aceitar chave que a cifragem recusaria depois.
  const erroChave = erroDataEncryptionKey(ambiente.DATA_ENCRYPTION_KEY);
  if (erroChave) faltas.push(erroChave);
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
    // Leaflet servido LOCALMENTE (web/vendor, Fase 4 P2-1 curto):
    // nenhum domínio externo em script/style. Tiles do OpenStreetMap
    // são só imagem, no domínio exato (img-src). Saída de dados
    // (connect-src) fechada: só a própria origem — API e long-poll de
    // eventos são 'self' — mais o ViaCEP exato, que a tela do motoboy
    // consulta no cliente p/ preencher o endereço pelo CEP (sem ele, o
    // cadastro cairia p/ preenchimento manual). O APK carrega as
    // telas localmente (www do Capacitor, sem CSP do servidor) e fala
    // com a API hospedada: capacitor: aqui não é necessário.
    // 'unsafe-inline' continua (dívida declarada P2-1 longo).
    "default-src 'self'; script-src 'self' 'unsafe-inline'; " +
      "style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data: https://tile.openstreetmap.org; " +
      "connect-src 'self' https://viacep.com.br; font-src 'self'; " +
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

// Arquivos estáticos por LISTA FECHADA, sem caminho do usuário no
// disco: só o caminho exato da lista é servido; qualquer outro
// (inclusive "../") não existe aqui e vira 404. Dois conjuntos:
//  - web/vendor (Leaflet local): cache longo + ETag (versão fixa;
//    trocar o Leaflet troca o conteúdo e o ETag).
//  - web/comum (refatoração etapa 0, v1.31): CSS/JS compartilhados
//    das três telas chegam nas etapas seguintes; por ora só o
//    encanamento e o README. Cache no-cache + ETag, igual ao HTML:
//    arquivo comum muda a cada versão e o navegador revalida (304).
const ARQUIVOS_VENDOR: Record<string, string> = {
  "/vendor/leaflet.js": "text/javascript; charset=utf-8",
  "/vendor/leaflet.css": "text/css; charset=utf-8",
  "/vendor/images/layers.png": "image/png",
  "/vendor/images/layers-2x.png": "image/png",
  "/vendor/images/marker-icon.png": "image/png",
  "/vendor/images/marker-icon-2x.png": "image/png",
  "/vendor/images/marker-shadow.png": "image/png",
};
const ARQUIVOS_COMUM: Record<string, string> = {
  "/comum/README.md": "text/plain; charset=utf-8",
};
function servirEstatico(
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
function servirVendor(req: IncomingMessage, res: ServerResponse, caminho: string): boolean {
  return servirEstatico(req, res, caminho, ARQUIVOS_VENDOR, "public, max-age=604800");
}
function servirComum(req: IncomingMessage, res: ServerResponse, caminho: string): boolean {
  return servirEstatico(req, res, caminho, ARQUIVOS_COMUM, "no-cache");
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
// Saldo/histórico NUNCA somem por status do vínculo: quem já trabalhou
// na loja continua vendo extrato/acerto mesmo com convite pendente ou
// recusado (bug 17/12/2026).
const comHistorico = (v: { statusVinculo: string; temHistorico?: boolean; pendenciaFinanceira?: boolean }) =>
  ["ativo", "suspenso", "desligado"].includes(v.statusVinculo) ||
  v.temHistorico === true || v.pendenciaFinanceira === true;
const lojaTrabalhada = (v: { statusVinculo: string; temHistorico?: boolean; pendenciaFinanceira?: boolean }) =>
  v.statusVinculo === "desligado" ||
  (["pendente", "recusado"].includes(v.statusVinculo) &&
    (v.temHistorico === true || v.pendenciaFinanceira === true));

const motoboyPublico = (m: Banco["motoboys"][number]) => ({
  ...m,
  // DATA-01: CPF guardado ilegível aparece como "ilegível", não vazio.
  cpf: m.cpfIlegivel ? MARCADOR_ILEGIVEL : mascararCpf(m.cpf),
});
const pedidoParaLoja = (p: Banco["pedidos"][number]) => {
  const {
    localizador: _l, codigoClienteDigitado: _c, codigoClienteEsperado: _e, ...resto
  } = p;
  return resto;
};
const pedidoParaMotoboy = (p: Banco["pedidos"][number]) => {
  const {
    localizador: _l, localizadorIlegivel: _li, codigoClienteDigitado: _c,
    codigoClienteEsperado: _e, codigoDevolucao: _d, itensIfood: _i, ...resto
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

// Cadastro público de lojas (D2): em PRODUÇÃO é fechado por
// padrão — abre só com CADASTRO_PUBLICO_LOJAS=sempre (o nome antigo
// PERMITIR_CADASTRO_LOJAS=1 não abre em produção). Deploy novo sem
// superadmin e sem a variável não nasce aberto; loja nova entra pelo
// painel da plataforma (provisionamento na venda). Fora de produção
// (desenvolvimento/teste) o padrão "auto" continua: aberto até existir
// o superadministrador. "nunca" fecha em qualquer ambiente.
async function cadastroPublicoLojasAberto(pool: db.PoolMinimo): Promise<boolean> {
  const modo = (process.env.CADASTRO_PUBLICO_LOJAS ?? "").trim().toLowerCase();
  if (modo === "sempre") return true;
  if (modo === "nunca" || process.env.PERMITIR_CADASTRO_LOJAS === "0") return false;
  if (process.env.NODE_ENV === "production") return false;
  if (process.env.PERMITIR_CADASTRO_LOJAS === "1") return true;
  return !(await db.existeAdminPlataforma(pool));
}

// P1-1: chave do contador de falhas de login normalizada.
// Antes a conta era achada pelos dígitos, mas o contador usava o texto
// cru: "(61) 99999-0001", "+55 61 99999-0001" e "61999990001" eram
// contadores diferentes e o bloqueio de 5 falhas era contornável
// variando o formato. Telefone vira só dígitos sem o 55; e-mail/login
// textual vira minúsculas sem espaços nas pontas (loja e plataforma
// usam a mesma chave). O APK antigo manda o texto cru — o servidor
// normaliza, nada muda no cliente.
export function chaveFalhaLogin(loginBruto: string): string {
  const login = String(loginBruto ?? "").trim().toLowerCase();
  const digitos = login.replace(/\D/g, "");
  // v1.29 B/N4: a busca da conta extrai só dígitos, então a chave tem
  // de sair do MESMO telefone — inclusive com letras prefixadas/
  // sufixadas ("a61999990001"), que antes ganhavam contador próprio e
  // contornavam bloqueio e atraso. E-mail (com @) continua textual.
  const pareceTelefone = !login.includes("@") && digitos.length >= 10 &&
    /^[a-z]*[+(]?\d[\d\s().-]*[a-z]*$/.test(login);
  if (!pareceTelefone) return login;
  return digitos.startsWith("55") && digitos.length > 11 ? digitos.slice(2) : digitos;
}

// Telefone com letras não é login válido (v1.29 B/N4): a tentativa é
// recusada e conta na chave normalizada, mas a senha certa com
// prefixo "zz" não entra. Formatos legítimos do APK antigo (+55,
// parênteses, hífen, espaços) seguem aceitos; e-mail também.
export function loginTelefoneComLetras(loginBruto: string): boolean {
  const login = String(loginBruto ?? "").trim().toLowerCase();
  const digitos = login.replace(/\D/g, "");
  return !login.includes("@") && digitos.length >= 10 &&
    /[a-z]/.test(login) && /^[a-z]*[+(]?\d[\d\s().-]*[a-z]*$/.test(login);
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

// Cadastro duplicado (Fase 4 P2-4): resposta genérica e indistinguível
// — não confirma se e-mail/telefone/CPF/merchantId já tem conta.
// Quem já tem conta recebe o caminho útil (login/recuperação) sem a
// confirmação; quem errou o dado confere e tenta de novo. O hash
// descartável iguala o tempo ao do cadastro que prossegue.
const ERRO_CADASTRO_GENERICO =
  "Não foi possível concluir o cadastro com os dados informados. " +
  "Se você já tem conta, faça login ou use a recuperação de acesso; " +
  "se não tem, confira os dados e tente novamente.";
async function recusarCadastroGenerico(
  res: ServerResponse, senhaParaTempo: string,
): Promise<void> {
  await hashSenhaAsync(senhaParaTempo || "tempo-constante-123").catch(() => "");
  responder(res, 409, { erro: ERRO_CADASTRO_GENERICO });
}

export function criarServidor({ pool, sincronizadorIfood }: OpcoesServidor) {
  // Mesmo sincronizador do polling automático (botão "Atualizar pedidos"
  // compartilha trava, intervalo oficial e backoff com o ciclo de 30s).
  const sincronizador = sincronizadorIfood ?? criarSincronizadorIfood(pool);
  // Fase 4 P2-5: requisição autenticada conta por SESSÃO/usuário
  // (chave = hash do token), não por IP — motoboys atrás do mesmo NAT
  // de operadora não dividem cota. Sem token, conta por IP.
  const limiteGeral = new Limitador(300, 60_000); // 300 req/min por sessão validada
  // v1.29 A/N5: teto por IP SEMPRE ativo, mesmo com token (antes,
  // token falso rotativo nunca recebia 429). 1500/min é largo para
  // NAT de operadora: tela em polling de 8s faz ~8 req/min por
  // usuário, então o teto comporta dezenas de motoboys/lojas atrás
  // do mesmo IP sem estrangular uso legítimo; a cota fina continua
  // sendo a de sessão (300/min) após validar o token. Webhook iFood
  // mantém cota própria fora daqui.
  const limiteGeralIp = new Limitador(1500, 60_000);
  // Webhook iFood tem cota PRÓPRIA, fora do limite geral: rajada de
  // eventos não é barrada pelo tráfego das telas (assinatura HMAC
  // continua exigida antes de processar).
  const limiteWebhook = new Limitador(600, 60_000);
  // Login: 20/15min por (IP+login) — motoboys no mesmo IP com logins
  // diferentes não dividem — mais teto largo por IP contra varredura
  // de muitos logins. Contador de falhas/bloqueio é persistido no
  // banco (login_falhas + login_atraso_conta): deploy não zera.
  const limiteLogin = new Limitador(20, 15 * 60_000);
  const limiteLoginIp = new Limitador(100, 15 * 60_000);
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
  const limiteConvite = new Limitador(30, 60 * 60_000); // convites/previas por loja
  const limiteCadastroMotoboy = new Limitador(10, 60 * 60_000);
  // Mensagem ao suporte de conta bloqueada (sem sessão): limite curto
  // por IP e por token de suporte contra spam.
  const limiteSuporte = new Limitador(5, 60 * 60_000);
  let ultimoProcessoDesvinculo = 0;
  // Cache de aceite dos documentos (v1.28): aceite é imutável por
  // versão, então só o "sim" é cacheado (1 instância, decisão D7);
  // "não" sempre reconsulta — aceitar em outro aparelho destrava já.
  const aceitesConfirmados = new Set<string>();
  const processarDesvinculosSeDevido = async () => {
    if (Date.now() - ultimoProcessoDesvinculo < 5 * 60_000) return;
    ultimoProcessoDesvinculo = Date.now();
    await mb.processarDesvinculosAutomaticos(pool).catch((e) =>
      logErroSanitizado("job de desvinculos automáticos", e));
  };

  const servidor = createServer(async (req, res) => {
    // P0-1: handler INTEIRO dentro do try, inclusive o parse da
    // URL e os headers. Antes, `new URL` ficava fora: um GET //[
    // sem login lançava ERR_INVALID_URL fora de qualquer catch e o
    // processo morria (DoS trivial). URL inválida agora responde 400
    // e o servidor continua de pé para a próxima requisição.
    let metodo = req.method ?? "GET";
    let caminho = "/";
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      caminho = url.pathname;
      // Traversal cru ("..") no caminho: o parser de URL normaliza
      // "/comum/../painel.html" para "/painel.html" e ele cairia na
      // autenticação (401) em vez de 404. Arquivo nenhum era servido,
      // mas caminho com ".." não é rota legítima: 404 direto.
      if (/(^|\/)\.\.(\/|$)/.test((req.url ?? "").split("?")[0])) {
        aplicarHeadersSeguranca(req, res);
        return responder(res, 404, { erro: "Página não encontrada" });
      }
      metodo = req.method ?? "GET";
      const ip = ipDaRequisicao(req);
      aceitaGzip.set(res, /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? "")));
      aplicarHeadersSeguranca(req, res);
      if (metodo === "OPTIONS") {
        res.writeHead(204);
        return res.end();
      }
      const ehWebhook = metodo === "POST" && caminho === "/api/ifood/webhook";
      if (ehWebhook) {
        if (!limiteWebhook.permitir(ip))
          return responder(res, 429, { erro: "Muitas requisições, tente em instantes" });
      } else if (!limiteGeralIp.permitir(`ip:${ip}`)) {
        return responder(res, 429, { erro: "Muitas requisições, tente em instantes" });
      }
      if (metodo === "GET" && caminho.startsWith("/vendor/")) {
        if (servirVendor(req, res, caminho)) return;
        return responder(res, 404, { erro: "Página não encontrada" });
      }
      if (metodo === "GET" && caminho.startsWith("/comum/")) {
        if (servirComum(req, res, caminho)) return;
        return responder(res, 404, { erro: "Página não encontrada" });
      }

      // ---- arquivos web ----
      if (metodo === "GET" && (caminho === "/" || caminho === "/painel")) {
        return servirHtml(req, res, "painel.html");
      }
      if (metodo === "GET" && caminho === "/despachante") {
        return responder(res, 404, { erro: "Página não encontrada" });
      }
      if (metodo === "GET" && caminho === "/plataforma") {
        return servirHtml(req, res, "plataforma.html");
      }
      // Documentos legais públicos (v1.28): sem login, legíveis no
      // celular. /termos e /privacidade são a versão vigente; o aceite
      // registrado guarda versão + hash destes textos.
      if (metodo === "GET" && (caminho === "/termos" || caminho === "/privacidade")) {
        const html = caminho === "/termos" ? htmlTermos() : htmlPrivacidade();
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=300",
        });
        return res.end(html);
      }
      if (metodo === "GET" && caminho === "/api/documentos-legais") {
        return responder(res, 200, infoDocumentos());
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
          return responder(res, 200, { ok: true, versao: VERSAO_APLICACAO, banco: true, ifoodLigado: ifoodLigado(), em: agora() });
        }
        return responder(res, 200, { ok: true, versao: VERSAO_APLICACAO, ifoodLigado: ifoodLigado(), em: agora() });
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
          return recusarCadastroGenerico(res, String(corpo.senhaAdmin ?? ""));
        }
        let merchantCadastro: string | undefined;
        if (corpo.ifoodMerchantId !== undefined) {
          merchantCadastro =
            textoValido(corpo.ifoodMerchantId, "merchantId iFood", { max: 80, obrigatorio: false }) ||
            undefined;
          if (merchantCadastro && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(merchantCadastro))
            throw new ErroValidacao("ID da loja no iFood inválido: copie o merchantId exatamente como aparece no portal.");
          if (merchantCadastro && (await db.buscarLojaIdPorMerchantId(pool, merchantCadastro)))
            return recusarCadastroGenerico(res, String(corpo.senhaAdmin ?? ""));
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
        // Aceite dos documentos no cadastro só vale se a tela declarou
        // a versão vigente; payload antigo cria a conta, mas opera só
        // após aceitar em /termos + /privacidade (gate abaixo).
        const aceitouNoCadastro =
          corpo.aceiteDocumentos === true &&
          corpo.versaoDocumentos === DOCUMENTOS_VERSAO;
        if (aceitouNoCadastro) {
          await db.registrarAceiteDocumentos(pool, {
            perfil: "loja", usuarioId: admin.id, lojaId,
            versao: DOCUMENTOS_VERSAO, hashDocumentos: infoDocumentos().hash,
            ipHash: hashIpAceite(ip),
          });
        }
        definirCookieSessao(req, res, token, true);
        return responder(res, 201, {
          lojaId,
          token,
          expiraEm: sessao.expiraEm,
          usuario: usuarioPublico(admin),
          documentosLegais: { ...infoDocumentos(), aceito: aceitouNoCadastro },
        });
      }


      // ---- cadastro único do motoboy (conta global, sem loja) ----
      // Identificação completa obrigatória (D3 alterada) com finalidade e
      // consentimento registrados. Sem cadastro assistido pela loja (D6):
      // a loja só convida pelo código identificador.
      if (metodo === "POST" && caminho === "/api/motoboy/cadastro") {
        if (!limiteCadastroMotoboy.permitir(ip))
          return responder(res, 429, { erro: "Muitas tentativas de cadastro. Tente em instantes." });
        const corpo = await lerCorpo(req);
        if (corpo.aceiteTermos !== true) {
          throw new ErroValidacao(
            "É preciso aceitar os termos e a finalidade do cadastro para continuar",
          );
        }
        const senhaErro = senhaAceitavel(corpo.senha);
        if (senhaErro) throw new ErroValidacao(senhaErro);
        const dados = mb.validarIdentificacao(corpo);
        const [jaConta, jaUsuario, jaPlat, jaCpf] = await Promise.all([
          mb.buscarContaPorTelefone(pool, dados.telefone),
          db.buscarUsuarioPorLogin(pool, dados.telefone),
          db.buscarAdminPlataformaPorLogin(pool, dados.telefone),
          pool.query("SELECT id FROM contas_motoboy WHERE cpf_hash IN ($1, $2)",
            hashesSensivel(dados.cpf, "cpf")),
        ]);
        if (jaConta || jaUsuario || jaPlat || jaCpf.rows.length) {
          return recusarCadastroGenerico(res, String(corpo.senha ?? ""));
        }
        const conta = await mb.criarConta(pool, dados, await hashSenhaAsync(String(corpo.senha)));
        const aceitouNoCadastroMoto = corpo.versaoDocumentos === DOCUMENTOS_VERSAO;
        if (aceitouNoCadastroMoto) {
          await db.registrarAceiteDocumentos(pool, {
            perfil: "motoboy", usuarioId: conta.id, contaMotoboyId: conta.id,
            versao: DOCUMENTOS_VERSAO, hashDocumentos: infoDocumentos().hash,
            ipHash: hashIpAceite(ip),
          });
        }
        const token = novoTokenSessao();
        const sessao = await db.criarSessaoContaMotoboy(pool, token, conta.id, {
          manterConectado: corpo.manterConectado !== false,
          aparelhoId:
            typeof corpo.aparelhoId === "string" ? corpo.aparelhoId.slice(0, 128) : undefined,
          aparelhoNome: "Aplicativo do motoboy",
        });
        definirCookieSessao(req, res, token, corpo.manterConectado !== false);
        return responder(res, 201, {
          token,
          expiraEm: sessao.expiraEm,
          usuario: {
            id: conta.id, nome: conta.nome, login: conta.telefone,
            perfil: "motoboy", contaMotoboyId: conta.id, ativo: true,
            senhaTemporaria: false,
          },
          conta: mb.contaMascarada(conta),
          codigoIdentificador: decifrarOuIlegivel(conta.codigo_cifrado),
          documentosLegais: { ...infoDocumentos(), aceito: aceitouNoCadastroMoto },
          aviso:
            "Conta criada. Informe seu código identificador à loja onde você " +
            "vai trabalhar: ela envia o convite e você aceita aqui no aplicativo.",
        });
      }

      // ---- login ----
      // Mensagem ao suporte do motoboy bloqueado: sem sessão — o
      // login com a senha correta devolve um token de suporte de 30 min
      // (só o hash fica no banco) que autoriza SÓ enviar esta mensagem.
      // Limite por IP e por token; texto limitado; nada de sessão nasce
      // daqui (não é brecha de autenticação).
      if (metodo === "POST" && caminho === "/api/suporte/mensagem") {
        const corpo = await lerCorpo(req);
        const suporteToken = typeof corpo.suporteToken === "string" ? corpo.suporteToken : "";
        if (!suporteToken || suporteToken.length > 200)
          return responder(res, 401, { erro: "Sessão de suporte expirada. Faça login de novo para falar com o suporte." });
        if (!limiteSuporte.permitir(`ip:${ip}`) ||
            !limiteSuporte.permitir(`suporte:${hashToken(suporteToken)}`))
          return responder(res, 429, { erro: "Muitas mensagens ao suporte. Aguarde um pouco e tente de novo." });
        const texto = textoValido(corpo.texto, "mensagem ao suporte", { max: 1000 });
        const { rows } = await pool.query(
          `SELECT id, bloqueado_em, suporte_token_expira_em FROM contas_motoboy
            WHERE suporte_token_hash = $1`,
          [hashToken(suporteToken)],
        );
        const conta = rows[0];
        if (!conta || !conta.suporte_token_expira_em ||
            Date.parse(conta.suporte_token_expira_em) <= Date.now())
          return responder(res, 401, { erro: "Sessão de suporte expirada. Faça login de novo para falar com o suporte." });
        const mensagemId = await db.registrarMensagemSuporte(pool, conta.id, texto);
        await db.auditar(pool, null, conta.id, "suporte.mensagem_bloqueado", {
          mensagemId, contaBloqueada: Boolean(conta.bloqueado_em),
        });
        return responder(res, 201, {
          ok: true,
          mensagem: "Mensagem enviada ao suporte. O administrador do RotaCerta vai ler e pode desbloquear sua conta.",
        });
      }
      if (metodo === "POST" && caminho === "/api/login") {
        const corpo = await lerCorpo(req);
        const login = textoValido(corpo.login, "login", { max: 160 }).trim().toLowerCase();
        if (!limiteLogin.permitir(`${ip}:${chaveFalhaLogin(login)}`) ||
            !limiteLoginIp.permitir(ip))
          return responder(res, 429, { erro: "Muitas tentativas de login" });
        // P1-1: contador de falhas sempre pela chave normalizada
        // (telefone só dígitos sem 55; e-mail minúsculo) — formato
        // variado do mesmo identificador soma no mesmo contador.
        const chaveLogin = chaveFalhaLogin(login);
        const senha = typeof corpo.senha === "string" ? corpo.senha : "";
        // Consultas independentes em paralelo (banco remoto: cada ida é um
        // RTT) e scrypt assíncrono (não trava as outras requisições).
        const telefoneBruto = login.replace(/\D/g, "");
        const telefoneLogin = telefoneBruto.startsWith("55") && telefoneBruto.length > 11 ? telefoneBruto.slice(2) : telefoneBruto;
        const telefoneInvalido = loginTelefoneComLetras(login);
        const [bloqueado, u, contaMotoboy] = await Promise.all([
          db.loginBloqueado(pool, chaveLogin, ip),
          telefoneInvalido ? Promise.resolve(null) : db.buscarUsuarioPorLogin(pool, login),
          !telefoneInvalido && telefoneLogin.length >= 10
            ? mb.buscarContaPorTelefone(pool, telefoneLogin)
            : Promise.resolve(null),
        ]);
        if (bloqueado) {
          return responder(res, 429, {
            erro: "Login temporariamente bloqueado por tentativas. Tente em 15 minutos.",
          });
        }
        // Atraso progressivo por conta (todos os IPs): espera antes de
        // verificar; dono com senha certa entra após o atraso, sem
        // lockout permanente. Falha velha (>1h) não atrasa.
        // Reserva atômica antes de verificar (N6): paralelas recebem
        // contagens distintas; atraso pela contagem anterior à reserva.
        const tentativasConta = await db.reservarTentativaContaLogin(pool, chaveLogin);
        const atrasoMs = db.atrasoLoginContaMs(tentativasConta - 1);
        if (atrasoMs > 0) await new Promise((r) => setTimeout(r, atrasoMs));
        // Verifica mesmo sem usuário (tempo constante) e não revela se existe
        // nem se a conta está desativada.
        // Motoboy: login é a conta global (telefone). Loja: administrador.
        // Usuário antigo de despachante/motoboy em `usuarios` não entra mais.
        if (contaMotoboy && !(u && u.perfil === "administrador")) {
          const okConta =
            (await verificarSenhaAsync(senha, contaMotoboy.senha_hash)) &&
            contaMotoboy.ativo !== false;
          if (!okConta) {
            await Promise.all([
              db.registrarFalhaLogin(pool, chaveLogin, ip),
              db.auditar(pool, null, null, "login.falha", {}),
            ]);
            return responder(res, 401, { erro: "Login ou senha incorretos" });
          }
          // Conta bloqueada pela plataforma: senha correta NÃO
          // cria sessão — mostra "conta bloqueada" e libera só o canal
          // de mensagem ao suporte (token curto, hash no banco). Senha
          // errada caiu no erro genérico acima, sem revelar o bloqueio.
          if (contaMotoboy.bloqueado_em) {
            const suporteToken = novoTokenSessao();
            await Promise.all([
              pool.query(
                `UPDATE contas_motoboy SET suporte_token_hash = $2,
                   suporte_token_expira_em = $3, atualizado_em = $4 WHERE id = $1`,
                [contaMotoboy.id, hashToken(suporteToken),
                 new Date(Date.now() + 30 * 60_000).toISOString(), agora()],
              ),
              db.limparFalhasLogin(pool, chaveLogin, ip),
              db.limparFalhasContaLogin(pool, chaveLogin),
              db.auditar(pool, contaMotoboy.loja_ativa_id, contaMotoboy.id,
                "login.conta_bloqueada", {}),
            ]);
            return responder(res, 403, {
              erro: "Conta bloqueada. Sua conta foi bloqueada pelo administrador do RotaCerta e você não consegue entrar nem receber entregas agora. Seus dados, extrato e saldo estão preservados. Envie uma mensagem ao suporte abaixo para pedir a revisão do bloqueio.",
              contaBloqueada: true,
              suporteToken,
            });
          }
          const manterConectadoConta = corpo.manterConectado !== false;
          const tokenConta = novoTokenSessao();
          const [sessaoConta] = await Promise.all([
            db.criarSessaoContaMotoboy(pool, tokenConta, contaMotoboy.id, {
              manterConectado: manterConectadoConta,
              aparelhoId:
                typeof corpo.aparelhoId === "string" ? corpo.aparelhoId.slice(0, 128) : undefined,
              aparelhoNome:
                typeof corpo.aparelhoNome === "string"
                  ? corpo.aparelhoNome.slice(0, 80) : "Aplicativo do motoboy",
            }),
            db.limparFalhasLogin(pool, chaveLogin, ip),
            db.limparFalhasContaLogin(pool, chaveLogin),
            // Hash antigo regravado no custo atual do scrypt.
            hashSenhaDesatualizado(contaMotoboy.senha_hash)
              ? hashSenhaAsync(senha).then((h) => pool.query(
                  "UPDATE contas_motoboy SET senha_hash = $2, atualizado_em = $3 WHERE id = $1",
                  [contaMotoboy.id, h, agora()]))
              : Promise.resolve(),
          ]);
          await db.auditar(pool, contaMotoboy.loja_ativa_id, contaMotoboy.id, "login.sucesso", {
            perfil: "motoboy", manterConectado: manterConectadoConta,
          });
          // anti-burla (só sinal, não bloqueia): conta em dois
          // aparelhos / aparelho com várias contas vira auditoria.
          const sinalAp = await db.sinalAparelhosConta(pool, contaMotoboy.id).catch(() => null);
          if (sinalAp && (sinalAp.aparelhos >= 2 || sinalAp.contasNoAparelho >= 2)) {
            await db.auditar(pool, contaMotoboy.loja_ativa_id, contaMotoboy.id,
              "antiburla.conta_dois_aparelhos", { ...sinalAp, sinal: true });
          }
          definirCookieSessao(req, res, tokenConta, manterConectadoConta);
          return responder(res, 200, {
            token: tokenConta,
            expiraEm: sessaoConta.expiraEm,
            sessao: {
              manterConectado: manterConectadoConta,
              expiraEm: sessaoConta.expiraEm,
              expiraAposInatividade: manterConectadoConta ? "30 dias" : "12 horas",
            },
            usuario: {
              id: contaMotoboy.id, nome: contaMotoboy.nome,
              login: contaMotoboy.telefone, perfil: "motoboy",
              contaMotoboyId: contaMotoboy.id,
              lojaId: contaMotoboy.loja_ativa_id ?? undefined,
              ativo: true, senhaTemporaria: contaMotoboy.senha_temporaria === true,
            },
            trocarSenhaObrigatoria: contaMotoboy.senha_temporaria === true,
          });
        }
        const ok =
          (await verificarSenhaAsync(senha, u?.senhaHash ?? HASH_DUMMY)) &&
          Boolean(u) && u!.ativo !== false && u!.perfil === "administrador";
        if (!ok || !u) {
          if (u && u.perfil === "despachante" &&
              (await verificarSenhaAsync(senha, u.senhaHash))) {
            return responder(res, 403, {
              erro: "Este acesso foi encerrado: o perfil de despachante não existe mais. Use o aplicativo da loja com o login do administrador.",
            });
          }
          await Promise.all([
            db.registrarFalhaLogin(pool, chaveLogin, ip),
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
          db.limparFalhasLogin(pool, chaveLogin, ip),
          db.limparFalhasContaLogin(pool, chaveLogin),
          hashSenhaDesatualizado(u.senhaHash)
            ? hashSenhaAsync(senha).then((h) => pool.query(
                "UPDATE usuarios SET senha_hash = $2 WHERE id = $1", [u.id, h]))
            : Promise.resolve(),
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
        const corpo = await lerCorpo(req);
        const login = textoValido(corpo.login, "login", { max: 160 }).trim().toLowerCase();
        if (!limiteLogin.permitir(`${ip}:plataforma:${chaveFalhaLogin(login)}`) ||
            !limiteLoginIp.permitir(ip))
          return responder(res, 429, { erro: "Muitas tentativas de login" });
        const senha = typeof corpo.senha === "string" ? corpo.senha : "";
        const chaveFalha = `plataforma:${chaveFalhaLogin(login)}`;
        const [bloqueado, admin] = await Promise.all([
          db.loginBloqueado(pool, chaveFalha, ip),
          db.buscarAdminPlataformaPorLogin(pool, login),
        ]);
        if (bloqueado) {
          return responder(res, 429, {
            erro: "Login temporariamente bloqueado por tentativas. Tente em 15 minutos.",
          });
        }
        const tentativasPlat = await db.reservarTentativaContaLogin(pool, chaveFalha);
        const atrasoPlatMs = db.atrasoLoginContaMs(tentativasPlat - 1);
        if (atrasoPlatMs > 0) await new Promise((r) => setTimeout(r, atrasoPlatMs));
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
          db.limparFalhasContaLogin(pool, chaveFalha),
          hashSenhaDesatualizado(admin.senhaHash)
            ? hashSenhaAsync(senha).then((h) => pool.query(
                "UPDATE plataforma_admins SET senha_hash = $2 WHERE id = $1",
                [admin.id, h]))
            : Promise.resolve(),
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
        // Cota por sessão só depois de validar o token (A/N5).
        if (!limiteGeral.permitir(`sessao-plat:${sessaoPlat.familiaId}`))
          return responder(res, 429, { erro: "Muitas requisições, tente em instantes" });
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
          await aplicarPausasComEvento(pool);
          const [lojas, cadastroAberto] = await Promise.all([
            db.listarLojasPlataforma(pool),
            cadastroPublicoLojasAberto(pool),
          ]);
          return responder(res, 200, {
            eu: { id: adminPlat.id, nome: adminPlat.nome, login: adminPlat.login },
            lojas,
            ifoodLigado: ifoodLigado(),
            cadastroPublicoLojasAberto: cadastroAberto,
            documentosLegais: infoDocumentos(),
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
          await confirmarSenhaPlataforma();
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
          await confirmarSenhaPlataforma();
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
          if (acao !== "reativar") await confirmarSenhaPlataforma();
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


        // ---- assinatura mensal da loja ----
        // Fluxo principal (Daniel): a loja paga (Pix etc.), o admin
        // confirma aqui e o sistema renova +1 mês automaticamente
        // (empilha se renovar antes de vencer; reativa se pausada).
        const rotaAssinatura = caminho.match(
          /^\/api\/plataforma\/lojas\/([^/]+)\/assinatura(?:\/(confirmar-pagamento|pausar|reativar|pausa-automatica))?$/,
        );
        if (rotaAssinatura && (metodo === "GET" || metodo === "POST")) {
          const [, lojaAlvoId, acaoAssinatura] = rotaAssinatura;
          if (metodo === "GET" && !acaoAssinatura) {
            await aplicarPausasComEvento(pool, lojaAlvoId);
            const assinatura = await assinaturaDaLoja(pool, lojaAlvoId);
            if (!assinatura) return responder(res, 404, { erro: "Loja não encontrada" });
            return responder(res, 200, {
              assinatura,
              pagamentos: await historicoPagamentos(pool, lojaAlvoId),
            });
          }
          if (metodo === "POST" && acaoAssinatura === "confirmar-pagamento") {
            const resultado = await registrarPagamentoERenovar(
              pool, lojaAlvoId, adminPlat, corpo,
            );
            if (!resultado.encontrada)
              return responder(res, 404, { erro: "Loja não encontrada" });
            publicarEventoAssinatura(
              lojaAlvoId, "Assinatura renovada",
              resultado.assinatura?.mensagem ?? "Pagamento confirmado.",
            );
            return responder(res, 200, { ok: true, assinatura: resultado.assinatura });
          }
          if (metodo === "POST" && acaoAssinatura === "pausar") {
            if (corpo.confirmar !== true)
              throw new ErroValidacao("Confirme a pausa do serviço para continuar");
            await confirmarSenhaPlataforma();
            const resultado = await pausarServico(pool, lojaAlvoId, adminPlat, corpo.motivo);
            if (!resultado.encontrada)
              return responder(res, 404, { erro: "Loja não encontrada" });
            publicarEventoAssinatura(
              lojaAlvoId, "Serviço pausado",
              "Favor entrar em contato com o administrador do RotaCerta para reativar.",
            );
            return responder(res, 200, { ok: true, assinatura: resultado.assinatura });
          }
          if (metodo === "POST" && acaoAssinatura === "reativar") {
            const resultado = await reativarServico(pool, lojaAlvoId, adminPlat);
            if (!resultado.encontrada)
              return responder(res, 404, { erro: "Loja não encontrada" });
            publicarEventoAssinatura(
              lojaAlvoId, "Serviço reativado",
              "O RotaCerta voltou a funcionar para a sua loja.",
            );
            return responder(res, 200, { ok: true, assinatura: resultado.assinatura });
          }
          if (metodo === "POST" && acaoAssinatura === "pausa-automatica") {
            const resultado = await configurarPausaAutomatica(
              pool, lojaAlvoId, adminPlat, corpo.ligada === true,
            );
            if (!resultado.encontrada)
              return responder(res, 404, { erro: "Loja não encontrada" });
            // Ligar com período já vencido além da carência pausa já.
            await aplicarPausasComEvento(pool, lojaAlvoId);
            return responder(res, 200, {
              ok: true,
              assinatura: await assinaturaDaLoja(pool, lojaAlvoId),
            });
          }
        }
        // ---- relatórios do admin ----
        // Extrato de pagamentos de assinatura (todas as lojas) e
        // lojas × rotas realizadas. Só plataforma (sessão acima);
        // exportação financeira exige senha + auditoria, como a de
        // motoboys. Sem dado pessoal de cliente/motoboy.
        if (metodo === "GET" && caminho === "/api/plataforma/pagamentos") {
          const extrato = await extratoPagamentosPlataforma(pool, {
            lojaId: url.searchParams.get("lojaId") ?? undefined,
            inicio: url.searchParams.get("inicio") ?? undefined,
            fim: url.searchParams.get("fim") ?? undefined,
          });
          return responder(res, 200, extrato);
        }
        if (metodo === "POST" && caminho === "/api/plataforma/pagamentos/exportar") {
          const formato = corpo.formato === "xlsx" ? "xlsx" : "pdf";
          await confirmarSenhaPlataforma();
          const extrato = await extratoPagamentosPlataforma(pool, {
            lojaId: corpo.lojaId, inicio: corpo.inicio, fim: corpo.fim,
          });
          await db.auditar(pool, null, adminPlat.id, "plataforma.pagamentos_exportados", {
            formato, total: extrato.total, quantidade: extrato.quantidade,
            lojaId: extrato.lojaId, inicio: extrato.inicio, fim: extrato.fim,
          });
          const hojeArquivo = new Date().toLocaleDateString("en-CA", {
            timeZone: "America/Sao_Paulo",
          });
          const arquivo = formato === "xlsx"
            ? gerarXlsxExtratoPagamentos(extrato)
            : gerarPdfExtratoPagamentos(extrato, agora());
          res.writeHead(200, {
            "Content-Type": formato === "xlsx"
              ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              : "application/pdf",
            "Content-Disposition":
              `attachment; filename="extrato-pagamentos-rotacerta-${hojeArquivo}.${formato}"`,
            "Content-Length": arquivo.length,
            "Cache-Control": "no-store",
            "X-RotaCerta-Total": String(extrato.quantidade),
          });
          return res.end(arquivo);
        }
        if (metodo === "GET" && caminho === "/api/plataforma/rotas-por-loja") {
          const relatorio = await rotasPorLojaPlataforma(pool, {
            dias: url.searchParams.get("dias") ?? undefined,
            busca: url.searchParams.get("busca") ?? undefined,
            ordenar: url.searchParams.get("ordenar") ?? undefined,
          });
          return responder(res, 200, relatorio);
        }
        // Exportação da lista de motoboys (PDF/Excel): ação sensível —
        // confirmação de senha, auditoria, CPF mascarado por padrão.
        if (metodo === "POST" && caminho === "/api/plataforma/motoboys/exportar") {
          const formato = corpo.formato === "xlsx" ? "xlsx" : "pdf";
          const cpfCompleto = corpo.cpfCompleto === true;
          await confirmarSenhaPlataforma();
          const linhas = await dadosExportacaoMotoboys(pool, { cpfCompleto });
          await db.auditar(pool, null, adminPlat.id, "plataforma.motoboys_exportados", {
            formato, cpfCompleto, total: linhas.length,
          });
          const hojeArquivo = new Date().toLocaleDateString("en-CA", {
            timeZone: "America/Sao_Paulo",
          });
          if (formato === "xlsx") {
            const arquivo = gerarXlsxMotoboys(linhas);
            res.writeHead(200, {
              "Content-Type":
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              "Content-Disposition":
                `attachment; filename="motoboys-rotacerta-${hojeArquivo}.xlsx"`,
              "Content-Length": arquivo.length,
              "Cache-Control": "no-store",
              "X-RotaCerta-Total": String(linhas.length),
            });
            return res.end(arquivo);
          }
          const pdf = gerarPdfMotoboys(linhas, { emitidoEm: agora(), cpfCompleto });
          res.writeHead(200, {
            "Content-Type": "application/pdf",
            "Content-Disposition":
              `attachment; filename="motoboys-rotacerta-${hojeArquivo}.pdf"`,
            "Content-Length": pdf.length,
            "Cache-Control": "no-store",
            "X-RotaCerta-Total": String(linhas.length),
          });
          return res.end(pdf);
        }

        // ---- base de motoboys (plataforma) ----
        // Listar/pesquisar por nome, telefone ou CPF; ficha com lojas e
        // histórico resumido (sem valores das lojas); identificação
        // completa só com senha + motivo, sempre auditada.
        if (metodo === "GET" && caminho === "/api/plataforma/motoboys") {
          const busca = url.searchParams.get("busca") ?? "";
          const motoboys = await mb.listarMotoboysPlataforma(pool, busca);
          // DATA-01: busca por CPF que não acha não afirma inexistência
          // se houver conta com CPF ilegível/sem índice.
          const avisoBusca = await mb.avisoBuscaCpf(pool, busca, motoboys.length);
          return responder(res, 200, {
            motoboys, total: motoboys.length,
            ...(avisoBusca ? { avisoBusca } : {}),
          });
        }
        // Mensagens ao suporte de motoboys bloqueados: quem
        // enviou, quando, texto e se a conta segue bloqueada — para o
        // administrador agir (desbloquear na ficha) a partir daqui.
        if (metodo === "GET" && caminho === "/api/plataforma/suporte/mensagens") {
          const mensagens = await db.listarMensagensSuporte(pool);
          return responder(res, 200, {
            mensagens,
            naoLidas: mensagens.filter((m) => !m.lidaEm).length,
          });
        }
        const rotaSuporteLida = caminho.match(
          /^\/api\/plataforma\/suporte\/mensagens\/([^/]+)\/lida$/,
        );
        if (metodo === "POST" && rotaSuporteLida) {
          const { rows } = await pool.query(
            `UPDATE mensagens_suporte SET lida_em = $2, lida_por = $3
              WHERE id = $1 RETURNING id`,
            [rotaSuporteLida[1], agora(), adminPlat.nome],
          );
          if (!rows.length) return responder(res, 404, { erro: "Mensagem não encontrada" });
          return responder(res, 200, { ok: true });
        }
        const rotaMotoboyPlat = caminho.match(
          /^\/api\/plataforma\/motoboys\/([^/]+)(?:\/(dados-sensiveis|redefinir-senha|desativar|reativar|telefone|anonimizar|bloquear|desbloquear))?$/,
        );
        if (rotaMotoboyPlat && (metodo === "GET" || metodo === "POST")) {
          const [, contaId, acaoPlat] = rotaMotoboyPlat;
          if (metodo === "GET" && !acaoPlat) {
            const ficha = await mb.fichaMotoboyPlataforma(pool, contaId);
            if (!ficha) return responder(res, 404, { erro: "Motoboy não encontrado" });
            return responder(res, 200, ficha);
          }
          if (metodo === "POST" && acaoPlat) {
            const conta = await mb.buscarContaPorId(pool, contaId);
            if (!conta) return responder(res, 404, { erro: "Motoboy não encontrado" });
            if (acaoPlat === "dados-sensiveis") {
              const motivo = textoValido(corpo.motivo, "motivo da visualização", { max: 300 });
              await confirmarSenhaPlataforma();
              await db.auditar(pool, null, adminPlat.id,
                "plataforma.motoboy_dados_sensiveis_visualizados",
                { contaId, motivo });
              return responder(res, 200, { motoboy: mb.contaCompleta(conta) });
            }
            if (acaoPlat === "redefinir-senha") {
              // Recuperação via suporte (D7): temporária mostrada uma vez,
              // troca obrigatória, sessões derrubadas, auditoria.
              await confirmarSenhaPlataforma();
              const senhaTemporaria = gerarSenhaTemporaria();
              await pool.query(
                "UPDATE contas_motoboy SET senha_hash = $2, senha_temporaria = true, atualizado_em = $3 WHERE id = $1",
                [contaId, await hashSenhaAsync(senhaTemporaria), agora()],
              );
              const revogadas = await db.revogarSessoesDoUsuario(pool, contaId, {
                motivo: "senha_redefinida_suporte",
              });
              await db.auditar(pool, null, adminPlat.id, "plataforma.motoboy_senha_redefinida", {
                contaId, revogadas,
              });
              return responder(res, 200, {
                ok: true, senhaTemporaria, revogadas,
                aviso: "Anote e repasse a senha temporária: ela só aparece agora e o motoboy troca no próximo login.",
              });
            }
            if (acaoPlat === "desativar" || acaoPlat === "reativar") {
              if (acaoPlat === "desativar") await confirmarSenhaPlataforma();
              const ativar = acaoPlat === "reativar";
              await pool.query(
                `UPDATE contas_motoboy SET ativo = $2, desativado_em = $3,
                   desativado_por = $4, atualizado_em = $5 WHERE id = $1`,
                [contaId, ativar, ativar ? null : agora(),
                 ativar ? null : adminPlat.nome, agora()],
              );
              const revogadas = ativar ? 0
                : await db.revogarSessoesDoUsuario(pool, contaId, {
                    motivo: "conta_desativada_plataforma",
                  });
              await db.auditar(pool, null, adminPlat.id,
                ativar ? "plataforma.motoboy_reativado" : "plataforma.motoboy_desativado",
                { contaId, revogadas });
              return responder(res, 200, { ok: true, ativo: ativar, revogadas });
            }
            if (acaoPlat === "telefone") {
              // Troca de número pelo suporte: mantém conta, vínculos e código.
              await confirmarSenhaPlataforma();
              const telefone = mb.validarTelefone(corpo.telefone);
              const [jaConta, jaUsuario] = await Promise.all([
                mb.buscarContaPorTelefone(pool, telefone),
                db.buscarUsuarioPorLogin(pool, telefone),
              ]);
              if ((jaConta && jaConta.id !== contaId) || jaUsuario) {
                return responder(res, 409, { erro: "Já existe conta com este telefone" });
              }
              await pool.query(
                "UPDATE contas_motoboy SET telefone = $2, atualizado_em = $3 WHERE id = $1",
                [contaId, telefone, agora()],
              );
              await db.auditar(pool, null, adminPlat.id, "plataforma.motoboy_telefone_alterado", {
                contaId,
              });
              return responder(res, 200, { ok: true, telefone });
            }
            if (acaoPlat === "bloquear" || acaoPlat === "desbloquear") {
              // Bloqueio pela plataforma: ação sensível — senha
              // de confirmação + auditoria nos dois sentidos. Bloquear
              // encerra TODAS as sessões (tela e serviço de eventos) e
              // impede login/despacho novo no servidor; dados, extrato,
              // saldo e histórico NÃO são apagados nem zerados, e
              // loja/admin seguem vendo o acerto. Rota já despachada
              // fica despachada: a loja pode retornar à fila e
              // despachar para outro motoboy (ou encerrar manualmente);
              // ao desbloquear, se ainda estiver com ele, ele volta a
              // ver e pode concluir. Desbloquear restaura o acesso com
              // o mesmo histórico/saldo.
              await confirmarSenhaPlataforma();
              if (acaoPlat === "bloquear") {
                const motivo = textoValido(corpo.motivo, "motivo do bloqueio", {
                  max: 300, obrigatorio: false,
                });
                await pool.query(
                  `UPDATE contas_motoboy SET bloqueado_em = $2, bloqueado_por = $3,
                     bloqueio_motivo = $4, atualizado_em = $2 WHERE id = $1`,
                  [contaId, agora(), adminPlat.nome, motivo || null],
                );
                const revogadas = await db.revogarSessoesDoUsuario(pool, contaId, {
                  motivo: "conta_bloqueada_plataforma",
                });
                const emAndamento = await pool.query(
                  `SELECT COUNT(*) AS total FROM pedidos p
                     JOIN motoboys m ON m.id = p.motoboy_id
                    WHERE m.conta_id = $1
                      AND p.status IN ('despachado','devolucao_pendente')`,
                  [contaId],
                );
                const rotasEmAndamento = Number(emAndamento.rows[0]?.total) || 0;
                await db.auditar(pool, null, adminPlat.id,
                  "plataforma.motoboy_bloqueado",
                  { contaId, motivo: motivo || null, revogadas, rotasEmAndamento });
                return responder(res, 200, {
                  ok: true, bloqueado: true, revogadas, rotasEmAndamento,
                  aviso: rotasEmAndamento > 0
                    ? `Conta bloqueada e sessões encerradas. Atenção: há ${rotasEmAndamento} rota(s) em andamento com ele — a loja pode retornar o pedido à fila e despachar para outro motoboy. Extrato e saldo ficam preservados.`
                    : "Conta bloqueada e sessões encerradas. Ele verá \"conta bloqueada\" ao entrar e poderá enviar mensagem ao suporte. Extrato e saldo ficam preservados.",
                });
              }
              await pool.query(
                `UPDATE contas_motoboy SET bloqueado_em = NULL, bloqueado_por = NULL,
                   bloqueio_motivo = NULL, suporte_token_hash = NULL,
                   suporte_token_expira_em = NULL, atualizado_em = $2 WHERE id = $1`,
                [contaId, agora()],
              );
              await db.auditar(pool, null, adminPlat.id,
                "plataforma.motoboy_desbloqueado", { contaId });
              return responder(res, 200, {
                ok: true, bloqueado: false,
                aviso: "Conta desbloqueada. Ele entra de novo com a mesma senha, histórico e saldo.",
              });
            }
            if (acaoPlat === "anonimizar") {
              // Exclusão pedida pelo titular: anonimiza a conta e bloqueia o
              // login, mantendo vínculos/lançamentos pseudonimizados pelo
              // prazo de retenção financeira das lojas.
              if (corpo.confirmar !== true)
                throw new ErroValidacao("Confirme a anonimização para continuar");
              await confirmarSenhaPlataforma();
              const codigo = gerarCodigoMotoboy();
              await db.emTransacao(pool, async (tx) => {
                await tx.query(
                  `UPDATE contas_motoboy SET nome = '(removido)', telefone = $2,
                     email = NULL, cpf_cifrado = '', cpf_hash = NULL,
                     data_nascimento_cifrada = '', endereco_cifrado = '',
                     cnh_cifrada = '', placa = '', codigo_hash = $3,
                     codigo_cifrado = $4, loja_ativa_id = NULL, ativo = false,
                     bloqueado_em = NULL, bloqueado_por = NULL,
                     bloqueio_motivo = NULL, suporte_token_hash = NULL,
                     suporte_token_expira_em = NULL,
                     desativado_em = $5, desativado_por = $6, atualizado_em = $5
                   WHERE id = $1`,
                  [contaId, `removido-${contaId}`, hashSensivel(codigo, "codigo"),
                   cifrar(codigo), agora(), adminPlat.nome],
                );
                // Mensagens ao suporte podem conter dado pessoal: apaga.
                await tx.query(
                  "DELETE FROM mensagens_suporte WHERE conta_motoboy_id = $1",
                  [contaId],
                );
                await tx.query(
                  `UPDATE motoboys SET status_vinculo = 'desligado', desativado = true,
                     ativo_hoje = false, status = 'offline', localizacao = NULL,
                     desligado_em = $2, desligado_por = 'plataforma',
                     desligamento_motivo = 'Conta anonimizada a pedido do titular'
                   WHERE conta_id = $1 AND status_vinculo IN ('pendente','ativo','suspenso')`,
                  [contaId, agora()],
                );
                await db.auditar(tx, null, adminPlat.id, "plataforma.motoboy_anonimizado", {
                  contaId,
                });
              });
              const revogadas = await db.revogarSessoesDoUsuario(pool, contaId, {
                motivo: "conta_anonimizada",
              });
              return responder(res, 200, { ok: true, revogadas });
            }
          }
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
      // Cota por sessão/usuário só depois de validar o token (A/N5):
      // token falso não ganha cota própria nem enche o limitador.
      if (!limiteGeral.permitir(`sessao:${sessao.familiaId}`))
        return responder(res, 429, { erro: "Muitas requisições, tente em instantes" });
      const usuario = sessao.usuario;
      const tokenAtual = sessao.novoToken ?? token;
      if (sessao.novoToken) {
        if (viaCookie) definirCookieSessao(req, res, sessao.novoToken, sessao.manterConectado);
        else res.setHeader("X-RotaCerta-Novo-Token", sessao.novoToken);
      }
      res.setHeader("X-RotaCerta-Sessao-Expira", sessao.expiraEm);
      // Sessão do serviço de eventos (escopo 'eventos'): SÓ aguarda
      // eventos. Token vazado do serviço não opera, não lê extrato, não
      // despacha — e a rotação dele não derruba a sessão da tela.
      if (sessao.escopo === "eventos" &&
          !(metodo === "GET" && caminho === "/api/eventos/aguardar")) {
        return responder(res, 403, { erro: "Sessão do serviço de notificações: só eventos." });
      }
      // CSRF: requisição mutante autenticada por cookie exige header próprio
      // (site malicioso não consegue mandar header customizado sem CORS).
      if (viaCookie && metodo === "POST" && req.headers["x-rotacerta"] !== "1") {
        return responder(res, 403, { erro: "Requisição recusada (CSRF)" });
      }
      // Senha temporária (gerada pela plataforma): troca obrigatória antes
      // de qualquer uso — só trocar a senha e sair são permitidos.
      if (
        usuario.senhaTemporaria === true &&
        !(metodo === "POST" && ["/api/minha-senha", "/api/logout", "/api/logout/todos",
          "/api/motoboy/minha-senha", "/api/motoboy/logout", "/api/motoboy/logout/todos",
          "/api/loja/minha-senha", "/api/loja/logout", "/api/loja/logout/todos"].includes(caminho))
      ) {
        return responder(res, 403, {
          erro: "Troque a senha temporária para continuar.",
          trocarSenhaObrigatoria: true,
        });
      }
      const ehLoja = usuario.perfil === "administrador";
      const ehAdmin = ehLoja;
      const corpo = metodo === "POST" ? await lerCorpo(req) : {};
      // Fronteira logica de APIs: /api/loja/* so loja, /api/motoboy/* so
      // motoboy, /api/plataforma/* ja tratado acima. Rotas antigas seguem
      // como apelidos (APK instalado nao quebra).
      if (caminho.startsWith("/api/loja/") && !ehLoja)
        return responder(res, 403, { erro: "Sem acesso" });
      if (caminho.startsWith("/api/motoboy/") && usuario.perfil !== "motoboy")
        return responder(res, 403, { erro: "Só motoboy" });
      let rota = caminho;
      const aliasExato: Record<string, string> = {
        "/api/loja/estado": "/api/estado",
        "/api/loja/usuarios": "/api/usuarios",
        "/api/loja/pedidos": "/api/pedidos",
        "/api/loja/despachar": "/api/despachar",
        "/api/loja/tabela": "/api/tabela",
        "/api/loja/chat": "/api/chat",
        "/api/loja/chat/marcar-lido": "/api/chat/marcar-lido",
        "/api/loja/financeiro/solicitar": "/api/financeiro/solicitar",
        "/api/motoboy/operacao": "/api/meu",
        "/api/motoboy/reordenar": "/api/meu/reordenar",
        "/api/motoboy/localizacao": "/api/meu/localizacao",
        "/api/motoboy/chat": "/api/chat",
        "/api/motoboy/chat/marcar-lido": "/api/chat/marcar-lido",
        "/api/motoboy/minha-senha": "/api/minha-senha",
        "/api/motoboy/logout": "/api/logout",
        "/api/motoboy/logout/todos": "/api/logout/todos",
        "/api/loja/logout": "/api/logout",
        "/api/loja/logout/todos": "/api/logout/todos",
        "/api/loja/minha-senha": "/api/minha-senha",
      };
      if (aliasExato[rota]) rota = aliasExato[rota];
      rota = rota
        .replace(/^\/api\/loja\/usuarios\//, "/api/usuarios/")
        .replace(/^\/api\/loja\/pedidos\//, "/api/pedidos/")
        .replace(/^\/api\/loja\/motoboys\//, "/api/motoboys/")
        .replace(/^\/api\/loja\/saldos-a-devolver\//, "/api/saldos-a-devolver/")
        .replace(/^\/api\/motoboy\/pedidos\//, "/api/pedidos/")
        .replace(/^\/api\/motoboy\/financeiro\//, "/api/financeiro/");
      const lojaId = usuario.lojaId;
      const contaMotoboyId = sessao.contaMotoboyId;
      // ---- aceite dos documentos legais (v1.28, LGPD/Termos) ----
      // Loja e motoboy só OPERAM após aceitar a versão vigente de
      // /termos + ciência de /privacidade. Sem aceite: leitura
      // (extrato/saldo/histórico), chat de acerto, concluir rota já
      // despachada e acertar valores continuam; operação nova
      // (despachar, receber rota, convite novo, config) é recusada
      // no servidor — APK antigo sem tela de aceite não fura a regra
      // e recebe mensagem com o caminho (web/APK novo) para aceitar.
      const infoDocsAtual = infoDocumentos();
      const chaveAceite = contaMotoboyId
        ? `conta:${contaMotoboyId}:${DOCUMENTOS_VERSAO}:${infoDocsAtual.hash}`
        : `usuario:${usuario.id}:${DOCUMENTOS_VERSAO}:${infoDocsAtual.hash}`;
      let documentosAceitos = aceitesConfirmados.has(chaveAceite);
      if (!documentosAceitos) {
        documentosAceitos = await db.aceitouDocumentos(pool,
          { usuarioId: usuario.id, contaMotoboyId }, DOCUMENTOS_VERSAO,
          infoDocsAtual.hash)
          .catch(() => false);
        if (documentosAceitos) aceitesConfirmados.add(chaveAceite);
      }
      const documentosLegais = { ...infoDocumentos(), aceito: documentosAceitos };
      if (metodo === "POST" && rota === "/api/aceite-documentos") {
        if (corpo.aceite !== true || corpo.versao !== DOCUMENTOS_VERSAO) {
          return responder(res, 400, {
            erro: "Para aceitar, leia os Termos de Uso e o Aviso de Privacidade vigentes e confirme o aceite da versão atual.",
            documentosLegais,
          });
        }
        await db.registrarAceiteDocumentos(pool, {
          perfil: ehLoja ? "loja" : "motoboy",
          usuarioId: usuario.id,
          lojaId: ehLoja ? lojaId : null,
          contaMotoboyId: contaMotoboyId ?? null,
          versao: DOCUMENTOS_VERSAO,
          hashDocumentos: documentosLegais.hash,
          ipHash: hashIpAceite(ip),
        });
        aceitesConfirmados.add(chaveAceite);
        await db.auditar(pool, lojaId || null, usuario.id,
          "documentos.aceitos", { versao: DOCUMENTOS_VERSAO });
        return responder(res, 200, {
          ok: true,
          documentosLegais: { ...documentosLegais, aceito: true },
          aviso: "Aceite registrado. Você já pode operar normalmente.",
        });
      }
      if (!documentosAceitos && metodo === "POST") {
        const acaoPedido = rota.match(/^\/api\/pedidos\/[^/]+\/([a-z-]+)$/)?.[1];
        const concluirRotaDespachada = acaoPedido !== undefined &&
          ["cheguei", "confirmar-entrega", "solicitar-codigo-devolucao",
           "confirmar-devolucao", "localizacao-errada", "gerar-codigo-devolucao",
           "nao-devolvido", "decidir-pagamento-cancelamento",
           "encerrar-preso", "aprovar-localizacao"].includes(acaoPedido);
        const conviteSemAceitar =
          /^\/api\/motoboy\/convites\/[^/]+\/responder$/.test(rota) &&
          corpo.aceitar !== true && corpo.resposta !== "aceitar";
        const rotaLivreSemAceite =
          ["/api/logout", "/api/logout/todos", "/api/minha-senha",
           "/api/sessao/servico-eventos", "/api/chat", "/api/chat/marcar-lido",
           "/api/meu/reordenar", "/api/meu/localizacao",
           "/api/motoboy/conta/completar-identificacao",
           "/api/motoboy/conta/editar", "/api/motoboy/codigo/regenerar",
           "/api/admin/exportar", "/api/admin/expurgo",
          ].includes(rota) ||
          /^\/api\/financeiro\/[^/]+\/resolver$/.test(rota) ||
          /^\/api\/saldos-a-devolver\/[^/]+\/confirmar$/.test(rota) ||
          /^\/api\/motoboy\/vinculos\/[^/]+\/sair$/.test(rota) ||
          (rota === "/api/financeiro/solicitar" && corpo.tipo === "pagamento") ||
          conviteSemAceitar || concluirRotaDespachada;
        if (!rotaLivreSemAceite) {
          return responder(res, 403, {
            erro: "Antes de operar, leia e aceite os Termos de Uso e o Aviso de Privacidade vigentes em /termos e /privacidade (no aplicativo atualizado ou no navegador). Seu extrato, saldo e histórico continuam visíveis e rota já despachada pode ser concluída.",
            aceiteDocumentosPendente: true,
            documentosLegais,
          });
        }
      }
      // Assinatura: pausa automática devida é aplicada antes de
      // qualquer operação da loja; loja pausada só vê a mensagem de
      // serviço pausado (estado/logout/senha), sem operar. Motoboy não
      // é bloqueado: extrato/acerto seguem, despacho novo é da loja.
      let assinaturaAtual: Awaited<ReturnType<typeof assinaturaDaLoja>> = null;
      let assinaturaIndisponivel = false;
      if (ehLoja && lojaId) {
        // P2-8 falhar fechado: se aplicar a pausa automática ou
        // ler a assinatura falhar (falha transitória de 1 query), a
        // operação nova é recusada — nunca liberada como "não pausada".
        // Estado mínimo, eventos, logout e troca de senha seguem livres.
        const pausaAuto = await aplicarPausasComEvento(pool, lojaId);
        const leitura = await lerAssinaturaFalhaFechada(
          pool, lojaId, "ler assinatura da loja");
        assinaturaAtual = leitura.assinatura;
        assinaturaIndisponivel = pausaAuto.erro || leitura.erro;
        const rotaLivrePausada =
          (metodo === "GET" && rota === "/api/estado") ||
          (metodo === "GET" && rota === "/api/eventos/aguardar") ||
          (metodo === "POST" &&
            ["/api/logout", "/api/logout/todos", "/api/minha-senha"].includes(rota));
        if (assinaturaAtual?.pausada && !rotaLivrePausada) {
          return responder(res, 403, {
            erro: "Serviço pausado. Favor entrar em contato com o administrador do RotaCerta para reativar.",
            servicoPausado: true,
            assinatura: assinaturaAtual,
          });
        }
        if (assinaturaIndisponivel && !rotaLivrePausada) {
          return responder(res, 503, {
            erro: "Não foi possível confirmar o estado do serviço agora. Tente em instantes — nada foi alterado.",
            assinaturaIndisponivel: true,
          });
        }
      }
      // Motoboy sem loja ativa: conta/convites/faturamento funcionam;
      // operacao (pedidos) pede para escolher a loja primeiro.
      if (
        usuario.perfil === "motoboy" && !lojaId &&
        !rota.startsWith("/api/motoboy/") &&
        !["/api/meu", "/api/logout", "/api/logout/todos", "/api/minha-senha",
          "/api/chat", "/api/chat/marcar-lido", "/api/eventos/aguardar",
          "/api/sessao/servico-eventos"].includes(rota) &&
        !/^\/api\/financeiro\/[^/]+\/resolver$/.test(rota)
      ) {
        return responder(res, 409, {
          erro: "Escolha em qual loja você vai trabalhar agora (Minhas lojas).",
          semLojaAtiva: true,
        });
      }
      await processarDesvinculosSeDevido();
      const naLoja = <T,>(fn: (b: Banco, tx: db.Consultavel) => Promise<T> | T, gravar = true) =>
        db.comLoja(pool, lojaId, fn, { gravar });
      // Devolução vencida fecha sob trava (escrita); sem vencida, a
      // leitura nem toca a trava (Fase 3 P1-3a/c).
      const fecharDevolucoesVencidas = async (idLoja: string) => {
        if (!(await db.lojaTemDevolucaoVencida(pool, idLoja))) return;
        await db.comLoja(pool, idLoja, async (b, tx) => {
          for (const ped of dom.verificarPrazosDevolucao(b)) {
            await db.auditar(tx, idLoja, usuario.id, "pedido.nao_devolvido_automatico", {
              codigo: ped.codigo, motoboyId: ped.motoboyId,
            });
          }
        });
      };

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

      // Sessão própria do serviço Android de eventos: a tela
      // (já autenticada) pede um token de escopo 'eventos' para o
      // serviço de notificações. Antes o serviço guardava o MESMO
      // token da tela em outro lugar e a rotação de um revogava a
      // família inteira por "reuso" — login pedido a toda hora.
      // Emitir uma nova revoga as anteriores do mesmo usuário/conta.
      if (metodo === "POST" && rota === "/api/sessao/servico-eventos") {
        await db.revogarSessoesEventosDoUsuario(pool, usuario.id,
          "servico_eventos_substituido");
        const tokenServico = novoTokenSessao();
        const opcoesServico = {
          manterConectado: sessao.manterConectado,
          escopo: "eventos" as const,
          aparelhoId: typeof corpo.aparelhoId === "string"
            ? corpo.aparelhoId.slice(0, 128) : undefined,
          aparelhoNome: "Serviço de notificações",
        };
        const criada = contaMotoboyId
          ? await db.criarSessaoContaMotoboy(pool, tokenServico, contaMotoboyId, opcoesServico)
          : await db.criarSessao(pool, tokenServico, usuario, opcoesServico);
        return responder(res, 200, { token: tokenServico, expiraEm: criada.expiraEm });
      }
      // ---- eventos em tempo real (long-poll) ----
      // Responde na hora quando surge chat/despacho/pedido/financeiro
      // para este usuário; sem evento, segura até `espera` segundos
      // (máx. 25) e devolve vazio. desde=0 = linha de base (sem passado).
      if (metodo === "GET" && rota === "/api/eventos/aguardar") {
        const desde = Number(url.searchParams.get("desde") ?? 0);
        const esperaSeg = Math.min(25, Math.max(0,
          Number(url.searchParams.get("espera") ?? 20) || 0));
        let filtro: (ev: import("./eventos.js").EventoTempoReal) => boolean;
        if (ehLoja) {
          filtro = (ev) => ev.lojaId === lojaId &&
            (ev.destino === "loja" || ev.destino === "loja_e_motoboys");
        } else {
          const vinculos = contaMotoboyId
            ? await mb.vinculosDaConta(pool, contaMotoboyId).catch(() => [])
            : [];
          const meus = new Set(vinculos.map((v) => v.vinculoId));
          if (usuario.motoboyId) meus.add(usuario.motoboyId);
          const minhasLojas = new Set(vinculos.map((v) => v.lojaId));
          if (lojaId) minhasLojas.add(lojaId);
          filtro = (ev) =>
            (ev.destino === "motoboy" && !!ev.motoboyId && meus.has(ev.motoboyId)) ||
            (ev.destino === "loja_e_motoboys" && minhasLojas.has(ev.lojaId));
        }
        const resultado = await aguardarEventos(filtro, desde, esperaSeg * 1000, { naoSegurarProcesso: true });
        return responder(res, 200, resultado);
      }
      if (metodo === "POST" && rota === "/api/logout") {
        await db.revogarSessaoPorToken(pool, tokenAtual, "logout");
        await db.revogarSessoesEventosDoUsuario(pool, usuario.id, "logout");
        limparCookieSessao(res);
        return responder(res, 200, { ok: true });
      }

      // Sair de todos os aparelhos: revoga TODAS as sessões do usuário,
      // inclusive esta (celular perdido/roubado, troca de aparelho etc.).
      if (metodo === "POST" && rota === "/api/logout/todos") {
        const revogadas = await db.revogarSessoesDoUsuario(pool, usuario.id, {
          motivo: "logout_todos_aparelhos",
        });
        await db.auditar(pool, lojaId || null, usuario.id, "sessao.logout_todos", { revogadas });
        limparCookieSessao(res);
        return responder(res, 200, { ok: true, revogadas });
      }

      if (metodo === "POST" && rota === "/api/minha-senha") {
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
        if (contaMotoboyId) {
          await pool.query(
            "UPDATE contas_motoboy SET senha_hash = $2, senha_temporaria = false, atualizado_em = $3 WHERE id = $1",
            [contaMotoboyId, novaSenhaHash, agora()],
          );
          await db.auditar(pool, lojaId || null, usuario.id, "motoboy.senha_alterada", {});
        } else {
          await naLoja(async (b, tx) => {
            const eu = b.usuarios.find((x) => x.id === usuario.id)!;
            eu.senhaHash = novaSenhaHash;
            eu.senhaTemporaria = false;
            await db.auditar(tx, lojaId, usuario.id, "usuario.senha_alterada", {});
          });
        }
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
      if (metodo === "GET" && rota === "/api/estado") {
        if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
        // Pausada (auditoria adversarial): estado MÍNIMO — nada de
        // pedidos/motoboys/lançamentos/chat por API direta ou APK antigo.
        // Só o necessário para a tela de serviço pausado.
        if (assinaturaAtual?.pausada || assinaturaIndisponivel) {
          const nomeLoja = await pool
            .query("SELECT nome FROM lojas WHERE id = $1", [lojaId])
            .then((r) => r.rows[0]?.nome ?? "")
            .catch(() => "");
          return responder(res, 200, {
            eu: usuarioPublico(usuario),
            loja: { nome: nomeLoja, aberta: false, assinatura: assinaturaAtual },
            servicoPausado: assinaturaAtual?.pausada === true,
            assinaturaIndisponivel,
            motoboys: [], pedidos: [], tabela: null, lancamentos: [],
            solicitacoes: [], saldosADevolver: [], mensagens: [],
            chatNaoLidas: 0, chatNaoLidasPorMotoboy: {}, usuarios: [],
            ifoodLigado: false, documentosLegais,
          });
        }
        const enxuto = req.headers["x-rotacerta-estado"] === "2";
        // Consultas independentes em paralelo (antes: 3 idas sequenciais
        // ao banco remoto antes mesmo de carregar o estado).
        const [conexaoDistribuida, sincronizacaoIfood, diagnosticoIfood] =
          await Promise.all([
            db.statusConexaoIfoodLoja(pool, lojaId),
            db.statusSincronizacaoIfood(pool, lojaId),
            // Diagnóstico técnico (erros recentes sanitizados) só para o
            db.listarErrosIntegracaoIfood(pool, lojaId, 20).catch(() => []),
          ]);
        await fecharDevolucoesVencidas(lojaId);
        // Leitura SEM trava: enxuto carrega ativos + janela recente e
        // totais por SUM; cliente antigo (sem header) recebe o
        // histórico completo de sempre, também sem travar a loja.
        const [b, totais, naoLidasSql] = await Promise.all([
          db.lerLoja(pool, lojaId, enxuto
            ? { janela: { pedidosDias: 7, recenteDias: 30 } } : {}),
          enxuto ? db.totaisLoja(pool, lojaId) : Promise.resolve(null),
          enxuto ? db.chatNaoLidasLoja(pool, lojaId) : Promise.resolve(null),
        ]);
        const estado = (() => {
          // Perfil unico da loja (administrador): estado completo.
          const pedidosAtivos = (enxuto
            ? b.pedidos.filter(
                (p) =>
                  (!["entregue", "cancelado", "devolvido", "nao_devolvido"].includes(p.status) &&
                    !p.conclusaoIfood && !p.encerramentoManual) ||
                  p.pagamentoRotaCancelada?.status === "pendente",
              )
            : b.pedidos
          ).map(pedidoParaLoja);
          const mensagens = enxuto ? ultimosPorMotoboy(b.mensagens, 100) : b.mensagens;
          // Não lidas do chat (bolinha vermelha), por conversa.
          const chatNaoLidasPorMotoboy: Record<string, number> = naoLidasSql ?? {};
          if (!naoLidasSql) {
            for (const m of b.mensagens) {
              if (m.de === "motoboy" && !m.lidaPelaLojaEm) {
                chatNaoLidasPorMotoboy[m.motoboyId] =
                  (chatNaoLidasPorMotoboy[m.motoboyId] ?? 0) + 1;
              }
            }
          }
          const chatNaoLidas = Object.values(chatNaoLidasPorMotoboy).reduce((a, v) => a + v, 0);
          // Agregados do histórico inteiro (só no v2): a tela mostra os
          // mesmos saldos/caixa de sempre sem baixar todas as linhas.
          const resumo = enxuto && totais
            ? (() => {
                const saldoPorMotoboy: Record<string, number> = {};
                const rotasPorMotoboy: Record<string, number> = {};
                const caixaPorMotoboy: Record<string, number> = {};
                for (const [mid, t] of totais) {
                  saldoPorMotoboy[mid] = t.saldo;
                  rotasPorMotoboy[mid] = t.rotas;
                  if (t.totalADevolver) caixaPorMotoboy[mid] = t.totalADevolver;
                }
                return {
                  saldoTotal: Math.round(
                    Object.values(saldoPorMotoboy).reduce((a, v) => a + v, 0) * 100) / 100,
                  saldoPorMotoboy,
                  rotasPorMotoboy,
                  caixaPorMotoboy,
                };
              })()
            : undefined;
          return {
            eu: usuarioPublico(usuario),
            loja: { ...b.loja, turnos: dom.turnosDaLoja(b), assinatura: assinaturaAtual },
            motoboys: b.motoboys.map((m) => ({
              ...motoboyPublico(m),
              presenca:
                m.statusVinculo === "pendente" ? "convite_pendente"
                : m.statusVinculo === "suspenso" ? "suspenso"
                : m.statusVinculo !== "ativo" ? "desligado"
                : m.lojaAtiva ? "nesta_loja"
                : "indisponivel_agora",
              diasParaDesvinculo:
                m.statusVinculo === "ativo" && m.ultimaAtividadeEm
                  ? Math.max(0, Math.ceil(
                      (Date.parse(m.ultimaAtividadeEm) + 15 * 24 * 3600_000 - Date.now()) /
                        (24 * 3600_000)))
                  : undefined,
            })),
            pedidos: pedidosAtivos,
            tabela: b.tabelas[b.tabelas.length - 1],
            lancamentos: enxuto ? ultimosPorMotoboy(b.lancamentos, 30) : b.lancamentos,
            solicitacoes: enxuto
              ? b.solicitacoes.filter(solicitacaoRecente)
              : b.solicitacoes,
            saldosADevolver: b.saldosADevolver ?? [],
            mensagens,
            chatNaoLidas,
            chatNaoLidasPorMotoboy,
            ...(resumo ? { resumo } : {}),
            usuarios: b.usuarios.map(usuarioPublico),
            documentosLegais,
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
              // Etapas Logistics recentes (homologação): só código do
              // pedido + etapas/horários, sem dado pessoal nem código
              // de entrega.
              logistica: b.pedidos
                .filter((p) => p.ifoodOrderId && p.logistica)
                .slice(-20)
                .reverse()
                .map((p) => ({
                  codigo: p.codigo,
                  status: p.status,
                  chegouEm: p.logistica?.chegouEm ?? null,
                  codigoSolicitadoEm: p.logistica?.codigoSolicitadoEm ?? null,
                  etapas: p.logistica?.etapas ?? {},
                })),
            },
          };
        })();
        return responder(res, 200, estado);
      }

      // ---- loja aberta/fechada, tabela, usuários da loja ----
      if (metodo === "POST" && rota === "/api/loja/aberta") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const loja = await naLoja(async (b, tx) => {
          b.loja.aberta = corpo.aberta === true;
          await db.auditar(tx, lojaId, usuario.id, b.loja.aberta ? "loja.abriu" : "loja.fechou", {});
          return b.loja;
        });
        return responder(res, 200, { loja });
      }
      if (metodo === "POST" && rota === "/api/loja/localizacao") {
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
      // Turnos de trabalho (manhã/tarde/noite) e diária por turno:
      // só o administrador da loja configura.
      if (metodo === "POST" && rota === "/api/loja/turnos") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const turnos = await naLoja(async (b, tx) => {
          const t = dom.atualizarTurnosLoja(b, corpo.turnos);
          await db.auditar(tx, lojaId, usuario.id, "loja.turnos_alterados", {
            turnos: t.map((x) => ({ id: x.id, ativo: x.ativo, inicio: x.inicio, fim: x.fim, valorDiaria: x.valorDiaria ?? null })),
          });
          return t;
        });
        return responder(res, 200, { turnos });
      }
      // ---- configurações da loja e integração iFood (administrador) ----
      if (metodo === "POST" && rota === "/api/loja/configuracoes") {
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
      if (metodo === "POST" && rota === "/api/ifood/testar-conexao") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        if (!limiteIfoodIniciar.permitir(lojaId)) return responder(res, 429, { erro: "Muitos testes de conexão. Tente em alguns minutos." });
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
      if (metodo === "POST" && rota === "/api/ifood/verificar-sincronizacao") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        if (!limiteAtualizarPedidos.permitir(lojaId)) return responder(res, 429, { erro: "Muitas verificações. Tente em 1 minuto." });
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
          const merchantAtual = (await pool.query(
          "SELECT ifood_merchant_id FROM lojas WHERE id = $1", [lojaId],
        )).rows[0]?.ifood_merchant_id ?? "";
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
      if (metodo === "POST" && rota === "/api/ifood/atualizar-pedidos") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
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
      if (metodo === "POST" && rota === "/api/ifood/conectar/iniciar") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        if (!limiteIfoodIniciar.permitir(lojaId))
          return responder(res, 429, { erro: "Muitas tentativas de conexão. Aguarde um pouco." });
        if (!ifoodLigado())
          return responder(res, 400, {
            erro: "A conexão com o iFood ainda não foi liberada neste sistema. Fale com o suporte do RotaCerta.",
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
              ? "O iFood recusou gerar o código de vínculo. Tente de novo; se continuar, fale com o suporte do RotaCerta."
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
      if (metodo === "POST" && rota === "/api/ifood/conectar/concluir") {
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
        const merchantAtual = (await pool.query(
          "SELECT ifood_merchant_id FROM lojas WHERE id = $1", [lojaId],
        )).rows[0]?.ifood_merchant_id ?? "";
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
      if (metodo === "POST" && rota === "/api/ifood/conectar/escolher-loja") {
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
      if (metodo === "POST" && rota === "/api/ifood/desconectar") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        if (!limiteConfirmacaoSenha.permitir(`usuario:${usuario.id}`))
          return responder(res, 429, { erro: "Muitas tentativas de confirmação de senha. Tente em 15 minutos." });
        if (!(await verificarSenhaAsync(String(corpo.senhaConfirmacao ?? ""), usuario.senhaHash)))
          return responder(res, 401, { erro: "Confirme sua senha para desconectar o iFood" });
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
      if (metodo === "POST" && rota === "/api/tabela") {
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
      if (metodo === "POST" && rota === "/api/usuarios") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        if (!limiteConfirmacaoSenha.permitir(`usuario:${usuario.id}`))
          return responder(res, 429, { erro: "Muitas tentativas de confirmação de senha. Tente em 15 minutos." });
        if (!(await verificarSenhaAsync(String(corpo.senhaConfirmacao ?? ""), usuario.senhaHash)))
          return responder(res, 401, { erro: "Confirme sua senha para criar usuário" });
        // Senha temporária digitada por quem cadastra (campo no formulário);
        // troca obrigatória no 1º login.
        const senhaTemporaria = senhaTemporariaDigitada(corpo.senhaTemporaria);
        if (corpo.perfil !== undefined && corpo.perfil !== "administrador") {
          return responder(res, 400, {
            erro: "Só existe o perfil de administrador da loja (o despachante foi eliminado).",
          });
        }
        const perfil = "administrador" as const;
        const login = textoValido(corpo.login, "login", { max: 160 }).trim().toLowerCase();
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
      if (metodo === "GET" && rota === "/api/usuarios") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const [usuarios, sessoes] = await Promise.all([
          db.listarUsuariosLoja(pool, lojaId).then((us) => us.map(usuarioPublico)),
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
      const rotaUsuarioAdmin = rota.match(
        /^\/api\/usuarios\/([^/]+)\/(desativar|reativar|redefinir-senha|sessoes\/encerrar)$/,
      );
      if (metodo === "POST" && rotaUsuarioAdmin) {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const [, alvoId, acao] = rotaUsuarioAdmin;
        if (acao === "desativar" || acao === "redefinir-senha") await confirmarSenhaAdmin();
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
      // ---- vínculo do motoboy com esta loja (loja não cadastra nem
      // reseta senha dele: a conta é global) ----
      const rotaMotoboyAdmin = rota.match(
        /^\/api\/motoboys\/([^/]+)\/(desativar|reativar|suspender|desligar|renovar|cancelar-convite|identificacao|redefinir-senha|sessoes\/encerrar)$/,
      );
      if (metodo === "POST" && rotaMotoboyAdmin) {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const [, motoboyId, acao] = rotaMotoboyAdmin;
        if (acao === "redefinir-senha" || acao === "sessoes/encerrar") {
          return responder(res, 403, {
            erro: "A loja não redefine a senha nem encerra as sessões do motoboy: a conta é única dele. Recuperação de senha é pelo suporte da plataforma.",
          });
        }
        if (acao === "identificacao") {
          // Identificação completa só para loja vinculada, com senha +
          // motivo e auditoria (D3 alterada). Padrão é mascarado.
          const motivo = textoValido(corpo.motivo, "motivo da visualização", { max: 300 });
          await confirmarSenhaAdmin();
          const vinculo = (
            await pool.query(
              `SELECT conta_id, status_vinculo FROM motoboys
                WHERE id = $1 AND loja_id = $2`,
              [motoboyId, lojaId],
            )
          ).rows[0];
          if (!vinculo?.conta_id || !["ativo", "suspenso"].includes(vinculo.status_vinculo)) {
            return responder(res, 404, { erro: "Motoboy não vinculado a esta loja" });
          }
          const conta = await mb.buscarContaPorId(pool, vinculo.conta_id);
          if (!conta) return responder(res, 404, { erro: "Motoboy não encontrado" });
          await db.auditar(pool, lojaId, usuario.id,
            "loja.motoboy_identificacao_visualizada", { motoboyId, motivo });
          const completa = mb.contaCompleta(conta);
          const { codigoIdentificador: _c, ...identificacao } = completa;
          return responder(res, 200, { identificacao });
        }
        if (acao === "desativar" || acao === "desligar") await confirmarSenhaAdmin();
        const resultado = await naLoja(async (b, tx) => {
          const m = b.motoboys.find((x) => x.id === motoboyId);
          if (!m) throw new dom.ErroDominio("Motoboy não encontrado");
          if (acao === "cancelar-convite") {
            if (m.statusVinculo !== "pendente")
              throw new dom.ErroDominio("Não há convite pendente para este motoboy");
            m.statusVinculo = m.desligadoEm ? "desligado" : "recusado";
            m.respondidoEm = agora();
            m.ativoHoje = false;
            m.status = "offline";
            await db.auditar(tx, lojaId, usuario.id, "vinculo.convite_cancelado", { motoboyId });
            return { motoboy: motoboyPublico(m) };
          }
          if (acao === "renovar") {
            // Renovação antes do desvinculo de 15 dias (D4).
            if (m.statusVinculo !== "ativo")
              throw new dom.ErroDominio("Só vínculo ativo pode ser renovado");
            m.ultimaAtividadeEm = agora();
            m.aviso15DiasEm = undefined;
            await db.auditar(tx, lojaId, usuario.id, "vinculo.renovado", { motoboyId });
            return { motoboy: motoboyPublico(m) };
          }
          if (acao === "suspender") {
            if (m.statusVinculo !== "ativo")
              throw new dom.ErroDominio("Só vínculo ativo pode ser suspenso");
            if (b.pedidos.some((p) => p.motoboyId === motoboyId &&
                ["despachado", "devolucao_pendente"].includes(p.status)))
              throw new dom.ErroDominio("Conclua o pedido em rota/devolução antes de suspender");
            m.statusVinculo = "suspenso";
            m.ativoHoje = false;
            m.status = "offline";
            m.localizacao = undefined;
            await db.auditar(tx, lojaId, usuario.id, "vinculo.suspenso", { motoboyId });
            return { motoboy: motoboyPublico(m) };
          }
          if (acao === "reativar") {
            if (m.statusVinculo === "desligado" || m.statusVinculo === "recusado") {
              throw new dom.ErroDominio(
                "Para ele voltar, convide de novo pelo código identificador dele (o histórico é reaproveitado no aceite).",
              );
            }
            if (m.statusVinculo !== "suspenso")
              throw new dom.ErroDominio("Vínculo não está suspenso");
            m.statusVinculo = "ativo";
            m.desativado = false;
            m.ultimaAtividadeEm = agora();
            await db.auditar(tx, lojaId, usuario.id, "vinculo.reativado", { motoboyId });
            return { motoboy: motoboyPublico(m) };
          }
          // desligar (desativar = nome antigo da mesma ação)
          if (b.pedidos.some((p) => p.motoboyId === motoboyId &&
              ["despachado", "devolucao_pendente"].includes(p.status)))
            throw new dom.ErroDominio(
              "Há pedido em rota/devolução com ele: conclua, devolva ou retorne o pedido à fila antes de desligar",
            );
          const saldo = dom.saldoMotoboy(b, motoboyId);
          const aDevolver = dom.totalADevolverMotoboy(b, motoboyId);
          m.statusVinculo = "desligado";
          m.desativado = true;
          m.desativadoEm = agora();
          m.desativadoPor = usuario.nome;
          m.desligadoEm = m.desativadoEm;
          m.desligadoPor = "loja";
          m.desligamentoMotivo =
            textoValido(corpo.motivo, "motivo", { max: 300, obrigatorio: false }) || undefined;
          m.ativoHoje = false;
          m.status = "offline";
          m.localizacao = undefined;
          if (m.contaId) {
            await tx.query(
              `UPDATE contas_motoboy SET loja_ativa_id = NULL, loja_ativa_desde = NULL,
                 atualizado_em = $3 WHERE id = $1 AND loja_ativa_id = $2`,
              [m.contaId, lojaId, agora()],
            );
          }
          await db.auditar(tx, lojaId, usuario.id, "vinculo.desligado_loja", {
            motoboyId, saldo, aDevolver,
          });
          return {
            motoboy: motoboyPublico(m), saldo, aDevolver,
            aviso: "Vínculo desligado. Extrato, saldo e chat de acerto continuam acessíveis até a pendência zerar.",
          };
        });
        return responder(res, 200, { ok: true, ...resultado });
      }

      // ---- convite pelo código identificador ----
      if (metodo === "POST" && rota === "/api/motoboys/convidar/previa") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        if (!limiteConvite.permitir(lojaId))
          return responder(res, 429, { erro: "Muitos convites seguidos. Aguarde um pouco." });
        const conta = await mb.buscarContaPorCodigo(pool, corpo.codigo);
        // Erro genérico: código inexistente e conta desativada iguais.
        if (!conta || conta.ativo === false || conta.bloqueado_em) {
          await db.auditar(pool, lojaId, usuario.id, "vinculo.convite_codigo_invalido", {});
          return responder(res, 404, { erro: "Código não encontrado. Confira o código com o motoboy." });
        }
        const partes = conta.nome.split(/\s+/);
        const previaNome = `${partes[0]} ${partes.length > 1 ? partes[partes.length - 1][0] + "." : ""}`.trim();
        const placaMascarada = conta.placa
          ? `${conta.placa.slice(0, 3)}•${conta.placa.slice(4)}` : "";
        const { rows: vinculosPrevios } = await pool.query(
          "SELECT status_vinculo, convite_expira_em FROM motoboys WHERE loja_id = $1 AND conta_id = $2",
          [lojaId, conta.id],
        );
        return responder(res, 200, {
          previa: {
            nome: previaNome, placa: placaMascarada,
            jaVinculado: vinculosPrevios.some((v) => ["ativo", "suspenso"].includes(v.status_vinculo)),
            convitePendente: vinculosPrevios.some((v) =>
              v.status_vinculo === "pendente" && v.convite_expira_em > agora()),
            identificacaoPendente: conta.identificacao_pendente === true,
          },
          aviso: "Confira com o motoboy se é ele mesmo antes de enviar o convite.",
        });
      }
      if (metodo === "POST" && rota === "/api/motoboys/convidar") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        if (!limiteConvite.permitir(lojaId))
          return responder(res, 429, { erro: "Muitos convites seguidos. Aguarde um pouco." });
        const diaria = numeroValido(corpo.diaria ?? 80, "diária proposta", { min: 0, max: 100_000 });
        const conta = await mb.buscarContaPorCodigo(pool, corpo.codigo);
        if (!conta || conta.ativo === false || conta.bloqueado_em) {
          await db.auditar(pool, lojaId, usuario.id, "vinculo.convite_codigo_invalido", {});
          return responder(res, 404, { erro: "Código não encontrado. Confira o código com o motoboy." });
        }
        const resultado = await db.emTransacao(pool, async (tx) => {
          await tx.query("SELECT id FROM lojas WHERE id = $1 FOR UPDATE", [lojaId]);
          const linhas = (
            await tx.query(
              "SELECT * FROM motoboys WHERE loja_id = $1 AND conta_id = $2",
              [lojaId, conta.id],
            )
          ).rows;
          if (linhas.length > 1) {
            const comLanc = new Set((
              await tx.query(
                `SELECT DISTINCT motoboy_id FROM lancamentos
                  WHERE motoboy_id IN (${linhas.map((_, i) => `$${i + 1}`).join(",")})`,
                linhas.map((l) => l.id),
              )
            ).rows.map((r) => r.motoboy_id));
            for (const l of linhas) l.tem_historico = comLanc.has(l.id);
          }
          // Reaproveita a linha com histórico (saldo/extrato ficam nela);
          // duplicadas antigas são consolidadas na leitura, nunca apagadas.
          const existente = [...linhas].sort((a, b) =>
            Number(b.tem_historico === true) - Number(a.tem_historico === true))[0];
          if (linhas.some((l) => l.bloqueado_pelo_motoboy)) {
            throw new dom.ErroDominio("Este motoboy não aceita convites desta loja.");
          }
          if (linhas.some((l) => ["ativo", "suspenso"].includes(l.status_vinculo))) {
            throw new dom.ErroDominio("Este motoboy já está vinculado a esta loja.");
          }
          if (linhas.some((l) => l.status_vinculo === "pendente" &&
              l.convite_expira_em > agora())) {
            throw new dom.ErroDominio("Já há um convite pendente para este motoboy.");
          }
          // Sem quarentena: recusou ou foi desligado, a loja pode
          // convidar de novo a qualquer momento (decisão 17/12/2026).
          const pendentesLoja = Number((
            await tx.query(
              `SELECT COUNT(*) AS total FROM motoboys
                WHERE loja_id = $1 AND status_vinculo = 'pendente'
                  AND convite_expira_em > $2`,
              [lojaId, agora()],
            )
          ).rows[0].total);
          if (pendentesLoja >= 20)
            throw new dom.ErroDominio("Muitos convites pendentes nesta loja. Cancele os antigos primeiro.");
          const pendentesConta = Number((
            await tx.query(
              `SELECT COUNT(*) AS total FROM motoboys
                WHERE conta_id = $1 AND status_vinculo = 'pendente'
                  AND convite_expira_em > $2`,
              [conta.id, agora()],
            )
          ).rows[0].total);
          if (pendentesConta >= 10)
            throw new dom.ErroDominio("Este motoboy já tem muitos convites pendentes. Tente depois.");
          const expira = new Date(Date.now() + 7 * 24 * 3600_000).toISOString();
          let vinculoId: string;
          if (existente) {
            vinculoId = existente.id;
            await tx.query(
              `UPDATE motoboys SET status_vinculo = 'pendente', desativado = false,
                 ativo_hoje = false, status = 'offline', diaria = $2,
                 diaria_alterada_em = $3, diaria_alterada_por = $4,
                 convidado_por = $4, convidado_em = $3, convite_expira_em = $5,
                 respondido_em = NULL
               WHERE id = $1`,
              [vinculoId, diaria, agora(), usuario.nome, expira],
            );
          } else {
            vinculoId = novoId();
            const ordem = Number((
              await tx.query(
                "SELECT COALESCE(MAX(ordem_fila), 0) AS maximo FROM motoboys WHERE loja_id = $1",
                [lojaId],
              )
            ).rows[0].maximo) + 1;
            await tx.query(
              `INSERT INTO motoboys (id, loja_id, nome, telefone, placa, cpf_cifrado,
                 ativo_hoje, status, ordem_fila, diaria, diaria_alterada_em,
                 diaria_alterada_por, conta_id, status_vinculo, convidado_por,
                 convidado_em, convite_expira_em)
               VALUES ($1,$2,$3,$4,$5,$6,false,'offline',$7,$8,$9,$10,$11,'pendente',$10,$9,$12)`,
              [
                vinculoId, lojaId, conta.nome, conta.telefone, conta.placa,
                conta.cpf_cifrado, ordem, diaria, agora(), usuario.nome,
                conta.id, expira,
              ],
            );
          }
          await db.auditar(tx, lojaId, usuario.id, "vinculo.convite_enviado", {
            vinculoId, diaria,
          });
          return { vinculoId, expiraEm: expira };
        });
        publicarEvento({
          tipo: "atualizar", lojaId, destino: "motoboy", motoboyId: resultado.vinculoId,
          titulo: "Convite de loja para você",
          texto: "Uma loja te convidou para trabalhar. Abra o aplicativo para aceitar ou recusar.",
        });
        return responder(res, 201, {
          ok: true, ...resultado,
          aviso: "Convite enviado. O motoboy aceita no aplicativo dele; o convite vale por 7 dias.",
        });
      }
      if (metodo === "POST" && rota === "/api/motoboys") {
        return responder(res, 400, {
          erro: "A loja não cadastra mais o motoboy: ele cria a conta única no aplicativo e informa o código identificador; a loja convida pelo código.",
        });
      }
      
      const rotaAtivo = rota.match(/^\/api\/motoboys\/([^/]+)\/ativo$/);
      if (metodo === "POST" && rotaAtivo) {
        if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
        const motoboy = await naLoja(async (b, tx) => {
          const m = dom.definirAtivoHoje(b, rotaAtivo[1], corpo.ativo === true, usuario.nome);
          await db.auditar(tx, lojaId, usuario.id, "motoboy.escala", { motoboyId: m.id, ativo: m.ativoHoje });
          return motoboyPublico(m);
        });
        return responder(res, 200, { motoboy });
      }
      const rotaDiaria = rota.match(/^\/api\/motoboys\/([^/]+)\/diaria$/);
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
        // A cobrar na entrega: informado pela loja ou, em dinheiro/
        // maquininha sem informe, o próprio valor do pedido manual.
        valorACobrar:
          c.valorACobrar === undefined || c.valorACobrar === null
            ? c.pagamento === "dinheiro" || c.pagamento === "maquininha"
              ? Math.round(numeroValido(c.valorPedido ?? 0, "valor do pedido", { min: 0, max: 1_000_000 }) * 100) / 100 || undefined
              : undefined
            : Math.round(numeroValido(c.valorACobrar, "valor a cobrar", { min: 0, max: 1_000_000 }) * 100) / 100,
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
      if (metodo === "POST" && rota === "/api/pedidos") {
        if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
        const pedido = await naLoja((b) => pedidoParaLoja(dom.criarPedido(b, validarNovoPedido(corpo))));
        return responder(res, 201, { pedido });
      }
      if (metodo === "POST" && rota === "/api/despachar") {
        if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
        const pedidoIds = listaIdsValida(corpo.pedidoIds, "pedidos");
        const motoboyId = textoValido(corpo.motoboyId, "motoboy", { max: 64 });
        // Motoboy bloqueado pela plataforma não recebe despacho
        // novo — trava no servidor, não só escondendo na tela.
        const bloqueadoDespacho = await pool.query(
          `SELECT c.bloqueado_em FROM motoboys m
             JOIN contas_motoboy c ON c.id = m.conta_id
            WHERE m.id = $1 AND m.loja_id = $2`,
          [motoboyId, lojaId],
        );
        if (bloqueadoDespacho.rows[0]?.bloqueado_em) {
          return responder(res, 403, {
            erro: "Este motoboy está bloqueado pelo administrador do RotaCerta e não pode receber despacho novo. Despache para outro motoboy.",
            contaBloqueada: true,
          });
        }
        // Motoboy que ainda não aceitou os documentos vigentes não
        // recebe rota nova (extrato/acerto dele seguem visíveis).
        const contaDespacho = await pool.query(
          `SELECT m.conta_id, u.id AS usuario_id FROM motoboys m
             LEFT JOIN usuarios u ON u.motoboy_id = m.id AND u.loja_id = m.loja_id
            WHERE m.id = $1 AND m.loja_id = $2`,
          [motoboyId, lojaId],
        );
        const linhaDespacho = contaDespacho.rows[0];
        if (linhaDespacho && !(await db.aceitouDocumentos(pool, {
          usuarioId: linhaDespacho.usuario_id ?? null,
          contaMotoboyId: linhaDespacho.conta_id ?? null,
        }, DOCUMENTOS_VERSAO, infoDocumentos().hash))) {
          return responder(res, 403, {
            erro: "Este motoboy ainda não aceitou os Termos de Uso e o Aviso de Privacidade vigentes e não pode receber rota nova. Peça para ele abrir o aplicativo atualizado e aceitar; o extrato e o acerto dele continuam visíveis.",
            aceiteDocumentosPendente: true,
            documentosLegais: infoDocumentos(),
          });
        }
        const { pedidos, orderIdsIfood, idsIfoodInternos } = await naLoja(async (b, tx) => {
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
            idsIfoodInternos: despachados
              .filter((p) => p.ifoodOrderId)
              .map((p) => p.id),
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
        // Módulo Logistics: sequência automatizada até "saiu
        // para entrega" — assignDriver → goingToOrigin →
        // arrivedAtOrigin → dispatch, em segundo plano, idempotente.
        // Pedido manual não entra aqui (sem ifoodOrderId).
        for (const pedidoIdInterno of idsIfoodInternos) {
          avancarLogisticaEmSegundoPlano(pool, lojaId, pedidoIdInterno, "dispatch");
        }
        publicarEvento({
          tipo: "despacho", lojaId, destino: "motoboy", motoboyId,
          titulo: pedidos.length > 1
            ? `${pedidos.length} pedidos despachados para você`
            : "Novo despacho para você",
          texto: pedidos.map((p) => `#${p.codigo}`).join(", "),
          pedidoCodigo: pedidos[0]?.codigo,
        });
        return responder(res, 200, {
          pedidos,
          ifoodAviso: !orderIdsIfood.length
            ? "sem_pedidos_ifood"
            : ifoodLigado()
              ? "pendente"
              : "desligado",
        });
      }
      const rotaSaldo = rota.match(/^\/api\/saldos-a-devolver\/([^/]+)\/confirmar$/);
      if (metodo === "POST" && rotaSaldo) {
        // A loja confirma o recebimento (o nome de quem confirmou aparece
        // para o motoboy); motoboy não confirma o próprio.
        if (!ehLoja) return responder(res, 403, { erro: "Só a loja confirma o recebimento de valores" });
        const saldo = await naLoja(async (b, tx) => {
          const confirmado = dom.confirmarRecebimentoValor(b, rotaSaldo[1], usuario.nome);
          await db.auditar(tx, lojaId, usuario.id, "valor.recebimento_confirmado", {
            saldoId: confirmado.id, motoboyId: confirmado.motoboyId,
            pedidoCodigo: confirmado.pedidoCodigo, valor: confirmado.valor,
            forma: confirmado.forma,
          });
          return confirmado;
        });
        return responder(res, 200, { saldo });
      }
      const rotaPedido = rota.match(/^\/api\/pedidos\/([^/]+)\/([a-z-]+)$/);
      if (metodo === "POST" && rotaPedido) {
        const [, id, acao] = rotaPedido;
        // Cancelamento não existe no RotaCerta (logística): a loja cancela
        // direto no painel do iFood. Decisão de pagamento da rota
        // cancelada e encerramento manual são só do administrador;
        // despachar/retornar/código de devolução são da loja.
        if (
          ["decidir-pagamento-cancelamento", "encerrar-preso", "aprovar-localizacao", "nao-devolvido"].includes(acao) &&
          !ehAdmin
        ) {
          return responder(res, 403, { erro: "Só administrador" });
        }
        if (acao === "retornar" && ehLoja) {
          // Retornar pedido despachado dentro do app (troca de motoboy):
          // desfaz só o despacho local, sem comunicar nada ao iFood.
          const pedido = await naLoja(async (b, tx) => {
            const p = dom.retornarPedidoDespachado(b, id, usuario.nome);
            const ultimo = p.retornosDespacho?.[p.retornosDespacho.length - 1];
            await db.auditar(tx, lojaId, usuario.id, "pedido.despacho_retornado", {
              codigo: p.codigo,
              motoboyAnteriorId: ultimo?.motoboyAnteriorId,
              perfil: usuario.perfil,
            });
            return pedidoParaLoja(p);
          });
          return responder(res, 200, {
            pedido,
            mensagem: "Pedido retornado para a fila. Despache para o motoboy certo quando quiser — nada foi comunicado ao iFood.",
          });
        }
        if (acao === "encerrar-preso" && ehAdmin) {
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
        if (acao === "nao-devolvido") {
          // Pedido não devolvido: decisão financeira só da loja.
          // Cancela o prazo automático de 24h.
          if (!ehAdmin)
            return responder(res, 403, { erro: "Só a loja decide o desconto de pedido não devolvido" });
          const opcao = opcaoValida(corpo.opcao, "opção", ["nenhum", "parcial", "total"] as const);
          const valorInformado =
            corpo.valorPedido === undefined || corpo.valorPedido === null
              ? undefined
              : numeroValido(corpo.valorPedido, "valor do pedido", { min: 0, max: 1_000_000 });
          const pedido = await naLoja(async (b, tx) => {
            const p = dom.encerrarNaoDevolvido(b, id, opcao, usuario.nome, valorInformado);
            await db.auditar(tx, lojaId, usuario.id, "pedido.nao_devolvido", {
              codigo: p.codigo, motoboyId: p.motoboyId, opcao,
              valorDescontado: p.naoDevolucao?.valorDescontado,
            });
            return pedidoParaLoja(p);
          });
          return responder(res, 200, { pedido });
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
        if (acao === "aprovar-localizacao" && ehAdmin) {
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
          if (acao === "cheguei") {
            // Botão CHEGUEI: registra a chegada ao cliente
            // (persistida; idempotente) e avisa o iFood em segundo
            // plano (arrivedAtDestination, retomando etapas pendentes
            // antes). Falha do iFood não bloqueia o campo do código.
            // Pedido manual: só registro local. Cancelado/devolução:
            // registrarChegada recusa (fluxo próprio, sem CHEGUEI).
            const gpsChegada =
              corpo.gps && typeof corpo.gps === "object"
                ? {
                    lat: numeroValido((corpo.gps as Record<string, unknown>).lat, "latitude", { min: -90, max: 90 }),
                    lng: numeroValido((corpo.gps as Record<string, unknown>).lng, "longitude", { min: -180, max: 180 }),
                  }
                : undefined;
            const { pedido, ehIfood } = await naLoja(async (b, tx) => {
              const p = dom.registrarChegada(b, id, meuId, gpsChegada);
              await db.auditar(tx, lojaId, usuario.id, "pedido.chegou_ao_cliente", {
                codigo: p.codigo,
                distanciaChegadaM: p.distanciaChegadaM ?? null,
                // só sinal: chegou "longe" não bloqueia o código.
                sinalDistancia: (p.distanciaChegadaM ?? 0) > 300,
              });
              return { pedido: pedidoParaMotoboy(p), ehIfood: Boolean(p.ifoodOrderId) };
            });
            if (ehIfood) {
              avancarLogisticaEmSegundoPlano(pool, lojaId, id, "arrivedAtDestination");
            }
            return responder(res, 200, {
              pedido,
              mensagem: "Chegada registrada. Peça o código ao cliente e confirme a entrega.",
            });
          }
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
                chegou: Boolean(p.logistica?.chegouEm),
                chegadaAvisada: Boolean(p.logistica?.etapas?.arrivedAtDestination),
                // pedido no fluxo Logistics verifica o código
                // pelo endpoint Logistics (última etapa da sequência
                // oficial); fora dele, segue pelo módulo Order.
                viaLogistica: Boolean(
                  p.logistica?.chegouEm ||
                  p.logistica?.codigoSolicitadoEm ||
                  p.logistica?.etapas?.assignDriver,
                ),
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
              // CHEGUEI avisa arrivedAtDestination em segundo plano;
              // se o motoboy digitar o código antes de confirmar, o
              // iFood pode recusar o verify com 412 (chegada não
              // registrada). Espera a etapa concluir (teto curto)
              // antes de validar — só quando ela está pendente.
              if (preparo.chegou && !preparo.chegadaAvisada) {
                await Promise.race([
                  avancarLogistica(pool, lojaId, id, "arrivedAtDestination"),
                  new Promise((r) => setTimeout(r, 8_000)),
                ]).catch(() => {});
              }
              try {
                await confirmarEntregaDaLoja(pool, lojaId, preparo.ifoodOrderId, codigo, {
                  viaLogistica: preparo.viaLogistica,
                });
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
                sinalDistancia: (p.distanciaConfirmacaoM ?? 0) > 300,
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
          if (acao === "solicitar-codigo-devolucao") {
            // Pedido cancelado já despachado: motoboy retorna à loja e
            // pede o código de devolução. O pedido vai para o chat da
            // loja (bolinha de notificação) e fica auditado; a devolução
            // só conclui digitando o código informado pela loja.
            const resultado = await naLoja(async (b, tx) => {
              const p = b.pedidos.find((x) => x.id === id);
              if (!p || p.motoboyId !== meuId || p.status !== "devolucao_pendente") {
                throw new dom.ErroDominio("Este pedido não está aguardando devolução com você");
              }
              const msg: Banco["mensagens"][number] = {
                id: novoId(),
                motoboyId: meuId,
                de: "motoboy",
                autorNome: usuario.nome,
                texto: `Pedido #${p.codigo} foi cancelado e estou retornando à loja para devolver. Pode me passar o código de devolução?`,
                criadoEm: agora(),
              };
              b.mensagens.push(msg);
              await db.auditar(tx, lojaId, usuario.id, "pedido.codigo_devolucao_solicitado", {
                codigo: p.codigo,
              });
              return { mensagem: msg };
            });
            return responder(res, 200, {
              ...resultado,
              aviso: "Pedido de código enviado para a loja no chat. Ao chegar, digite aqui o código que a loja informar.",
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

      // ---- conta global do motoboy ----
      if (usuario.perfil === "motoboy" && contaMotoboyId) {
        const contaAtual = async () => {
          const conta = await mb.buscarContaPorId(pool, contaMotoboyId);
          if (!conta) throw new ErroHttp(404, "Conta não encontrada");
          return conta;
        };
        const resumoConta = async () => {
          const conta = await contaAtual();
          const vinculos = await mb.vinculosDaConta(pool, contaMotoboyId);
          const agoraIso = agora();
          return {
            conta: mb.contaMascarada(conta),
            codigoIdentificador: decifrarOuIlegivel(conta.codigo_cifrado),
            finalidadeCadastro: mb.FINALIDADE_CADASTRO,
            lojaAtivaId: conta.loja_ativa_id ?? undefined,
            vinculos: vinculos.filter((v) => ["ativo", "suspenso"].includes(v.statusVinculo)),
            convites: vinculos.filter(
              (v) => v.statusVinculo === "pendente" &&
                (!v.conviteExpiraEm || v.conviteExpiraEm > agoraIso),
            ),
            lojasTrabalhadas: vinculos
              .filter(lojaTrabalhada)
              .map((v) => ({ ...v, saldoFinal: mb.classificarSaldoFinal(v.saldo) })),
          };
        };
        if (metodo === "GET" && rota === "/api/motoboy/conta") {
          return responder(res, 200, await resumoConta());
        }
        if (metodo === "GET" && rota === "/api/motoboy/conta/exportar") {
          const resumo = await resumoConta();
          const extratos = [];
          for (const v of [...resumo.vinculos, ...resumo.lojasTrabalhadas]) {
            extratos.push(await mb.extratoVinculo(pool, contaMotoboyId, v.vinculoId));
          }
          await db.auditar(pool, null, contaMotoboyId, "motoboy.dados_exportados", {});
          // Exportação é o único lugar com os dados completos do próprio
          // motoboy; respostas rotineiras vão mascaradas (M3).
          const contaPropria = await contaAtual();
          return responder(res, 200, {
            exportadoEm: agora(), ...resumo,
            conta: mb.contaCompleta(contaPropria), extratos,
          });
        }
        if (metodo === "POST" && rota === "/api/motoboy/conta/completar-identificacao") {
          // Conta migrada do modelo antigo completa a identificação (D3).
          // Nome/CPF já guardados valem se o formulário não os enviar
          // (o formulário não tinha esses campos e o servidor os
          // exigia — beco sem saída). Se enviar, o enviado prevalece,
          // pois a conta antiga pode ter só o primeiro nome.
          const conta = await contaAtual();
          if (corpo.aceiteTermos !== true) {
            return responder(res, 400, { erro: "É preciso aceitar os termos para completar a identificação." });
          }
          const aceitouDocsCompletar = corpo.versaoDocumentos === DOCUMENTOS_VERSAO;
          const cpfGuardadoResultado = decifrarResultado(conta.cpf_cifrado);
          const cpfEnviado = typeof corpo.cpf === "string" &&
            corpo.cpf.replace(/\D/g, "");
          // DATA-01: CPF guardado ilegível e formulário sem CPF: pede o
          // CPF explicitamente em vez de falhar como "CPF inválido" ou
          // sobrescrever o cifrado com vazio. Com CPF enviado, o valor
          // novo explícito substitui (correção deliberada).
          if (cpfGuardadoResultado.ilegivel && !cpfEnviado) {
            return responder(res, 400, {
              erro: "Seu CPF guardado está ilegível no sistema. Informe o CPF para completar a identificação.",
              cpfIlegivel: true,
            });
          }
          const cpfGuardado = cpfGuardadoResultado.valor;
          const dados = mb.validarIdentificacao({
            ...corpo,
            nome: (typeof corpo.nome === "string" && corpo.nome.trim()) ? corpo.nome : conta.nome,
            cpf: (typeof corpo.cpf === "string" && corpo.cpf.replace(/\D/g, "")) ? corpo.cpf : cpfGuardado,
            telefone: conta.telefone,
          });
          const [cpfV2, cpfV1] = hashesSensivel(dados.cpf, "cpf");
          const jaCpf = await pool.query(
            "SELECT id FROM contas_motoboy WHERE cpf_hash IN ($1, $2) AND id <> $3",
            [cpfV2, cpfV1, contaMotoboyId],
          );
          if (jaCpf.rows.length)
            return responder(res, 409, { erro: ERRO_CADASTRO_GENERICO });
          await pool.query(
            // cnh_cifrada (coluna legada) NÃO é tocada: CPF só, sem CNH,
            // e campo guardado nunca é apagado por esta escrita.
            `UPDATE contas_motoboy SET nome = $2, email = $3, cpf_cifrado = $4,
               cpf_hash = $5, data_nascimento_cifrada = $6, endereco_cifrado = $7,
               placa = $8, identificacao_pendente = false,
               termos_aceitos_em = COALESCE(termos_aceitos_em, $9),
               termos_versao = COALESCE(termos_versao, $10), atualizado_em = $9
             WHERE id = $1`,
            [
              contaMotoboyId, dados.nome, dados.email ?? conta.email,
              cifrar(dados.cpf), hashSensivel(dados.cpf, "cpf"),
              cifrar(dados.dataNascimento), cifrar(JSON.stringify(dados.endereco)),
              dados.placa, agora(), mb.TERMOS_VERSAO,
            ],
          );
          if (aceitouDocsCompletar) {
            await db.registrarAceiteDocumentos(pool, {
              perfil: "motoboy", usuarioId: usuario.id,
              contaMotoboyId, versao: DOCUMENTOS_VERSAO,
              hashDocumentos: infoDocumentos().hash, ipHash: hashIpAceite(ip),
            });
            aceitesConfirmados.add(chaveAceite);
          }
          await db.auditar(pool, null, contaMotoboyId, "motoboy.identificacao_completada", {});
          return responder(res, 200, { ok: true, ...(await resumoConta()) });
        }
        if (metodo === "POST" && rota === "/api/motoboy/conta/editar") {
          // Edita dados de contato/veículo/endereço. CPF e telefone só pelo
          // suporte (identidade/login não mudam por aqui).
          const conta = await contaAtual();
          if (conta.identificacao_pendente) {
            return responder(res, 400, {
              erro: "Complete sua identificação primeiro (nome completo, CPF, nascimento, endereço).",
              identificacaoPendente: true,
            });
          }
          const atual = mb.contaCompleta(conta);
          // DATA-01: campo guardado ilegível não bloqueia editar o resto
          // nem é sobrescrito. CPF não é gravado nesta rota; nascimento/
          // endereço ilegíveis e não reenviados mantêm o cifrado original
          // byte a byte. Os valores de preenchimento abaixo servem SÓ
          // para a validação dos demais campos e nunca são persistidos
          // (a gravação usa o cifrado original nesses casos).
          const cpfIlegivel = decifrarResultado(conta.cpf_cifrado).ilegivel;
          const nascIlegivel =
            decifrarResultado(conta.data_nascimento_cifrada).ilegivel;
          const endIlegivel = decifrarResultado(conta.endereco_cifrado).ilegivel;
          const dados = mb.validarIdentificacao({
            nome: corpo.nome ?? atual.nome,
            telefone: conta.telefone,
            email: corpo.email ?? atual.email,
            cpf: cpfIlegivel ? "52998224725" : atual.cpf,
            dataNascimento: corpo.dataNascimento ??
              (nascIlegivel ? "1990-01-01" : atual.dataNascimento),
            endereco: corpo.endereco ?? (endIlegivel
              ? { logradouro: "ilegível", numero: "0", bairro: "ilegível",
                  cidade: "ilegível", uf: "DF", cep: "70000000" }
              : atual.endereco),
            placa: corpo.placa ?? atual.placa,
          });
          await pool.query(
            `UPDATE contas_motoboy SET nome = $2, email = $3,
               data_nascimento_cifrada = $4, endereco_cifrado = $5,
               placa = $6, atualizado_em = $7 WHERE id = $1`,
            [
              contaMotoboyId, dados.nome, dados.email ?? null,
              corpo.dataNascimento === undefined && nascIlegivel
                ? conta.data_nascimento_cifrada
                : cifrar(dados.dataNascimento),
              corpo.endereco === undefined && endIlegivel
                ? conta.endereco_cifrado
                : cifrar(JSON.stringify(dados.endereco)),
              dados.placa, agora(),
            ],
          );
          await db.auditar(pool, null, contaMotoboyId, "motoboy.conta_editada", {});
          return responder(res, 200, { ok: true, ...(await resumoConta()) });
        }
        if (metodo === "POST" && rota === "/api/motoboy/codigo/regenerar") {
          const conta = await contaAtual();
          if (!limiteConfirmacaoSenha.permitir(`conta:${contaMotoboyId}`))
            return responder(res, 429, { erro: "Muitas tentativas. Tente em 15 minutos." });
          if (!(await verificarSenhaAsync(String(corpo.senhaAtual ?? ""), conta.senha_hash)))
            return responder(res, 401, { erro: "Senha atual incorreta" });
          const codigo = gerarCodigoMotoboy();
          await pool.query(
            `UPDATE contas_motoboy SET codigo_hash = $2, codigo_cifrado = $3,
               codigo_gerado_em = $4, atualizado_em = $4 WHERE id = $1`,
            [contaMotoboyId, hashSensivel(codigo, "codigo"), cifrar(codigo), agora()],
          );
          await db.auditar(pool, null, contaMotoboyId, "motoboy.codigo_regenerado", {});
          return responder(res, 200, {
            ok: true, codigoIdentificador: codigo,
            aviso: "Código novo gerado. O código antigo não vale mais para convites.",
          });
        }
        const rotaConvite = rota.match(/^\/api\/motoboy\/convites\/([^/]+)\/responder$/);
        if (metodo === "POST" && rotaConvite) {
          // O app envia {resposta:"aceitar"|"recusar"|"bloquear"}; o
          // formato antigo {aceitar:boolean} continua aceito. (Bug
          // 17/12: servidor só lia `aceitar` e todo aceite virava recusa.)
          const resposta = typeof corpo.resposta === "string" ? corpo.resposta : undefined;
          if (resposta !== undefined && !["aceitar", "recusar", "bloquear"].includes(resposta)) {
            return responder(res, 400, { erro: "Resposta ao convite inválida" });
          }
          const aceitar = corpo.aceitar === true || resposta === "aceitar";
          const bloquear = corpo.bloquear === true || resposta === "bloquear";
          const conta = await contaAtual();
          if (aceitar && conta.identificacao_pendente) {
            return responder(res, 400, {
              erro: "Complete sua identificação antes de aceitar um novo vínculo.",
              identificacaoPendente: true,
            });
          }
          const resultado = await db.emTransacao(pool, async (tx) => {
            const vinculo = (
              await tx.query(
                `SELECT m.*, l.nome AS loja_nome FROM motoboys m
                   JOIN lojas l ON l.id = m.loja_id
                  WHERE m.id = $1 AND m.conta_id = $2 FOR UPDATE`,
                [rotaConvite[1], contaMotoboyId],
              )
            ).rows[0];
            if (!vinculo || vinculo.status_vinculo !== "pendente" ||
                (vinculo.convite_expira_em && vinculo.convite_expira_em <= agora())) {
              throw new dom.ErroDominio("Convite não encontrado ou expirado");
            }
            // Recusar convite de loja onde já trabalhou volta o vínculo
            // para "desligado" (histórico/saldo intactos), não apaga nada.
            const statusFinal = aceitar ? "ativo"
              : vinculo.desligado_em ? "desligado" : "recusado";
            await tx.query(
              `UPDATE motoboys SET status_vinculo = $2, respondido_em = $3,
                 bloqueado_pelo_motoboy = $4, desativado = $5,
                 ativo_hoje = false, status = 'offline',
                 ultima_atividade_em = CASE WHEN $2 = 'ativo' THEN $3
                                            ELSE ultima_atividade_em END,
                 aviso_15_dias_em = NULL,
                 desligado_em = CASE WHEN $2 = 'ativo' THEN NULL ELSE desligado_em END,
                 desligado_por = CASE WHEN $2 = 'ativo' THEN NULL ELSE desligado_por END,
                 desligamento_motivo = CASE WHEN $2 = 'ativo' THEN NULL ELSE desligamento_motivo END
               WHERE id = $1`,
              [vinculo.id, statusFinal, agora(), bloquear, !aceitar],
            );
            await db.auditar(tx, vinculo.loja_id, contaMotoboyId,
              aceitar ? "vinculo.convite_aceito" : "vinculo.convite_recusado",
              { vinculoId: vinculo.id, bloquear });
            return { lojaNome: vinculo.loja_nome, lojaId: vinculo.loja_id };
          });
          publicarEvento({
            tipo: "atualizar", lojaId: resultado.lojaId, destino: "loja",
            titulo: aceitar ? "Convite aceito" : "Convite recusado",
            texto: aceitar ? "Um motoboy aceitou o convite da loja." : "Um motoboy recusou o convite da loja.",
          });
          return responder(res, 200, {
            ok: true, ...resultado,
            aviso: aceitar
              ? `Vínculo com ${resultado.lojaNome} ativo. Toque em "Trabalhar nesta loja" para entrar na escala.`
              : "Convite recusado.",
            ...(await resumoConta()),
          });
        }
        const rotaSairVinculo = rota.match(/^\/api\/motoboy\/vinculos\/([^/]+)\/sair$/);
        if (metodo === "POST" && rotaSairVinculo) {
          const resultado = await db.emTransacao(pool, async (tx) => {
            const vinculo = (
              await tx.query(
                `SELECT * FROM motoboys WHERE id = $1 AND conta_id = $2 FOR UPDATE`,
                [rotaSairVinculo[1], contaMotoboyId],
              )
            ).rows[0];
            if (!vinculo || !["ativo", "suspenso"].includes(vinculo.status_vinculo)) {
              throw new dom.ErroDominio("Vínculo não encontrado");
            }
            const emRota = (
              await tx.query(
                `SELECT id FROM pedidos WHERE loja_id = $1 AND motoboy_id = $2
                   AND status IN ('despachado','devolucao_pendente') LIMIT 1`,
                [vinculo.loja_id, vinculo.id],
              )
            ).rows.length;
            if (emRota) {
              throw new dom.ErroDominio(
                "Conclua o pedido em rota/devolução antes de sair desta loja",
              );
            }
            await tx.query(
              `UPDATE motoboys SET status_vinculo = 'desligado', desativado = true,
                 ativo_hoje = false, status = 'offline', localizacao = NULL,
                 desligado_em = $2, desligado_por = 'motoboy'
               WHERE id = $1`,
              [vinculo.id, agora()],
            );
            await tx.query(
              `UPDATE contas_motoboy SET loja_ativa_id = NULL, loja_ativa_desde = NULL,
                 atualizado_em = $3 WHERE id = $1 AND loja_ativa_id = $2`,
              [contaMotoboyId, vinculo.loja_id, agora()],
            );
            await db.auditar(tx, vinculo.loja_id, contaMotoboyId, "vinculo.desligado_motoboy", {
              vinculoId: vinculo.id,
            });
            return { ok: true };
          });
          return responder(res, 200, { ...resultado, ...(await resumoConta()) });
        }
        if (metodo === "POST" && rota === "/api/motoboy/loja-ativa") {
          const vinculoId = textoValido(corpo.vinculoId, "loja", { max: 64 });
          const conta = await contaAtual();
          const resultado = await db.emTransacao(pool, async (tx) => {
            // Travas em ordem fixa (loja -> conta) contra corrida com despacho.
            const alvo = (
              await tx.query(
                `SELECT m.id, m.loja_id, m.status_vinculo, l.nome AS loja_nome,
                        l.ativa AS loja_ativa, l.servico_pausado_em
                   FROM motoboys m JOIN lojas l ON l.id = m.loja_id
                  WHERE m.id = $1 AND m.conta_id = $2`,
                [vinculoId, contaMotoboyId],
              )
            ).rows[0];
            if (!alvo || alvo.status_vinculo !== "ativo") {
              throw new dom.ErroDominio("Você não está vinculado ativo a esta loja");
            }
            if (alvo.loja_ativa === false) {
              throw new dom.ErroDominio("Esta loja está desativada no RotaCerta");
            }
            if (alvo.servico_pausado_em) {
              throw new dom.ErroDominio(
                "O serviço desta loja está pausado. Seu extrato e acerto continuam em Minhas lojas.",
              );
            }
            if (conta.identificacao_pendente &&
                conta.loja_ativa_id && conta.loja_ativa_id !== alvo.loja_id) {
              throw new dom.ErroDominio(
                "Complete sua identificação antes de trocar de loja",
              );
            }
            await tx.query("SELECT id FROM lojas WHERE id = $1 FOR UPDATE", [alvo.loja_id]);
            if (conta.loja_ativa_id && conta.loja_ativa_id !== alvo.loja_id) {
              await tx.query("SELECT id FROM lojas WHERE id = $1 FOR UPDATE", [
                conta.loja_ativa_id,
              ]);
              const pendente = (
                await tx.query(
                  `SELECT p.codigo, p.status FROM pedidos p
                     JOIN motoboys m ON m.id = p.motoboy_id
                    WHERE p.loja_id = $1 AND m.conta_id = $2
                      AND p.status IN ('despachado','devolucao_pendente') LIMIT 1`,
                  [conta.loja_ativa_id, contaMotoboyId],
                )
              ).rows[0];
              if (pendente) {
                throw new dom.ErroDominio(
                  pendente.status === "devolucao_pendente"
                    ? `Conclua a devolução do pedido #${pendente.codigo} na loja atual antes de trocar`
                    : `Conclua o pedido #${pendente.codigo} em rota na loja atual antes de trocar`,
                );
              }
              // Sai da escala/status/localização da loja anterior.
              await tx.query(
                `UPDATE motoboys SET ativo_hoje = false, status = 'offline',
                   localizacao = NULL
                 WHERE conta_id = $1 AND loja_id = $2`,
                [contaMotoboyId, conta.loja_ativa_id],
              );
            }
            await tx.query(
              `UPDATE contas_motoboy SET loja_ativa_id = $2, loja_ativa_desde = $3,
                 atualizado_em = $3 WHERE id = $1`,
              [contaMotoboyId, alvo.loja_id, agora()],
            );
            // D1: selecionar a loja já entra na escala dela.
            await tx.query(
              `UPDATE motoboys SET ativo_hoje = true, status = 'na_loja',
                 ultima_atividade_em = $2, aviso_15_dias_em = NULL WHERE id = $1`,
              [alvo.id, agora()],
            );
            await db.auditar(tx, alvo.loja_id, contaMotoboyId, "motoboy.loja_ativa_selecionada", {
              vinculoId: alvo.id,
            });
            return { lojaId: alvo.loja_id, lojaNome: alvo.loja_nome, vinculoId: alvo.id };
          });
          return responder(res, 200, { ok: true, ...resultado, ...(await resumoConta()) });
        }
        if (metodo === "GET" && rota === "/api/motoboy/faturamento") {
          // Todas as lojas já vinculadas (ativas, suspensas e desligadas):
          // extrato e acerto continuam visíveis após o desligamento.
          const vinculos = await mb.vinculosDaConta(pool, contaMotoboyId);
          const resumoLoja = (v: (typeof vinculos)[number]) => ({
            vinculoId: v.vinculoId, lojaNome: v.lojaNome, saldo: v.saldo,
            saldoBruto: v.saldoBruto, totalADevolver: v.totalADevolver,
            rotas: v.rotas, ehLojaAtiva: v.ehLojaAtiva,
            statusVinculo: v.statusVinculo,
            saldoFinal: mb.classificarSaldoFinal(v.saldo),
            pendenciaFinanceira: v.pendenciaFinanceira,
            desligadoEm: v.desligadoEm, lojaPausada: v.lojaPausada,
          });
          return responder(res, 200, {
            lojas: vinculos.filter(comHistorico).map(resumoLoja),
            lojasTrabalhadas: vinculos.filter(lojaTrabalhada).map(resumoLoja),
          });
        }
        const rotaExtrato = rota.match(/^\/api\/motoboy\/faturamento\/([^/]+)$/);
        if (metodo === "GET" && rotaExtrato) {
          const dataOk = (v: string | null) =>
            v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined;
          const extrato = await mb.extratoVinculo(pool, contaMotoboyId, rotaExtrato[1], {
            inicio: dataOk(url.searchParams.get("inicio")),
            fim: dataOk(url.searchParams.get("fim")),
            limite: Number(url.searchParams.get("limite")) || undefined,
            deslocamento: Number(url.searchParams.get("deslocamento")) || undefined,
          });
          if (!extrato) return responder(res, 404, { erro: "Loja não encontrada no seu cadastro" });
          return responder(res, 200, extrato);
        }
      }

      // ---- visão do motoboy (só os dados dele, só da loja dele) ----
      if (metodo === "GET" && rota === "/api/meu") {
        if (usuario.perfil !== "motoboy" || !contaMotoboyId) {
          return responder(res, 403, { erro: "Só motoboy" });
        }
        if (!lojaId || !usuario.motoboyId) {
          const conta = await mb.buscarContaPorId(pool, contaMotoboyId);
          const vinculos = await mb.vinculosDaConta(pool, contaMotoboyId);
          const pendencias = await mb.pendenciasDaConta(pool, contaMotoboyId);
          const saldoTodas = Math.round(vinculos
            .filter(comHistorico)
            .reduce((a, v) => a + v.saldo, 0) * 100) / 100;
          return responder(res, 200, {
            semLojaAtiva: true,
            loja: null,
            eu: conta ? mb.contaMascarada(conta) : null,
            codigoIdentificador: conta ? decifrarOuIlegivel(conta.codigo_cifrado) : "",
            identificacaoPendente: conta?.identificacao_pendente === true,
            vinculos: vinculos.filter((v) => ["ativo", "suspenso"].includes(v.statusVinculo)),
            convites: vinculos.filter((v) => v.statusVinculo === "pendente" && (!v.conviteExpiraEm || v.conviteExpiraEm > agora())),
            lojasTrabalhadas: vinculos
              .filter(lojaTrabalhada)
              .map((v) => ({ ...v, saldoFinal: mb.classificarSaldoFinal(v.saldo) })),
            pedidos: [], lancamentos: [],
            // Acerto de todas as lojas (inclusive desligadas) continua aqui.
            saldosADevolver: pendencias.saldosADevolver,
            solicitacoes: pendencias.solicitacoes,
            mensagens: [], chatNaoLidas: 0,
            documentosLegais,
            saldo: saldoTodas,
            saldoBruto: Math.round((saldoTodas + pendencias.totalADevolver) * 100) / 100,
            totalADevolver: pendencias.totalADevolver, entregasTotal: 0,
          });
        }
        const id = usuario.motoboyId;
        const enxuto = req.headers["x-rotacerta-estado"] === "2";
        await fecharDevolucoesVencidas(lojaId);
        const [b, totaisMeu] = await Promise.all([
          db.lerLoja(pool, lojaId, enxuto
            ? { janela: { pedidosDias: 7, recenteDias: 30 } } : {}),
          enxuto ? db.totaisLoja(pool, lojaId) : Promise.resolve(null),
        ]);
        const meu = (() => {
          const eu = b.motoboys.find((m) => m.id === id);
          if (!eu) throw new ErroHttp(404, "Motoboy não encontrado");
          const meusLancamentos = b.lancamentos.filter((l) => l.motoboyId === id);
          return {
            loja: { nome: b.loja.nome, lat: b.loja.lat, lng: b.loja.lng },
            eu: motoboyPublico(eu),
            pedidos: b.pedidos
              .filter(
                (p) =>
                  p.motoboyId === id && p.status !== "nao_devolvido" &&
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
            entregasTotal: totaisMeu
              ? (totaisMeu.get(id)?.rotas ?? 0)
              : meusLancamentos.filter((l) => l.tipo === "taxa_entrega").length,
            saldo: totaisMeu ? (totaisMeu.get(id)?.saldo ?? 0) : dom.saldoMotoboy(b, id),
            saldoBruto: totaisMeu
              ? (totaisMeu.get(id)?.saldoBruto ?? 0) : dom.saldoBrutoMotoboy(b, id),
            totalADevolver: totaisMeu
              ? (totaisMeu.get(id)?.totalADevolver ?? 0)
              : dom.totalADevolverMotoboy(b, id),
            saldosADevolver: (b.saldosADevolver ?? []).filter((x) => x.motoboyId === id),
            solicitacoes: b.solicitacoes.filter(
              (s) => s.motoboyId === id && (!enxuto || solicitacaoRecente(s)),
            ),
            mensagens: (() => {
              const minhas = b.mensagens.filter((m) => m.motoboyId === id);
              return enxuto ? minhas.slice(-100) : minhas;
            })(),
            chatNaoLidas: b.mensagens.filter(
              (m) => m.motoboyId === id && m.de === "loja" && !m.lidaPeloMotoboyEm,
            ).length,
          };
        })();
        const leituraMeu = await lerAssinaturaFalhaFechada(
          pool, lojaId, "ler assinatura da loja (motoboy)");
        const assinaturaMeu = leituraMeu.assinatura;
        const [contaMeu, vinculosMeu, pendenciasMeu] = await Promise.all([
          mb.buscarContaPorId(pool, contaMotoboyId),
          mb.vinculosDaConta(pool, contaMotoboyId),
          mb.pendenciasDaConta(pool, contaMotoboyId),
        ]);
        return responder(res, 200, {
          ...meu,
          // Loja pausada: motoboy vê aviso, conclui rota já despachada e
          // mantém extrato/acerto; nada novo é despachado.
          // Falha ao ler = trata como pausada p/ despacho novo, mas o
          // extrato/saldo/rota já despachada acima seguem visíveis.
          lojaPausada: assinaturaMeu?.pausada === true || leituraMeu.erro,
          assinaturaIndisponivel: leituraMeu.erro,
          assinaturaLoja: assinaturaMeu,
          // Saldo a devolver e pagamentos aguardando confirmação de TODAS
          // as lojas (a ativa e as desligadas com acerto aberto).
          saldosADevolverTodas: pendenciasMeu.saldosADevolver,
          solicitacoesTodas: pendenciasMeu.solicitacoes,
          totalADevolverTodas: pendenciasMeu.totalADevolver,
          semLojaAtiva: false,
          codigoIdentificador: contaMeu ? decifrarOuIlegivel(contaMeu.codigo_cifrado) : "",
          identificacaoPendente: contaMeu?.identificacao_pendente === true,
          vinculos: vinculosMeu.filter((v) => ["ativo", "suspenso"].includes(v.statusVinculo)),
          convites: vinculosMeu.filter((v) => v.statusVinculo === "pendente" && (!v.conviteExpiraEm || v.conviteExpiraEm > agora())),
          lojasTrabalhadas: vinculosMeu
            .filter(lojaTrabalhada)
            .map((v) => ({ ...v, saldoFinal: mb.classificarSaldoFinal(v.saldo) })),
          documentosLegais,
        });
      }
      if (metodo === "POST" && rota === "/api/meu/reordenar") {
        if (!usuario.motoboyId) return responder(res, 403, { erro: "Só motoboy" });
        const ids = listaIdsValida(corpo.pedidoIds, "pedidos");
        await naLoja((b) => dom.reordenarEntregas(b, usuario.motoboyId!, ids));
        return responder(res, 200, { ok: true });
      }
      if (metodo === "POST" && rota === "/api/meu/localizacao") {
        if (!usuario.motoboyId) return responder(res, 403, { erro: "Só motoboy" });
        const leituraLoc = lojaId
          ? await lerAssinaturaFalhaFechada(pool, lojaId, "ler assinatura da loja (localização)")
          : { assinatura: null, erro: false };
        if (leituraLoc.erro)
          return responder(res, 503, {
            erro: "Não foi possível confirmar o estado do serviço agora. Tente em instantes; seu extrato e acerto continuam em Minhas lojas.",
            assinaturaIndisponivel: true,
          });
        const assLoc = leituraLoc.assinatura;
        if (assLoc?.pausada)
          return responder(res, 403, {
            erro: "O serviço desta loja está pausado. Seu extrato e acerto continuam em Minhas lojas.",
            servicoPausado: true,
          });
        const lat = numeroValido(corpo.lat, "latitude", { min: -90, max: 90 });
        const lng = numeroValido(corpo.lng, "longitude", { min: -180, max: 180 });
        // anti-burla (só sinal, nunca bloqueia): plausibilidade
        // de velocidade/salto + frequência mínima entre pontos.
        let suspeito = false;
        // SQL direto, sem carregar/travar a loja (Fase 3): GPS é a
        // escrita mais frequente e não pode enfileirar atrás do estado.
        const linhaGps = (await pool.query(
          "SELECT localizacao FROM motoboys WHERE id = $1 AND loja_id = $2",
          [usuario.motoboyId, lojaId],
        )).rows[0];
        if (linhaGps) {
          const anterior = (typeof linhaGps.localizacao === "string"
            ? JSON.parse(linhaGps.localizacao) : linhaGps.localizacao) ?? undefined;
          if (!(anterior && Date.now() - Date.parse(anterior.em) < 1500)) {
            const avaliacao = dom.avaliarPlausibilidadeLocalizacao(anterior, { lat, lng });
            suspeito = avaliacao.suspeito;
            const novaLoc = {
              lat, lng, em: agora(),
              ...(suspeito ? { suspeito: true, velocidadeKmh: avaliacao.velocidadeKmh } : {}),
            };
            await pool.query(
              "UPDATE motoboys SET localizacao = $3 WHERE id = $1 AND loja_id = $2",
              [usuario.motoboyId, lojaId, JSON.stringify(novaLoc)],
            );
            if (suspeito) {
              await db.auditar(pool, lojaId, usuario.id, "antiburla.localizacao_suspeita", {
                velocidadeKmh: avaliacao.velocidadeKmh ?? null,
                distanciaM: avaliacao.distanciaM ?? null,
                sinal: true,
              });
            }
          }
        }
        return responder(res, 200, { ok: true, suspeito });
      }

      // ---- chat ----
      // Contexto: loja ativa do motoboy, ou vínculo informado para acerto
      // após desvinculo com pendência financeira (D5). A loja conversa com
      // vinculados; desligado só enquanto houver pendência.
      const contextoChat = async (): Promise<{ lojaChat: string; vinculoChat: string }> => {
        if (ehLoja) {
          return { lojaChat: lojaId, vinculoChat: textoValido(corpo.motoboyId, "motoboy", { max: 64 }) };
        }
        if (typeof corpo.vinculoId === "string" && corpo.vinculoId) {
          const vinculos = await mb.vinculosDaConta(pool, contaMotoboyId!);
          const v = vinculos.find((x) => x.vinculoId === corpo.vinculoId);
          if (!v) throw new ErroHttp(404, "Loja não encontrada no seu cadastro");
          if (v.statusVinculo !== "ativo" && !v.pendenciaFinanceira) {
            throw new ErroHttp(403, "Chat encerrado: vínculo desligado e sem pendência de acerto");
          }
          return { lojaChat: v.lojaId, vinculoChat: v.vinculoId };
        }
        if (!lojaId || !usuario.motoboyId) {
          throw new ErroHttp(409, "Escolha a loja ativa ou abra o chat pelo extrato da loja do acerto");
        }
        return { lojaChat: lojaId, vinculoChat: usuario.motoboyId };
      };
      // Pendência financeira por SQL direto (SUM/COUNT), sem carregar
      // o estado da loja para mandar uma mensagem de chat (Fase 3).
      const pendenciaFinanceiraSql = async (
        idLoja: string, vinculoId: string,
      ): Promise<boolean> => {
        const [lanc, dev, solic, decisoes] = await Promise.all([
          pool.query(
            "SELECT COALESCE(SUM(valor),0) AS total FROM lancamentos WHERE loja_id = $1 AND motoboy_id = $2",
            [idLoja, vinculoId]),
          pool.query(
            "SELECT COALESCE(SUM(valor),0) AS total FROM saldos_a_devolver WHERE loja_id = $1 AND motoboy_id = $2 AND status = 'pendente'",
            [idLoja, vinculoId]),
          pool.query(
            "SELECT id FROM solicitacoes WHERE loja_id = $1 AND motoboy_id = $2 AND status = 'pendente' LIMIT 1",
            [idLoja, vinculoId]),
          pool.query(
            `SELECT id FROM pedidos WHERE loja_id = $1 AND motoboy_id = $2
              AND pagamento_rota_cancelada->>'status' = 'pendente' LIMIT 1`,
            [idLoja, vinculoId]),
        ]);
        const bruto = Number(lanc.rows[0]?.total) || 0;
        const devolver = Number(dev.rows[0]?.total) || 0;
        return Math.round((bruto - devolver) * 100) !== 0 || devolver > 0 ||
          solic.rows.length > 0 || decisoes.rows.length > 0;
      };
      if (metodo === "POST" && rota === "/api/chat") {
        const texto = textoValido(corpo.texto, "mensagem", { max: 500 });
        const { lojaChat, vinculoChat: motoboyId } = await contextoChat();
        const leituraChat = !ehLoja
          ? await lerAssinaturaFalhaFechada(pool, lojaChat, "ler assinatura da loja (chat)")
          : { assinatura: null, erro: false };
        const assChat = leituraChat.assinatura;
        // Falha ao ler = como pausada: chat operacional recusa, mas
        // rota em andamento/acerto continuam conversando (abaixo).
        const chatPausadoOuIndisponivel =
          !ehLoja && (leituraChat.erro || assChat?.pausada === true);
        // SQL direto sem travar a loja: vínculo + pendência + insert.
        const vinculoRow = (await pool.query(
          "SELECT id, status_vinculo FROM motoboys WHERE id = $1 AND loja_id = $2",
          [motoboyId, lojaChat],
        )).rows[0];
        if (!vinculoRow) throw new dom.ErroDominio("Motoboy não encontrado");
        const temPendencia = await pendenciaFinanceiraSql(lojaChat, motoboyId);
        if (chatPausadoOuIndisponivel) {
          const emRota = (await pool.query(
            `SELECT id FROM pedidos WHERE loja_id = $1 AND motoboy_id = $2
              AND status IN ('despachado','devolucao_pendente') LIMIT 1`,
            [lojaChat, motoboyId],
          )).rows.length > 0;
          if (!emRota && !temPendencia)
            throw new dom.ErroDominio(
              leituraChat.erro
                ? "Não foi possível confirmar o estado do serviço agora. Tente em instantes; seu extrato continua em Minhas lojas."
                : "O serviço desta loja está pausado. O chat volta quando ela for reativada; seu extrato continua em Minhas lojas.",
            );
        }
        if ((vinculoRow.status_vinculo === "pendente" ||
             vinculoRow.status_vinculo === "recusado") && !temPendencia) {
          throw new dom.ErroDominio("Convite ainda não aceito: chat abre após o aceite");
        }
        if (vinculoRow.status_vinculo !== "ativo" && !temPendencia) {
          throw new dom.ErroDominio("Chat encerrado: vínculo desligado e sem pendência de acerto");
        }
        const mensagem: Banco["mensagens"][number] = {
          id: novoId(),
          motoboyId,
          de: ehLoja ? "loja" : "motoboy",
          autorNome: usuario.nome,
          texto,
          criadoEm: agora(),
        };
        await pool.query(
          `INSERT INTO mensagens (id, loja_id, motoboy_id, de, autor_nome, texto, criado_em)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [mensagem.id, lojaChat, motoboyId, mensagem.de, mensagem.autorNome,
           mensagem.texto, mensagem.criadoEm],
        );
        await pool.query(
          "UPDATE motoboys SET ultima_atividade_em = $3 WHERE id = $1 AND loja_id = $2",
          [motoboyId, lojaChat, agora()],
        );
        publicarEvento({
          tipo: "chat", lojaId: lojaChat,
          destino: ehLoja ? "motoboy" : "loja", motoboyId,
          titulo: ehLoja ? "Mensagem da loja" : `Mensagem de ${usuario.nome}`,
          texto: texto.slice(0, 120),
        });
        return responder(res, 201, { mensagem });
      }

      // Abrir a conversa marca como lida (bolinha vermelha some).
      if (metodo === "POST" && rota === "/api/chat/marcar-lido") {
        const { lojaChat, vinculoChat: motoboyId } = await contextoChat();
        const marcadas = ehLoja
          ? (await pool.query(
              `UPDATE mensagens SET lida_loja_em = $3
                WHERE loja_id = $1 AND motoboy_id = $2 AND de = 'motoboy'
                  AND lida_loja_em IS NULL RETURNING id`,
              [lojaChat, motoboyId, agora()],
            )).rows.length
          : (await pool.query(
              `UPDATE mensagens SET lida_motoboy_em = $3
                WHERE loja_id = $1 AND motoboy_id = $2 AND de = 'loja'
                  AND lida_motoboy_em IS NULL RETURNING id`,
              [lojaChat, motoboyId, agora()],
            )).rows.length;
        return responder(res, 200, { ok: true, marcadas });
      }

      // ---- faturamento: pagamento e vale ----
      // Extrato geral da loja: consulta na tela (JSON) e emissão em PDF
      // do mesmo recorte — entregas concluídas do período com nº do
      // pedido, despacho, entrega, motoboy (inclusive desligado) e
      // forma de pagamento, com filtros de período e motoboy.
      if (metodo === "GET" &&
          (rota === "/api/loja/extrato-geral" || rota === "/api/loja/extrato-geral.pdf")) {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        const hojeSp = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
        const dataValida = (v: string | null, padrao: string) =>
          v && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) ? v : padrao;
        const fim = dataValida(url.searchParams.get("fim"), hojeSp);
        const inicioPadrao = new Date(Date.parse(fim) - 29 * 24 * 3600_000)
          .toISOString().slice(0, 10);
        const inicio = dataValida(url.searchParams.get("inicio"), inicioPadrao);
        if (inicio > fim) throw new ErroValidacao("Período inválido: início depois do fim");
        const motoboyFiltro = url.searchParams.get("motoboyId") || "";
        const bExtrato = await db.lerLoja(pool, lojaId);
        const { linhas, lojaNome, motoboyNome } = (() => { const b = bExtrato;
          const nomePorId = new Map(b.motoboys.map((m) => [m.id, m]));
          const linhas: LinhaExtratoGeral[] = b.pedidos
            .filter((ped) => ped.entregueEm && ped.motoboyId &&
              (!motoboyFiltro || ped.motoboyId === motoboyFiltro))
            .filter((ped) => {
              const dia = new Date(ped.entregueEm!).toLocaleDateString("en-CA",
                { timeZone: "America/Sao_Paulo" });
              return dia >= inicio && dia <= fim;
            })
            .sort((a, c) => (a.entregueEm! < c.entregueEm! ? -1 : 1))
            .map((ped) => {
              const m = nomePorId.get(ped.motoboyId!);
              return {
                pedidoCodigo: ped.codigo,
                despachadoEm: ped.despachadoEm,
                entregueEm: ped.entregueEm,
                motoboyNome: m?.nome ?? "Motoboy removido",
                motoboyDesligado: m?.statusVinculo === "desligado",
                pagamento: ped.pagamento,
                valorRota: ped.valorRota ?? 0,
                valorRecebido: ped.valorRecebido ?? 0,
              };
            });
          return {
            linhas, lojaNome: b.loja.nome,
            motoboyNome: motoboyFiltro ? nomePorId.get(motoboyFiltro)?.nome : undefined,
          };
        })();
        if (rota.endsWith(".pdf")) {
          await db.auditar(pool, lojaId, usuario.id, "loja.extrato_geral_pdf", {
            inicio, fim, motoboyId: motoboyFiltro || null, entregas: linhas.length,
          });
          const pdf = gerarPdfExtratoGeral(linhas, {
            lojaNome, inicio, fim, motoboyNome, emitidoEm: agora(),
          });
          res.writeHead(200, {
            "Content-Type": "application/pdf",
            "Content-Disposition":
              `attachment; filename="extrato-geral-${inicio}-a-${fim}.pdf"`,
            "Content-Length": pdf.length,
            "Cache-Control": "no-store",
            "X-RotaCerta-Entregas": String(linhas.length),
          });
          return res.end(pdf);
        }
        return responder(res, 200, {
          lojaNome, inicio, fim, motoboyNome,
          linhas, totais: totaisExtrato(linhas),
        });
      }
      if (metodo === "POST" && rota === "/api/financeiro/solicitar") {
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
        publicarEvento({
          tipo: "pagamento_solicitado", lojaId, destino: "motoboy", motoboyId,
          titulo: tipo === "pagamento" ? "Pagamento registrado pela loja" : "Vale registrado pela loja",
          texto: "Confirme o recebimento no app para valer no seu saldo.",
        });
        return responder(res, 201, { solicitacao });
      }
      const rotaFin = rota.match(/^\/api\/financeiro\/([^/]+)\/resolver$/);
      if (metodo === "POST" && rotaFin) {
        if (!contaMotoboyId) return responder(res, 403, { erro: "Só o motoboy confirma/aceita" });
        let lojaFin = lojaId;
        let vinculoFin = usuario.motoboyId;
        let historicoFin: string[] = [];
        if (typeof corpo.vinculoId === "string" && corpo.vinculoId) {
          const vinculos = await mb.vinculosDaConta(pool, contaMotoboyId);
          const v = vinculos.find((x) => x.vinculoId === corpo.vinculoId);
          if (!v) return responder(res, 404, { erro: "Loja não encontrada no seu cadastro" });
          lojaFin = v.lojaId;
          vinculoFin = v.vinculoId;
          historicoFin = v.historicoIds ?? [];
        }
        if (!lojaFin || !vinculoFin) return responder(res, 409, { erro: "Escolha a loja do acerto" });
        const resultado = await db.comLoja(pool, lojaFin, async (b, tx) => {
          // Solicitação antiga pode estar numa linha duplicada do vínculo
          // consolidado: resolve pelo id dono da solicitação (D9).
          const sol = b.solicitacoes.find((x) => x.id === rotaFin[1]);
          const dono = sol && historicoFin.includes(sol.motoboyId) ? sol.motoboyId : vinculoFin!;
          const s = dom.resolverFinanceiro(b, rotaFin[1], dono, corpo.aceitar === true, usuario.nome);
          await db.auditar(tx, lojaFin, usuario.id, `financeiro.${s.tipo}_${s.status}`, { valor: s.valor });
          return { solicitacao: s, saldo: dom.saldoMotoboy(b, vinculoFin!) };
        });
        publicarEvento({
          tipo: "pagamento_resolvido", lojaId: lojaFin, destino: "loja",
          motoboyId: vinculoFin ?? undefined,
          titulo: resultado.solicitacao.status === "confirmada"
            ? "Motoboy confirmou o recebimento" : "Motoboy recusou a solicitação",
          texto: `${usuario.nome} respondeu à solicitação de ${resultado.solicitacao.tipo}.`,
        });
        return responder(res, 200, resultado);
      }

      // ---- administração: exportação e expurgo LGPD ----
      if (metodo === "POST" && rota === "/api/admin/exportar") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        await confirmarSenhaAdmin();
        const bExport = await db.lerLoja(pool, lojaId);
        const dados = ((b) => ({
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
          }))(bExport);
        await db.auditar(pool, lojaId, usuario.id, "lgpd.exportacao", {
          pedidos: dados.pedidos.length,
          motoboys: dados.motoboys.length,
        });
        return responder(res, 200, dados);
      }
      if (metodo === "POST" && rota === "/api/admin/expurgo") {
        if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
        await confirmarSenhaAdmin();
        const resultado = await db.expurgarDadosAntigos(pool, 90, 180, lojaId);
        await db.auditar(pool, lojaId, usuario.id, "lgpd.expurgo", { ...resultado });
        return responder(res, 200, resultado);
      }

      return responder(res, 404, { erro: "Rota não encontrada" });
    } catch (e) {
      // Resposta já começada/encerrada: nada mais a mandar nesta conexão.
      if (res.writableEnded || res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      if ((e as { code?: string })?.code === "ERR_INVALID_URL") {
        return responder(res, 400, { erro: "URL inválida" });
      }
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
  // requisição inteira em 60s.
  servidor.headersTimeout = 10_000;
  servidor.requestTimeout = 60_000;
  return servidor;
}

// ---- encerramento gracioso (deploy/restart não corta requisição) ----
// SIGTERM/SIGINT: para intervalos e polling, para de aceitar conexão,
// espera as requisições em andamento, fecha o pool e sai com 0 — com
// teto de 10s (long-poll de eventos segura até 25s: passado o teto,
// força). Segundo sinal durante o encerramento força na hora (exit 1).
// unhandledRejection: log sanitizado e segue (uma promise esquecida
// não pode derrubar loja/motoboys). uncaughtException: log sanitizado
// e encerramento gracioso com exit 1 — estado do processo é
// desconhecido, continuar operando pode corromper dado; o supervisor
// (Render) sobe uma instância limpa. Só o processo principal registra
// handlers: criarServidor (testes) não vaza handler nenhum.
export interface RecursosEncerramento {
  servidor: {
    close(cb: (erro?: Error) => void): unknown;
    closeIdleConnections?: () => void;
    closeAllConnections?: () => void;
  };
  intervalos?: NodeJS.Timeout[];
  pararPolling?: () => void;
  pool: { end?: () => Promise<void> };
}
export interface OpcoesEncerramento {
  prazoMs?: number;
  sair?: (codigo: number) => void;
  log?: (mensagem: string) => void;
}
export function criarControladorEncerramento(
  recursos: RecursosEncerramento,
  opcoes: OpcoesEncerramento = {},
): { encerrar(motivo: string, codigo?: number): Promise<void> } {
  const prazoMs = opcoes.prazoMs ?? 10_000;
  const sair = opcoes.sair ?? ((codigo: number) => process.exit(codigo));
  const log = opcoes.log ?? ((m: string) => console.log(m));
  let encerramento: Promise<void> | null = null;
  return {
    encerrar(motivo: string, codigo = 0): Promise<void> {
      if (encerramento) {
        log(`[rotacerta] encerramento forçado (${motivo})`);
        sair(1);
        return encerramento;
      }
      encerramento = (async () => {
        log(`[rotacerta] encerrando (${motivo})…`);
        for (const intervalo of recursos.intervalos ?? [])
          clearInterval(intervalo);
        try { recursos.pararPolling?.(); } catch { /* segue fechando */ }
        const fecharServidor = new Promise<void>((resolve) => {
          try {
            recursos.servidor.close(() => resolve());
            recursos.servidor.closeIdleConnections?.();
          } catch { resolve(); }
        });
        const trabalho = (async () => {
          await fecharServidor;
          await recursos.pool.end?.();
        })();
        let estourou = false;
        await Promise.race([
          trabalho,
          new Promise<void>((resolve) => {
            const teto = setTimeout(() => { estourou = true; resolve(); }, prazoMs);
            teto.unref?.();
          }),
        ]);
        if (estourou) {
          log(`[rotacerta] teto de ${prazoMs}ms no encerramento: forçando`);
          try { recursos.servidor.closeAllConnections?.(); } catch { /* idem */ }
        }
        sair(codigo);
      })();
      return encerramento;
    },
  };
}
export function registrarHandlersProcesso(
  controlador: { encerrar(motivo: string, codigo?: number): Promise<void> },
  processo: Pick<NodeJS.Process, "on"> = process,
): void {
  processo.on("SIGTERM", () => void controlador.encerrar("SIGTERM"));
  processo.on("SIGINT", () => void controlador.encerrar("SIGINT"));
  processo.on("unhandledRejection", (motivo) => {
    logErroSanitizado("promise rejeitada sem tratamento (processo segue)", motivo);
  });
  processo.on("uncaughtException", (erro) => {
    logErroSanitizado("exceção não tratada (encerrando p/ subir limpo)", erro);
    void controlador.encerrar("exceção não tratada", 1);
  });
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
  // P2-8: job que falha loga (sanitizado) em vez de engolir em silêncio.
  await db.expurgarDadosAntigos(pool).catch((e) =>
    logErroSanitizado("job de expurgo de dados antigos (subida)", e));
  const intervalos: NodeJS.Timeout[] = [];
  intervalos.push(setInterval(() => void db.expurgarDadosAntigos(pool).catch((e) =>
    logErroSanitizado("job de expurgo de dados antigos", e)), 24 * 3600_000).unref());
  // Prazo de 24h da devolução: encerra automático (sem desconto) mesmo
  // sem ninguém abrir a tela.
  const verificarPrazos = async () => {
    await mb.processarDesvinculosAutomaticos(pool).catch((e) =>
      logErroSanitizado("job de prazos: desvinculos automáticos", e));
    // Só lojas com devolução pendente vencida entram em comLoja;
    // loja sem pendência não carrega histórico (Fase 3 P1-3c).
    const lojasVencidas = await db.lojasComDevolucaoVencida(pool).catch((e) => {
      logErroSanitizado("job de prazos: buscar devoluções vencidas", e);
      return [] as string[];
    });
    for (const lojaIdVencida of lojasVencidas) {
      await db.comLoja(pool, lojaIdVencida, async (b, tx) => {
        for (const p of dom.verificarPrazosDevolucao(b)) {
          await db.auditar(tx, lojaIdVencida, "sistema", "pedido.nao_devolvido_automatico", {
            codigo: p.codigo, motoboyId: p.motoboyId,
          });
        }
      }).catch((e) =>
        logErroSanitizado(`job de prazos: devoluções da loja ${lojaIdVencida}`, e));
    }
  };
  intervalos.push(setInterval(() => void verificarPrazos(), 5 * 60_000).unref());
  // Pausa automática: o servidor aplica sozinho a cada minuto e
  // avisa loja+motoboys na hora — não depende de alguém abrir a tela
  // (antes era preguiçosa, só na leitura, e parecia demora).
  intervalos.push(setInterval(() => void aplicarPausasComEvento(pool), 60_000).unref());
  void aplicarPausasComEvento(pool);
  const porta = Number(process.env.PORT ?? 3333);
  // Polling de eventos do iFood (30s) só com a integração ligada; falha da
  // API nunca impede a subida nem derruba o servidor (backoff interno).
  const sincronizadorIfood = criarSincronizadorIfood(pool);
  const pollingIfood = sincronizadorIfood.iniciar();
  const servidor = criarServidor({ pool, sincronizadorIfood });
  registrarHandlersProcesso(criarControladorEncerramento({
    servidor, intervalos, pool,
    pararPolling: () => sincronizadorIfood.parar(),
  }));
  servidor.listen(porta, () => {
    console.log(`RotaCerta em http://localhost:${porta} (painel /painel, motoboy /motoboy, plataforma /plataforma)`);
    console.log(
      `Integração iFood: ${ifoodLigado() ? "LIGADA" : "desligada"}` +
        (pollingIfood ? " · polling de eventos a cada 30s" : ""),
    );
    if (!existsSync(join(pastaWeb, "painel.html"))) console.warn("Aviso: web/painel.html não encontrado");
  });
}

const ehEntradaPrincipal =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (process.env.SEM_SERVIDOR !== "1" && ehEntradaPrincipal) {
  principal().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}

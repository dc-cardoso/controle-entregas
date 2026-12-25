// Segurança: senhas, criptografia de campos sensíveis, tokens de sessão,
// rate limiting e validação de entrada. Sem dependências externas além do
// módulo crypto do Node (menos superfície de ataque e de supply-chain).
import {
  createCipheriv,
  hkdfSync,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scrypt,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt) as (
  senha: string,
  salt: Buffer,
  keylen: number,
  opcoes: { N: number; r: number; p: number; maxmem?: number },
) => Promise<Buffer>;

// ---------------------------------------------------------------- senhas
// scrypt (função de derivação forte, recomendada pelo OWASP) com salt
// aleatório por senha. Formato guardado: scrypt$N$r$p$salt$hash (base64).
// Custo medido em 24/12/2026 neste ambiente: N=16384 ~62ms/16MB,
// N=32768 ~121ms/32MB, N=65536 ~249ms/64MB por verificação. Com o
// threadpool padrão (4) e 512MB no Render, N=32768 é o teto seguro
// (4 x 32MB = 128MB); N=65536 quadruplicaria o pico junto do resto do
// processo. NUNCA 2^17 literal: o teto de parâmetros abaixo rejeita.
export const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64 } as const;
// maxmem explícito: o padrão do Node (32MB) REJEITA N=32768
// (ERR_CRYPTO_INVALID_SCRYPT_PARAMS medido) — sem isto, subir o custo
// trancaria todo mundo fora. 128MB cobre o teto aceito (N=65536,r=8).
const SCRYPT_MAXMEM = 128 * 1024 * 1024;
export const opcoesScrypt = (N: number, r: number, p: number) =>
  ({ N, r, p, maxmem: SCRYPT_MAXMEM });

export function hashSenha(senha: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(senha, salt, SCRYPT.keylen, opcoesScrypt(SCRYPT.N, SCRYPT.r, SCRYPT.p));
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), hash.toString("base64")].join("$");
}

// Parâmetros lidos do banco são validados antes do scrypt: um registro
// adulterado com N gigante não pode virar DoS de CPU/memória no login.
function parametrosScryptValidos(n: string, r: string, p: string, salt: Buffer, hash: Buffer): boolean {
  const N = Number(n);
  return (
    Number.isInteger(N) && N >= 1024 && N <= 65536 && (N & (N - 1)) === 0 &&
    Number(r) >= 1 && Number(r) <= 16 && Number(p) >= 1 && Number(p) <= 4 &&
    salt.length >= 8 && salt.length <= 64 && hash.length >= 16 && hash.length <= 128
  );
}

export function verificarSenha(senha: string, guardado: string): boolean {
  try {
    if (typeof senha !== "string" || senha.length > 128) return false;
    const [alg, n, r, p, saltB64, hashB64] = guardado.split("$");
    if (alg !== "scrypt") return false;
    const esperado = Buffer.from(hashB64, "base64");
    const salt = Buffer.from(saltB64, "base64");
    if (!parametrosScryptValidos(n, r, p, salt, esperado)) return false;
    const calculado = scryptSync(senha, salt, esperado.length,
      opcoesScrypt(Number(n), Number(r), Number(p)));
    return calculado.length === esperado.length && timingSafeEqual(calculado, esperado);
  } catch {
    return false;
  }
}

// Versões assíncronas (MESMOS parâmetros do SCRYPT acima — custo de
// segurança intacto): o scrypt roda no threadpool do libuv em vez de
// travar o event loop por ~50-300ms a cada login, congelando todas as
// outras requisições (refresh do painel, polling, motoboys). Use estas
// em qualquer caminho de requisição; as síncronas ficam para seed/testes.
export async function hashSenhaAsync(senha: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(senha, salt, SCRYPT.keylen, opcoesScrypt(SCRYPT.N, SCRYPT.r, SCRYPT.p));
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), hash.toString("base64")].join("$");
}

export async function verificarSenhaAsync(senha: string, guardado: string): Promise<boolean> {
  try {
    if (typeof senha !== "string" || senha.length > 128) return false;
    const [alg, n, r, p, saltB64, hashB64] = guardado.split("$");
    if (alg !== "scrypt") return false;
    const esperado = Buffer.from(hashB64, "base64");
    const salt = Buffer.from(saltB64, "base64");
    if (!parametrosScryptValidos(n, r, p, salt, esperado)) return false;
    const calculado = await scryptAsync(senha, salt, esperado.length,
      opcoesScrypt(Number(n), Number(r), Number(p)));
    return calculado.length === esperado.length && timingSafeEqual(calculado, esperado);
  } catch {
    return false;
  }
}

// Hash antigo (custo menor) continua verificando; no login com senha
// certa ele é regravado no custo atual (parâmetros vão no próprio hash).
export function hashSenhaDesatualizado(guardado: string): boolean {
  const [alg, n, r, p] = String(guardado ?? "").split("$");
  return alg !== "scrypt" || Number(n) < SCRYPT.N || Number(r) < SCRYPT.r || Number(p) < SCRYPT.p;
}

// Hash descartável para gastar o mesmo tempo quando o login não existe
// (evita descobrir quais logins existem pelo tempo de resposta).
export const HASH_DUMMY = hashSenha(randomBytes(18).toString("base64"));

// Política de senha para contas reais: mínimo 10 caracteres, com letras e números.
export function senhaAceitavel(senha: unknown): string | null {
  if (typeof senha !== "string" || senha.length < 10 || senha.length > 128) {
    return "A senha precisa ter entre 10 e 128 caracteres";
  }
  if (!/[A-Za-zÀ-ÿ]/.test(senha) || !/[0-9]/.test(senha)) {
    return "A senha precisa misturar letras e números";
  }
  return null;
}

// Senha temporária forte e legível para repassar uma única vez (admin de
// loja criado/redefinido pela plataforma). Sem caracteres ambíguos (0/O, 1/l).
export function gerarSenhaTemporaria(): string {
  const letras = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz";
  const digitos = "23456789";
  const alfabeto = letras + digitos;
  const bytes = randomBytes(16);
  const chars = [...bytes].map((b) => alfabeto[b % alfabeto.length]);
  // Garante mistura de letras e números (política de senha).
  chars[0] = letras[bytes[0] % letras.length];
  chars[1] = digitos[bytes[1] % digitos.length];
  const bruto = chars.join("");
  return [bruto.slice(0, 4), bruto.slice(4, 8), bruto.slice(8, 12), bruto.slice(12, 16)].join("-");
}

// ------------------------------------------------- criptografia em repouso
// Campos sensíveis (CPF, localizador do iFood, código do cliente, código de
// devolução) são guardados cifrados com AES-256-GCM. A chave vem da variável
// DATA_ENCRYPTION_KEY (32 bytes em base64). Sem ela, deriva de SESSION_SECRET;
// em produção as duas são obrigatórias (o servidor recusa subir sem).

/**
 * Valida a DATA_ENCRYPTION_KEY para a subida do servidor (produção):
 * devolve a mensagem do problema, ou null se estiver válida (base64 que
 * decodifica para exatamente 32 bytes = AES-256). Ausente/vazia também é
 * problema AQUI — quem chama em produção trata como falta; em dev/teste a
 * ausência continua permitida (chave derivada de SESSION_SECRET) e esta
 * função simplesmente não é chamada como exigência.
 */
export function erroDataEncryptionKey(
  valor: string | undefined = process.env.DATA_ENCRYPTION_KEY,
): string | null {
  const bruta = (valor ?? "").trim();
  if (!bruta) return "DATA_ENCRYPTION_KEY (32 bytes base64)";
  if (!/^[A-Za-z0-9+/=_-]+$/.test(bruta) || Buffer.from(bruta, "base64").length !== 32) {
    return "DATA_ENCRYPTION_KEY inválida (precisa decodificar para 32 bytes)";
  }
  return null;
}

let chaveCache: Buffer | null = null;
function chaveDados(): Buffer {
  if (chaveCache) return chaveCache;
  const bruta = process.env.DATA_ENCRYPTION_KEY;
  if (bruta) {
    const erro = erroDataEncryptionKey(bruta);
    if (erro) throw new Error(erro);
    chaveCache = Buffer.from(bruta.trim(), "base64");
  } else {
    // Sem DATA_ENCRYPTION_KEY só em desenvolvimento/teste EXPLÍCITOS.
    // Banco real com NODE_ENV errado (ou ausente) falha fechado em vez
    // de cifrar com chave derivada de segredo fraco/padrão.
    const ambiente = process.env.NODE_ENV ?? "";
    if (ambiente !== "development" && ambiente !== "test") {
      throw new Error(
        "DATA_ENCRYPTION_KEY ausente e NODE_ENV não é development/test: " +
          "recusando cifrar com chave derivada (falha fechado).",
      );
    }
    const segredo = process.env.SESSION_SECRET ?? "dev-apenas-nao-usar-em-producao";
    chaveCache = createHash("sha256").update(`rotacerta-dados:${segredo}`).digest();
  }
  return chaveCache;
}
// Subchaves v2 (HKDF sobre a MESMA chave-mestra; DATA_ENCRYPTION_KEY
// não muda): cifrar e indexar (HMAC de busca) usam material separado.
// Leitura dual: registro v1 (chave-mestra direta) continua legível;
// escrita nova é sempre v2. Índices HMAC antigos são migrados na
// subida (db.migrarIndicesHmacV2) e a busca aceita v1+v2 no caminho.
let subchavesCache: { cifrar: Buffer; indexar: Buffer } | null = null;
function subchavesV2(): { cifrar: Buffer; indexar: Buffer } {
  if (subchavesCache) return subchavesCache;
  const mestra = chaveDados();
  const derivar = (info: string) =>
    Buffer.from(hkdfSync("sha256", mestra, "rotacerta-v2", info, 32));
  subchavesCache = {
    cifrar: derivar("rotacerta:cifrar:v2"),
    indexar: derivar("rotacerta:indexar:v2"),
  };
  return subchavesCache;
}
// Só para testes trocarem o ambiente entre cenários.
export function _resetChaveDados(): void {
  chaveCache = null;
  subchavesCache = null;
}

// Tag GCM sempre com 16 bytes (128 bits), explícita dos dois lados
// (Semgrep gcm-no-tag-length): sem fixar, o decifrar aceita tag
// truncada gravada no banco, o que enfraquece a autenticação. Registros
// antigos já têm tag de 16 bytes (padrão do Node ao cifrar), então a
// mudança é compatível com o que está gravado.
const TAMANHO_TAG_GCM = 16;

export function cifrar(texto: string): string {
  if (!texto) return "";
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", subchavesV2().cifrar, iv, {
    authTagLength: TAMANHO_TAG_GCM,
  });
  const dados = Buffer.concat([cipher.update(texto, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ["v2", iv.toString("base64"), tag.toString("base64"), dados.toString("base64")].join(".");
}

// Falha ao decifrar NÃO pode ser silêncio total (chave trocada em produção
// esvaziaria CPF/localizador/códigos sem ninguém perceber), mas também não
// pode inundar o log a cada carregamento de tela: registra no máximo
// 1x/min por motivo, só o motivo — nunca o conteúdo cifrado nem o claro.
const ultimoLogDecifrar = new Map<string, number>();
function logarFalhaDecifrar(motivo: string): void {
  const agoraMs = Date.now();
  if (agoraMs - (ultimoLogDecifrar.get(motivo) ?? 0) < 60_000) return;
  ultimoLogDecifrar.set(motivo, agoraMs);
  console.error(
    `[seguranca] decifrar falhou (${motivo}): campo cifrado ilegível ` +
      "preservado (não sobrescrito com vazio). Confira se a " +
      "DATA_ENCRYPTION_KEY é a mesma usada ao gravar.",
  );
}

// DATA-01: resultado explícito da leitura de um campo cifrado. Quem
// regrava (carregarLoja -> salvarLoja, completar/editar identificação)
// usa `ilegivel` para PRESERVAR o texto cifrado original em vez de
// sobrescrevê-lo com vazio — sem isso, uma chave trocada/corrupção
// viraria perda irreversível na próxima escrita qualquer. Formato e
// chave não mudam; leitura v1 e v2 preservadas; os chamadores antigos
// de decifrar() continuam com o mesmo contrato ("" em falha).
export interface ResultadoDecifrar {
  valor: string;
  /** Há texto cifrado guardado, mas ele não abre (chave/tag/formato). */
  ilegivel: boolean;
  /** Nada guardado (null/undefined/""): vazio de verdade, não falha. */
  vazio: boolean;
}

export function decifrarResultado(
  guardado: string | null | undefined,
): ResultadoDecifrar {
  if (!guardado) return { valor: "", ilegivel: false, vazio: true };
  const [versao, ivB64, tagB64, dadosB64] = guardado.split(".");
  if ((versao !== "v1" && versao !== "v2") || !ivB64 || !tagB64 || !dadosB64) {
    logarFalhaDecifrar("formato inválido");
    return { valor: "", ilegivel: true, vazio: false };
  }
  const tag = Buffer.from(tagB64, "base64");
  if (tag.length !== TAMANHO_TAG_GCM) {
    logarFalhaDecifrar("tag GCM com tamanho inválido");
    return { valor: "", ilegivel: true, vazio: false };
  }
  try {
    const chave = versao === "v2" ? subchavesV2().cifrar : chaveDados();
    const decipher = createDecipheriv("aes-256-gcm", chave, Buffer.from(ivB64, "base64"), {
      authTagLength: TAMANHO_TAG_GCM,
    });
    decipher.setAuthTag(tag);
    const valor = Buffer.concat([
      decipher.update(Buffer.from(dadosB64, "base64")),
      decipher.final(),
    ]).toString("utf8");
    return { valor, ilegivel: false, vazio: false };
  } catch {
    // Registro corrompido/chave trocada: ilegível explícito em vez de
    // derrubar a loja inteira com 500 a cada carregamento — mas loga
    // (só o motivo, nunca o conteúdo) e quem regrava preserva o original.
    logarFalhaDecifrar("autenticação GCM/chave");
    return { valor: "", ilegivel: true, vazio: false };
  }
}

export function decifrar(guardado: string | null | undefined): string {
  return decifrarResultado(guardado).valor;
}

// Marcador de exibição: tela/exportação mostram "ilegível" em vez de
// vazio silencioso quando há dado guardado que não abre. Vazio de
// verdade continua "" (não é falha criptográfica).
export const MARCADOR_ILEGIVEL = "ilegível";
export function decifrarOuIlegivel(
  guardado: string | null | undefined,
): string {
  const r = decifrarResultado(guardado);
  return r.ilegivel ? MARCADOR_ILEGIVEL : r.valor;
}
export const cifradoIlegivel = (
  guardado: string | null | undefined,
): boolean => decifrarResultado(guardado).ilegivel;

// ------------------------------------------- identificação do motoboy
// CPF: validação completa dos dois dígitos verificadores (D3 alterada:
// cadastro do motoboy exige identificação completa). Rejeita sequências
// repetidas (111.111.111-11 etc.), que passam na conta mas não existem.
export function cpfValido(cpf: unknown): boolean {
  const d = String(cpf ?? "").replace(/\D/g, "");
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  const digito = (base: string, pesoInicial: number): number => {
    let soma = 0;
    for (let i = 0; i < base.length; i++) soma += Number(base[i]) * (pesoInicial - i);
    const resto = (soma * 10) % 11;
    return resto === 10 ? 0 : resto;
  };
  return digito(d.slice(0, 9), 10) === Number(d[9]) &&
    digito(d.slice(0, 10), 11) === Number(d[10]);
}

// Hash com chave (HMAC) para BUSCA/unicidade de dado sensível sem guardar
// em claro: CPF e código identificador. A chave deriva do mesmo material
// da cifra de dados, com contexto próprio por tipo de dado.
export function hashSensivel(texto: string, contexto: string): string {
  return "v2:" + createHmac("sha256", subchavesV2().indexar)
    .update(`rotacerta:${contexto}:${texto}`)
    .digest("hex");
}

// IP do aceite legal (v1.29 L): HMAC com a subchave de indexação —
// SHA-256 puro de IP é reversível por enumeração. Se a chave de dados
// estiver ausente (produção não sobe sem ela; só cenário de teste com
// NODE_ENV trocado no meio), cai para HMAC com SESSION_SECRET em vez
// de derrubar o cadastro/aceite com 500.
export function hashIpAceite(ip: string): string {
  try {
    return hashSensivel(ip, "aceite-ip");
  } catch {
    const segredo = process.env.SESSION_SECRET ?? "dev-apenas-nao-usar-em-producao";
    return createHmac("sha256", segredo).update("aceite-ip:" + ip).digest("hex");
  }
}
// Formato antigo (v1, HMAC com a chave-mestra): só para BUSCA de
// registro ainda não migrado e para a migração reconhecer o antigo.
export function hashSensivelV1(texto: string, contexto: string): string {
  return createHmac("sha256", chaveDados())
    .update(`rotacerta:${contexto}:${texto}`)
    .digest("hex");
}
// Candidatos de busca: v2 (atual) e v1 (legado não migrado).
export const hashesSensivel = (texto: string, contexto: string): string[] =>
  [hashSensivel(texto, contexto), hashSensivelV1(texto, contexto)];

// Código identificador do motoboy: RC-XXXX-XXXX, alfabeto de 32 símbolos
// sem ambíguos (sem 0/O, 1/I/L) = 40 bits. Não é login nem dá acesso:
// só permite à loja enviar convite, que exige aceite dele.
const ALFABETO_CODIGO = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export function gerarCodigoMotoboy(): string {
  const bytes = randomBytes(8);
  const chars = [...bytes].map((b) => ALFABETO_CODIGO[b % ALFABETO_CODIGO.length]);
  return `RC-${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}
export function normalizarCodigoMotoboy(codigo: unknown): string {
  const limpo = String(codigo ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const semPrefixo = limpo.startsWith("RC") ? limpo.slice(2) : limpo;
  if (semPrefixo.length !== 8 || ![...semPrefixo].every((c) => ALFABETO_CODIGO.includes(c))) {
    return "";
  }
  return `RC-${semPrefixo.slice(0, 4)}-${semPrefixo.slice(4)}`;
}

// ------------------------------------------------------------ sessões
// Token opaco aleatório entregue ao cliente; no banco fica só o SHA-256 dele
// (vazamento do banco não entrega sessões válidas).
export const novoTokenSessao = (): string => randomBytes(32).toString("base64url");
export const hashToken = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

// ------------------------------------------------------- webhook iFood
// Assinatura HMAC-SHA256 do corpo bruto com o segredo do webhook.
export function assinaturaValida(corpoBruto: Buffer, assinatura: string, segredo: string): boolean {
  if (!assinatura || !segredo) return false;
  const esperado = createHmac("sha256", segredo).update(corpoBruto).digest("hex");
  const a = Buffer.from(esperado);
  const b = Buffer.from(assinatura.trim().toLowerCase());
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------- rate limiting
// Janela fixa em memória por chave (IP, login...). Numa instância só (plano
// de teste) é suficiente; com várias instâncias, mover para o banco/Redis.
export class Limitador {
  private janelas = new Map<string, { inicio: number; contagem: number }>();
  constructor(
    private limite: number,
    private janelaMs: number,
    // Teto duro de chaves (v1.29 A/N5): token/IP rotativo não enche a
    // memória nem força varredura O(n) a cada chamada num processo de
    // 512MB. Poda é incremental (no máximo 512 entradas examinadas por
    // chamada) e, persistindo o teto, as chaves mais antigas saem —
    // quem rotaciona perde a própria janela, não derruba o processo.
    private maxChaves = 10_000,
  ) {}
  /** true = pode passar; false = estourou o limite. */
  permitir(chave: string, agoraMs = Date.now()): boolean {
    if (!this.janelas.has(chave) && this.janelas.size >= this.maxChaves) {
      let examinadas = 0;
      for (const [k, v] of this.janelas) {
        if (examinadas++ >= 512) break;
        if (agoraMs - v.inicio >= this.janelaMs) this.janelas.delete(k);
      }
      // Ainda no teto: despeja as mais antigas (ordem de inserção).
      while (this.janelas.size >= this.maxChaves) {
        const antiga = this.janelas.keys().next().value;
        if (antiga === undefined) break;
        this.janelas.delete(antiga);
      }
    }
    const atual = this.janelas.get(chave);
    if (!atual || agoraMs - atual.inicio >= this.janelaMs) {
      this.janelas.set(chave, { inicio: agoraMs, contagem: 1 });
      return true;
    }
    atual.contagem += 1;
    return atual.contagem <= this.limite;
  }
  limpar(): void {
    this.janelas.clear();
  }
}

// ------------------------------------------------------------ validação
export class ErroValidacao extends Error {}

export function textoValido(
  valor: unknown,
  campo: string,
  { min = 1, max = 200, obrigatorio = true }: { min?: number; max?: number; obrigatorio?: boolean } = {},
): string {
  if (valor === undefined || valor === null || valor === "") {
    if (!obrigatorio) return "";
    throw new ErroValidacao(`Campo obrigatório: ${campo}`);
  }
  if (typeof valor !== "string") throw new ErroValidacao(`Campo inválido: ${campo}`);
  const t = valor.trim();
  if (t.length < min || t.length > max) {
    throw new ErroValidacao(`Campo ${campo} deve ter entre ${min} e ${max} caracteres`);
  }
  return t;
}

export function numeroValido(
  valor: unknown,
  campo: string,
  { min = -1e9, max = 1e9, obrigatorio = true }: { min?: number; max?: number; obrigatorio?: boolean } = {},
): number {
  if (valor === undefined || valor === null || valor === "") {
    if (!obrigatorio) return 0;
    throw new ErroValidacao(`Campo obrigatório: ${campo}`);
  }
  const n = Number(valor);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new ErroValidacao(`Campo inválido: ${campo}`);
  }
  return n;
}

export function opcaoValida<T extends string>(valor: unknown, campo: string, opcoes: readonly T[]): T {
  if (typeof valor !== "string" || !(opcoes as readonly string[]).includes(valor)) {
    throw new ErroValidacao(`Campo inválido: ${campo}`);
  }
  return valor as T;
}

export function listaIdsValida(valor: unknown, campo: string, maxItens = 50): string[] {
  if (!Array.isArray(valor) || valor.length === 0 || valor.length > maxItens) {
    throw new ErroValidacao(`Campo inválido: ${campo}`);
  }
  for (const item of valor) {
    if (typeof item !== "string" || item.length < 1 || item.length > 64) {
      throw new ErroValidacao(`Campo inválido: ${campo}`);
    }
  }
  return valor as string[];
}

// Corpo JSON precisa ser um objeto simples (nada de arrays, números soltos
// ou chaves de protótipo tentando poluir objetos).
export function corpoObjeto(valor: unknown): Record<string, unknown> {
  if (!valor || typeof valor !== "object" || Array.isArray(valor)) {
    throw new ErroValidacao("Corpo da requisição inválido");
  }
  for (const chave of Object.keys(valor)) {
    if (chave === "__proto__" || chave === "constructor" || chave === "prototype") {
      throw new ErroValidacao("Corpo da requisição inválido");
    }
  }
  return valor as Record<string, unknown>;
}

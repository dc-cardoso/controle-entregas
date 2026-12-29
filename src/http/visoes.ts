// Visões seguras e helpers de sessão/login — refatoração etapa 10.
// O que cada perfil pode ver (CPF mascarado, código nunca na tela),
// cookie de sessão, chave de falha de login. Regra de exposição não
// muda ao mover: mesmos campos, mesmos nomes.
import type { IncomingMessage, ServerResponse } from "node:http";
import * as db from "../db.js";
import type { Banco, Usuario } from "../tipos.js";
import { PRODUCAO } from "./infra.js";
import { ErroValidacao, MARCADOR_ILEGIVEL, senhaAceitavel } from "../seguranca.js";
import { mascararCpf } from "../util.js";

export function tokenDaRequisicao(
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
export const comHistorico = (v: { statusVinculo: string; temHistorico?: boolean; pendenciaFinanceira?: boolean }) =>
  ["ativo", "suspenso", "desligado"].includes(v.statusVinculo) ||
  v.temHistorico === true || v.pendenciaFinanceira === true;
export const lojaTrabalhada = (v: { statusVinculo: string; temHistorico?: boolean; pendenciaFinanceira?: boolean }) =>
  v.statusVinculo === "desligado" ||
  (["pendente", "recusado"].includes(v.statusVinculo) &&
    (v.temHistorico === true || v.pendenciaFinanceira === true));

export const motoboyPublico = (m: Banco["motoboys"][number]) => ({
  ...m,
  // DATA-01: CPF guardado ilegível aparece como "ilegível", não vazio.
  cpf: m.cpfIlegivel ? MARCADOR_ILEGIVEL : mascararCpf(m.cpf),
});
export const pedidoParaLoja = (p: Banco["pedidos"][number]) => {
  const {
    localizador: _l, codigoClienteDigitado: _c, codigoClienteEsperado: _e, ...resto
  } = p;
  return resto;
};
export const pedidoParaMotoboy = (p: Banco["pedidos"][number]) => {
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
export const ultimosPorMotoboy = <T extends { motoboyId: string }>(itens: T[], limite: number): T[] => {
  const contagem = new Map<string, number>();
  const manter = new Set<T>();
  for (let i = itens.length - 1; i >= 0; i--) {
    const n = (contagem.get(itens[i].motoboyId) ?? 0) + 1;
    contagem.set(itens[i].motoboyId, n);
    if (n <= limite) manter.add(itens[i]);
  }
  return itens.filter((item) => manter.has(item));
};
export const solicitacaoRecente = (s: Banco["solicitacoes"][number]): boolean =>
  s.status === "pendente" ||
  Date.parse(s.criadoEm) >= Date.now() - 7 * 24 * 3600_000;

// Senha temporária DIGITADA por quem cadastra/reseta (motoboy e usuários da
// loja): validada com mensagem que aponta o campo exato da tela. Nunca vai
// para log/auditoria; troca obrigatória no primeiro login.
export function senhaTemporariaDigitada(valor: unknown): string {
  const erro = senhaAceitavel(valor);
  if (erro) {
    throw new ErroValidacao(
      erro.replace("A senha", "A senha temporária") +
        " — confira o campo \"Senha temporária\" do formulário",
    );
  }
  return String(valor);
}
export const usuarioPublico = (u: Usuario) => ({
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
export function definirCookieSessao(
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
export const limparCookieSessao = (res: ServerResponse, nomeCookie = "rotacerta_sessao"): void => {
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
export async function cadastroPublicoLojasAberto(pool: db.PoolMinimo): Promise<boolean> {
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
export function urlPublica(req: IncomingMessage): string {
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


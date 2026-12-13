// Token iFood por loja (aplicativo Distribuído) + chamadas da loja.
//
// Cada loja que autorizou o aplicativo no Portal do Parceiro tem um refresh
// token próprio, guardado CIFRADO no banco (src/db.ts). Aqui ele vira access
// token em cache de memória (nunca gravado, nunca exposto), renovado via
// refresh_token antes de vencer. Loja sem autorização distribuída usa o
// comportamento atual (client_credentials do aplicativo Centralizado).
import * as db from "../db.js";
import {
  ErroIfood,
  buscarEventos,
  confirmarEntregaIfood,
  despacharIfood,
  detalhesPedido,
  ifoodLigado,
  marcarProntoIfood,
  motivosCancelamentoIfood,
  obterToken,
  solicitarCancelamentoIfood,
  renovarTokenLojaIfood,
  type EventoIfood,
  type ItemCancelamentoIfood,
} from "./cliente.js";
import { registrarErroIfood } from "./diagnostico.js";

interface CacheLoja {
  accessToken: string;
  expiraEm: number;
  refreshTokenUsado: string; // se o refresh guardado mudar, o cache cai
  // Última conferência da conexão no banco. Dentro de 30s, reusamos o
  // token sem uma consulta ao banco remoto por chamada ao iFood;
  // desconectar/reconectar limpa/substitui o cache na hora, e a cada
  // 30s a conferência completa (refresh guardado) volta a acontecer.
  conferidoEm: number;
}
const CONFERENCIA_CACHE_MS = 30_000;
const cache = new Map<string, CacheLoja>();
const renovando = new Map<string, Promise<string>>();

// Só para testes isolarem cenários.
export function _limparCacheTokensLoja(): void {
  cache.clear();
  renovando.clear();
  motivosCache.clear();
}
export function esquecerTokenLoja(lojaId: string): void {
  cache.delete(lojaId);
  for (const chave of motivosCache.keys()) {
    if (chave.startsWith(`${lojaId}:`)) motivosCache.delete(chave);
  }
}

async function renovar(pool: db.PoolMinimo, lojaId: string, refreshToken: string): Promise<string> {
  let tokens;
  try {
    tokens = await renovarTokenLojaIfood(refreshToken);
  } catch (e) {
    // Diagnóstico: status/código/mensagem sanitizados da renovação.
    await registrarErroIfood(pool, e, { lojaId });
    // Refresh recusado (revogado/expirado): a loja precisa autorizar de
    // novo. Marca a falha para a tela pedir reconexão, sem apagar o
    // merchantId nem os dados da loja.
    if (e instanceof ErroIfood && (e.status === 400 || e.status === 401 || e.status === 403)) {
      cache.delete(lojaId);
      await db.marcarFalhaConexaoIfood(pool, lojaId).catch(() => {});
      await db
        .auditar(pool, lojaId, null, "ifood.conexao_falha", { motivo: "refresh_recusado" })
        .catch(() => {});
    }
    throw e;
  }
  // Se o iFood girar o refresh token, guardamos o novo (cifrado). Se não
  // vier um novo na resposta, o atual continua valendo.
  let refreshAtual = refreshToken;
  if (tokens.refreshToken && tokens.refreshToken !== refreshToken) {
    refreshAtual = tokens.refreshToken;
    await db.atualizarRefreshTokenIfood(pool, lojaId, refreshAtual);
  }
  cache.set(lojaId, {
    accessToken: tokens.accessToken,
    expiraEm: Date.now() + tokens.expiresIn * 1000,
    refreshTokenUsado: refreshAtual,
    conferidoEm: Date.now(),
  });
  return tokens.accessToken;
}

// Access token da loja autorizada; null se a loja não conectou pelo fluxo
// distribuído (aí vale o modo centralizado atual).
export async function tokenDaLoja(
  pool: db.PoolMinimo,
  lojaId: string,
): Promise<string | null> {
  if (!ifoodLigado()) return null;
  const emCache = cache.get(lojaId);
  if (
    emCache &&
    emCache.expiraEm > Date.now() + 5 * 60_000 &&
    Date.now() - emCache.conferidoEm < CONFERENCIA_CACHE_MS
  ) {
    return emCache.accessToken;
  }
  const conexao = await db.buscarConexaoIfood(pool, lojaId);
  if (!conexao) {
    cache.delete(lojaId);
    return null;
  }
  if (
    emCache &&
    emCache.refreshTokenUsado === conexao.refreshToken &&
    emCache.expiraEm > Date.now() + 5 * 60_000
  ) {
    emCache.conferidoEm = Date.now();
    return emCache.accessToken;
  }
  // Uma renovação por loja por vez, mesmo com chamadas simultâneas.
  let emAndamento = renovando.get(lojaId);
  if (!emAndamento) {
    emAndamento = renovar(pool, lojaId, conexao.refreshToken).finally(() => {
      renovando.delete(lojaId);
    });
    renovando.set(lojaId, emAndamento);
  }
  return emAndamento;
}

// Token para uma chamada da loja: o dela, se autorizou; senão o do
// aplicativo (centralizado), como sempre foi.
export async function tokenParaLoja(pool: db.PoolMinimo, lojaId: string): Promise<string> {
  return (await tokenDaLoja(pool, lojaId)) ?? obterToken();
}

// Guarda o access token recém-emitido na autorização, para a primeira
// chamada (listar merchants) não precisar renovar à toa.
export function guardarAccessTokenLoja(
  lojaId: string,
  accessToken: string,
  expiresInSegundos: number,
  refreshToken: string,
): void {
  cache.set(lojaId, {
    accessToken,
    expiraEm: Date.now() + expiresInSegundos * 1000,
    refreshTokenUsado: refreshToken,
    conferidoEm: Date.now(),
  });
}

// ---------------- chamadas da loja já com o token certo ----------------
export const eventosDaLoja = async (
  pool: db.PoolMinimo,
  lojaId: string,
): Promise<EventoIfood[]> => buscarEventos(await tokenParaLoja(pool, lojaId));

export const detalhesPedidoDaLoja = async (
  pool: db.PoolMinimo,
  lojaId: string,
  orderId: string,
) => detalhesPedido(orderId, await tokenParaLoja(pool, lojaId));

export const marcarProntoDaLoja = async (
  pool: db.PoolMinimo,
  lojaId: string,
  orderId: string,
) => marcarProntoIfood(orderId, await tokenParaLoja(pool, lojaId));

export const despacharDaLoja = async (
  pool: db.PoolMinimo,
  lojaId: string,
  orderId: string,
) => despacharIfood(orderId, await tokenParaLoja(pool, lojaId));

// codigoCliente = código digitado pelo motoboy (informado pelo cliente
// na entrega). Nunca o localizador.
export const confirmarEntregaDaLoja = async (
  pool: db.PoolMinimo,
  lojaId: string,
  orderId: string,
  codigoCliente: string,
) => confirmarEntregaIfood(orderId, codigoCliente, await tokenParaLoja(pool, lojaId));

// Motivos de cancelamento eram buscados 2x por cancelamento (abrir o
// modal + validar no servidor ao confirmar). Cache de 60s por
// loja+pedido cobre esse fluxo; se um motivo expirar nesse intervalo, o
// iFood recusa a solicitação e o erro é tratado como sempre foi.
// Solicitar o cancelamento invalida o cache daquele pedido.
const motivosCache = new Map<
  string,
  { em: number; motivos: Awaited<ReturnType<typeof motivosCancelamentoIfood>> }
>();
const MOTIVOS_CACHE_MS = 60_000;

export const motivosCancelamentoDaLoja = async (
  pool: db.PoolMinimo,
  lojaId: string,
  orderId: string,
) => {
  const chave = `${lojaId}:${orderId}`;
  const emCache = motivosCache.get(chave);
  if (emCache && Date.now() - emCache.em < MOTIVOS_CACHE_MS) return emCache.motivos;
  const motivos = await motivosCancelamentoIfood(orderId, await tokenParaLoja(pool, lojaId));
  if (motivosCache.size > 500) motivosCache.clear();
  motivosCache.set(chave, { em: Date.now(), motivos });
  return motivos;
};

export const solicitarCancelamentoDaLoja = async (
  pool: db.PoolMinimo,
  lojaId: string,
  orderId: string,
  codigoMotivo: string,
  itens?: ItemCancelamentoIfood[],
) => {
  motivosCache.delete(`${lojaId}:${orderId}`);
  return solicitarCancelamentoIfood(orderId, codigoMotivo, await tokenParaLoja(pool, lojaId), itens);
};

// Camada de integração com a API oficial do iFood — ISOLADA do resto do sistema.
//
// Estado: implementada contra a documentação oficial (developer.ifood.com.br),
// mas DESLIGADA por padrão. Só liga quando IFOOD_CLIENT_ID e
// IFOOD_CLIENT_SECRET estiverem no ambiente (.env, nunca no código/git).
// Daniel passa as credenciais do sandbox pelo cofre seguro — nunca pelo chat.
//
// Módulos usados (categoria Logística): Autenticação, Ordem, Eventos, Comerciante.
// A confirmação do pedido no iFood continua como a loja já faz hoje; aqui só
// cuidamos de logística: eventos, detalhes, pronto, despacho e confirmação
// de entrega (verifyDeliveryCode com o localizador).

const BASE = "https://merchant-api.ifood.com.br";

export const ifoodLigado = (): boolean =>
  Boolean(process.env.IFOOD_CLIENT_ID && process.env.IFOOD_CLIENT_SECRET);

// Status para a página de Configurações: só presença/ausência, NUNCA valores.
export const statusIntegracaoIfood = () => ({
  ligado: ifoodLigado(),
  credenciaisPresentes: ifoodLigado(),
  webhookConfigurado: Boolean(process.env.IFOOD_WEBHOOK_SECRET),
});

let tokenCache: {
  valor: string;
  expiraEm: number;
  clientId: string;
  clientSecret: string;
} | null = null;

// Erro tipado para o "Testar conexão" explicar o problema sem vazar detalhes
// internos nem valores de credenciais/token.
class ErroIfood extends Error {
  constructor(
    readonly etapa: "autenticacao" | "api",
    readonly status?: number,
  ) {
    super(`iFood ${etapa}${status ? ` HTTP ${status}` : ""}`);
  }
}

// OAuth 2.0 client_credentials. Renova antes de vencer (boa prática oficial).
export async function obterToken(): Promise<string> {
  if (!ifoodLigado()) throw new Error("Integração iFood desligada (sem credenciais no ambiente)");
  const clientId = process.env.IFOOD_CLIENT_ID!;
  const clientSecret = process.env.IFOOD_CLIENT_SECRET!;
  if (
    tokenCache &&
    tokenCache.clientId === clientId &&
    tokenCache.clientSecret === clientSecret &&
    tokenCache.expiraEm > Date.now() + 5 * 60_000
  ) return tokenCache.valor;
  let resp: Response;
  try {
    resp = await fetch(`${BASE}/authentication/v1.0/oauth/token`, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grantType: "client_credentials",
        clientId,
        clientSecret,
      }),
    });
  } catch {
    throw new ErroIfood("autenticacao");
  }
  if (!resp.ok) throw new ErroIfood("autenticacao", resp.status);
  const dados = (await resp.json().catch(() => null)) as
    | { accessToken?: string; expiresIn?: number }
    | null;
  if (!dados?.accessToken) throw new ErroIfood("autenticacao");
  tokenCache = {
    valor: dados.accessToken,
    expiraEm: Date.now() + (dados.expiresIn ?? 3600) * 1000,
    clientId,
    clientSecret,
  };
  return dados.accessToken;
}

async function chamar(caminho: string, metodo: "GET" | "POST", corpo?: unknown) {
  const token = await obterToken();
  let resp: Response;
  try {
    resp = await fetch(`${BASE}${caminho}`, {
      method: metodo,
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
    });
  } catch {
    throw new ErroIfood("api");
  }
  if (!resp.ok) throw new ErroIfood("api", resp.status);
  return resp.status === 202 || resp.status === 204 ? null : resp.json();
}

export interface EventoIfood {
  id: string;
  code: string; // ex.: CONFIRMED, CANCELLED, DISPATCHED
  orderId: string;
  createdAt: string;
}

// Polling de eventos (intervalo recomendado: 30s). Webhook entra depois,
// com endpoint HTTPS público e validação de assinatura.
export const buscarEventos = (): Promise<EventoIfood[]> =>
  chamar("/order/v1.0/orders:polling", "GET") as Promise<EventoIfood[]>;

export const confirmarLeituraEventos = (ids: string[]) =>
  chamar("/order/v1.0/orders:acknowledgment", "POST", { acknowledgedEventIds: ids });

// Detalhes completos: itens, cliente, endereço escrito + coordenadas,
// pagamento e localizador (phone.localizer). Disponíveis por 7 dias.
export const detalhesPedido = (orderId: string) =>
  chamar(`/order/v1.0/orders/${orderId}`, "GET");

// Marcar pronto (antes do despacho, fluxo de entrega própria).
export const marcarProntoIfood = (orderId: string) =>
  chamar(`/order/v1.0/orders/${orderId}/readyToPickup`, "POST", {});

// Despachar entrega própria: avisa o iFood (e o cliente) que saiu para entrega.
export const despacharIfood = (orderId: string) =>
  chamar(`/order/v1.0/orders/${orderId}/dispatch`, "POST", { deliveredBy: "MERCHANT" });

// Confirmar entrega oficialmente: código = localizador do pedido.
// O código do cliente digitado no app do motoboy fica como prova interna.
export const confirmarEntregaIfood = (orderId: string, localizador: string) =>
  chamar(`/order/v1.0/orders/${orderId}/verifyDeliveryCode`, "POST", { code: localizador });

export interface LojaAutorizadaIfood {
  id: string;
  nome: string;
}

// Lojas (merchants) que autorizaram este aplicativo. Para o app Distribuído,
// é assim que o Daniel descobre o merchantId de teste direto no painel, sem
// caçar o ID no portal. Devolvemos SÓ id + nome, mesmo que a API mande mais.
export async function listarLojasAutorizadasIfood(): Promise<LojaAutorizadaIfood[]> {
  const dados = await chamar("/merchant/v1.0/merchants", "GET");
  const lista = Array.isArray(dados)
    ? dados
    : Array.isArray((dados as { merchants?: unknown })?.merchants)
      ? (dados as { merchants: unknown[] }).merchants
      : Array.isArray((dados as { items?: unknown })?.items)
        ? (dados as { items: unknown[] }).items
        : [];
  const lojas: LojaAutorizadaIfood[] = [];
  for (const item of lista) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const id = typeof m.id === "string" ? m.id.trim() : "";
    if (!id) continue;
    const nomeBruto = [m.name, m.corporateName, m.tradeName].find(
      (v) => typeof v === "string" && v.trim(),
    ) as string | undefined;
    lojas.push({ id, nome: nomeBruto?.trim() || "Loja sem nome no iFood" });
  }
  return lojas;
}

// Botão "Testar conexão" das Configurações: autentica com as credenciais do
// ambiente e lista as lojas autorizadas para vincular o merchantId certo.
// Nunca expõe token, client_id ou client_secret ao cliente.
export async function testarConexaoIfood(): Promise<{
  ligado: boolean;
  ok: boolean;
  mensagem: string;
  lojasAutorizadas: LojaAutorizadaIfood[];
}> {
  if (!ifoodLigado()) {
    return {
      ligado: false,
      ok: false,
      lojasAutorizadas: [],
      mensagem:
        "Credenciais ainda não configuradas no servidor (IFOOD_CLIENT_ID e " +
        "IFOOD_CLIENT_SECRET no Environment do Render).",
    };
  }
  try {
    await obterToken();
  } catch (e) {
    const recusada = e instanceof ErroIfood && (e.status === 400 || e.status === 401 || e.status === 403);
    return {
      ligado: true,
      ok: false,
      lojasAutorizadas: [],
      mensagem: recusada
        ? "O iFood recusou as credenciais. Confira se o client_id e o " +
          "client_secret do aplicativo de teste Distribuído foram colados " +
          "corretamente no Environment do Render."
        : "As credenciais estão no servidor, mas o iFood não respondeu à " +
          "autenticação. Tente de novo em alguns instantes.",
    };
  }
  let lojas: LojaAutorizadaIfood[];
  try {
    lojas = await listarLojasAutorizadasIfood();
  } catch (e) {
    const semPermissao = e instanceof ErroIfood && (e.status === 401 || e.status === 403);
    return {
      ligado: true,
      ok: false,
      lojasAutorizadas: [],
      mensagem: semPermissao
        ? "Autenticou no iFood, mas o aplicativo não conseguiu listar as " +
          "lojas autorizadas. Confira se o app de teste é do tipo " +
          "Distribuído e se a loja de teste foi autorizada para ele no portal."
        : "Autenticou no iFood, mas a API não respondeu ao listar as lojas " +
          "autorizadas. Tente de novo em alguns instantes.",
    };
  }
  if (!lojas.length) {
    return {
      ligado: true,
      ok: true,
      lojasAutorizadas: [],
      mensagem:
        "Conexão com o iFood funcionando, mas nenhuma loja autorizou este " +
        "aplicativo ainda. No Portal do Desenvolvedor, autorize a loja de " +
        "teste para o aplicativo Distribuído e teste de novo aqui.",
    };
  }
  return {
    ligado: true,
    ok: true,
    lojasAutorizadas: lojas,
    mensagem:
      `Conexão com o iFood funcionando. ${lojas.length} ` +
      `${lojas.length === 1 ? "loja autorizada encontrada" : "lojas autorizadas encontradas"}: ` +
      "escolha a loja abaixo, toque em “Usar este ID” e depois em Salvar.",
  };
}

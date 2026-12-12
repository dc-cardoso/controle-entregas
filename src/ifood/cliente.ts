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

let tokenCache: { valor: string; expiraEm: number } | null = null;

// OAuth 2.0 client_credentials. Renova antes de vencer (boa prática oficial).
export async function obterToken(): Promise<string> {
  if (!ifoodLigado()) throw new Error("Integração iFood desligada (sem credenciais no ambiente)");
  if (tokenCache && tokenCache.expiraEm > Date.now() + 5 * 60_000) return tokenCache.valor;
  const resp = await fetch(`${BASE}/authentication/v1.0/oauth/token`, {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grantType: "client_credentials",
      clientId: process.env.IFOOD_CLIENT_ID!,
      clientSecret: process.env.IFOOD_CLIENT_SECRET!,
    }),
  });
  if (!resp.ok) throw new Error(`iFood auth falhou: HTTP ${resp.status}`);
  const dados = (await resp.json()) as { accessToken: string; expiresIn: number };
  tokenCache = { valor: dados.accessToken, expiraEm: Date.now() + dados.expiresIn * 1000 };
  return dados.accessToken;
}

async function chamar(caminho: string, metodo: "GET" | "POST", corpo?: unknown) {
  const token = await obterToken();
  const resp = await fetch(`${BASE}${caminho}`, {
    method: metodo,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  if (!resp.ok) throw new Error(`iFood ${metodo} ${caminho} falhou: HTTP ${resp.status}`);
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

// Botão "Testar conexão" das Configurações: confirma que as credenciais do
// ambiente autenticam no iFood, sem expor nenhum valor ao cliente.
export async function testarConexaoIfood(): Promise<{
  ligado: boolean;
  ok: boolean;
  mensagem: string;
}> {
  if (!ifoodLigado()) {
    return {
      ligado: false,
      ok: false,
      mensagem:
        "Credenciais ainda não configuradas no servidor (IFOOD_CLIENT_ID e " +
        "IFOOD_CLIENT_SECRET no Environment do Render).",
    };
  }
  try {
    await obterToken();
    return { ligado: true, ok: true, mensagem: "Conexão com o iFood funcionando." };
  } catch {
    return {
      ligado: true,
      ok: false,
      mensagem:
        "As credenciais estão no servidor, mas o iFood recusou a autenticação " +
        "ou não respondeu. Confira client_id/client_secret no Render.",
    };
  }
}

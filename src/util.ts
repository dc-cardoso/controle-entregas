// Utilidades pequenas e sem dependências externas.
import { randomUUID, randomInt } from "node:crypto";

export const novoId = (): string => randomUUID();
export const agora = (): string => new Date().toISOString();
// Dia civil no fuso das lojas (Brasil): a diária não pode virar às 21h
// locais só porque em UTC já é o dia seguinte (diária duplicada).
export const hoje = (agoraMs: number = Date.now()): string =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(agoraMs));


// Código de devolução aleatório de 4 dígitos (a loja passa ao motoboy no retorno).
export const codigoDevolucao = (): string => String(randomInt(1000, 10000));

// CPF mascarado para exibição: ***.***.789-** (LGPD — nunca mostrar completo na tela)
export function mascararCpf(cpf: string): string {
  const d = cpf.replace(/\D/g, "");
  if (d.length !== 11) return "***";
  return `***.***.${d.slice(6, 9)}-**`;
}

// Distância em km entre dois pontos (fórmula de Haversine).
export function distanciaKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const rad = (g: number) => (g * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Sugestão automática de "tem bebida" olhando o resumo dos itens.
export function sugereBebida(itensResumo: string): boolean {
  return /refrigerante|coca|guaran|suco|água|agua|cerveja|bebida|latinha|garrafa|litro|\b2l\b/i.test(
    itensResumo,
  );
}

export const dinheiro = (v: number): string =>
  v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

// Mensagem de erro segura para log (v1.24): nunca vaza connection string,
// senha/token/segredo que um erro de banco/rede possa carregar no texto.
// Usada no pool (P0-2), nos jobs e na checagem de pausa (P2-8).
export function sanitizarMensagemErro(erro: unknown): string {
  const bruto =
    erro instanceof Error ? `${erro.name}: ${erro.message}` : String(erro ?? "");
  return bruto
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[url-do-banco-redigida]")
    .replace(/\b(password|senha|token|secret|authorization)\b\s*[:=]\s*[^\s,;]+/gi, "$1=[redigido]")
    .slice(0, 300);
}

export function logErroSanitizado(contexto: string, erro: unknown): void {
  console.error(`[rotacerta] ${contexto}: ${sanitizarMensagemErro(erro)}`);
}

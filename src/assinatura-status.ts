// Estado da assinatura mensal por loja (v1.19) — cálculo puro, sem banco
// (db.ts usa para listar lojas; assinatura.ts usa para operar).
// Desenho de Daniel 17/12/2026:
// o administrador da plataforma ativa/renova o período pago (valor e
// forma anotados, sem dado de cartão), pode pausar o serviço na hora
// e pode ligar a pausa automática: vencido o período, a loja tem
// 5 dias corridos de carência (funciona, com aviso) e, sem renovação,
// o serviço pausa sozinho. Loja pausada não opera, mas NENHUM dado é
// apagado: extrato/saldo/histórico do motoboy continuam visíveis.

export const CARENCIA_DIAS = 5;
const DIA_MS = 24 * 3600_000;

export type StatusAssinatura =
  | "sem_assinatura" // nunca ativada (legado/teste): funciona, sem cobrança
  | "ativa"
  | "vencendo" // vence em até 7 dias
  | "carencia" // venceu, dentro dos 5 dias corridos
  | "vencida" // venceu além da carência, pausa automática desligada
  | "pausada_manual"
  | "pausada_automatica";

export interface AssinaturaLoja {
  status: StatusAssinatura;
  pausada: boolean;
  periodoInicio: string | null;
  periodoFim: string | null; // vencimento
  valor: number | null;
  formaPagamento: string | null;
  pausaAutomatica: boolean;
  diasRestantes: number | null; // até vencer (negativo = atraso)
  carenciaAte: string | null; // fim dos 5 dias corridos
  pausadoEm: string | null;
  pausadoPor: string | null;
  pausadoMotivo: string | null;
  mensagem: string;
}

export interface LinhaAssinatura {
  assinatura_inicio?: string | null;
  assinatura_fim?: string | null;
  assinatura_valor?: number | null;
  assinatura_forma?: string | null;
  assinatura_pausa_automatica?: boolean | null;
  servico_pausado_em?: string | null;
  servico_pausado_por?: string | null;
  servico_pausado_motivo?: string | null;
  servico_pausa_tipo?: string | null;
}

const dataBr = (iso: string) =>
  new Date(iso).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });

export function statusAssinatura(
  l: LinhaAssinatura,
  agoraMs: number = Date.now(),
): AssinaturaLoja {
  const fim = l.assinatura_fim ?? null;
  const fimMs = fim ? Date.parse(fim) : NaN;
  const carenciaAte =
    fim && Number.isFinite(fimMs)
      ? new Date(fimMs + CARENCIA_DIAS * DIA_MS).toISOString()
      : null;
  const base = {
    periodoInicio: l.assinatura_inicio ?? null,
    periodoFim: fim,
    valor: l.assinatura_valor ?? null,
    formaPagamento: l.assinatura_forma ?? null,
    pausaAutomatica: l.assinatura_pausa_automatica === true,
    diasRestantes:
      fim && Number.isFinite(fimMs)
        ? Math.ceil((fimMs - agoraMs) / DIA_MS)
        : null,
    carenciaAte,
    pausadoEm: l.servico_pausado_em ?? null,
    pausadoPor: l.servico_pausado_por ?? null,
    pausadoMotivo: l.servico_pausado_motivo ?? null,
  };
  if (l.servico_pausado_em) {
    const automatica = l.servico_pausa_tipo === "automatica";
    return {
      ...base,
      status: automatica ? "pausada_automatica" : "pausada_manual",
      pausada: true,
      mensagem:
        "Serviço pausado. Favor entrar em contato com o administrador do RotaCerta para reativar.",
    };
  }
  if (!fim || !Number.isFinite(fimMs)) {
    return {
      ...base, status: "sem_assinatura", pausada: false,
      mensagem: "Sem assinatura registrada.",
    };
  }
  if (agoraMs <= fimMs) {
    const dias = base.diasRestantes ?? 0;
    return {
      ...base,
      status: dias <= 7 ? "vencendo" : "ativa",
      pausada: false,
      mensagem:
        dias <= 7
          ? `Sua assinatura vence em ${dataBr(fim)} (${dias} dia(s)). Renove para não pausar o serviço.`
          : `Assinatura ativa até ${dataBr(fim)}.`,
    };
  }
  if (carenciaAte && agoraMs <= Date.parse(carenciaAte)) {
    return {
      ...base, status: "carencia", pausada: false,
      mensagem:
        `Assinatura vencida em ${dataBr(fim)}. Você está no período de carência ` +
        `até ${dataBr(carenciaAte)} — renove para o serviço não pausar.`,
    };
  }
  return {
    ...base, status: "vencida", pausada: false,
    mensagem: `Assinatura vencida em ${dataBr(fim)}. Favor entrar em contato com o administrador do RotaCerta.`,
  };
}

/** Deve pausar agora pela regra automática? (vencida além da carência) */
export function devePausarAutomaticamente(
  l: LinhaAssinatura,
  agoraMs: number = Date.now(),
): boolean {
  if (l.servico_pausado_em) return false;
  if (l.assinatura_pausa_automatica !== true) return false;
  if (!l.assinatura_fim) return false;
  const fimMs = Date.parse(l.assinatura_fim);
  return Number.isFinite(fimMs) && agoraMs > fimMs + CARENCIA_DIAS * DIA_MS;
}


// Barramento de eventos em tempo real (v1.13): notificação imediata de
// chat, despacho, pedido novo e financeiro, sem esperar o polling de 8s
// das telas. É memória do processo (1 instância no Render): o evento é
// um AVISO para a tela/serviço recarregar e notificar — a verdade continua
// no banco. Se o processo reiniciar, o cliente recomeça do seq atual e o
// polling normal cobre o buraco (nada se perde, só volta ao ritmo antigo).
//
// Entrega por long-poll: GET /api/eventos/aguardar?desde=<seq> segura a
// resposta até surgir evento para aquele usuário (máx. 25s) e responde na
// hora. Funciona igual na web (cookie), no APK aberto (Bearer) e no
// serviço Android em segundo plano (Bearer) — sem depender de FCM.
import { agora } from "./util.js";

export type TipoEvento =
  | "chat"
  | "despacho"
  | "pedido_novo"
  | "pagamento_solicitado"
  | "pagamento_resolvido"
  | "valor_confirmado"
  | "entrega_confirmada"
  | "atualizar";

export interface EventoTempoReal {
  seq: number;
  tipo: TipoEvento;
  lojaId: string;
  /** Quem deve ser avisado. */
  destino: "loja" | "motoboy";
  /** Vínculo do motoboy envolvido (destino motoboy ou conversa da loja). */
  motoboyId?: string;
  titulo: string;
  texto: string;
  /** Para abrir direto no lugar certo ao tocar na notificação. */
  pedidoCodigo?: string;
  criadoEm: string;
}

const MAX_GUARDADOS = 300;
let seqAtual = 0;
const guardados: EventoTempoReal[] = [];
const ouvintes = new Set<() => void>();

export function publicarEvento(
  ev: Omit<EventoTempoReal, "seq" | "criadoEm">,
): EventoTempoReal {
  const evento: EventoTempoReal = { ...ev, seq: ++seqAtual, criadoEm: agora() };
  guardados.push(evento);
  if (guardados.length > MAX_GUARDADOS)
    guardados.splice(0, guardados.length - MAX_GUARDADOS);
  for (const acordar of [...ouvintes]) acordar();
  return evento;
}

export function seqEventosAtual(): number {
  return seqAtual;
}

export type FiltroEvento = (ev: EventoTempoReal) => boolean;

/**
 * Espera eventos novos para o filtro a partir de `desde`.
 * desde<0 = linha de base: devolve só o seq atual, sem eventos antigos
 * (abrir o app não dispara notificação do passado). desde=0 traz tudo
 * que ainda está guardado — importante para o 1º evento (seq 1) não se
 * perder quando o servidor acabou de subir.
 */
export async function aguardarEventos(
  filtro: FiltroEvento,
  desde: number,
  esperaMs: number,
): Promise<{ seq: number; eventos: EventoTempoReal[] }> {
  if (!Number.isFinite(desde) || desde < 0)
    return { seq: seqAtual, eventos: [] };
  const coletar = () =>
    guardados.filter((ev) => ev.seq > desde && filtro(ev));
  let eventos = coletar();
  if (eventos.length || esperaMs <= 0) return { seq: seqAtual, eventos };
  await new Promise<void>((resolve) => {
    let feito = false;
    const terminar = () => {
      if (feito) return;
      feito = true;
      ouvintes.delete(terminar);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(terminar, esperaMs);
    timer.unref?.();
    ouvintes.add(terminar);
    // Evento pode ter entrado entre coletar() e registrar o ouvinte.
    if (coletar().length) terminar();
  });
  eventos = coletar();
  return { seq: seqAtual, eventos };
}

// Barramento de eventos em tempo real: notificação imediata de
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
  | "assinatura"
  | "atualizar";

export interface EventoTempoReal {
  seq: number;
  tipo: TipoEvento;
  lojaId: string;
  /** Quem deve ser avisado. */
  destino: "loja" | "motoboy" | "loja_e_motoboys";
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

// Ouvinte guarda o próprio filtro e o seq de partida: publicar só acorda
// quem tem evento SEU para entregar. Antes qualquer evento (chat de outra
// loja, por exemplo) acordava todos os long-polls, que respondiam vazios
// na hora e faziam o cliente reconectar em rajada (thundering herd).
interface Ouvinte {
  filtro: FiltroEvento;
  desde: number;
  acordar: () => void;
}
const ouvintes = new Set<Ouvinte>();

export type FiltroEvento = (ev: EventoTempoReal) => boolean;

const casaComFiltro = (ouvinte: Ouvinte, ev: EventoTempoReal): boolean => {
  if (ev.seq <= ouvinte.desde) return false;
  try {
    return ouvinte.filtro(ev);
  } catch {
    return false; // filtro quebrado não derruba quem publica
  }
};

export function publicarEvento(
  ev: Omit<EventoTempoReal, "seq" | "criadoEm">,
): EventoTempoReal {
  const evento: EventoTempoReal = { ...ev, seq: ++seqAtual, criadoEm: agora() };
  guardados.push(evento);
  if (guardados.length > MAX_GUARDADOS)
    guardados.splice(0, guardados.length - MAX_GUARDADOS);
  for (const ouvinte of [...ouvintes]) {
    if (casaComFiltro(ouvinte, evento)) ouvinte.acordar();
  }
  return evento;
}

export function seqEventosAtual(): number {
  return seqAtual;
}

/**
 * Espera eventos novos para o filtro a partir de `desde`.
 * desde<0 = linha de base: devolve só o seq atual, sem eventos antigos
 * (abrir o app não dispara notificação do passado). desde=0 traz tudo
 * que ainda está guardado — importante para o 1º evento (seq 1) não se
 * perder quando o servidor acabou de subir.
 */
export interface OpcoesAguardarEventos {
  /**
   * true = o timer do long-poll não segura o processo (unref). Quem
   * serve HTTP passa true: o socket do servidor já mantém o processo
   * vivo e o long-poll não deve atrasar um encerramento. O padrão
   * (false) mantém o loop vivo — sem isso, um teste que só aguarda
   * evento via o loop esvaziar e o runner cancelava testes seguintes
   * como se tivessem passado.
   */
  naoSegurarProcesso?: boolean;
}

export async function aguardarEventos(
  filtro: FiltroEvento,
  desde: number,
  esperaMs: number,
  opcoes: OpcoesAguardarEventos = {},
): Promise<{ seq: number; eventos: EventoTempoReal[] }> {
  if (!Number.isFinite(desde) || desde < 0)
    return { seq: seqAtual, eventos: [] };
  const coletar = () =>
    guardados.filter((ev) => ev.seq > desde && filtro(ev));
  let eventos = coletar();
  if (eventos.length || esperaMs <= 0) return { seq: seqAtual, eventos };
  // Espera até o prazo ou até evento DO FILTRO. O loop é cinto e
  // suspensório: mesmo se acordar sem evento próprio (corrida), volta a
  // esperar pelo tempo restante em vez de responder vazio cedo demais.
  const prazo = Date.now() + esperaMs;
  while (!eventos.length) {
    const restante = prazo - Date.now();
    if (restante <= 0) break;
    await new Promise<void>((resolve) => {
      let feito = false;
      const ouvinte: Ouvinte = {
        filtro,
        desde,
        acordar: () => terminar(),
      };
      const terminar = () => {
        if (feito) return;
        feito = true;
        ouvintes.delete(ouvinte);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(terminar, restante);
      if (opcoes.naoSegurarProcesso) timer.unref?.();
      ouvintes.add(ouvinte);
      // Evento pode ter entrado entre coletar() e registrar o ouvinte.
      if (coletar().length) terminar();
    });
    eventos = coletar();
  }
  return { seq: seqAtual, eventos };
}

/**
 * Mudança de assinatura (pausar/reativar/renovar): avisa a loja
 * E todos os motoboys vinculados a ela no mesmo evento — antes só a
 * loja era avisada e o motoboy só percebia no polling de 8s (e a loja,
 * se o long-poll estivesse entre ciclos, também demorava a refletir).
 * Quem filtra é o servidor: loja casa por lojaId, motoboy casa se tem
 * vínculo com a loja do evento.
 */
export function publicarEventoAssinatura(
  lojaId: string,
  titulo: string,
  texto: string,
): EventoTempoReal {
  return publicarEvento({
    tipo: "assinatura", lojaId, destino: "loja_e_motoboys", titulo, texto,
  });
}

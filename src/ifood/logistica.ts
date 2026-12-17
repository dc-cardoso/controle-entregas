// Orquestração do módulo Logistics do iFood (v1.17, checklist de
// homologação). Desenho aprovado por Daniel: o motoboy sempre está na
// loja, então assignDriver → goingToOrigin → arrivedAtOrigin → dispatch
// são disparados automaticamente no despacho, em segundo plano, sem
// toques extras e sem travar a operação local; arrivedAtDestination sai
// do botão CHEGUEI do motoboy.
//
// Garantias:
//  - ordem estrita: etapa só é tentada depois da anterior confirmada;
//  - idempotência: etapa registrada no pedido nunca é reenviada;
//    409 (já atribuído/já nessa etapa) conta como confirmada;
//  - retry seguro só em falha transitória (rede/timeout, 429, 5xx),
//    respeitando Retry-After com teto; falha definitiva para a
//    sequência, fica no diagnóstico sanitizado e pode ser retomada
//    depois (novo despacho/CHEGUEI chama avancarLogistica de novo);
//  - pedido manual (sem ifoodOrderId) nunca chama o iFood;
//  - isolamento: tudo passa pelo estado travado da loja (comLoja) e
//    pelo token daquela loja.
import * as db from "../db.js";
import type { EtapaLogisticaIfood } from "../tipos.js";
import { agora } from "../util.js";
import {
  ErroIfood,
  atribuirMotoboyIfood,
  etapaLogisticaIfood,
  ifoodLigado,
} from "./cliente.js";
import { tokenParaLoja } from "./conexao.js";
import { registrarErroIfood } from "./diagnostico.js";

export const SEQUENCIA_LOGISTICA: EtapaLogisticaIfood[] = [
  "assignDriver",
  "goingToOrigin",
  "arrivedAtOrigin",
  "dispatch",
  "arrivedAtDestination",
];

const MAX_TENTATIVAS = 3;
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Falha que vale repetir: sem resposta (rede/timeout), limite (429) ou
// instabilidade do iFood (5xx). 4xx de regra/estado não se resolve
// repetindo — para e registra.
function transitoria(e: unknown): boolean {
  if (!(e instanceof ErroIfood)) return false;
  return e.status === undefined || e.status === 429 || e.status >= 500;
}

interface ContextoPedido {
  ifoodOrderId: string;
  codigo: string;
  motoboyNome: string;
  motoboyTelefone: string;
  etapasFeitas: Set<EtapaLogisticaIfood>;
  chegou: boolean;
}

async function lerContexto(
  pool: db.PoolMinimo,
  lojaId: string,
  pedidoId: string,
): Promise<ContextoPedido | null> {
  return db.comLoja(
    pool,
    lojaId,
    (b) => {
      const p = b.pedidos.find((x) => x.id === pedidoId);
      if (!p?.ifoodOrderId) return null;
      const m = b.motoboys.find((x) => x.id === p.motoboyId);
      return {
        ifoodOrderId: p.ifoodOrderId,
        codigo: p.codigo,
        motoboyNome: m?.nome ?? "",
        motoboyTelefone: m?.telefone ?? "",
        etapasFeitas: new Set(
          Object.keys(p.logistica?.etapas ?? {}) as EtapaLogisticaIfood[],
        ),
        chegou: Boolean(p.logistica?.chegouEm),
      };
    },
    { gravar: false },
  );
}

async function registrarEtapa(
  pool: db.PoolMinimo,
  lojaId: string,
  pedidoId: string,
  etapa: EtapaLogisticaIfood,
  registro: { statusHttp?: number; jaEstava?: boolean },
): Promise<void> {
  await db.comLoja(pool, lojaId, async (b, tx) => {
    const p = b.pedidos.find((x) => x.id === pedidoId);
    if (!p) return;
    p.logistica = {
      ...p.logistica,
      etapas: {
        ...p.logistica?.etapas,
        [etapa]: { em: agora(), ...registro },
      },
    };
    await db.auditar(tx, lojaId, null, `ifood.logistica.${etapa}`, {
      codigo: p.codigo,
      statusHttp: registro.statusHttp ?? null,
      jaEstava: registro.jaEstava === true,
    });
  });
}

// Trava por pedido: despacho em segundo plano + CHEGUEI podem chamar
// avancarLogistica ao mesmo tempo para o mesmo pedido — sem serializar,
// os dois leriam "etapa não feita" e chamariam o iFood em duplicidade
// (o 409 salvaria, mas duplicar chamada é desperdício e ruído).
const emAndamento = new Map<string, Promise<EtapaLogisticaIfood[]>>();

export function avancarLogistica(
  pool: db.PoolMinimo,
  lojaId: string,
  pedidoId: string,
  ate: EtapaLogisticaIfood,
  opcoes: { dormir?: (ms: number) => Promise<void> } = {},
): Promise<EtapaLogisticaIfood[]> {
  const chave = `${lojaId}:${pedidoId}`;
  const anterior = emAndamento.get(chave) ?? Promise.resolve([]);
  const atual = anterior
    .catch(() => [])
    .then(() => avancarLogisticaInterno(pool, lojaId, pedidoId, ate, opcoes));
  emAndamento.set(chave, atual);
  void atual.finally(() => {
    if (emAndamento.get(chave) === atual) emAndamento.delete(chave);
  });
  return atual;
}

// Avança a sequência até `ate` (inclusive), pulando etapas já
// registradas. Nunca lança: falha fica no diagnóstico e a operação
// local segue. Devolve as etapas confirmadas nesta chamada.
async function avancarLogisticaInterno(
  pool: db.PoolMinimo,
  lojaId: string,
  pedidoId: string,
  ate: EtapaLogisticaIfood,
  opcoes: { dormir?: (ms: number) => Promise<void> } = {},
): Promise<EtapaLogisticaIfood[]> {
  const confirmadas: EtapaLogisticaIfood[] = [];
  if (!ifoodLigado()) return confirmadas;
  const dormir = opcoes.dormir ?? espera;
  try {
    const ctx = await lerContexto(pool, lojaId, pedidoId);
    if (!ctx) return confirmadas; // manual ou de outra loja: nada a fazer
    const limite = SEQUENCIA_LOGISTICA.indexOf(ate);
    for (const etapa of SEQUENCIA_LOGISTICA.slice(0, limite + 1)) {
      if (ctx.etapasFeitas.has(etapa)) continue;
      // arrivedAtDestination só depois do CHEGUEI real do motoboy.
      if (etapa === "arrivedAtDestination" && !ctx.chegou) break;
      let feita = false;
      for (let tentativa = 1; tentativa <= MAX_TENTATIVAS && !feita; tentativa++) {
        try {
          const token = await tokenParaLoja(pool, lojaId);
          const { statusHttp } =
            etapa === "assignDriver"
              ? await atribuirMotoboyIfood(
                  ctx.ifoodOrderId,
                  { nome: ctx.motoboyNome, telefone: ctx.motoboyTelefone },
                  token,
                )
              : await etapaLogisticaIfood(ctx.ifoodOrderId, etapa, token);
          await registrarEtapa(pool, lojaId, pedidoId, etapa, { statusHttp });
          feita = true;
        } catch (e) {
          // 409 = já atribuído/já nessa etapa no iFood (ex.: retorno de
          // despacho e novo despacho): conta como confirmada, sem
          // duplicar nem travar a sequência.
          if (e instanceof ErroIfood && e.status === 409) {
            await registrarEtapa(pool, lojaId, pedidoId, etapa, {
              statusHttp: 409,
              jaEstava: true,
            });
            feita = true;
            break;
          }
          if (!transitoria(e) || tentativa === MAX_TENTATIVAS) {
            await registrarErroIfood(pool, e, {
              lojaId,
              tentativa,
              contexto: { etapaLogistica: etapa, pedidoCodigo: ctx.codigo },
            });
            return confirmadas; // não avança fora de ordem
          }
          const retryAfter =
            e instanceof ErroIfood && e.retryAfterMs ? e.retryAfterMs : 0;
          await dormir(Math.min(Math.max(retryAfter, 500 * tentativa), 5_000));
        }
      }
      if (!feita) return confirmadas;
      ctx.etapasFeitas.add(etapa);
      confirmadas.push(etapa);
    }
  } catch (e) {
    // Diagnóstico é melhor-esforço; orquestração nunca derruba operação.
    await registrarErroIfood(pool, e, {
      lojaId,
      contexto: { etapaLogistica: "orquestracao" },
    }).catch(() => {});
  }
  return confirmadas;
}

// Disparo em segundo plano (despacho/CHEGUEI respondem sem esperar o
// iFood, como já acontece com readyToPickup/dispatch do módulo Order).
export function avancarLogisticaEmSegundoPlano(
  pool: db.PoolMinimo,
  lojaId: string,
  pedidoId: string,
  ate: EtapaLogisticaIfood,
): void {
  if (!ifoodLigado()) return;
  setImmediate(() => {
    void avancarLogistica(pool, lojaId, pedidoId, ate).catch(() => {});
  });
}

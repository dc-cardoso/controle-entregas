// Operações de assinatura mensal por loja: confirmar pagamento
// e renovar +1 mês, pausar/reativar serviço, pausa automática após
// 5 dias corridos de carência. Cálculo de status em assinatura-status.ts.
import * as db from "./db.js";
import { ErroValidacao } from "./seguranca.js";
import { agora, novoId } from "./util.js";
import {
  CARENCIA_DIAS,
  devePausarAutomaticamente,
  statusAssinatura,
  type AssinaturaLoja,
} from "./assinatura-status.js";

export {
  CARENCIA_DIAS,
  devePausarAutomaticamente,
  statusAssinatura,
  type AssinaturaLoja,
  type LinhaAssinatura,
  type StatusAssinatura,
} from "./assinatura-status.js";

const dataBr = (iso: string) =>
  new Date(iso).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
const DIA_MS = 24 * 3600_000;

/**
 * Aplica a pausa automática onde devida (uma loja ou todas). Preguiçosa
 * e idempotente: roda ao abrir plataforma/painel e no ciclo de polling,
 * sem precisar de cron — servidor que dorme pausa na primeira acordada,
 * e o bloqueio vale a partir daí (nada opera vencido além da carência
 * sem passar por aqui antes: login/estado/despacho chamam isto).
 */
export async function aplicarPausasAutomaticas(
  pool: db.PoolMinimo,
  lojaId?: string,
  agoraMs: number = Date.now(),
): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT id, nome, assinatura_fim, assinatura_pausa_automatica,
            servico_pausado_em
       FROM lojas
      WHERE servico_pausado_em IS NULL
        AND assinatura_pausa_automatica = true
        AND assinatura_fim IS NOT NULL
        ${lojaId ? "AND id = $1" : ""}`,
    lojaId ? [lojaId] : [],
  );
  const pausadas: string[] = [];
  for (const l of rows) {
    if (!devePausarAutomaticamente(l, agoraMs)) continue;
    await db.emTransacao(pool, async (tx) => {
      const r = await tx.query(
        `UPDATE lojas
            SET servico_pausado_em = $2, servico_pausado_por = 'sistema (pausa automática)',
                servico_pausado_motivo = $3, servico_pausa_tipo = 'automatica'
          WHERE id = $1 AND servico_pausado_em IS NULL
          RETURNING id`,
        [
          l.id,
          new Date(agoraMs).toISOString(),
          `Assinatura vencida em ${dataBr(l.assinatura_fim)} sem renovação após ${CARENCIA_DIAS} dias de carência`,
        ],
      );
      if (!r.rows.length) return;
      pausadas.push(l.id);
      await db.auditar(tx, l.id, null, "assinatura.pausada_automatica", {
        nomeLoja: l.nome,
        periodoFim: l.assinatura_fim,
        carenciaDias: CARENCIA_DIAS,
      });
    });
  }
  return pausadas;
}

export async function assinaturaDaLoja(
  pool: db.Consultavel,
  lojaId: string,
): Promise<AssinaturaLoja | null> {
  const { rows } = await pool.query(
    `SELECT assinatura_inicio, assinatura_fim, assinatura_valor,
            assinatura_forma, assinatura_pausa_automatica,
            servico_pausado_em, servico_pausado_por,
            servico_pausado_motivo, servico_pausa_tipo
       FROM lojas WHERE id = $1`,
    [lojaId],
  );
  return rows.length ? statusAssinatura(rows[0]) : null;
}

const FORMAS = ["pix", "cartao", "boleto", "dinheiro", "transferencia", "outro"];

function dataValida(valor: unknown, rotulo: string): string {
  const s = typeof valor === "string" ? valor.trim() : "";
  // Aceita AAAA-MM-DD (campo date) ou ISO completo.
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) throw new ErroValidacao(`${rotulo} inválida: use o formato AAAA-MM-DD`);
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T12:00:00-03:00`);
  if (Number.isNaN(d.getTime())) throw new ErroValidacao(`${rotulo} inválida`);
  return d.toISOString();
}

const somarUmMes = (iso: string): string => {
  const d = new Date(iso);
  const dia = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + 1);
  // 31/jan + 1 mês não pode virar 3/mar: volta ao último dia do mês.
  if (d.getUTCDate() < dia) d.setUTCDate(0);
  return d.toISOString();
};

export interface DadosPagamento {
  valor?: unknown;
  formaPagamento?: unknown;
  periodoInicio?: unknown;
  periodoFim?: unknown;
  pausaAutomatica?: unknown;
  observacao?: unknown;
  chaveIdempotencia?: unknown;
}

/**
 * Ativa/renova: registra o pagamento e o novo período, despausa o
 * serviço. Sem datas explícitas: início = hoje (ou o fim atual, se
 * ainda vigente — renovar adiantado empilha, não perde dias) e fim =
 * início + 1 mês. É a ativação manual após o admin confirmar o
 * pagamento (Pix etc.) — nenhum dado de cartão é guardado.
 */
export async function registrarPagamentoERenovar(
  pool: db.PoolMinimo,
  lojaId: string,
  autor: { id: string; nome: string },
  dados: DadosPagamento,
): Promise<{ encontrada: boolean; assinatura?: AssinaturaLoja }> {
  // Parse pt-BR e en-US sem virar 100x (v1.29 K): "1.234,56" e
  // "149,90" são pt-BR; "149.90" é ponto decimal; "1.234" sozinho é
  // milhar pt-BR. Número da tela passa direto.
  const valor = Number(
    typeof dados.valor === "string"
      ? (() => {
          const t = dados.valor.trim().replace(/^R\$\s*/i, "");
          if (t.includes(",")) return t.replace(/\./g, "").replace(",", ".");
          if (/^\d{1,3}(\.\d{3})+$/.test(t)) return t.replace(/\./g, "");
          return t;
        })()
      : dados.valor,
  );
  if (!Number.isFinite(valor) || valor < 0 || valor > 100_000)
    throw new ErroValidacao("Valor do pagamento inválido");
  const forma = String(dados.formaPagamento ?? "pix").toLowerCase();
  if (!FORMAS.includes(forma))
    throw new ErroValidacao("Forma de pagamento inválida (pix, cartao, boleto, dinheiro, transferencia ou outro)");
  const observacao =
    typeof dados.observacao === "string"
      ? dados.observacao.trim().slice(0, 300)
      : "";
  return db.emTransacao(pool, async (tx) => {
    const { rows } = await tx.query(
      "SELECT * FROM lojas WHERE id = $1 FOR UPDATE",
      [lojaId],
    );
    if (!rows.length) return { encontrada: false };
    const loja = rows[0];
    const agoraIso = agora();
    let inicio: string;
    if (dados.periodoInicio) {
      inicio = dataValida(dados.periodoInicio, "Data de início do período");
    } else if (
      loja.assinatura_fim &&
      Date.parse(loja.assinatura_fim) > Date.now() &&
      !loja.servico_pausado_em
    ) {
      inicio = loja.assinatura_fim; // renovação adiantada empilha
    } else {
      inicio = agoraIso;
    }
    const fim = dados.periodoFim
      ? dataValida(dados.periodoFim, "Data de fim do período")
      : somarUmMes(inicio);
    if (Date.parse(fim) <= Date.parse(inicio))
      throw new ErroValidacao("O fim do período precisa ser depois do início");
    if (Date.parse(fim) - Date.parse(inicio) > 400 * DIA_MS)
      throw new ErroValidacao("Período longo demais (máximo ~13 meses por registro)");
    // Clique duplo/reenvio com a MESMA chave de idempotência não
    // empilha mês em dobro; confirmar outro pagamento de
    // verdade usa chave nova. Sem chave (API antiga), segue como antes.
    const chave = typeof dados.chaveIdempotencia === "string"
      ? dados.chaveIdempotencia.trim().slice(0, 80) || null : null;
    if (chave) {
      const { rows: ja } = await tx.query(
        "SELECT id FROM pagamentos_assinatura WHERE chave_idempotencia = $1 LIMIT 1",
        [chave],
      );
      if (ja.length)
        throw new ErroValidacao(
          "Este pagamento já foi confirmado (clique duplo ou reenvio). Nada foi cobrado/renovado de novo.",
        );
    }
    const pausaAutomatica =
      dados.pausaAutomatica === undefined
        ? loja.assinatura_pausa_automatica === true
        : dados.pausaAutomatica === true;
    await tx.query(
      `INSERT INTO pagamentos_assinatura
         (id, loja_id, valor, forma_pagamento, periodo_inicio, periodo_fim,
          observacao, registrado_por, registrado_em, chave_idempotencia)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [novoId(), lojaId, Math.round(valor * 100) / 100, forma, inicio, fim,
       observacao || null, autor.nome, agoraIso, chave],
    );
    await tx.query(
      `UPDATE lojas
          SET assinatura_inicio = $2, assinatura_fim = $3,
              assinatura_valor = $4, assinatura_forma = $5,
              assinatura_pausa_automatica = $6,
              servico_pausado_em = NULL, servico_pausado_por = NULL,
              servico_pausado_motivo = NULL, servico_pausa_tipo = NULL
        WHERE id = $1`,
      [lojaId, inicio, fim, Math.round(valor * 100) / 100, forma, pausaAutomatica],
    );
    await db.auditar(tx, lojaId, autor.id, "assinatura.pagamento_registrado", {
      nomeLoja: loja.nome, valor, formaPagamento: forma,
      periodoInicio: inicio, periodoFim: fim, pausaAutomatica,
      estavaPausada: Boolean(loja.servico_pausado_em),
    });
    const assinatura = statusAssinatura({
      assinatura_inicio: inicio, assinatura_fim: fim,
      assinatura_valor: valor, assinatura_forma: forma,
      assinatura_pausa_automatica: pausaAutomatica,
      servico_pausado_em: null,
    });
    return { encontrada: true, assinatura };
  });
}

export async function pausarServico(
  pool: db.PoolMinimo,
  lojaId: string,
  autor: { id: string; nome: string },
  motivo?: unknown,
): Promise<{ encontrada: boolean; assinatura?: AssinaturaLoja }> {
  const motivoTexto =
    typeof motivo === "string" ? motivo.trim().slice(0, 300) : "";
  return db.emTransacao(pool, async (tx) => {
    const { rows } = await tx.query(
      "SELECT * FROM lojas WHERE id = $1 FOR UPDATE",
      [lojaId],
    );
    if (!rows.length) return { encontrada: false };
    await tx.query(
      `UPDATE lojas
          SET servico_pausado_em = $2, servico_pausado_por = $3,
              servico_pausado_motivo = $4, servico_pausa_tipo = 'manual'
        WHERE id = $1`,
      [lojaId, agora(), autor.nome, motivoTexto || null],
    );
    await db.auditar(tx, lojaId, autor.id, "assinatura.pausada_manual", {
      nomeLoja: rows[0].nome, motivo: motivoTexto || null,
    });
    return { encontrada: true, assinatura: await assinaturaDaLoja(tx, lojaId) ?? undefined };
  });
}

/** Reativar sem registrar pagamento (ex.: pausa manual por engano). */
export async function reativarServico(
  pool: db.PoolMinimo,
  lojaId: string,
  autor: { id: string; nome: string },
): Promise<{ encontrada: boolean; assinatura?: AssinaturaLoja }> {
  return db.emTransacao(pool, async (tx) => {
    const { rows } = await tx.query(
      "SELECT * FROM lojas WHERE id = $1 FOR UPDATE",
      [lojaId],
    );
    if (!rows.length) return { encontrada: false };
    await tx.query(
      `UPDATE lojas
          SET servico_pausado_em = NULL, servico_pausado_por = NULL,
              servico_pausado_motivo = NULL, servico_pausa_tipo = NULL
        WHERE id = $1`,
      [lojaId],
    );
    await db.auditar(tx, lojaId, autor.id, "assinatura.reativada", {
      nomeLoja: rows[0].nome,
      periodoFim: rows[0].assinatura_fim ?? null,
    });
    return { encontrada: true, assinatura: await assinaturaDaLoja(tx, lojaId) ?? undefined };
  });
}

export async function configurarPausaAutomatica(
  pool: db.PoolMinimo,
  lojaId: string,
  autor: { id: string; nome: string },
  ligada: boolean,
): Promise<{ encontrada: boolean; assinatura?: AssinaturaLoja }> {
  return db.emTransacao(pool, async (tx) => {
    const { rows } = await tx.query(
      "SELECT nome FROM lojas WHERE id = $1 FOR UPDATE",
      [lojaId],
    );
    if (!rows.length) return { encontrada: false };
    await tx.query(
      "UPDATE lojas SET assinatura_pausa_automatica = $2 WHERE id = $1",
      [lojaId, ligada],
    );
    await db.auditar(tx, lojaId, autor.id, "assinatura.pausa_automatica_configurada", {
      nomeLoja: rows[0].nome, ligada,
    });
    return { encontrada: true, assinatura: await assinaturaDaLoja(tx, lojaId) ?? undefined };
  });
}

export async function historicoPagamentos(
  pool: db.Consultavel,
  lojaId: string,
  limite = 24,
) {
  const { rows } = await pool.query(
    `SELECT valor, forma_pagamento, periodo_inicio, periodo_fim,
            observacao, registrado_por, registrado_em
       FROM pagamentos_assinatura
      WHERE loja_id = $1
      ORDER BY registrado_em DESC
      LIMIT $2`,
    [lojaId, limite],
  );
  return rows.map((r) => ({
    valor: Number(r.valor),
    formaPagamento: r.forma_pagamento,
    periodoInicio: r.periodo_inicio,
    periodoFim: r.periodo_fim,
    observacao: r.observacao ?? null,
    registradoPor: r.registrado_por,
    registradoEm: r.registrado_em,
  }));
}

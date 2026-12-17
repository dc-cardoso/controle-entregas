// Relatórios do administrador da plataforma (v1.20):
//  - extrato de pagamentos de assinatura de todas as lojas (filtro por
//    loja e período, total no período, exportação PDF/Excel);
//  - lojas × rotas realizadas no período (7/30/90 dias).
// "Rota realizada" = pedido com status 'entregue' e entregue_em dentro
// da janela — cancelado/devolvido/não devolvido NÃO conta. A definição
// aparece na tela para não haver dúvida sobre o número.
import * as db from "./db.js";
import { ErroValidacao } from "./seguranca.js";
import {
  gerarPdfTabela,
  gerarXlsxTabela,
  type ColunaTabela,
} from "./exportacao-tabela.js";

export const DEFINICAO_ROTA_REALIZADA =
  "Rota realizada = entrega concluída (pedido entregue) no período. " +
  "Pedido cancelado, devolvido ou não devolvido não conta.";

const LIMITE_LINHAS = 2000;
const brl = (v: number) =>
  v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const dataBr = (iso: string) =>
  iso
    ? new Date(iso).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })
    : "";
const dataHoraBr = (iso: string) =>
  iso
    ? new Date(iso).toLocaleString("pt-BR", {
        timeZone: "America/Sao_Paulo",
        day: "2-digit", month: "2-digit", year: "numeric",
        hour: "2-digit", minute: "2-digit",
      })
    : "";
export const rotuloFormaPagamento = (f: string) =>
  ({
    pix: "Pix", cartao: "Cartão", boleto: "Boleto", dinheiro: "Dinheiro",
    transferencia: "Transferência", outro: "Outro",
  })[f] ?? f;

/** AAAA-MM-DD real (não 2026-02-31) ou ErroValidacao. */
function dataFiltro(valor: unknown, rotulo: string): string | null {
  if (valor === undefined || valor === null || valor === "") return null;
  const s = String(valor).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new ErroValidacao(`${rotulo} inválida: use AAAA-MM-DD`);
  const d = new Date(`${s}T12:00:00Z`);
  if (
    Number.isNaN(d.getTime()) ||
    d.getUTCFullYear() !== Number(m[1]) ||
    d.getUTCMonth() + 1 !== Number(m[2]) ||
    d.getUTCDate() !== Number(m[3])
  )
    throw new ErroValidacao(`${rotulo} inválida`);
  return s;
}

// Dia no fuso da operação (America/Sao_Paulo, UTC-3 sem horário de
// verão desde 2019 — mesmo critério do resto do sistema).
const inicioDiaIso = (dia: string) => `${dia}T03:00:00.000Z`;
const fimDiaExclusivoIso = (dia: string) =>
  new Date(Date.parse(`${dia}T03:00:00.000Z`) + 24 * 3600_000).toISOString();

export interface FiltroPagamentos {
  lojaId?: unknown;
  inicio?: unknown;
  fim?: unknown;
}

export interface LinhaPagamentoPlataforma {
  id: string;
  lojaId: string;
  lojaNome: string;
  valor: number;
  formaPagamento: string;
  periodoInicio: string;
  periodoFim: string;
  observacao: string | null;
  registradoPor: string;
  registradoEm: string;
}

export async function extratoPagamentosPlataforma(
  pool: db.Consultavel,
  filtro: FiltroPagamentos,
): Promise<{
  pagamentos: LinhaPagamentoPlataforma[];
  total: number;
  quantidade: number;
  truncado: boolean;
  inicio: string | null;
  fim: string | null;
  lojaId: string | null;
}> {
  const inicio = dataFiltro(filtro.inicio, "Data inicial");
  const fim = dataFiltro(filtro.fim, "Data final");
  if (inicio && fim && fim < inicio)
    throw new ErroValidacao("A data final precisa ser igual ou depois da inicial");
  const lojaId =
    typeof filtro.lojaId === "string" && filtro.lojaId.trim()
      ? filtro.lojaId.trim().slice(0, 80)
      : null;
  if (lojaId) {
    const { rows } = await pool.query("SELECT id FROM lojas WHERE id = $1", [lojaId]);
    if (!rows.length) throw new ErroValidacao("Loja não encontrada");
  }
  const condicoes: string[] = [];
  const params: unknown[] = [];
  if (lojaId) { params.push(lojaId); condicoes.push(`p.loja_id = $${params.length}`); }
  if (inicio) { params.push(inicioDiaIso(inicio)); condicoes.push(`p.registrado_em >= $${params.length}`); }
  if (fim) { params.push(fimDiaExclusivoIso(fim)); condicoes.push(`p.registrado_em < $${params.length}`); }
  const onde = condicoes.length ? `WHERE ${condicoes.join(" AND ")}` : "";
  const [lista, soma] = await Promise.all([
    pool.query(
      `SELECT p.id, p.loja_id, l.nome AS loja_nome, p.valor,
              p.forma_pagamento, p.periodo_inicio, p.periodo_fim,
              p.observacao, p.registrado_por, p.registrado_em
         FROM pagamentos_assinatura p
         JOIN lojas l ON l.id = p.loja_id
         ${onde}
        ORDER BY p.registrado_em DESC, p.id DESC
        LIMIT ${LIMITE_LINHAS}`,
      params,
    ),
    pool.query(
      `SELECT COALESCE(SUM(p.valor), 0) AS total, COUNT(*) AS quantidade
         FROM pagamentos_assinatura p ${onde}`,
      params,
    ),
  ]);
  const quantidade = Number(soma.rows[0]?.quantidade ?? 0);
  return {
    pagamentos: lista.rows.map((r) => ({
      id: r.id,
      lojaId: r.loja_id,
      lojaNome: r.loja_nome,
      valor: Math.round(Number(r.valor) * 100) / 100,
      formaPagamento: r.forma_pagamento,
      periodoInicio: r.periodo_inicio,
      periodoFim: r.periodo_fim,
      observacao: r.observacao ?? null,
      registradoPor: r.registrado_por,
      registradoEm: r.registrado_em,
    })),
    total: Math.round(Number(soma.rows[0]?.total ?? 0) * 100) / 100,
    quantidade,
    truncado: quantidade > lista.rows.length,
    inicio,
    fim,
    lojaId,
  };
}

const COLUNAS_PAGAMENTOS: ColunaTabela[] = [
  { titulo: "Data", campo: "data", largura: 92, larguraXlsx: 18 },
  { titulo: "Loja", campo: "loja", largura: 168, larguraXlsx: 30 },
  { titulo: "Valor", campo: "valor", largura: 88, larguraXlsx: 14 },
  { titulo: "Forma", campo: "forma", largura: 96, larguraXlsx: 16 },
  { titulo: "Período renovado", campo: "periodo", largura: 166, larguraXlsx: 26 },
  { titulo: "Confirmado por", campo: "confirmadoPor", largura: 160, larguraXlsx: 24 },
];

function linhasPagamentos(
  extrato: Awaited<ReturnType<typeof extratoPagamentosPlataforma>>,
  paraPlanilha: boolean,
) {
  return extrato.pagamentos.map((p) => ({
    data: dataHoraBr(p.registradoEm),
    loja: p.lojaNome,
    // Planilha: número de verdade (soma no Excel); PDF: texto em R$.
    valor: paraPlanilha ? p.valor : brl(p.valor),
    forma: rotuloFormaPagamento(p.formaPagamento),
    periodo: `${dataBr(p.periodoInicio)} a ${dataBr(p.periodoFim)}`,
    confirmadoPor: p.registradoPor,
  }));
}

const subtituloExtrato = (
  extrato: Awaited<ReturnType<typeof extratoPagamentosPlataforma>>,
  emitidoEm: string,
) =>
  `${extrato.quantidade} pagamento(s)` +
  (extrato.inicio || extrato.fim
    ? ` · ${extrato.inicio ? dataBr(inicioDiaIso(extrato.inicio)) : "início"} a ${extrato.fim ? dataBr(inicioDiaIso(extrato.fim)) : "hoje"}`
    : " · todo o período") +
  (extrato.truncado ? ` · mostrando os ${extrato.pagamentos.length} mais recentes` : "") +
  ` · Emitido em ${dataHoraBr(emitidoEm)}`;

export function gerarPdfExtratoPagamentos(
  extrato: Awaited<ReturnType<typeof extratoPagamentosPlataforma>>,
  emitidoEm: string,
): Buffer {
  return gerarPdfTabela(linhasPagamentos(extrato, false), COLUNAS_PAGAMENTOS, {
    titulo: "Extrato de pagamentos — RotaCerta",
    subtitulo: subtituloExtrato(extrato, emitidoEm),
    rodape: `Total no período: ${brl(extrato.total)} (${extrato.quantidade} pagamento(s))`,
    vazio: "Nenhum pagamento no período selecionado.",
  });
}

export function gerarXlsxExtratoPagamentos(
  extrato: Awaited<ReturnType<typeof extratoPagamentosPlataforma>>,
): Buffer {
  return gerarXlsxTabela(
    linhasPagamentos(extrato, true),
    COLUNAS_PAGAMENTOS,
    "Pagamentos",
  );
}

export interface LinhaRotasLoja {
  lojaId: string;
  lojaNome: string;
  ativa: boolean;
  servicoPausado: boolean;
  rotasRealizadas: number;
}

export async function rotasPorLojaPlataforma(
  pool: db.Consultavel,
  opcoes: { dias?: unknown; busca?: unknown; ordenar?: unknown } = {},
  agoraMs: number = Date.now(),
): Promise<{
  dias: number;
  desde: string;
  ate: string;
  definicao: string;
  lojas: LinhaRotasLoja[];
  totalRotas: number;
}> {
  const dias = [7, 30, 90].includes(Number(opcoes.dias))
    ? Number(opcoes.dias)
    : 30;
  const desdeMs = agoraMs - dias * 24 * 3600_000;
  const desde = new Date(desdeMs).toISOString();
  const ate = new Date(agoraMs).toISOString();
  const busca =
    typeof opcoes.busca === "string" ? opcoes.busca.trim().toLowerCase().slice(0, 120) : "";
  const ordenarPorLoja = opcoes.ordenar === "loja";
  const { rows } = await pool.query(
    `SELECT l.id, l.nome, l.ativa, l.servico_pausado_em,
            COUNT(p.id) AS rotas
       FROM lojas l
       LEFT JOIN pedidos p
         ON p.loja_id = l.id
        AND p.status = 'entregue'
        AND p.entregue_em IS NOT NULL
        AND p.entregue_em >= $1
        AND p.entregue_em <= $2
      GROUP BY l.id, l.nome, l.ativa, l.servico_pausado_em`,
    [desde, ate],
  );
  const todas: LinhaRotasLoja[] = rows.map((r) => ({
    lojaId: r.id,
    lojaNome: r.nome,
    ativa: r.ativa !== false,
    servicoPausado: Boolean(r.servico_pausado_em),
    rotasRealizadas: Number(r.rotas ?? 0),
  }));
  // Total geral é do período inteiro, mesmo com busca filtrando a lista.
  const totalRotas = todas.reduce((s, l) => s + l.rotasRealizadas, 0);
  const lojas = todas
    .filter((l) => !busca || l.lojaNome.toLowerCase().includes(busca))
    .sort((a, b) =>
      ordenarPorLoja
        ? a.lojaNome.localeCompare(b.lojaNome, "pt-BR")
        : b.rotasRealizadas - a.rotasRealizadas ||
          a.lojaNome.localeCompare(b.lojaNome, "pt-BR"),
    );
  return { dias, desde, ate, definicao: DEFINICAO_ROTA_REALIZADA, lojas, totalRotas };
}

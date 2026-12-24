// Exportação da lista de motoboys cadastrados (plataforma):
// PDF e Excel (.xlsx de verdade) gerados no servidor SEM dependência
// nova — PDF no mesmo padrão mínimo do extrato e XLSX como zip de XML
// (método "store", sem compressão) montado aqui. Ação sensível: quem
// chama exige confirmação de senha e audita (server.ts); CPF sai
// mascarado, salvo pedido explícito de CPF completo.
import * as db from "./db.js";
import { MARCADOR_ILEGIVEL, decifrarResultado } from "./seguranca.js";
import { mascararCpf } from "./util.js";
import {
  gerarPdfTabela,
  gerarXlsxTabela,
  type ColunaTabela,
} from "./exportacao-tabela.js";

export interface LinhaExportacaoMotoboy {
  nome: string;
  telefone: string;
  email: string;
  placa: string;
  cpf: string; // mascarado ou completo, conforme o pedido auditado
  status: string; // ativo | desativado | identificação pendente
  lojasVinculadas: string;
  lojaAtiva: string;
  cadastradoEm: string;
}

export async function dadosExportacaoMotoboys(
  pool: db.Consultavel,
  { cpfCompleto = false }: { cpfCompleto?: boolean } = {},
): Promise<LinhaExportacaoMotoboy[]> {
  const [contas, vinculos] = await Promise.all([
    // PERF-01 (higiene): só as colunas do relatório — sem carregar
    // senha_hash nem os demais cifrados à toa. Sem limite: truncar o
    // relatório em silêncio seria pior que exportar tudo.
    pool.query(
      `SELECT id, nome, telefone, email, placa, cpf_cifrado, ativo,
              identificacao_pendente, loja_ativa_id, criado_em
         FROM contas_motoboy ORDER BY nome`,
    ),
    pool.query(
      `SELECT m.conta_id, m.status_vinculo, l.nome AS loja_nome
         FROM motoboys m JOIN lojas l ON l.id = m.loja_id
        WHERE m.conta_id IS NOT NULL
          AND m.status_vinculo IN ('ativo','suspenso','pendente')
        ORDER BY l.nome`,
    ),
  ]);
  const lojasPorConta = new Map<string, string[]>();
  const nomeLojaAtiva = new Map<string, string>();
  for (const v of vinculos.rows) {
    const lista = lojasPorConta.get(v.conta_id) ?? [];
    lista.push(
      v.status_vinculo === "ativo" ? v.loja_nome : `${v.loja_nome} (${v.status_vinculo})`,
    );
    lojasPorConta.set(v.conta_id, lista);
  }
  const lojas = await pool.query("SELECT id, nome FROM lojas");
  for (const l of lojas.rows) nomeLojaAtiva.set(l.id, l.nome);
  return contas.rows.map((c) => {
    // DATA-01: CPF guardado ilegível sai marcado "ilegível" nos dois
    // modos (mascarado/completo), nunca como vazio silencioso.
    const cpf = decifrarResultado(c.cpf_cifrado);
    return {
      nome: c.nome,
      telefone: c.telefone,
      email: c.email ?? "",
      placa: c.placa ?? "",
      cpf: cpf.ilegivel
        ? MARCADOR_ILEGIVEL
        : cpfCompleto ? cpf.valor : mascararCpf(cpf.valor),
      status:
        c.ativo === false
          ? "desativado"
          : c.identificacao_pendente === true
            ? "identificação pendente"
            : "ativo",
      lojasVinculadas: (lojasPorConta.get(c.id) ?? []).join("; "),
      lojaAtiva: c.loja_ativa_id ? (nomeLojaAtiva.get(c.loja_ativa_id) ?? "") : "",
      cadastradoEm: c.criado_em,
    };
  });
}

const COLUNAS: ColunaTabela[] = [
  { titulo: "Nome", campo: "nome", largura: 190, larguraXlsx: 34 },
  { titulo: "Telefone", campo: "telefone", largura: 95, larguraXlsx: 16 },
  { titulo: "Placa", campo: "placa", largura: 70, larguraXlsx: 12 },
  { titulo: "CPF", campo: "cpf", largura: 105, larguraXlsx: 16 },
  { titulo: "Status", campo: "status", largura: 105, larguraXlsx: 20 },
  { titulo: "Lojas vinculadas", campo: "lojasVinculadas", largura: 180, larguraXlsx: 34 },
  { titulo: "Cadastro", campo: "cadastradoEm", largura: 65, larguraXlsx: 12 },
];

const dataBr = (iso: string) =>
  iso
    ? new Date(iso).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })
    : "";
const linhasTabela = (linhas: LinhaExportacaoMotoboy[]) =>
  linhas.map((l) => ({ ...l, cadastradoEm: dataBr(l.cadastradoEm) }));

export function gerarPdfMotoboys(
  linhas: LinhaExportacaoMotoboy[],
  meta: { emitidoEm: string; cpfCompleto: boolean },
): Buffer {
  const emitido = new Date(meta.emitidoEm).toLocaleString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  });
  return gerarPdfTabela(linhasTabela(linhas), COLUNAS, {
    titulo: "Motoboys cadastrados — RotaCerta",
    subtitulo:
      `${linhas.length} motoboy(s) · CPF ${meta.cpfCompleto ? "completo" : "mascarado"}` +
      ` · Emitido em ${emitido}`,
    vazio: "Nenhum motoboy cadastrado.",
  });
}

export function gerarXlsxMotoboys(linhas: LinhaExportacaoMotoboy[]): Buffer {
  const colunas: ColunaTabela[] = [
    ...COLUNAS,
    { titulo: "E-mail", campo: "email", largura: 0, larguraXlsx: 26 },
    { titulo: "Loja ativa", campo: "lojaAtiva", largura: 0, larguraXlsx: 24 },
  ];
  return gerarXlsxTabela(linhasTabela(linhas), colunas, "Motoboys");
}

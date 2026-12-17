// Exportação da lista de motoboys cadastrados (plataforma, v1.19):
// PDF e Excel (.xlsx de verdade) gerados no servidor SEM dependência
// nova — PDF no mesmo padrão mínimo do extrato e XLSX como zip de XML
// (método "store", sem compressão) montado aqui. Ação sensível: quem
// chama exige confirmação de senha e audita (server.ts); CPF sai
// mascarado, salvo pedido explícito de CPF completo.
import * as db from "./db.js";
import { decifrar } from "./seguranca.js";
import { mascararCpf } from "./util.js";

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
    pool.query("SELECT * FROM contas_motoboy ORDER BY nome"),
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
    const cpf = decifrar(c.cpf_cifrado);
    return {
      nome: c.nome,
      telefone: c.telefone,
      email: c.email ?? "",
      placa: c.placa ?? "",
      cpf: cpfCompleto ? cpf : mascararCpf(cpf),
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

const COLUNAS: { titulo: string; campo: keyof LinhaExportacaoMotoboy; largura: number }[] = [
  { titulo: "Nome", campo: "nome", largura: 190 },
  { titulo: "Telefone", campo: "telefone", largura: 95 },
  { titulo: "Placa", campo: "placa", largura: 70 },
  { titulo: "CPF", campo: "cpf", largura: 105 },
  { titulo: "Status", campo: "status", largura: 105 },
  { titulo: "Lojas vinculadas", campo: "lojasVinculadas", largura: 180 },
  { titulo: "Cadastro", campo: "cadastradoEm", largura: 65 },
];

const dataBr = (iso: string) =>
  iso
    ? new Date(iso).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })
    : "";
const celula = (l: LinhaExportacaoMotoboy, campo: keyof LinhaExportacaoMotoboy) =>
  campo === "cadastradoEm" ? dataBr(l.cadastradoEm) : String(l[campo] ?? "");

// PDF 1.4 mínimo (Helvetica/WinAnsi), A4 paisagem, paginado — mesmo
// padrão do extrato geral, sem dependências.
export function gerarPdfMotoboys(
  linhas: LinhaExportacaoMotoboy[],
  meta: { emitidoEm: string; cpfCompleto: boolean },
): Buffer {
  const esc = (t: string) =>
    t.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)")
      .replace(/[^\x20-\x7E\xA0-\xFF]/g, "?");
  let x = 36;
  const colunas = COLUNAS.map((c) => {
    const col = { ...c, x };
    x += c.largura;
    return col;
  });
  const larguraTotal = x - 36;
  const porPagina = 34;
  const paginas: LinhaExportacaoMotoboy[][] = [];
  for (let i = 0; i < linhas.length; i += porPagina)
    paginas.push(linhas.slice(i, i + porPagina));
  if (!paginas.length) paginas.push([]);
  const emitido = new Date(meta.emitidoEm).toLocaleString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  });
  const conteudos = paginas.map((linhasPagina, indice) => {
    const partes: string[] = [];
    const texto = (tx: number, y: number, tamanho: number, negrito: boolean, t: string) =>
      partes.push(
        `BT /${negrito ? "F2" : "F1"} ${tamanho} Tf ${tx} ${y} Td (${esc(t)}) Tj ET`);
    texto(36, 552, 17, true, "Motoboys cadastrados — RotaCerta");
    texto(36, 534, 10.5, false,
      `${linhas.length} motoboy(s) · CPF ${meta.cpfCompleto ? "completo" : "mascarado"}` +
      ` · Emitido em ${emitido} · Página ${indice + 1} de ${paginas.length}`);
    partes.push(`0.043 0.478 0.361 rg 36 516 ${larguraTotal} 22 re f`);
    for (const c of colunas)
      partes.push(`BT /F2 10 Tf 1 1 1 rg ${c.x + 6} 523 Td (${esc(c.titulo)}) Tj ET`);
    let y = 500;
    linhasPagina.forEach((l, i) => {
      if (i % 2 === 1) partes.push(`0.93 0.95 0.94 rg 36 ${y - 5} ${larguraTotal} 18 re f`);
      for (const c of colunas) {
        const valor = celula(l, c.campo);
        const corte = Math.max(4, Math.floor(c.largura / 5.6));
        texto(c.x + 6, y, 10, c.campo === "nome",
          valor.length > corte ? valor.slice(0, corte - 1) + "…" : valor);
      }
      y -= 18;
    });
    if (!linhasPagina.length)
      texto(36, y, 11, false, "Nenhum motoboy cadastrado.");
    return partes.join("\n");
  });
  const objetos: string[] = [];
  const add = (corpo: string) => { objetos.push(corpo); return objetos.length; };
  const fonte = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const fonteNegrito = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  const idsPaginas: number[] = [];
  const idsConteudo = conteudos.map((c) =>
    add(`<< /Length ${Buffer.byteLength(c, "latin1")} >>\nstream\n${c}\nendstream`));
  const idPaginas = objetos.length + conteudos.length + 1;
  conteudos.forEach((_, i) => {
    idsPaginas.push(add(
      `<< /Type /Page /Parent ${idPaginas} 0 R /MediaBox [0 0 842 595] ` +
      `/Resources << /Font << /F1 ${fonte} 0 R /F2 ${fonteNegrito} 0 R >> >> ` +
      `/Contents ${idsConteudo[i]} 0 R >>`));
  });
  add(`<< /Type /Pages /Kids [${idsPaginas.map((id) => `${id} 0 R`).join(" ")}] /Count ${idsPaginas.length} >>`);
  const idCatalogo = add(`<< /Type /Catalog /Pages ${idPaginas} 0 R >>`);
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objetos.forEach((corpo, i) => {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${i + 1} 0 obj\n${corpo}\nendobj\n`;
  });
  const inicioXref = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objetos.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets)
    pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objetos.length + 1} /Root ${idCatalogo} 0 R >>\n` +
    `startxref\n${inicioXref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

// ---- XLSX mínimo (Office Open XML) sem dependência -------------------
// Zip pelo método "store" (sem compressão): cada parte é XML em claro.
// Excel/LibreOffice/Google Planilhas abrem normalmente.
const CRC_TABELA = (() => {
  const tabela = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    tabela[n] = c >>> 0;
  }
  return tabela;
})();
function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) crc = CRC_TABELA[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function zipStore(partes: { nome: string; conteudo: Buffer }[]): Buffer {
  const locais: Buffer[] = [];
  const centrais: Buffer[] = [];
  let offset = 0;
  for (const parte of partes) {
    const nome = Buffer.from(parte.nome, "utf8");
    const crc = crc32(parte.conteudo);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // nomes em UTF-8
    local.writeUInt16LE(0, 8); // store
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(parte.conteudo.length, 18);
    local.writeUInt32LE(parte.conteudo.length, 22);
    local.writeUInt16LE(nome.length, 26);
    locais.push(local, nome, parte.conteudo);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(parte.conteudo.length, 20);
    central.writeUInt32LE(parte.conteudo.length, 24);
    central.writeUInt16LE(nome.length, 28);
    central.writeUInt32LE(offset, 42);
    centrais.push(central, nome);
    offset += local.length + nome.length + parte.conteudo.length;
  }
  const diretorio = Buffer.concat(centrais);
  const fim = Buffer.alloc(22);
  fim.writeUInt32LE(0x06054b50, 0);
  fim.writeUInt16LE(partes.length, 8);
  fim.writeUInt16LE(partes.length, 10);
  fim.writeUInt32LE(diretorio.length, 12);
  fim.writeUInt32LE(offset, 16);
  return Buffer.concat([...locais, diretorio, fim]);
}

const escXml = (t: string) =>
  t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    // Caracteres de controle quebram o XML (nome colado de fora etc.).
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");

const colunaLetra = (i: number) => {
  let s = "";
  let n = i;
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
};

export function gerarXlsxMotoboys(linhas: LinhaExportacaoMotoboy[]): Buffer {
  const cabecalhos = [...COLUNAS.map((c) => c.titulo), "E-mail", "Loja ativa"];
  const campos: (keyof LinhaExportacaoMotoboy)[] = [
    ...COLUNAS.map((c) => c.campo), "email", "lojaAtiva",
  ];
  const linhaXml = (valores: string[], numero: number, negrito: boolean) =>
    `<row r="${numero}">` +
    valores
      .map((v, i) =>
        // Texto sempre como inlineStr: telefone/CPF/placa não viram número
        // (zero à esquerda e formatação preservados) e fórmula colada em
        // nome (=...) nunca executa na planilha.
        `<c r="${colunaLetra(i)}${numero}" t="inlineStr"${negrito ? ' s="1"' : ""}>` +
        `<is><t xml:space="preserve">${escXml(v)}</t></is></c>`)
      .join("") +
    "</row>";
  const planilha =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
    `<cols>${campos.map((_, i) => `<col min="${i + 1}" max="${i + 1}" width="${[34, 16, 12, 16, 20, 34, 12, 26, 24][i] ?? 18}" customWidth="1"/>`).join("")}</cols>` +
    `<sheetData>` +
    linhaXml(cabecalhos, 1, true) +
    linhas
      .map((l, i) => linhaXml(campos.map((c) => celula(l, c)), i + 2, false))
      .join("") +
    `</sheetData>` +
    `<autoFilter ref="A1:${colunaLetra(campos.length - 1)}${linhas.length + 1}"/>` +
    `</worksheet>`;
  const partes = [
    {
      nome: "[Content_Types].xml",
      conteudo: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
        `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
        `</Types>`, "utf8"),
    },
    {
      nome: "_rels/.rels",
      conteudo: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
        `</Relationships>`, "utf8"),
    },
    {
      nome: "xl/workbook.xml",
      conteudo: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
        `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<sheets><sheet name="Motoboys" sheetId="1" r:id="rId1"/></sheets></workbook>`, "utf8"),
    },
    {
      nome: "xl/_rels/workbook.xml.rels",
      conteudo: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
        `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
        `</Relationships>`, "utf8"),
    },
    {
      nome: "xl/styles.xml",
      conteudo: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>` +
        `<font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
        `<fills count="2"><fill><patternFill patternType="none"/></fill>` +
        `<fill><patternFill patternType="gray125"/></fill></fills>` +
        `<borders count="1"><border/></borders>` +
        `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
        `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
        `<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
        `<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>` +
        `</styleSheet>`, "utf8"),
    },
    { nome: "xl/worksheets/sheet1.xml", conteudo: Buffer.from(planilha, "utf8") },
  ];
  return zipStore(partes);
}

// Extrato geral da loja em PDF, gerado no servidor sem dependências:
// entregas do período com nº do pedido, hora de despacho, hora de
// entrega, motoboy que fez a entrega (inclusive já desligado) e forma
// de pagamento, com totais no rodapé.

export interface LinhaExtratoGeral {
  pedidoCodigo: string;
  despachadoEm?: string;
  entregueEm?: string;
  motoboyNome: string;
  motoboyDesligado: boolean;
  pagamento: string; // dinheiro | maquininha | online
  valorRota: number;
  valorRecebido: number;
}

export interface MetaExtratoGeral {
  lojaNome: string;
  inicio: string; // AAAA-MM-DD
  fim: string;
  motoboyNome?: string;
  emitidoEm: string;
}

const brl = (v: number) =>
  v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const hora = (iso?: string) =>
  iso
    ? new Date(iso).toLocaleString("pt-BR", {
        timeZone: "America/Sao_Paulo",
        day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
      })
    : "—";
const dataBr = (iso: string) => {
  const [a, m, d] = iso.split("-");
  return `${d}/${m}/${a}`;
};
export const rotuloPagamento = (p: string) =>
  p === "dinheiro" ? "Dinheiro" : p === "maquininha" ? "Maquininha" : "Pago online";

export function totaisExtrato(linhas: LinhaExtratoGeral[]) {
  const porForma: Record<string, { entregas: number; valorRotas: number }> = {};
  let valorRotas = 0, valorRecebido = 0;
  for (const l of linhas) {
    valorRotas += l.valorRota;
    valorRecebido += l.valorRecebido;
    const f = (porForma[l.pagamento] ??= { entregas: 0, valorRotas: 0 });
    f.entregas += 1;
    f.valorRotas += l.valorRota;
  }
  const arredonda = (v: number) => Math.round(v * 100) / 100;
  // Totais por forma também a centavos (soma de doubles não vaza resíduo
  // para o rodapé nem para quem consome totaisExtrato).
  for (const forma of Object.values(porForma)) {
    forma.valorRotas = arredonda(forma.valorRotas);
  }
  return {
    entregas: linhas.length,
    valorRotas: arredonda(valorRotas),
    valorRecebido: arredonda(valorRecebido),
    porForma,
  };
}

// PDF 1.4 mínimo (Helvetica/WinAnsi), A4 paisagem, paginado com cabeçalho
// repetido e rodapé com totais na última página.
export function gerarPdfExtratoGeral(
  linhas: LinhaExtratoGeral[], meta: MetaExtratoGeral,
): Buffer {
  const esc = (t: string) =>
    t.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)")
      .replace(/[^\x20-\x7E\xA0-\xFF]/g, "?");
  const colunas = [
    { titulo: "Pedido", x: 36, largura: 90 },
    { titulo: "Despacho", x: 126, largura: 105 },
    { titulo: "Entrega", x: 231, largura: 105 },
    { titulo: "Motoboy", x: 336, largura: 210 },
    { titulo: "Pagamento", x: 546, largura: 110 },
    { titulo: "Valor da rota", x: 656, largura: 90 },
    { titulo: "Recebido", x: 746, largura: 60 },
  ];
  const porPagina = 34;
  const paginas: LinhaExtratoGeral[][] = [];
  for (let i = 0; i < linhas.length; i += porPagina)
    paginas.push(linhas.slice(i, i + porPagina));
  if (!paginas.length) paginas.push([]);
  const totais = totaisExtrato(linhas);

  const conteudos = paginas.map((linhasPagina, indice) => {
    const partes: string[] = [];
    const texto = (x: number, y: number, tamanho: number, negrito: boolean, t: string) =>
      partes.push(
        `BT /${negrito ? "F2" : "F1"} ${tamanho} Tf ${x} ${y} Td (${esc(t)}) Tj ET`);
    texto(36, 552, 17, true, `Extrato geral de entregas — ${meta.lojaNome}`);
    texto(36, 534, 10.5, false,
      `Período: ${dataBr(meta.inicio)} a ${dataBr(meta.fim)}` +
      (meta.motoboyNome ? ` · Motoboy: ${meta.motoboyNome}` : " · Todos os motoboys") +
      ` · Emitido em ${hora(meta.emitidoEm)} · Página ${indice + 1} de ${paginas.length}`);
    partes.push("0.043 0.478 0.361 rg 36 516 770 22 re f");
    for (const c of colunas) {
      partes.push(`BT /F2 10 Tf 1 1 1 rg ${c.x + 6} 523 Td (${esc(c.titulo)}) Tj ET`);
    }
    let y = 500;
    linhasPagina.forEach((l, i) => {
      if (i % 2 === 1) partes.push(`0.93 0.95 0.94 rg 36 ${y - 5} 770 18 re f`);
      const celulas = [
        `#${l.pedidoCodigo}`, hora(l.despachadoEm), hora(l.entregueEm),
        l.motoboyNome + (l.motoboyDesligado ? " (desligado)" : ""),
        rotuloPagamento(l.pagamento), brl(l.valorRota),
        l.valorRecebido > 0 ? brl(l.valorRecebido) : "—",
      ];
      celulas.forEach((valor, j) => {
        const c = colunas[j];
        const corte = Math.max(4, Math.floor(c.largura / 5.6));
        texto(c.x + 6, y, 10, j === 0,
          valor.length > corte ? valor.slice(0, corte - 1) + "…" : valor);
      });
      y -= 18;
    });
    if (!linhasPagina.length)
      texto(36, y, 11, false, "Nenhuma entrega concluída no período selecionado.");
    if (indice === paginas.length - 1) {
      y -= 14;
      partes.push(`0.043 0.478 0.361 RG 1.4 w 36 ${y + 16} m 806 ${y + 16} l S`);
      texto(36, y, 11.5, true,
        `Totais: ${totais.entregas} entrega(s) · valor das rotas ${brl(totais.valorRotas)}` +
        ` · recebido dos clientes ${brl(totais.valorRecebido)}`);
      const formas = Object.entries(totais.porForma)
        .map(([f, t]) => `${rotuloPagamento(f)}: ${t.entregas} (${brl(t.valorRotas)})`)
        .join(" · ");
      if (formas) texto(36, y - 17, 10.5, false, `Por forma de pagamento — ${formas}`);
    }
    return partes.join("\n");
  });

  // Monta o PDF com xref correto (offsets em bytes latin1).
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

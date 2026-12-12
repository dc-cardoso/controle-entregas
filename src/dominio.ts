// Regras de negócio (o "cérebro"). Cada função recebe o banco, valida a regra
// e devolve o resultado ou lança ErroDominio com mensagem para a tela.
import type { Banco, Lancamento, Pedido, TabelaValores } from "./tipos.js";
import { agora, codigoDevolucao, distanciaKm, hoje, novoId, sugereBebida } from "./util.js";

export class ErroDominio extends Error {}

const tabelaAtual = (b: Banco): TabelaValores => b.tabelas[b.tabelas.length - 1];

// Valor da rota: região desenhada que contém o ponto manda; senão, faixa por raio.
export function calcularValorRota(b: Banco, lat: number, lng: number, tabela = tabelaAtual(b)): number {
  for (const r of tabela.regioes) {
    if (distanciaKm(lat, lng, r.lat, r.lng) <= r.raioKm) return r.valor;
  }
  const km = distanciaKm(b.loja.lat, b.loja.lng, lat, lng);
  for (const f of [...tabela.faixas].sort((a, c) => a.ateKm - c.ateKm)) {
    if (km <= f.ateKm) return f.valor;
  }
  return tabela.faixas[tabela.faixas.length - 1]?.valor ?? 0;
}

function lancar(b: Banco, l: Omit<Lancamento, "id" | "criadoEm">): Lancamento {
  const lanc: Lancamento = { ...l, id: novoId(), criadoEm: agora() };
  b.lancamentos.push(lanc);
  return lanc;
}

export const saldoMotoboy = (b: Banco, motoboyId: string): number =>
  b.lancamentos.filter((l) => l.motoboyId === motoboyId).reduce((s, l) => s + l.valor, 0);

// Ativar na escala do dia lança a diária uma única vez por dia.
export function definirAtivoHoje(b: Banco, motoboyId: string, ativo: boolean, autor: string) {
  const m = b.motoboys.find((x) => x.id === motoboyId);
  if (!m) throw new ErroDominio("Motoboy não encontrado");
  m.ativoHoje = ativo;
  m.status = ativo ? "na_loja" : "offline";
  if (ativo) {
    const chave = `${motoboyId}:${hoje()}`;
    if (!b.diariasLancadas.includes(chave)) {
      b.diariasLancadas.push(chave);
      lancar(b, { motoboyId, tipo: "diaria", valor: m.diaria, descricao: `Diária ${hoje()}`, autor });
    }
  }
  return m;
}

export interface NovoPedido {
  codigo: string;
  localizador?: string;
  ifoodOrderId?: string;
  cliente: string;
  itensResumo: string;
  endereco: string;
  bairro: string;
  lat: number;
  lng: number;
  pagamento: Pedido["pagamento"];
  trocoPara?: number;
  valorPedido: number;
  temBebida?: boolean;
  observacaoCliente?: string;
}

// Lançamento manual (modo manual) ou vindo do simulador/API do iFood.
export function criarPedido(b: Banco, dados: NovoPedido): Pedido {
  const sugestao = sugereBebida(dados.itensResumo);
  const pedido: Pedido = {
    id: novoId(),
    codigo: dados.codigo,
    localizador: dados.localizador ?? `LOC${dados.codigo}`,
    ifoodOrderId: dados.ifoodOrderId,
    cliente: dados.cliente,
    itensResumo: dados.itensResumo,
    endereco: dados.endereco,
    bairro: dados.bairro,
    lat: dados.lat,
    lng: dados.lng,
    pagamento: dados.pagamento,
    trocoPara: dados.trocoPara,
    valorPedido: dados.valorPedido,
    temBebida: dados.temBebida ?? sugestao,
    bebidaSugerida: sugestao,
    observacaoCliente: dados.observacaoCliente ?? "",
    observacaoLoja: "",
    status: "confirmado",
    tentativasCodigo: 0,
    criadoEm: agora(),
  };
  b.pedidos.push(pedido);
  return pedido;
}

const buscarPedido = (b: Banco, id: string): Pedido => {
  const p = b.pedidos.find((x) => x.id === id);
  if (!p) throw new ErroDominio("Pedido não encontrado");
  return p;
};

// Observação do logista e marcação de bebida: editáveis só até o despacho.
export function editarAntesDoDespacho(
  b: Banco,
  pedidoId: string,
  mudancas: { observacaoLoja?: string; temBebida?: boolean },
  autor: string,
) {
  const p = buscarPedido(b, pedidoId);
  if (!["confirmado", "pronto"].includes(p.status)) {
    throw new ErroDominio("Pedido já despachado: observação e bebida não podem mais ser alteradas");
  }
  if (mudancas.observacaoLoja !== undefined) {
    p.observacaoLoja = mudancas.observacaoLoja;
    p.observacaoLojaAutor = autor;
    p.observacaoLojaEm = agora();
  }
  if (mudancas.temBebida !== undefined) p.temBebida = mudancas.temBebida;
  return p;
}

export function marcarPronto(b: Banco, pedidoId: string) {
  const p = buscarPedido(b, pedidoId);
  if (p.status !== "confirmado") throw new ErroDominio("Só pedido confirmado pode ficar pronto");
  p.status = "pronto";
  return p;
}

// Despacho: seleciona pedidos + motoboy ativo. Congela valor da rota e versão
// da tabela. (A chamada oficial ao iFood fica na camada src/ifood.)
export function despachar(b: Banco, pedidoIds: string[], motoboyId: string) {
  const m = b.motoboys.find((x) => x.id === motoboyId);
  if (!m) throw new ErroDominio("Motoboy não encontrado");
  if (!m.ativoHoje) throw new ErroDominio("Motoboy não está ativo hoje");
  if (pedidoIds.length === 0) throw new ErroDominio("Selecione ao menos um pedido");
  const tabela = tabelaAtual(b);
  const despachados: Pedido[] = [];
  pedidoIds.forEach((id, i) => {
    const p = buscarPedido(b, id);
    if (!["confirmado", "pronto"].includes(p.status)) {
      throw new ErroDominio(`Pedido ${p.codigo} não está disponível para despacho (${p.status})`);
    }
    p.status = "despachado";
    p.motoboyId = motoboyId;
    p.ordemEntrega = i + 1;
    p.valorRota = calcularValorRota(b, p.lat, p.lng, tabela);
    p.tabelaVersao = tabela.versao;
    p.despachadoEm = agora();
    despachados.push(p);
  });
  m.status = "em_rota";
  return despachados;
}

// Motoboy reordena a sequência de entrega dele.
export function reordenarEntregas(b: Banco, motoboyId: string, pedidoIdsNaOrdem: string[]) {
  pedidoIdsNaOrdem.forEach((id, i) => {
    const p = buscarPedido(b, id);
    if (p.motoboyId !== motoboyId || p.status !== "despachado") {
      throw new ErroDominio("Pedido não pertence à rota atual do motoboy");
    }
    p.ordemEntrega = i + 1;
  });
}

// Confirmação de entrega: motoboy digita o código do cliente. Registramos o
// código, o horário e a proximidade GPS; a confirmação oficial no iFood
// (verifyDeliveryCode com o localizador) é feita pela camada src/ifood.
export function confirmarEntrega(
  b: Banco,
  pedidoId: string,
  motoboyId: string,
  codigoCliente: string,
  gps?: { lat: number; lng: number },
  valorRecebido?: number,
) {
  const p = buscarPedido(b, pedidoId);
  if (p.status !== "despachado" || p.motoboyId !== motoboyId) {
    throw new ErroDominio("Pedido não está em rota com este motoboy");
  }
  if (!codigoCliente || codigoCliente.trim().length < 3) {
    p.tentativasCodigo += 1;
    throw new ErroDominio("Digite o código informado pelo cliente");
  }
  if (p.tentativasCodigo >= 5) throw new ErroDominio("Muitas tentativas: fale com a loja pelo chat");
  p.codigoClienteDigitado = codigoCliente.trim();
  p.distanciaConfirmacaoM = gps
    ? Math.round(distanciaKm(gps.lat, gps.lng, p.lat, p.lng) * 1000)
    : undefined;
  p.valorRecebido = valorRecebido;
  p.status = "entregue";
  p.entregueEm = agora();
  lancar(b, {
    motoboyId,
    tipo: "taxa_entrega",
    valor: p.valorRota ?? 0,
    descricao: `Entrega pedido ${p.codigo} (${p.bairro})`,
    pedidoCodigo: p.codigo,
    autor: "sistema",
  });
  atualizarStatusMotoboy(b, motoboyId);
  return p;
}

function atualizarStatusMotoboy(b: Banco, motoboyId: string) {
  const m = b.motoboys.find((x) => x.id === motoboyId);
  if (!m) return;
  const emRota = b.pedidos.some((p) => p.motoboyId === motoboyId && p.status === "despachado");
  const devolucao = b.pedidos.some(
    (p) => p.motoboyId === motoboyId && p.status === "devolucao_pendente",
  );
  m.status = emRota ? "em_rota" : devolucao ? "retornando" : m.ativoHoje ? "na_loja" : "offline";
}

// Cancelamento (evento do iFood ou manual no protótipo).
// Antes do despacho: só cancela. Depois: devolução pendente + taxa conforme regra.
export function cancelarPedido(b: Banco, pedidoId: string, autor: string) {
  const p = buscarPedido(b, pedidoId);
  if (["entregue", "cancelado", "devolvido"].includes(p.status)) {
    throw new ErroDominio(`Pedido ${p.codigo} já está ${p.status}`);
  }
  if (p.status === "despachado" && p.motoboyId) {
    p.status = "devolucao_pendente";
    const valor = ((p.valorRota ?? 0) * b.loja.percentualRotaCancelada) / 100;
    if (valor > 0) {
      lancar(b, {
        motoboyId: p.motoboyId,
        tipo: "taxa_cancelada",
        valor,
        descricao: `Rota cancelada após despacho — pedido ${p.codigo} (${b.loja.percentualRotaCancelada}%)`,
        pedidoCodigo: p.codigo,
        autor,
      });
    }
    atualizarStatusMotoboy(b, p.motoboyId);
  } else {
    p.status = "cancelado";
  }
  return p;
}

// Loja gera o código de devolução (só a loja vê; passa ao motoboy no retorno).
export function gerarCodigoDevolucao(b: Banco, pedidoId: string) {
  const p = buscarPedido(b, pedidoId);
  if (p.status !== "devolucao_pendente") throw new ErroDominio("Pedido não está aguardando devolução");
  p.codigoDevolucao = codigoDevolucao();
  return p;
}

// Motoboy devolve na loja e digita o código: baixa da devolução.
export function confirmarDevolucao(b: Banco, pedidoId: string, motoboyId: string, codigo: string) {
  const p = buscarPedido(b, pedidoId);
  if (p.status !== "devolucao_pendente" || p.motoboyId !== motoboyId) {
    throw new ErroDominio("Pedido não está aguardando devolução com este motoboy");
  }
  if (!p.codigoDevolucao) throw new ErroDominio("A loja ainda não gerou o código de devolução");
  if (codigo.trim() !== p.codigoDevolucao) throw new ErroDominio("Código de devolução incorreto");
  p.status = "devolvido";
  atualizarStatusMotoboy(b, motoboyId);
  return p;
}

// Tabela de valores: só altera com a loja FECHADA; cada alteração é nova versão.
export function atualizarTabela(
  b: Banco,
  faixas: TabelaValores["faixas"],
  regioes: TabelaValores["regioes"],
) {
  if (b.loja.aberta) {
    throw new ErroDominio("Feche a loja para alterar a tabela de valores");
  }
  const nova: TabelaValores = {
    versao: tabelaAtual(b).versao + 1,
    criadaEm: agora(),
    faixas,
    regioes,
  };
  b.tabelas.push(nova);
  return nova;
}

// Localização errada: motoboy relata e captura a correta; loja aprova e a
// diferença de valor entra como ajuste no faturamento.
export function relatarLocalizacaoErrada(
  b: Banco,
  pedidoId: string,
  motoboyId: string,
  latCorreta: number,
  lngCorreta: number,
) {
  const p = buscarPedido(b, pedidoId);
  if (p.motoboyId !== motoboyId) throw new ErroDominio("Pedido não é deste motoboy");
  p.localizacaoErrada = { latCorreta, lngCorreta, status: "pendente", relatadoEm: agora() };
  return p;
}

export function aprovarLocalizacaoErrada(b: Banco, pedidoId: string, aprovar: boolean, autor: string) {
  const p = buscarPedido(b, pedidoId);
  if (!p.localizacaoErrada || p.localizacaoErrada.status !== "pendente") {
    throw new ErroDominio("Não há relato de localização pendente neste pedido");
  }
  p.localizacaoErrada.status = aprovar ? "aprovada" : "recusada";
  if (aprovar && p.motoboyId) {
    const tabela = b.tabelas.find((t) => t.versao === p.tabelaVersao) ?? tabelaAtual(b);
    const novoValor = calcularValorRota(
      b,
      p.localizacaoErrada.latCorreta,
      p.localizacaoErrada.lngCorreta,
      tabela,
    );
    const diferenca = novoValor - (p.valorRota ?? 0);
    p.lat = p.localizacaoErrada.latCorreta;
    p.lng = p.localizacaoErrada.lngCorreta;
    if (diferenca !== 0) {
      lancar(b, {
        motoboyId: p.motoboyId,
        tipo: "ajuste_localizacao",
        valor: diferenca,
        descricao: `Ajuste de localização pedido ${p.codigo}: rota recalculada`,
        pedidoCodigo: p.codigo,
        autor,
      });
      p.valorRota = novoValor;
    }
  }
  return p;
}

// Pagamento e vale: loja solicita, motoboy confirma/aceita no app dele.
export function solicitarFinanceiro(
  b: Banco,
  motoboyId: string,
  tipo: "pagamento" | "vale",
  valor: number,
) {
  if (valor <= 0) throw new ErroDominio("Valor deve ser positivo");
  const s = {
    id: novoId(),
    motoboyId,
    tipo,
    valor,
    status: "pendente" as const,
    criadoEm: agora(),
  };
  b.solicitacoes.push(s);
  return s;
}

export function resolverFinanceiro(
  b: Banco,
  solicitacaoId: string,
  motoboyId: string,
  aceitar: boolean,
  autor: string,
) {
  const s = b.solicitacoes.find((x) => x.id === solicitacaoId);
  if (!s || s.motoboyId !== motoboyId) throw new ErroDominio("Solicitação não encontrada");
  if (s.status !== "pendente") throw new ErroDominio("Solicitação já resolvida");
  s.status = aceitar ? "confirmada" : "recusada";
  s.resolvidoEm = agora();
  if (aceitar) {
    // Pagamento integral zera o saldo; parcial deixa o restante. Vale pode
    // deixar o saldo negativo — os dois são débitos no extrato imutável.
    lancar(b, {
      motoboyId,
      tipo: s.tipo,
      valor: -s.valor,
      descricao: s.tipo === "pagamento" ? "Pagamento confirmado pelo motoboy" : "Vale/adiantamento aceito pelo motoboy",
      autor,
    });
  }
  return s;
}

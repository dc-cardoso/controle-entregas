// Regras de negócio (o "cérebro"). Cada função recebe o banco, valida a regra
// e devolve o resultado ou lança ErroDominio com mensagem para a tela.
import type {
  Banco,
  ItemPedidoIfood,
  Lancamento,
  OpcaoPagamentoRotaCancelada,
  Pedido,
  TabelaValores,
} from "./tipos.js";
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

// Diária editável por motoboy: muda o valor configurado daqui em diante.
// Lançamentos já feitos NÃO mudam (extrato imutável); o próximo lançamento
// de diária (novo dia/escala) já usa o valor novo.
export function alterarDiariaMotoboy(b: Banco, motoboyId: string, valor: number, autor: string) {
  const m = b.motoboys.find((x) => x.id === motoboyId);
  if (!m) throw new ErroDominio("Motoboy não encontrado");
  if (!Number.isFinite(valor) || valor < 0) {
    throw new ErroDominio("Diária deve ser um valor válido, zero ou maior");
  }
  m.diaria = Math.round(valor * 100) / 100;
  m.diariaAlteradaEm = agora();
  m.diariaAlteradaPor = autor;
  return m;
}

// Ativar na escala do dia lança a diária uma única vez por dia.
export function definirAtivoHoje(b: Banco, motoboyId: string, ativo: boolean, autor: string) {
  const m = b.motoboys.find((x) => x.id === motoboyId);
  if (!m) throw new ErroDominio("Motoboy não encontrado");
  if (ativo && m.desativado) throw new ErroDominio("Motoboy desativado pelo administrador");
  m.ativoHoje = ativo;
  // Reativar quem já está em rota não pode fingir que voltou para a loja.
  const emRota = b.pedidos.some((p) => p.motoboyId === motoboyId && p.status === "despachado");
  const devolucao = b.pedidos.some(
    (p) => p.motoboyId === motoboyId && p.status === "devolucao_pendente",
  );
  m.status = !ativo ? "offline" : emRota ? "em_rota" : devolucao ? "retornando" : "na_loja";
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
  // Pedido vindo do iFood entra aguardando a confirmação que a loja já faz
  // no Gestor/PDV; lançamento manual/simulador já nasce confirmado.
  status?: Pedido["status"];
  codigoClienteEsperado?: string; // só pedido manual/local
  criadoEm?: string;
  itensIfood?: ItemPedidoIfood[];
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
    status: dados.status ?? "confirmado",
    codigoClienteEsperado: dados.codigoClienteEsperado?.trim() || undefined,
    tentativasCodigo: 0,
    criadoEm: dados.criadoEm ?? agora(),
    itensIfood: dados.itensIfood,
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
  if (!["aguardando_confirmacao", "confirmado", "pronto"].includes(p.status)) {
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
  if (m.desativado) throw new ErroDominio("Motoboy desativado pelo administrador");
  if (!m.ativoHoje) throw new ErroDominio("Motoboy não está ativo hoje");
  if (pedidoIds.length === 0) throw new ErroDominio("Selecione ao menos um pedido");
  if (new Set(pedidoIds).size !== pedidoIds.length) {
    throw new ErroDominio("Pedido selecionado em duplicidade");
  }
  const tabela = tabelaAtual(b);
  const despachados: Pedido[] = [];
  // Segunda leva para o mesmo motoboy continua a sequência (não reinicia
  // em 1 e embaralha a ordem de entrega de quem já está em rota).
  const ordemBase = Math.max(
    0,
    ...b.pedidos
      .filter((p) => p.motoboyId === motoboyId && p.status === "despachado")
      .map((p) => p.ordemEntrega ?? 0),
  );
  pedidoIds.forEach((id, i) => {
    const p = buscarPedido(b, id);
    if (!["confirmado", "pronto"].includes(p.status)) {
      throw new ErroDominio(`Pedido ${p.codigo} não está disponível para despacho (${p.status})`);
    }
    p.status = "despachado";
    p.motoboyId = motoboyId;
    p.ordemEntrega = ordemBase + i + 1;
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
  if (new Set(pedidoIdsNaOrdem).size !== pedidoIdsNaOrdem.length) {
    throw new ErroDominio("Pedido repetido na nova ordem de entrega");
  }
  pedidoIdsNaOrdem.forEach((id, i) => {
    const p = buscarPedido(b, id);
    if (p.motoboyId !== motoboyId || p.status !== "despachado") {
      throw new ErroDominio("Pedido não pertence à rota atual do motoboy");
    }
    p.ordemEntrega = i + 1;
  });
}

// ------------------------------------------------ confirmação de entrega
// Quem valida o código é quem o emitiu:
//  - pedido iFood: o próprio iFood, via verifyDeliveryCode com EXATAMENTE
//    o código digitado pelo motoboy (o que o cliente informa na entrega).
//    O localizador (phone.localizer) é só referência/0800 — NUNCA é o
//    código de entrega. Só entregamos/lançamos a taxa se o iFood aceitar
//    (camada src/server.ts + src/ifood; aqui ficam as regras locais).
//  - pedido manual/local com código cadastrado pela loja: conferência
//    local contra esse código. Sem código cadastrado, o digitado fica
//    como prova interna (comportamento histórico do lançamento manual).
// Código recusado conta tentativa PERSISTIDA no pedido; após o limite,
// bloqueio temporário (não perde por rollback: a tentativa é gravada em
// transação própria antes de responder o erro).
export const LIMITE_TENTATIVAS_CODIGO = 5;
export const BLOQUEIO_CODIGO_MS = 15 * 60_000;

export function codigoEntregaValido(codigoCliente: string): string {
  const codigo = (codigoCliente ?? "").trim();
  if (codigo.length < 4 || codigo.length > 32 || /\s/.test(codigo)) {
    throw new ErroDominio(
      "Digite o código completo informado pelo cliente (mínimo de 4 caracteres, sem espaços)",
    );
  }
  return codigo;
}

function pedidoEmRota(b: Banco, pedidoId: string, motoboyId: string): Pedido {
  const p = buscarPedido(b, pedidoId);
  if (p.status !== "despachado" || p.motoboyId !== motoboyId) {
    throw new ErroDominio("Pedido não está em rota com este motoboy");
  }
  return p;
}

// Valida formato + bloqueio temporário antes de consultar o iFood ou
// conferir localmente. Bloqueio vencido zera as tentativas (a gravação
// acontece na transação de quem chama).
export function prepararConfirmacaoEntrega(
  b: Banco,
  pedidoId: string,
  motoboyId: string,
  codigoCliente: string,
  agoraMs = Date.now(),
): { pedido: Pedido; codigo: string } {
  const p = pedidoEmRota(b, pedidoId, motoboyId);
  const codigo = codigoEntregaValido(codigoCliente);
  if (p.codigoBloqueadoAte) {
    const ate = Date.parse(p.codigoBloqueadoAte);
    if (Number.isFinite(ate) && ate > agoraMs) {
      const minutos = Math.max(1, Math.ceil((ate - agoraMs) / 60_000));
      throw new ErroDominio(
        `Muitas tentativas de código neste pedido. Aguarde ${minutos} min ou fale com a loja pelo chat.`,
      );
    }
    // Bloqueio vencido: nova chance, contador zerado.
    p.tentativasCodigo = 0;
    p.codigoBloqueadoAte = undefined;
  }
  return { pedido: p, codigo };
}

// Registra um código recusado (iFood ou conferência local). Quem chama
// grava em transação própria para a tentativa sobreviver ao erro.
export function registrarTentativaCodigoRecusada(
  b: Banco,
  pedidoId: string,
  agoraMs = Date.now(),
): { tentativas: number; bloqueadoAte?: string } {
  const p = buscarPedido(b, pedidoId);
  p.tentativasCodigo += 1;
  if (p.tentativasCodigo >= LIMITE_TENTATIVAS_CODIGO) {
    p.codigoBloqueadoAte = new Date(agoraMs + BLOQUEIO_CODIGO_MS).toISOString();
  }
  return { tentativas: p.tentativasCodigo, bloqueadoAte: p.codigoBloqueadoAte };
}

// Encerra a entrega localmente DEPOIS da validação (iFood aceitou ou
// conferência local passou): marca entregue e lança a taxa uma vez.
// Idempotente: se já entregue (ex.: evento CONCLUDED chegou antes), não
// lança de novo.
export function concluirEntregaLocal(
  b: Banco,
  pedidoId: string,
  motoboyId: string,
  codigoCliente: string,
  gps?: { lat: number; lng: number },
  valorRecebido?: number,
) {
  const p = buscarPedido(b, pedidoId);
  if (p.status === "entregue") return p;
  if (p.status !== "despachado" || p.motoboyId !== motoboyId) {
    throw new ErroDominio("Pedido não está em rota com este motoboy");
  }
  p.codigoClienteDigitado = codigoCliente.trim();
  p.distanciaConfirmacaoM = gps
    ? Math.round(distanciaKm(gps.lat, gps.lng, p.lat, p.lng) * 1000)
    : undefined;
  p.valorRecebido =
    valorRecebido === undefined ? undefined : Math.round(valorRecebido * 100) / 100;
  p.tentativasCodigo = 0;
  p.codigoBloqueadoAte = undefined;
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

// Confirmação LOCAL (pedido manual/sem iFood): confere contra o código
// cadastrado pela loja, quando houver. Pedido do iFood não passa por
// aqui — o servidor valida no iFood antes de concluir.
export function confirmarEntrega(
  b: Banco,
  pedidoId: string,
  motoboyId: string,
  codigoCliente: string,
  gps?: { lat: number; lng: number },
  valorRecebido?: number,
) {
  const { pedido: p, codigo } = prepararConfirmacaoEntrega(b, pedidoId, motoboyId, codigoCliente);
  if (p.codigoClienteEsperado && codigo !== p.codigoClienteEsperado) {
    const { bloqueadoAte } = registrarTentativaCodigoRecusada(b, pedidoId);
    throw new ErroDominio(
      bloqueadoAte
        ? "Código incorreto. Muitas tentativas neste pedido: aguarde 15 min ou fale com a loja pelo chat."
        : "Código incorreto. Confira o código com o cliente e tente novamente.",
    );
  }
  return concluirEntregaLocal(b, pedidoId, motoboyId, codigo, gps, valorRecebido);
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
// Antes do despacho: só cancela, sem pagamento nem pendência.
// Depois do despacho: devolução pendente e o pagamento da rota fica
// PENDENTE de decisão da loja — nada entra no faturamento do motoboy
// até a loja escolher integral, parcial (metade) ou nenhum pagamento.
export function cancelarPedido(b: Banco, pedidoId: string, autor: string) {
  const p = buscarPedido(b, pedidoId);
  if (["entregue", "cancelado", "devolvido", "devolucao_pendente"].includes(p.status)) {
    throw new ErroDominio(
      p.status === "devolucao_pendente"
        ? `Pedido ${p.codigo} já está cancelado e aguardando devolução na loja`
        : `Pedido ${p.codigo} já está ${p.status}`,
    );
  }
  if (p.status === "despachado" && p.motoboyId) {
    p.status = "devolucao_pendente";
    p.pagamentoRotaCancelada = {
      status: "pendente",
      valorRota: p.valorRota ?? 0,
      motoboyId: p.motoboyId,
      canceladoEm: agora(),
      canceladoPor: autor,
    };
    atualizarStatusMotoboy(b, p.motoboyId);
  } else {
    p.status = "cancelado";
  }
  return p;
}

// Conclusão confirmada pelo iFood (evento CONCLUDED e equivalente
// DELIVERED): o pedido sai da fila ativa e vai para o histórico.
//  - já entregue pelo motoboy: só registra a conclusão (a taxa já foi
//    lançada na confirmação local; nunca lança de novo);
//  - despachado com motoboy: entrega confirmada fora do app/timeout do
//    iFood — encerra como entregue e lança a taxa da rota UMA vez;
//  - sem despacho local (aguardando/confirmado/pronto, ou despachado
//    fora do RotaCerta sem motoboy): encerra como entregue/concluído
//    SEM taxa (ninguém fez rota aqui) e marca semDespacho;
//  - cancelado/devolução pendente/devolvido: NÃO regride nem apaga a
//    decisão de pagamento pendente; só registra a conclusão do iFood.
// Idempotente: repetir o evento não duplica lançamento nem muda status.
export function concluirPedidoIfood(b: Banco, pedidoId: string, em = agora()) {
  const p = buscarPedido(b, pedidoId);
  if (p.conclusaoIfood) return p; // repetição do evento: nada a fazer
  const anterior = p.status;
  const semDespacho = !p.motoboyId;
  p.conclusaoIfood = { em, statusAnterior: anterior, semDespacho };
  if (["cancelado", "devolucao_pendente", "devolvido"].includes(anterior)) {
    return p;
  }
  if (anterior === "despachado" && p.motoboyId) {
    p.status = "entregue";
    p.entregueEm = em;
    lancar(b, {
      motoboyId: p.motoboyId,
      tipo: "taxa_entrega",
      valor: p.valorRota ?? 0,
      descricao: `Entrega pedido ${p.codigo} (${p.bairro}) — conclusão confirmada pelo iFood`,
      pedidoCodigo: p.codigo,
      autor: "iFood",
    });
    atualizarStatusMotoboy(b, p.motoboyId);
  } else if (anterior !== "entregue") {
    p.status = "entregue";
    p.entregueEm = em;
  }
  return p;
}

// Saída manual de emergência: a loja encerra localmente um pedido
// despachado preso (já concluído/cancelado fora do app e divergente
// aqui). Sem chamar o iFood; taxa lançada uma vez se houve rota e ainda
// não foi lançada. Idempotente em pedido já terminal.
export function encerrarPedidoPreso(b: Banco, pedidoId: string, autor: string, em = agora()) {
  const p = buscarPedido(b, pedidoId);
  if (["entregue", "cancelado", "devolvido"].includes(p.status)) return p;
  if (p.status !== "despachado")
    throw new ErroDominio("Só pedido despachado pode ser encerrado manualmente como preso");
  const anterior = p.status;
  p.encerramentoManual = { em, autor, statusAnterior: anterior };
  p.status = "entregue";
  p.entregueEm = em;
  if (p.motoboyId) {
    // Idempotência pelo status terminal acima — nunca pelo código de
    // exibição, que se repete entre pedidos diferentes.
    lancar(b, {
        motoboyId: p.motoboyId,
        tipo: "taxa_entrega",
        valor: p.valorRota ?? 0,
        descricao: `Entrega pedido ${p.codigo} (${p.bairro}) — encerramento manual pela loja (pedido preso)`,
        pedidoCodigo: p.codigo,
        autor,
      });
    atualizarStatusMotoboy(b, p.motoboyId);
  }
  return p;
}

// Devolução confirmada pelo iFood (DELIVERY_RETURNED_TO_ORIGIN): baixa a
// devolução pendente sem apagar a decisão de pagamento da rota. Sem
// regressão a partir de entregue/cancelado.
export function registrarDevolucaoIfood(b: Banco, pedidoId: string) {
  const p = buscarPedido(b, pedidoId);
  if (p.status === "devolucao_pendente" || p.status === "despachado") {
    p.status = "devolvido";
    if (p.motoboyId) atualizarStatusMotoboy(b, p.motoboyId);
  }
  return p;
}

const ROTULO_OPCAO_CANCELADA: Record<OpcaoPagamentoRotaCancelada, string> = {
  integral: "pagamento integral da rota",
  parcial: "pagamento parcial (metade) da rota",
  nenhum: "nenhum pagamento da rota",
};

// Decisão da loja sobre o pagamento da rota cancelada. Só depois dela o
// valor entra no extrato do motoboy, como lançamento identificado (pedido,
// opção, autor e horário). "Nenhum" também gera lançamento de R$ 0,00 —
// assim a decisão fica auditável no extrato sem afetar o saldo. A decisão
// é imutável: decidir de novo é recusado (correção só por estorno/ajuste).
export function decidirPagamentoRotaCancelada(
  b: Banco,
  pedidoId: string,
  opcao: OpcaoPagamentoRotaCancelada,
  autor: string,
) {
  const p = buscarPedido(b, pedidoId);
  const pendencia = p.pagamentoRotaCancelada;
  if (!pendencia) {
    throw new ErroDominio("Este pedido não tem pagamento de rota cancelada para decidir");
  }
  if (pendencia.status !== "pendente") {
    throw new ErroDominio("Pagamento desta rota cancelada já foi decidido pela loja");
  }
  if (!["integral", "parcial", "nenhum"].includes(opcao)) {
    throw new ErroDominio("Opção inválida: escolha integral, parcial (metade) ou nenhum pagamento");
  }
  const valorPago =
    opcao === "integral"
      ? pendencia.valorRota
      : opcao === "parcial"
        ? Math.round((pendencia.valorRota / 2) * 100) / 100
        : 0;
  const lanc = lancar(b, {
    motoboyId: pendencia.motoboyId,
    tipo: "taxa_cancelada",
    valor: valorPago,
    descricao: `Rota cancelada após despacho — pedido ${p.codigo}: ${ROTULO_OPCAO_CANCELADA[opcao]}`,
    pedidoCodigo: p.codigo,
    autor,
  });
  pendencia.status = "decidido";
  pendencia.opcao = opcao;
  pendencia.valorPago = valorPago;
  pendencia.decididoEm = agora();
  pendencia.decididoPor = autor;
  pendencia.lancamentoId = lanc.id;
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
  if (!Array.isArray(faixas) || !Array.isArray(regioes)) {
    throw new ErroDominio("Tabela inválida");
  }
  // Raio e valor podem ser digitados na tela: validar antes de versionar.
  const faixasValidas = faixas.map((f) => {
    const ateKm = Number(f.ateKm);
    const valor = Number(f.valor);
    if (!Number.isFinite(ateKm) || ateKm <= 0 || ateKm > 200) {
      throw new ErroDominio("Raio da faixa deve ser maior que zero (em km)");
    }
    if (!Number.isFinite(valor) || valor < 0 || valor > 100_000) {
      throw new ErroDominio("Valor da faixa deve ser entre zero e R$ 100.000");
    }
    return { ateKm: Math.round(ateKm * 100) / 100, valor: Math.round(valor * 100) / 100 };
  });
  const regioesValidas = regioes.map((r) => {
    const raioKm = Number(r.raioKm);
    const valor = Number(r.valor);
    if (!String(r.nome ?? "").trim()) throw new ErroDominio("Região precisa de um nome");
    if (String(r.nome).trim().length > 80) {
      throw new ErroDominio("Nome da região deve ter no máximo 80 caracteres");
    }
    if (!Number.isFinite(raioKm) || raioKm <= 0 || raioKm > 100) {
      throw new ErroDominio("Raio da região deve ser maior que zero (em km)");
    }
    if (!Number.isFinite(valor) || valor < 0 || valor > 100_000) {
      throw new ErroDominio("Valor da região deve ser entre zero e R$ 100.000");
    }
    if (
      !Number.isFinite(Number(r.lat)) || Number(r.lat) < -90 || Number(r.lat) > 90 ||
      !Number.isFinite(Number(r.lng)) || Number(r.lng) < -180 || Number(r.lng) > 180
    ) {
      throw new ErroDominio("Região sem localização válida no mapa");
    }
    return {
      nome: String(r.nome).trim(),
      lat: Number(r.lat),
      lng: Number(r.lng),
      raioKm: Math.round(raioKm * 100) / 100,
      valor: Math.round(valor * 100) / 100,
    };
  });
  if (faixasValidas.length === 0) {
    throw new ErroDominio("A tabela precisa de ao menos uma faixa de raio");
  }
  if (new Set(faixasValidas.map((f) => f.ateKm)).size !== faixasValidas.length) {
    throw new ErroDominio("Há duas faixas com o mesmo raio: ajuste os raios para salvar");
  }
  const nova: TabelaValores = {
    versao: tabelaAtual(b).versao + 1,
    criadaEm: agora(),
    faixas: faixasValidas,
    regioes: regioesValidas,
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
  if (!["despachado", "devolucao_pendente"].includes(p.status)) {
    throw new ErroDominio("Só dá para relatar localização errada de pedido em rota");
  }
  if (p.localizacaoErrada?.status === "aprovada") {
    throw new ErroDominio("A correção de localização deste pedido já foi aprovada pela loja");
  }
  if (
    !Number.isFinite(latCorreta) || latCorreta < -90 || latCorreta > 90 ||
    !Number.isFinite(lngCorreta) || lngCorreta < -180 || lngCorreta > 180
  ) {
    throw new ErroDominio("Localização correta inválida");
  }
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
    const diferenca = Math.round((novoValor - (p.valorRota ?? 0)) * 100) / 100;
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
  if (!Number.isFinite(valor) || valor <= 0 || valor > 1_000_000) {
    throw new ErroDominio("Valor deve ser positivo");
  }
  if (tipo !== "pagamento" && tipo !== "vale") throw new ErroDominio("Tipo inválido");
  const s = {
    id: novoId(),
    motoboyId,
    tipo,
    valor: Math.round(valor * 100) / 100,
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

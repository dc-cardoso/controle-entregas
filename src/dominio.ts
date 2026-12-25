// Regras de negócio (o "cérebro"). Cada função recebe o banco, valida a regra
// e devolve o resultado ou lança ErroDominio com mensagem para a tela.
import type {
  Banco,
  ItemPedidoIfood,
  Lancamento,
  OpcaoPagamentoRotaCancelada,
  Pedido,
  TabelaValores,
  TurnoConfig,
  TurnoId,
} from "./tipos.js";
import { agora, codigoDevolucao, distanciaKm, novoId, sugereBebida } from "./util.js";

export class ErroDominio extends Error {}

// Estados finais do pedido (v1.29 C/N1): fonte ÚNICA — evento tardio
// do iFood (CONCLUDED/CANCELLED repetido via polling+webhook) nunca
// reabre pedido encerrado, inclusive "nao_devolvido" (decisão da loja
// com desconto já lançado). devolucao_pendente entra porque o
// cancelamento já foi aplicado e aguarda retorno/decisão.
export const STATUS_FINAIS_PEDIDO = [
  "entregue", "cancelado", "devolvido", "nao_devolvido", "devolucao_pendente",
] as const;
export const ehStatusFinalPedido = (status: string): boolean =>
  (STATUS_FINAIS_PEDIDO as readonly string[]).includes(status);
// Encerrado sem retorno possível (negociação/cancelamento pós-entrega
// ainda registra em "entregue", por isso ele fica fora daqui).
export const STATUS_SEM_RETORNO_PEDIDO = [
  "cancelado", "devolvido", "nao_devolvido", "devolucao_pendente",
] as const;
export const ehStatusSemRetornoPedido = (status: string): boolean =>
  (STATUS_SEM_RETORNO_PEDIDO as readonly string[]).includes(status);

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

// Saldo bruto: diárias + taxas − vales/pagamentos (lançamentos).
// Arredondado a centavos: somar doubles (ex.: 0,1 + 0,2) não pode vazar
// resíduo de ponto flutuante para a tela nem para o pagamento integral.
export const saldoBrutoMotoboy = (b: Banco, motoboyId: string): number =>
  Math.round(
    b.lancamentos.filter((l) => l.motoboyId === motoboyId).reduce((s, l) => s + l.valor, 0) * 100,
  ) / 100;

// Valores recebidos pelo motoboy ainda não devolvidos à loja.
export const totalADevolverMotoboy = (b: Banco, motoboyId: string): number =>
  Math.round(
    (b.saldosADevolver ?? [])
      .filter((s) => s.motoboyId === motoboyId && s.status === "pendente")
      .reduce((s, x) => s + x.valor, 0) * 100,
  ) / 100;

// Saldo a receber: bruto menos o que ele ainda tem a devolver. Quando a
// loja confirma o recebimento, o valor para de interferir.
export const saldoMotoboy = (b: Banco, motoboyId: string): number =>
  Math.round((saldoBrutoMotoboy(b, motoboyId) - totalADevolverMotoboy(b, motoboyId)) * 100) / 100;

// Nasce na conclusão da entrega quando houve valor recebido pelo
// motoboy: dinheiro (devolver o dinheiro) ou maquininha (entregar a
// notinha/comprovante). Regra v1.29 (D/N2): o valor A COBRAR do pedido
// (iFood payments.pending / manual da loja) é o devido quando existe —
// o declarado pelo motoboy fica registrado à parte e a divergência é
// sinalizada à loja (subdeclaração não reduz o devido; declarar a nota
// do troco não aumenta a dívida). Sem valor a cobrar, vale o declarado.
// Nunca inventado: sem nenhum dos dois, não nasce registro. Prospectivo:
// saldos já gravados não mudam.
function registrarSaldoADevolver(b: Banco, p: Pedido, motoboyId: string): void {
  if (p.pagamento !== "dinheiro" && p.pagamento !== "maquininha") return;
  const esperado = p.valorACobrar && p.valorACobrar > 0
    ? Math.round(p.valorACobrar * 100) / 100 : undefined;
  const declarado = p.valorRecebido && p.valorRecebido > 0
    ? Math.round(p.valorRecebido * 100) / 100 : undefined;
  const valor = esperado ?? declarado;
  if (!valor || valor <= 0) return;
  b.saldosADevolver = b.saldosADevolver ?? [];
  if (b.saldosADevolver.some((s) => s.pedidoId === p.id)) return; // idempotente
  b.saldosADevolver.push({
    id: novoId(),
    motoboyId,
    pedidoId: p.id,
    pedidoCodigo: p.codigo,
    valor,
    valorEsperado: esperado,
    valorDeclarado: declarado,
    divergencia: esperado !== undefined && declarado !== undefined &&
      Math.abs(esperado - declarado) >= 0.01,
    forma: p.pagamento,
    status: "pendente",
    criadoEm: agora(),
  });
}

export const PRAZO_DEVOLUCAO_MS = 24 * 3600_000;
export const prazoDevolucaoPedido = (p: Pedido): string | undefined =>
  p.pagamentoRotaCancelada?.canceladoEm
    ? new Date(Date.parse(p.pagamentoRotaCancelada.canceladoEm) + PRAZO_DEVOLUCAO_MS).toISOString()
    : undefined;

// Encerra pedido cancelado despachado como NÃO devolvido. Desconto (se
// houver) vira lançamento negativo no extrato do motoboy, com referência
// do pedido. Idempotente: já encerrado devolve o registro existente.
export function encerrarNaoDevolvido(
  b: Banco,
  pedidoId: string,
  opcao: "nenhum" | "parcial" | "total" | "automatico",
  autor: string,
  valorInformado?: number,
) {
  const p = buscarPedido(b, pedidoId);
  if (p.naoDevolucao) return p;
  if (p.status !== "devolucao_pendente" || !p.motoboyId) {
    throw new ErroDominio("Pedido não está aguardando devolução");
  }
  const valorPedido = Math.round((valorInformado ?? p.valorPedido ?? 0) * 100) / 100;
  if ((opcao === "parcial" || opcao === "total") && !(valorPedido > 0)) {
    throw new ErroDominio(
      "Valor do pedido desconhecido: informe o valor para descontar, ou escolha não descontar",
    );
  }
  const valorDescontado =
    opcao === "total" ? valorPedido
    : opcao === "parcial" ? Math.round((valorPedido / 2) * 100) / 100
    : 0;
  p.naoDevolucao = {
    opcao,
    valorPedido,
    valorDescontado,
    decididoPor: autor,
    decididoEm: agora(),
    prazoEm: prazoDevolucaoPedido(p) ?? agora(),
  };
  if (valorDescontado > 0) {
    const lanc = lancar(b, {
      motoboyId: p.motoboyId,
      tipo: "desconto_nao_devolucao",
      valor: -valorDescontado,
      descricao: `Pedido #${p.codigo} cancelado e não devolvido — desconto ${opcao === "total" ? "total" : "parcial (metade)"} do valor do pedido, decidido por ${autor}`,
      pedidoCodigo: p.codigo,
      pedidoId: p.id,
      autor,
    });
    p.naoDevolucao.lancamentoId = lanc.id;
  }
  p.status = "nao_devolvido";
  atualizarStatusMotoboy(b, p.motoboyId);
  return p;
}

// Prazo de 24h do cancelamento: vencido sem devolução nem decisão da
// loja, encerra automático SEM descontar do motoboy. Chamado no ciclo
// do servidor e ao carregar as telas. Devolve os encerrados agora.
export function verificarPrazosDevolucao(b: Banco, agoraMs = Date.now()) {
  const encerrados: Pedido[] = [];
  for (const p of b.pedidos) {
    if (p.status !== "devolucao_pendente" || p.naoDevolucao) continue;
    const prazo = prazoDevolucaoPedido(p);
    if (prazo && Date.parse(prazo) <= agoraMs) {
      encerrados.push(encerrarNaoDevolvido(b, p.id, "automatico", "sistema"));
    }
  }
  return encerrados;
}

// A loja confirma que recebeu o dinheiro/notinha. Idempotente: clique
// repetido devolve o registro já confirmado, sem duplicar efeito.
export function confirmarRecebimentoValor(b: Banco, saldoId: string, autor: string) {
  const saldo = (b.saldosADevolver ?? []).find((s) => s.id === saldoId);
  if (!saldo) throw new ErroDominio("Valor a devolver não encontrado");
  if (saldo.status === "devolvido") return saldo;
  saldo.status = "devolvido";
  saldo.confirmadoPor = autor;
  saldo.confirmadoEm = agora();
  return saldo;
}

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

// Ativar na escala do dia: só escala/status. A diária NÃO entra aqui —
// ela é contabilizada por turno, após a conclusão da primeira rota
// recebida dentro do horário do turno (ver contabilizarDiariaTurno).
export function definirAtivoHoje(b: Banco, motoboyId: string, ativo: boolean, autor: string) {
  void autor;
  const m = b.motoboys.find((x) => x.id === motoboyId);
  if (!m) throw new ErroDominio("Motoboy não encontrado");
  if (ativo && m.desativado) throw new ErroDominio("Motoboy desativado pelo administrador");
  if (ativo && m.statusVinculo && m.statusVinculo !== "ativo") {
    throw new ErroDominio(
      m.statusVinculo === "pendente"
        ? "Convite ainda não aceito pelo motoboy"
        : m.statusVinculo === "suspenso"
          ? "Vínculo suspenso pela loja"
          : "Motoboy não está vinculado a esta loja",
    );
  }
  m.ativoHoje = ativo;
  if (ativo) m.ultimaAtividadeEm = agora();
  // Reativar quem já está em rota não pode fingir que voltou para a loja.
  const emRota = b.pedidos.some((p) => p.motoboyId === motoboyId && p.status === "despachado");
  const devolucao = b.pedidos.some(
    (p) => p.motoboyId === motoboyId && p.status === "devolucao_pendente",
  );
  m.status = !ativo ? "offline" : emRota ? "em_rota" : devolucao ? "retornando" : "na_loja";
  return m;
}

// ------------------------------------------------------- turnos e diária
// Desenho (decisão registrada): a loja configura os turnos com que
// trabalha (manhã/tarde/noite: ativo, início, fim e, opcionalmente, o
// valor da diária do turno; sem valor próprio vale a diária individual
// do motoboy). A diária entra no faturamento logo após a CONCLUSÃO da
// primeira rota RECEBIDA dentro do horário do turno — "recebida" é o
// momento do despacho/atribuição ao motoboy. Dentro do mesmo turno não
// contabiliza de novo; virou o turno, a próxima diária só vem com a
// primeira rota concluída que tenha sido recebida já dentro do novo
// turno (rota recebida antes do início e concluída depois não gera).
// Turno pode cruzar a meia-noite; a instância é identificada pela data
// de início (fuso America/Sao_Paulo). Idempotente por
// motoboy+turno+data, inclusive em reprocessamento/reconciliação.
export const TURNOS_PADRAO: TurnoConfig[] = [
  { id: "manha", nome: "Manhã", ativo: true, inicio: "06:00", fim: "12:00" },
  { id: "tarde", nome: "Tarde", ativo: true, inicio: "12:00", fim: "18:00" },
  { id: "noite", nome: "Noite", ativo: true, inicio: "18:00", fim: "23:59" },
];

export const turnosDaLoja = (b: Banco): TurnoConfig[] =>
  b.loja.turnos && b.loja.turnos.length ? b.loja.turnos : TURNOS_PADRAO;

const HORA_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const minutosDoDia = (hhmm: string): number => {
  const m = HORA_RE.exec(hhmm ?? "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};

export function atualizarTurnosLoja(b: Banco, turnos: unknown): TurnoConfig[] {
  if (!Array.isArray(turnos) || turnos.length !== 3) {
    throw new ErroDominio("Informe os três turnos (manhã, tarde e noite)");
  }
  const nomes: Record<TurnoId, string> = { manha: "Manhã", tarde: "Tarde", noite: "Noite" };
  const vistos = new Set<string>();
  const limpos: TurnoConfig[] = turnos.map((bruto) => {
    const t = (bruto ?? {}) as Record<string, unknown>;
    const id = String(t.id ?? "") as TurnoId;
    if (!["manha", "tarde", "noite"].includes(id) || vistos.has(id)) {
      throw new ErroDominio("Turnos inválidos: manhã, tarde e noite, uma vez cada");
    }
    vistos.add(id);
    const inicio = String(t.inicio ?? "");
    const fim = String(t.fim ?? "");
    if (!HORA_RE.test(inicio) || !HORA_RE.test(fim)) {
      throw new ErroDominio(`Turno ${nomes[id]}: horários no formato HH:MM`);
    }
    if (inicio === fim) {
      throw new ErroDominio(`Turno ${nomes[id]}: início e fim não podem ser iguais`);
    }
    let valorDiaria: number | undefined;
    if (t.valorDiaria !== undefined && t.valorDiaria !== null && t.valorDiaria !== "") {
      valorDiaria = Number(t.valorDiaria);
      if (!Number.isFinite(valorDiaria) || valorDiaria < 0 || valorDiaria > 100_000) {
        throw new ErroDominio(`Turno ${nomes[id]}: diária do turno inválida`);
      }
      valorDiaria = Math.round(valorDiaria * 100) / 100;
    }
    return { id, nome: nomes[id], ativo: t.ativo === true, inicio, fim, valorDiaria };
  });
  // Ordem fixa manhã/tarde/noite na tela e no banco.
  limpos.sort((a, c) => ["manha", "tarde", "noite"].indexOf(a.id) - ["manha", "tarde", "noite"].indexOf(c.id));
  b.loja.turnos = limpos;
  return limpos;
}

// Partes civis (data + minutos do dia) de um instante no fuso da loja.
function partesLocais(iso: string): { data: string; minutos: number } | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const partes = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const v = (tipo: string) => partes.find((x) => x.type === tipo)?.value ?? "";
  return {
    data: `${v("year")}-${v("month")}-${v("day")}`,
    minutos: Number(v("hour")) * 60 + Number(v("minute")),
  };
}

const somarDias = (data: string, dias: number): string => {
  const [a, m, d] = data.split("-").map(Number);
  const dt = new Date(Date.UTC(a, m - 1, d + dias));
  return dt.toISOString().slice(0, 10);
};

// Em qual instância de turno cai um instante (o despacho/recebimento da
// rota)? Considera turno que cruza a meia-noite: 01:00 pode pertencer ao
// turno da noite que começou ontem às 18:00. Se turnos ativos se
// sobrepuserem, vale o de início mais recente (o último que começou).
export function turnoDoInstante(
  b: Banco,
  iso: string,
): { turno: TurnoConfig; dataInicio: string } | null {
  const local = partesLocais(iso);
  if (!local) return null;
  let melhor: { turno: TurnoConfig; dataInicio: string; inicioAbs: number } | null = null;
  for (const turno of turnosDaLoja(b)) {
    if (!turno.ativo) continue;
    const ini = minutosDoDia(turno.inicio);
    const fim = minutosDoDia(turno.fim);
    if (!Number.isFinite(ini) || !Number.isFinite(fim) || ini === fim) continue;
    const duracao = (fim - ini + 1440) % 1440;
    for (const desloc of [0, -1]) {
      const dataInicio = somarDias(local.data, desloc);
      const inicioAbs = desloc * 1440 + ini;
      const instanteAbs = local.minutos;
      if (instanteAbs >= inicioAbs && instanteAbs < inicioAbs + duracao) {
        if (!melhor || inicioAbs > melhor.inicioAbs) {
          melhor = { turno, dataInicio, inicioAbs };
        }
      }
    }
  }
  return melhor ? { turno: melhor.turno, dataInicio: melhor.dataInicio } : null;
}

// Contabiliza a diária do turno ao concluir uma rota despachada, se for
// a primeira rota concluída recebida dentro daquele turno. Chamada em
// toda conclusão de rota (código aceito, conclusão confirmada pelo
// iFood, encerramento manual de pedido preso). Sem turno ativo no
// horário do recebimento = sem diária (a loja não trabalha nesse turno).
export function contabilizarDiariaTurno(b: Banco, pedido: Pedido): Lancamento | null {
  if (!pedido.motoboyId || !pedido.despachadoEm) return null;
  const instancia = turnoDoInstante(b, pedido.despachadoEm);
  if (!instancia) return null;
  const { turno, dataInicio } = instancia;
  const chave = `${pedido.motoboyId}:${turno.id}:${dataInicio}`;
  if (b.diariasLancadas.includes(chave)) return null;
  // Regra anterior (diária por dia) já lançou neste dia: não duplicar na
  // virada de regra.
  if (b.diariasLancadas.includes(`${pedido.motoboyId}:${dataInicio}`)) {
    b.diariasLancadas.push(chave);
    return null;
  }
  const m = b.motoboys.find((x) => x.id === pedido.motoboyId);
  if (!m) return null;
  b.diariasLancadas.push(chave);
  const valor = turno.valorDiaria ?? m.diaria;
  return lancar(b, {
    motoboyId: pedido.motoboyId,
    tipo: "diaria",
    valor,
    descricao: `Diária turno ${turno.nome.toLowerCase()} ${dataInicio} (primeira rota concluída: pedido ${pedido.codigo})`,
    pedidoCodigo: pedido.codigo,
    pedidoId: pedido.id,
    turnoId: turno.id,
    turnoData: dataInicio,
    autor: "sistema",
  });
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
  valorACobrar?: number;
  valorPedido: number;
  temBebida?: boolean;
  observacaoCliente?: string;
  // Pedido vindo do iFood entra aguardando a confirmação que a loja já faz
  // no Gestor/PDV; lançamento manual já nasce confirmado.
  status?: Pedido["status"];
  codigoClienteEsperado?: string; // só pedido manual/local
  criadoEm?: string;
  itensIfood?: ItemPedidoIfood[];
}

// Lançamento manual ou vindo da API do iFood.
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
    valorACobrar: dados.valorACobrar,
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
  if (m.statusVinculo && m.statusVinculo !== "ativo") {
    throw new ErroDominio("Motoboy não está vinculado ativo a esta loja");
  }
  if (m.lojaAtiva === false) {
    // Não revela em qual loja ele está: só que não está nesta agora.
    throw new ErroDominio("Motoboy indisponível agora nesta loja (ele precisa selecionar esta loja no aplicativo)");
  }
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
    // Nova rota: o CHEGUEI anterior (retorno/troca de motoboy) não vale
    // para esta saída — o botão volta a aparecer antes do código. As
    // etapas Logistics já confirmadas ficam (idempotência no iFood).
    if (p.logistica?.chegouEm || p.logistica?.codigoSolicitadoEm) {
      p.logistica = { ...p.logistica, chegouEm: undefined, codigoSolicitadoEm: undefined };
    }
    p.ordemEntrega = ordemBase + i + 1;
    p.valorRota = calcularValorRota(b, p.lat, p.lng, tabela);
    p.tabelaVersao = tabela.versao;
    p.despachadoEm = agora();
    despachados.push(p);
  });
  m.status = "em_rota";
  m.ultimaAtividadeEm = agora();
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

// sem botão manual de localização — o GPS que já vem no CHEGUEI
// e na confirmação atualiza a posição do motoboy (mapa da loja e sinal
// anti-burla de salto/velocidade continuam vivos, só sinal).
export function registrarLocalizacaoAutomatica(
  b: Banco, motoboyId: string, gps?: { lat: number; lng: number },
): void {
  if (!gps) return;
  const m = b.motoboys.find((x) => x.id === motoboyId);
  if (!m) return;
  const avaliacao = avaliarPlausibilidadeLocalizacao(m.localizacao, gps);
  m.localizacao = {
    lat: gps.lat, lng: gps.lng, em: agora(),
    ...(avaliacao.suspeito
      ? { suspeito: true, velocidadeKmh: avaliacao.velocidadeKmh }
      : {}),
  };
}

// Botão CHEGUEI: o motoboy chegou no cliente. Registra a
// chegada (persistida — fechar/reabrir o app mantém a etapa), some o
// botão e aparece o campo do código. Idempotente: apertar de novo não
// muda o horário nem reenvia nada. Vale para pedido manual também
// (registro local; a chamada arrivedAtDestination é da camada iFood e
// só acontece em pedido iFood). Cancelado/devolução tem fluxo próprio:
// pedidoEmRota recusa qualquer status que não seja "despachado".
export function registrarChegada(
  b: Banco, pedidoId: string, motoboyId: string,
  gps?: { lat: number; lng: number },
): Pedido {
  const p = pedidoEmRota(b, pedidoId, motoboyId);
  if (!p.logistica?.chegouEm) {
    p.logistica = { ...p.logistica, chegouEm: agora() };
    // anti-burla (só sinal): distância do GPS até o cliente no
    // CHEGUEI. Não bloqueia — prédio/condomínio tem erro de GPS.
    if (gps) p.distanciaChegadaM = Math.round(distanciaKm(gps.lat, gps.lng, p.lat, p.lng) * 1000);
  }
  registrarLocalizacaoAutomatica(b, motoboyId, gps);
  return p;
}

// anti-burla (só sinal, nunca bloqueio): ponto de localização
// implausível — velocidade acima de ~120 km/h com deslocamento real
// (>300 m, p/ ignorar tremida de GPS parado) ou salto >5 km em <60 s.
export function avaliarPlausibilidadeLocalizacao(
  anterior: { lat: number; lng: number; em: string } | undefined,
  novo: { lat: number; lng: number },
  agoraMs = Date.now(),
): { suspeito: boolean; velocidadeKmh?: number; distanciaM?: number } {
  if (!anterior) return { suspeito: false };
  const dtS = (agoraMs - Date.parse(anterior.em)) / 1000;
  const distanciaM = Math.round(distanciaKm(anterior.lat, anterior.lng, novo.lat, novo.lng) * 1000);
  if (!Number.isFinite(dtS) || dtS <= 0) return { suspeito: distanciaM > 5000, distanciaM };
  const velocidadeKmh = Math.round((distanciaM / 1000) / (dtS / 3600));
  const suspeito = (velocidadeKmh > 120 && distanciaM > 300) || (distanciaM > 5000 && dtS < 60);
  return { suspeito, velocidadeKmh, distanciaM };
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
    pedidoId: p.id,
    autor: "sistema",
  });
  contabilizarDiariaTurno(b, p);
  registrarSaldoADevolver(b, p, motoboyId);
  registrarLocalizacaoAutomatica(b, motoboyId, gps);
  const mEntrega = b.motoboys.find((x) => x.id === motoboyId);
  if (mEntrega) mEntrega.ultimaAtividadeEm = agora();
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

// Retornar pedido despachado dentro do app (troca de motoboy alocado
// errado): desfaz SÓ o despacho local, sem comunicar nada ao iFood.
// Volta para a fila como pronto, some da tela do motoboy anterior e não
// gera taxa nem diária por esse despacho desfeito (diária/taxa só nascem
// na conclusão da rota; o novo despacho define o novo "recebida em").
// Quem pode: só a loja (imposto no servidor). Motoboy não.
export function retornarPedidoDespachado(b: Banco, pedidoId: string, autor: string) {
  const p = buscarPedido(b, pedidoId);
  if (p.status !== "despachado" || !p.motoboyId) {
    throw new ErroDominio("Só pedido despachado pode ser retornado para a fila");
  }
  const anterior = b.motoboys.find((m) => m.id === p.motoboyId);
  p.retornosDespacho = [
    ...(p.retornosDespacho ?? []),
    {
      em: agora(),
      autor,
      motoboyAnteriorId: p.motoboyId,
      motoboyAnteriorNome: anterior?.nome ?? "",
      despachadoEmAnterior: p.despachadoEm,
    },
  ];
  const motoboyAnteriorId = p.motoboyId;
  p.status = "pronto";
  p.motoboyId = undefined;
  p.ordemEntrega = undefined;
  p.valorRota = undefined;
  p.tabelaVersao = undefined;
  p.despachadoEm = undefined;
  atualizarStatusMotoboy(b, motoboyAnteriorId);
  return p;
}

// Cancelamento que chega do iFood (a loja cancela no painel do iFood;
// o RotaCerta não solicita cancelamento).
// Antes do despacho: só cancela, sem pagamento nem pendência.
// Depois do despacho: devolução pendente e o pagamento da rota fica
// PENDENTE de decisão da loja — nada entra no faturamento do motoboy
// até a loja escolher integral, parcial (metade) ou nenhum pagamento.
export function cancelarPedido(b: Banco, pedidoId: string, autor: string) {
  const p = buscarPedido(b, pedidoId);
  if (ehStatusFinalPedido(p.status)) {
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
  if (ehStatusSemRetornoPedido(anterior)) {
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
      pedidoId: p.id,
      autor: "iFood",
    });
    contabilizarDiariaTurno(b, p);
    // Dinheiro/maquininha recebido na entrega também vira saldo a
    // devolver nesta via (antes só nascia na confirmação local e o
    // valor sumia do acerto quando o iFood concluía primeiro).
    // Idempotente por pedidoId dentro de registrarSaldoADevolver.
    registrarSaldoADevolver(b, p, p.motoboyId);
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
  if (ehStatusFinalPedido(p.status)) return p;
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
        pedidoId: p.id,
        autor,
      });
    contabilizarDiariaTurno(b, p);
    // Idem concluirPedidoIfood: dinheiro/maquininha do pedido preso
    // encerrado pela loja continua sendo valor a devolver do motoboy.
    registrarSaldoADevolver(b, p, p.motoboyId);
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

// Localização errada: motoboy relata e captura a correta; loja aprova e o
// valor da rota é recalculado (ajuste lançado só se a taxa já saiu — ver
// aprovarLocalizacaoErrada).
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
    p.valorRota = novoValor;
    // A diferença só vira lançamento se a taxa JÁ foi lançada. Antes da
    // entrega, a taxa ainda vai nascer com o valorRota novo — lançar o
    // ajuste também pagava a diferença em dobro (rota 7→20 creditava
    // ajuste 13 + taxa 20 = 33). Rota cancelada com decisão pendente:
    // atualiza o valor congelado da pendência, sem lançamento (a decisão
    // da loja é que lança). Decisão já tomada: ajuste proporcional à
    // opção decidida (integral = diferença cheia, parcial = metade,
    // nenhum = sem ajuste).
    const pendencia = p.pagamentoRotaCancelada;
    if (pendencia?.status === "pendente") {
      pendencia.valorRota = novoValor;
    } else if (diferenca !== 0) {
      const taxaLancada = p.status === "entregue" || pendencia?.status === "decidido";
      if (taxaLancada) {
        const fator =
          pendencia?.status === "decidido"
            ? pendencia.opcao === "integral"
              ? 1
              : pendencia.opcao === "parcial"
                ? 0.5
                : 0
            : 1;
        const ajuste = Math.round(diferenca * fator * 100) / 100;
        if (ajuste !== 0) {
          lancar(b, {
            motoboyId: p.motoboyId,
            tipo: "ajuste_localizacao",
            valor: ajuste,
            descricao: `Ajuste de localização pedido ${p.codigo}: rota recalculada`,
            pedidoCodigo: p.codigo,
            pedidoId: p.id,
            autor,
          });
        }
      }
    }
  }
  return p;
}

// Pagamento e vale: loja solicita, motoboy confirma/aceita no app dele.
// Idempotência de clique duplo/retry: solicitação PENDENTE idêntica
// (mesmo motoboy, tipo e valor) não duplica — devolve a existente, com o
// mesmo id, para a loja/motoboy verem uma pendência só. Depois de
// resolvida (confirmada ou recusada), solicitar de novo cria outra.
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
  const valorArredondado = Math.round(valor * 100) / 100;
  const existente = b.solicitacoes.find(
    (x) =>
      x.motoboyId === motoboyId &&
      x.tipo === tipo &&
      x.status === "pendente" &&
      Math.round(x.valor * 100) / 100 === valorArredondado,
  );
  if (existente) return existente;
  const s = {
    id: novoId(),
    motoboyId,
    tipo,
    valor: valorArredondado,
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

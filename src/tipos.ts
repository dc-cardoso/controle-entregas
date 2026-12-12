// Tipos centrais do sistema. Daniel: em TypeScript, `interface` descreve o
// "formato" de um objeto — o compilador avisa se faltar ou sobrar campo.

export type Perfil = "administrador" | "despachante" | "motoboy";

export interface Usuario {
  id: string;
  nome: string;
  login: string; // e-mail (loja) ou telefone (motoboy)
  senhaHash: string;
  perfil: Perfil;
  motoboyId?: string; // quando perfil = motoboy
}

export type StatusMotoboy = "na_loja" | "em_rota" | "retornando" | "pausado" | "offline";

export interface Motoboy {
  id: string;
  nome: string;
  telefone: string;
  placa: string;
  cpf: string; // guardado completo só no banco; exibido mascarado (LGPD)
  ativoHoje: boolean;
  status: StatusMotoboy;
  ordemFila: number; // posição na fila de espera
  diaria: number; // valor da diária configurado para ele
  localizacao?: { lat: number; lng: number; em: string };
}

export type FormaPagamento = "online" | "dinheiro" | "maquininha";

export type StatusPedido =
  | "confirmado" // confirmado no iFood (pela loja, como hoje), aguardando preparo
  | "pronto"
  | "despachado"
  | "entregue"
  | "cancelado" // cancelado antes do despacho
  | "devolucao_pendente" // cancelado depois do despacho, aguardando retorno
  | "devolvido";

export interface Pedido {
  id: string;
  codigo: string; // código em destaque da comanda/nota (ex.: "1234")
  localizador: string; // código localizador do iFood — interno, motoboy não digita
  ifoodOrderId?: string; // id oficial quando vier da API
  cliente: string;
  itensResumo: string;
  endereco: string;
  bairro: string;
  lat: number;
  lng: number;
  pagamento: FormaPagamento;
  trocoPara?: number; // quando dinheiro
  valorPedido: number;
  temBebida: boolean;
  bebidaSugerida: boolean; // sugestão automática pelos itens
  observacaoCliente: string;
  observacaoLoja: string;
  observacaoLojaAutor?: string;
  observacaoLojaEm?: string;
  status: StatusPedido;
  motoboyId?: string;
  ordemEntrega?: number; // ordem escolhida pelo motoboy na saída
  valorRota?: number; // congelado no despacho (versão da tabela da época)
  tabelaVersao?: number;
  criadoEm: string;
  despachadoEm?: string;
  entregueEm?: string;
  codigoClienteDigitado?: string; // prova interna registrada na confirmação
  distanciaConfirmacaoM?: number; // proximidade GPS ao ponto do cliente
  tentativasCodigo: number;
  valorRecebido?: number; // dinheiro/cartão recebido na entrega (caixa da rota)
  codigoDevolucao?: string; // gerado pela loja, só a loja vê
  localizacaoErrada?: {
    latCorreta: number;
    lngCorreta: number;
    status: "pendente" | "aprovada" | "recusada";
    relatadoEm: string;
  };
}

export interface FaixaRaio {
  ateKm: number;
  valor: number;
}

export interface RegiaoValor {
  nome: string;
  lat: number;
  lng: number;
  raioKm: number;
  valor: number;
}

export interface TabelaValores {
  versao: number;
  criadaEm: string;
  faixas: FaixaRaio[];
  regioes: RegiaoValor[];
}

export type TipoLancamento =
  | "diaria"
  | "taxa_entrega"
  | "taxa_cancelada"
  | "ajuste_localizacao"
  | "vale"
  | "pagamento"
  | "estorno";

export interface Lancamento {
  id: string;
  motoboyId: string;
  tipo: TipoLancamento;
  valor: number; // positivo = crédito do motoboy; negativo = débito (vale/pagamento)
  descricao: string;
  pedidoCodigo?: string;
  criadoEm: string;
  autor: string;
}

export interface SolicitacaoFinanceira {
  id: string;
  motoboyId: string;
  tipo: "pagamento" | "vale";
  valor: number;
  status: "pendente" | "confirmada" | "recusada";
  criadoEm: string;
  resolvidoEm?: string;
}

export interface Mensagem {
  id: string;
  motoboyId: string; // conversa é sempre loja <-> um motoboy
  de: "loja" | "motoboy";
  autorNome: string;
  texto: string;
  criadoEm: string;
}

export interface Banco {
  loja: {
    nome: string;
    aberta: boolean;
    lat: number;
    lng: number;
    percentualRotaCancelada: number; // 100 = paga integral
  };
  usuarios: Usuario[];
  motoboys: Motoboy[];
  pedidos: Pedido[];
  tabelas: TabelaValores[];
  lancamentos: Lancamento[];
  solicitacoes: SolicitacaoFinanceira[];
  mensagens: Mensagem[];
  diariasLancadas: string[]; // "motoboyId:AAAA-MM-DD" para não duplicar a diária
}

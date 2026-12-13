// Tipos centrais do sistema. Daniel: em TypeScript, `interface` descreve o
// "formato" de um objeto — o compilador avisa se faltar ou sobrar campo.

export type Perfil = "administrador" | "despachante" | "motoboy";

export interface Usuario {
  id: string;
  lojaId: string; // multi-loja: todo usuário pertence a exatamente uma loja
  nome: string;
  login: string; // e-mail (loja) ou telefone (motoboy)
  senhaHash: string;
  perfil: Perfil;
  motoboyId?: string; // quando perfil = motoboy
  ativo?: boolean; // false = conta desativada pelo administrador (sessões revogadas)
  senhaTemporaria?: boolean; // senha gerada pela plataforma: troca obrigatória no 1º login
  desativadoEm?: string;
  desativadoPor?: string;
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
  diariaAlteradaEm?: string; // última alteração do valor (vale p/ próximos lançamentos)
  diariaAlteradaPor?: string;
  desativado?: boolean; // desligado da loja (diferente de "não ativo hoje")
  desativadoEm?: string;
  desativadoPor?: string;
  localizacao?: { lat: number; lng: number; em: string };
}

export type FormaPagamento = "online" | "dinheiro" | "maquininha";

export type StatusPedido =
  | "aguardando_confirmacao" // chegou do iFood (PLACED); loja confirma como já faz hoje
  | "confirmado" // confirmado no iFood (pela loja, como hoje), aguardando preparo
  | "pronto"
  | "despachado"
  | "entregue"
  | "cancelado" // cancelado antes do despacho
  | "devolucao_pendente" // cancelado depois do despacho, aguardando retorno
  | "devolvido";

// Pagamento da rota de um pedido cancelado APÓS o despacho: não entra
// automático no faturamento. Fica "pendente" até a loja escolher uma opção
// (integral, parcial/metade ou nenhum) e confirmar; só então vira
// lançamento no extrato do motoboy. A decisão registrada é imutável —
// correção posterior só por estorno/ajuste registrado.
export type OpcaoPagamentoRotaCancelada = "integral" | "parcial" | "nenhum";

export interface PagamentoRotaCancelada {
  status: "pendente" | "decidido";
  valorRota: number; // valor da rota congelado no despacho (base do cálculo)
  motoboyId: string;
  canceladoEm: string;
  canceladoPor: string;
  opcao?: OpcaoPagamentoRotaCancelada;
  valorPago?: number; // integral = valorRota; parcial = metade; nenhum = 0
  decididoEm?: string;
  decididoPor?: string;
  lancamentoId?: string; // lançamento taxa_cancelada gerado pela decisão
}

// Solicitação de cancelamento de um pedido do iFood. O 202 do
// /requestCancellation só aceita o pedido de cancelamento: o pedido só
// cancela de verdade quando chega o evento CANCELLED. CARF recusa;
// HANDSHAKE_DISPUTE é negociação iniciada pelo cliente (responder no
// iFood/Gestor). Guardamos o estado para a tela nunca fingir que cancelou.
// Item estruturado do pedido do iFood (detalhes oficiais: items[] com
// id do catálogo, uniqueId da linha no pedido, externalCode e quantity).
// Guardado para a loja poder selecionar os itens num cancelamento que
// exige essa seleção (ex.: motivo 503, item indisponível).
export interface ItemPedidoIfood {
  id?: string;
  uniqueId?: string;
  externalCode?: string;
  nome: string;
  quantidade: number;
  indice?: number;
}

export interface CancelamentoIfood {
  status: "solicitado" | "aguardando_cliente" | "recusado" | "confirmado";
  codigoMotivo?: string;
  motivo?: string;
  // Itens que a loja selecionou ao solicitar (quando o motivo exige).
  itensSelecionados?: ItemPedidoIfood[];
  solicitadoEm?: string;
  solicitadoPor?: string;
  atualizadoEm: string;
  mensagem?: string;
  prazoRespostaEm?: string; // handshake: responder antes deste prazo
}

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
  // Pedido manual/local: código que a loja cadastrou para o cliente
  // informar na entrega (cifrado no banco, nunca vai para a tela).
  // Pedido iFood NÃO usa isto — quem valida é o iFood (verifyDeliveryCode
  // com o código digitado pelo motoboy).
  codigoClienteEsperado?: string;
  distanciaConfirmacaoM?: number; // proximidade GPS ao ponto do cliente
  tentativasCodigo: number; // códigos recusados (iFood ou conferência local)
  codigoBloqueadoAte?: string; // bloqueio temporário após muitas tentativas
  valorRecebido?: number; // dinheiro/cartão recebido na entrega (caixa da rota)
  codigoDevolucao?: string; // gerado pela loja, só a loja vê
  pagamentoRotaCancelada?: PagamentoRotaCancelada; // só em cancelamento após despacho
  cancelamentoIfood?: CancelamentoIfood; // solicitação/negociação no iFood
  itensIfood?: ItemPedidoIfood[]; // itens estruturados (cancelamento com seleção)
  // Conclusão confirmada pelo iFood (CONCLUDED/DELIVERED): encerra o
  // pedido interno. semDespacho = concluiu sem rota local (sem taxa).
  conclusaoIfood?: { em: string; statusAnterior: string; semDespacho: boolean };
  // Saída manual de emergência da loja (pedido preso já concluído/
  // cancelado fora do app): encerra localmente, auditado, sem iFood.
  encerramentoManual?: { em: string; autor: string; statusAnterior: string };
  // Último evento informativo do iFood registrado (rastreamento etc.),
  // para auditar sem duplicar em repetição de polling/webhook.
  ultimoEventoIfood?: { codigo: string; em: string };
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

// Estado de UMA loja carregado do PostgreSQL (isolamento multi-loja: o
// servidor só carrega dados da loja do usuário logado; IDs de outra loja
// simplesmente não existem neste estado).
export interface Banco {
  loja: {
    id: string;
    nome: string;
    aberta: boolean;
    lat: number;
    lng: number;
    ifoodMerchantId?: string; // loja no iFood (por loja; segredos da app ficam no servidor)
    ativa?: boolean; // false = loja desativada pela plataforma (ninguém entra; dados preservados)
    desativadaEm?: string;
    desativadaPor?: string;
    criadaEm?: string;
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

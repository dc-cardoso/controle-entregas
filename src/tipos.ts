// Tipos centrais do sistema. Daniel: em TypeScript, `interface` descreve o
// "formato" de um objeto — o compilador avisa se faltar ou sobrar campo.

// Perfis expostos: só administrador (loja) e motoboy (conta global).
// "despachante" foi eliminado (13/12/2026); o valor pode existir em linhas
// antigas de `usuarios` (coluna adormecida), mas não autentica mais.
export type Perfil = "administrador" | "despachante" | "motoboy";

export type StatusVinculo = "pendente" | "ativo" | "recusado" | "suspenso" | "desligado";

// Conta global do motoboy (base de motoboys da plataforma). Identificação
// completa obrigatória no cadastro (decisão D3 alterada): CPF validado,
// nome completo, telefone, data de nascimento, endereço completo, placa — para a loja poder identificá-lo judicialmente se houver problema.
// Dados sensíveis ficam cifrados no banco e mascarados na exibição.
export interface ContaMotoboy {
  id: string;
  nome: string;
  telefone: string; // login (só dígitos, com DDD)
  email?: string;
  placa: string;
  cpf: string; // decifrado só em memória; exibição mascarada
  dataNascimento: string; // AAAA-MM-DD (cifrado no banco)
  endereco: {
    logradouro: string;
    numero: string;
    complemento?: string;
    bairro: string;
    cidade: string;
    uf: string;
    cep: string;
  };
  codigoIdentificador: string; // RC-XXXX-XXXX (cifrado no banco)
  lojaAtivaId?: string;
  ativo: boolean;
  identificacaoPendente: boolean; // conta migrada do modelo antigo
  termosAceitosEm?: string;
  termosVersao?: string;
  criadoEm: string;
}

export interface Usuario {
  id: string;
  lojaId: string; // multi-loja: todo usuário pertence a exatamente uma loja
  nome: string;
  login: string; // e-mail (loja) ou telefone (motoboy)
  senhaHash: string;
  perfil: Perfil;
  motoboyId?: string; // vínculo (motoboys.id) na loja ativa, quando motoboy
  contaMotoboyId?: string; // conta global, quando perfil = motoboy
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
  cpfIlegivel?: boolean; // há CPF cifrado guardado que não abre (DATA-01): tela mostra "ilegível"
  ativoHoje: boolean;
  status: StatusMotoboy;
  ordemFila: number; // posição na fila de espera
  diaria: number; // valor da diária configurado para ele
  diariaAlteradaEm?: string; // última alteração do valor (vale p/ próximos lançamentos)
  diariaAlteradaPor?: string;
  desativado?: boolean; // desligado da loja (diferente de "não ativo hoje")
  desativadoEm?: string;
  desativadoPor?: string;
  localizacao?: { lat: number; lng: number; em: string; suspeito?: boolean; velocidadeKmh?: number }; // sinal anti-burla
  // ---- vínculo com a conta global (motoboy separado da loja) ----
  // A linha em `motoboys` é o VÍNCULO conta↔loja; nome/telefone/placa/CPF
  // vêm da conta (fonte única) via JOIN ao carregar o estado da loja.
  contaId?: string;
  statusVinculo?: StatusVinculo;
  lojaAtiva?: boolean; // a loja ativa da conta é ESTA loja agora?
  convidadoPor?: string;
  convidadoEm?: string;
  conviteExpiraEm?: string;
  respondidoEm?: string;
  ultimaAtividadeEm?: string; // base do desvinculo automático de 15 dias
  desligadoEm?: string;
  desligadoPor?: string; // loja | motoboy | automatico_15_dias | plataforma
  desligamentoMotivo?: string;
  bloqueadoPeloMotoboy?: boolean;
  aviso15DiasEm?: string;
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
  | "devolvido"
  | "nao_devolvido"; // cancelado despachado encerrado sem devolução (decisão da loja ou prazo de 24h)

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

// Cancelamento/negociação que CHEGA do iFood (a loja cancela direto no
// painel do iFood — o RotaCerta é logística e não solicita cancelamento).
// CAR/CARF/HANDSHAKE_DISPUTE são informativos; o pedido só cancela de
// verdade quando chega o evento CANCELLED.
// Item estruturado do pedido do iFood (detalhes oficiais: items[] com
// id do catálogo, uniqueId da linha no pedido, externalCode e quantity).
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
  solicitadoEm?: string;
  solicitadoPor?: string;
  atualizadoEm: string;
  mensagem?: string;
  prazoRespostaEm?: string; // handshake: responder antes deste prazo
}

// Desfecho de pedido despachado cancelado e NÃO devolvido: a loja decide
// antes do prazo (não descontar / metade / total do valor do pedido) ou,
// vencidas 24h do cancelamento sem devolução nem decisão, encerra
// automático sem desconto. Some das telas; fica no extrato de rotas.
export interface NaoDevolucao {
  opcao: "nenhum" | "parcial" | "total" | "automatico";
  valorPedido: number;
  valorDescontado: number;
  decididoPor: string; // nome de quem decidiu ("sistema" no automático)
  decididoEm: string;
  prazoEm: string; // cancelamento + 24h
  lancamentoId?: string;
}

// Etapas do módulo Logistics do iFood (checklist de homologação,
// 17/12/2026): o motoboy sempre está na loja, então assignDriver →
// goingToOrigin → arrivedAtOrigin → dispatch são automatizados no
// despacho, sem toques extras; arrivedAtDestination sai do botão
// CHEGUEI do motoboy. Cada etapa confirmada pelo iFood fica registrada
// (idempotência/retry: etapa registrada nunca é reenviada).
export type EtapaLogisticaIfood =
  | "assignDriver"
  | "goingToOrigin"
  | "arrivedAtOrigin"
  | "dispatch"
  | "arrivedAtDestination";

export interface LogisticaPedido {
  // Botão CHEGUEI pressionado (vale também p/ pedido manual: só local).
  chegouEm?: string;
  // Evento DELIVERY_DROP_CODE_REQUESTED recebido do iFood.
  codigoSolicitadoEm?: string;
  etapas?: Partial<
    Record<EtapaLogisticaIfood, { em: string; statusHttp?: number; jaEstava?: boolean }>
  >;
}

export interface Pedido {
  id: string;
  codigo: string; // código em destaque da comanda/nota (ex.: "1234")
  localizador: string; // código localizador do iFood — interno, motoboy não digita
  localizadorIlegivel?: boolean; // localizador cifrado guardado que não abre (DATA-01)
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
  distanciaChegadaM?: number; // GPS no CHEGUEI (sinal, não bloqueio)
  tentativasCodigo: number; // códigos recusados (iFood ou conferência local)
  codigoBloqueadoAte?: string; // bloqueio temporário após muitas tentativas
  valorRecebido?: number; // dinheiro/cartão recebido na entrega (caixa da rota)
  valorACobrar?: number; // a cobrar do cliente na entrega (iFood: payments.pending;
  // manual: valor do pedido quando dinheiro/maquininha, ou informado pela loja)
  codigoDevolucao?: string; // gerado pela loja, só a loja vê
  pagamentoRotaCancelada?: PagamentoRotaCancelada; // só em cancelamento após despacho
  cancelamentoIfood?: CancelamentoIfood; // cancelamento/negociação vindo do iFood
  itensIfood?: ItemPedidoIfood[]; // itens estruturados do pedido iFood
  // Retornos de despacho feitos dentro do app (troca de motoboy): o pedido
  // voltou para a fila sem nenhuma comunicação com o iFood.
  retornosDespacho?: RetornoDespacho[];
  naoDevolucao?: NaoDevolucao;
  // Conclusão confirmada pelo iFood (CONCLUDED/DELIVERED): encerra o
  // pedido interno. semDespacho = concluiu sem rota local (sem taxa).
  conclusaoIfood?: { em: string; statusAnterior: string; semDespacho: boolean };
  // Saída manual de emergência da loja (pedido preso já concluído/
  // cancelado fora do app): encerra localmente, auditado, sem iFood.
  encerramentoManual?: { em: string; autor: string; statusAnterior: string };
  // Último evento informativo do iFood registrado (rastreamento etc.),
  // para auditar sem duplicar em repetição de polling/webhook.
  ultimoEventoIfood?: { codigo: string; em: string };
  // Chegada ao cliente (botão CHEGUEI) + etapas Logistics confirmadas.
  logistica?: LogisticaPedido;
  localizacaoErrada?: {
    latCorreta: number;
    lngCorreta: number;
    status: "pendente" | "aprovada" | "recusada";
    relatadoEm: string;
  };
}

export interface RetornoDespacho {
  em: string;
  autor: string; // quem retornou (loja ou despachante)
  motoboyAnteriorId: string;
  motoboyAnteriorNome: string;
  despachadoEmAnterior?: string;
}

// Turnos de trabalho da loja. A diária é contabilizada uma vez por turno,
// após a conclusão da primeira rota RECEBIDA (despachada) dentro do
// horário do turno. valorDiaria opcional: sem ele vale a diária individual
// do motoboy. Turno pode cruzar a meia-noite (ex.: noite 18:00–02:00).
export type TurnoId = "manha" | "tarde" | "noite";
export interface TurnoConfig {
  id: TurnoId;
  nome: string;
  ativo: boolean;
  inicio: string; // "HH:MM" no fuso da loja (America/Sao_Paulo)
  fim: string; // "HH:MM"; menor que o início = termina no dia seguinte
  valorDiaria?: number;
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
  | "estorno"
  | "desconto_nao_devolucao";

export interface Lancamento {
  id: string;
  motoboyId: string;
  tipo: TipoLancamento;
  valor: number; // positivo = crédito do motoboy; negativo = débito (vale/pagamento)
  descricao: string;
  pedidoCodigo?: string;
  criadoEm: string;
  autor: string;
  // Diária por turno: turno/data da instância e rota que gerou (auditoria).
  turnoId?: TurnoId;
  turnoData?: string; // AAAA-MM-DD do início do turno
  pedidoId?: string;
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

// Valor recebido pelo motoboy na entrega (dinheiro a devolver à loja ou
// comprovante/notinha da maquininha). Nasce na conclusão da entrega,
// desconta do saldo a receber enquanto pendente e sai do cálculo quando
// a loja confirma o recebimento (quem confirmou + horário ficam no
// histórico do motoboy).
export interface SaldoADevolver {
  id: string;
  motoboyId: string;
  pedidoId: string;
  pedidoCodigo: string;
  valor: number; // devido (valor a cobrar quando existe; senão o declarado)
  valorEsperado?: number; // valorACobrar do pedido na conclusão (v1.29)
  valorDeclarado?: number; // o que o motoboy informou ter recebido
  divergencia?: boolean; // declarado != esperado (loja confere)
  forma: "dinheiro" | "maquininha";
  status: "pendente" | "devolvido";
  criadoEm: string; // conclusão da entrega
  confirmadoPor?: string; // nome de quem confirmou na loja
  confirmadoEm?: string;
}

export interface Mensagem {
  id: string;
  motoboyId: string; // conversa é sempre loja <-> um motoboy
  de: "loja" | "motoboy";
  autorNome: string;
  texto: string;
  criadoEm: string;
  lidaPelaLojaEm?: string; // quando a loja/despachante abriu a conversa
  lidaPeloMotoboyEm?: string; // quando o motoboy abriu a conversa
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
    turnos?: TurnoConfig[]; // turnos de trabalho (manhã/tarde/noite)
    ativa?: boolean; // false = loja desativada pela plataforma (ninguém entra; dados preservados)
    desativadaEm?: string;
    desativadaPor?: string;
    // Assinatura mensal: período pago e pausa do serviço.
    // Gravados só pelas operações da plataforma (src/assinatura.ts);
    // o salvarLoja comum não toca nestas colunas.
    assinaturaInicio?: string;
    assinaturaFim?: string;
    assinaturaValor?: number;
    assinaturaForma?: string;
    assinaturaPausaAutomatica?: boolean;
    servicoPausadoEm?: string;
    servicoPausadoPor?: string;
    servicoPausadoMotivo?: string;
    servicoPausaTipo?: string;
    criadaEm?: string;
  };
  usuarios: Usuario[];
  motoboys: Motoboy[];
  pedidos: Pedido[];
  tabelas: TabelaValores[];
  lancamentos: Lancamento[];
  solicitacoes: SolicitacaoFinanceira[];
  saldosADevolver: SaldoADevolver[];
  mensagens: Mensagem[];
  // "motoboyId:turnoId:AAAA-MM-DD" (data do início do turno) — diária uma
  // vez por motoboy/turno. Chaves antigas "motoboyId:AAAA-MM-DD" (regra
  // anterior, diária por dia) continuam valendo como já lançadas naquele dia.
  diariasLancadas: string[];
}

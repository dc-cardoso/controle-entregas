// Repositório estado-loja — refatoração etapa 11. Consultas movidas do
// db.ts sem mudar texto SQL, ordem nem regra. db.ts reexporta tudo
// (barrel): quem importava db.* continua igual.
import pg from "pg";
import { statusAssinatura, type AssinaturaLoja } from "../assinatura-status.js";
import type { Banco, Usuario } from "../tipos.js";
import { agora, logErroSanitizado, novoId } from "../util.js";
import {
  cifrar, cpfValido, decifrar, decifrarResultado, gerarCodigoMotoboy,
  hashSensivel, hashesSensivel, hashToken, novoTokenSessao,
  hashSenhaAsync, verificarSenhaAsync,
} from "../seguranca.js";
import { emTransacao, tabelaPadrao, type Consultavel, type PoolMinimo } from "./nucleo.js";

const json = (v: unknown): unknown =>
  typeof v === "string" ? JSON.parse(v) : (v ?? undefined);

// json_agg devolve array de objetos no PostgreSQL; o pg-mem (testes)
// aninha um nível a mais ([[...]]). Normaliza os dois formatos.
// Linha crua do banco (colunas snake_case): valores desconhecidos até o
// mapeamento de carregarLoja, que converte cada coleção para o tipo do
// domínio na fronteira (cast único por coleção, runtime idêntico).
type LinhaBanco = Record<string, unknown>;
const linhasAgregadas = (v: unknown): LinhaBanco[] => {
  const bruto: unknown = typeof v === "string" ? JSON.parse(v) : v;
  if (!Array.isArray(bruto)) return [];
  if (bruto.length === 1 && Array.isArray(bruto[0])) return bruto[0] as LinhaBanco[];
  return bruto as LinhaBanco[];
};

// Carrega o estado da loja em 2 consultas (loja + coleções agregadas numa
// só ida ao banco): com o PostgreSQL remoto (Neon), cada consulta extra é
// um RTT inteiro — antes eram 9 consultas sequenciais na mesma conexão.
export interface OpcoesCarregarLoja {
  travar?: boolean;
  // Leitura enxuta (Fase 3): só pedidos ativos + janela recente e
  // coleções recentes. Totais do histórico inteiro vêm de SUM no banco
  // (totaisLoja) e o extrato completo continua no endpoint paginado —
  // nada some, muda só o que o refresh carrega. Escrita (comLoja) NÃO
  // usa janela: domínio continua vendo o estado inteiro sob trava.
  janela?: { pedidosDias: number; recenteDias: number };
}
export async function carregarLoja(
  tx: Consultavel,
  lojaId: string,
  { travar = false, janela }: OpcoesCarregarLoja = {},
): Promise<Banco | null> {
  const cortePedidos = janela
    ? new Date(Date.now() - janela.pedidosDias * 24 * 3600_000).toISOString()
    : "";
  const corteRecente = janela
    ? new Date(Date.now() - janela.recenteDias * 24 * 3600_000).toISOString()
    : "";
  const filtroPedidos = janela
    ? ` AND (status NOT IN ('entregue','cancelado','devolvido','nao_devolvido')
              OR pagamento_rota_cancelada->>'status' = 'pendente'
              OR criado_em >= $2)`
    : "";
  const filtroLanc = janela ? " AND criado_em >= $3" : "";
  const filtroMsg = janela ? " AND criado_em >= $3" : "";
  const filtroSolic = janela
    ? " AND (status = 'pendente' OR criado_em >= $3)" : "";
  const filtroSaldos = janela
    ? " AND (status = 'pendente' OR criado_em >= $3)" : "";
  const paramsAgg = janela ? [lojaId, cortePedidos, corteRecente] : [lojaId];
  const buscarLoja = () => tx.query(
    `SELECT * FROM lojas WHERE id = $1${travar ? " FOR UPDATE" : ""}`,
    [lojaId],
  );
  const buscarAgg = () => tx.query(
      `SELECT
        (SELECT COALESCE(json_agg(x ORDER BY x.criado_em), '[]'::json)
           FROM (SELECT * FROM usuarios
                  WHERE loja_id = $1 AND perfil = 'administrador') x) AS usuarios,
        (SELECT COALESCE(json_agg(x ORDER BY x.ordem_fila), '[]'::json)
           FROM (SELECT m.*, c.nome AS conta_nome, c.telefone AS conta_telefone,
                        c.placa AS conta_placa, c.cpf_cifrado AS conta_cpf_cifrado,
                        c.loja_ativa_id AS conta_loja_ativa_id,
                        c.ativo AS conta_ativa,
                        c.identificacao_pendente AS conta_identificacao_pendente
                   FROM motoboys m
                   LEFT JOIN contas_motoboy c ON c.id = m.conta_id
                  WHERE m.loja_id = $1) x) AS motoboys,
        (SELECT COALESCE(json_agg(x ORDER BY x.criado_em), '[]'::json)
           FROM (SELECT * FROM pedidos WHERE loja_id = $1${filtroPedidos}) x) AS pedidos,
        (SELECT COALESCE(json_agg(x ORDER BY x.versao), '[]'::json)
           FROM (SELECT * FROM tabelas_valores WHERE loja_id = $1) x) AS tabelas,
        (SELECT COALESCE(json_agg(x ORDER BY x.criado_em), '[]'::json)
           FROM (SELECT * FROM lancamentos WHERE loja_id = $1${filtroLanc}) x) AS lancamentos,
        (SELECT COALESCE(json_agg(x ORDER BY x.criado_em), '[]'::json)
           FROM (SELECT * FROM solicitacoes WHERE loja_id = $1${filtroSolic}) x) AS solicitacoes,
        (SELECT COALESCE(json_agg(x ORDER BY x.criado_em), '[]'::json)
           FROM (SELECT * FROM mensagens WHERE loja_id = $1${filtroMsg}) x) AS mensagens,
        (SELECT COALESCE(json_agg(x ORDER BY x.criado_em), '[]'::json)
           FROM (SELECT * FROM saldos_a_devolver WHERE loja_id = $1${filtroSaldos}) x) AS saldos,
        (SELECT COALESCE(json_agg(x), '[]'::json)
           FROM (SELECT motoboy_id, dia FROM diarias_lancadas WHERE loja_id = $1) x) AS diarias`,
      paramsAgg,
    );
  // Sem trava (leitura): loja + coleções em paralelo, sem transação e
  // sem FOR UPDATE — refresh não enfileira atrás de despacho/chat/GPS.
  // Com trava (escrita): sequencial na transação, como sempre.
  let loja: any;
  let agg: any;
  if (travar) {
    loja = (await buscarLoja()).rows[0];
    if (!loja) return null;
    agg = (await buscarAgg()).rows[0];
  } else {
    const [rLoja, rAgg] = await Promise.all([buscarLoja(), buscarAgg()]);
    loja = rLoja.rows[0];
    if (!loja) return null;
    agg = rAgg.rows[0];
  }
  const usuarios = linhasAgregadas(agg?.usuarios);
  const motoboys = linhasAgregadas(agg?.motoboys);
  const pedidos = linhasAgregadas(agg?.pedidos);
  const tabelas = linhasAgregadas(agg?.tabelas);
  const lancamentos = linhasAgregadas(agg?.lancamentos);
  const solicitacoes = linhasAgregadas(agg?.solicitacoes);
  const mensagens = linhasAgregadas(agg?.mensagens);
  const saldos = linhasAgregadas(agg?.saldos);
  const diarias = linhasAgregadas(agg?.diarias);
  return {
    loja: {
      id: loja.id,
      nome: loja.nome,
      aberta: loja.aberta,
      lat: loja.lat,
      lng: loja.lng,
      ifoodMerchantId: loja.ifood_merchant_id ?? undefined,
      turnos: json(loja.turnos) as Banco["loja"]["turnos"],
      ativa: loja.ativa !== false,
      desativadaEm: loja.desativada_em ?? undefined,
      desativadaPor: loja.desativada_por ?? undefined,
      assinaturaInicio: loja.assinatura_inicio ?? undefined,
      assinaturaFim: loja.assinatura_fim ?? undefined,
      assinaturaValor: loja.assinatura_valor ?? undefined,
      assinaturaForma: loja.assinatura_forma ?? undefined,
      assinaturaPausaAutomatica: loja.assinatura_pausa_automatica === true,
      servicoPausadoEm: loja.servico_pausado_em ?? undefined,
      servicoPausadoPor: loja.servico_pausado_por ?? undefined,
      servicoPausadoMotivo: loja.servico_pausado_motivo ?? undefined,
      servicoPausaTipo: loja.servico_pausa_tipo ?? undefined,
      criadaEm: loja.criada_em ?? undefined,
    },
    usuarios: usuarios.map((u) => ({
      id: u.id,
      lojaId: u.loja_id,
      nome: u.nome,
      login: u.login,
      senhaHash: u.senha_hash,
      perfil: u.perfil,
      motoboyId: u.motoboy_id ?? undefined,
      ativo: u.ativo !== false,
      desativadoEm: u.desativado_em ?? undefined,
      desativadoPor: u.desativado_por ?? undefined,
      senhaTemporaria: u.senha_temporaria === true,
    })) as Banco["usuarios"],
    motoboys: motoboys.map((m) => ({
      id: m.id,
      // Identidade vem da conta global (fonte única); colunas antigas do
      // vínculo são só cópia congelada para rollback.
      nome: m.conta_nome ?? m.nome,
      telefone: m.conta_telefone ?? m.telefone,
      placa: m.conta_placa ?? m.placa,
      cpf: decifrar((m.conta_cpf_cifrado ?? m.cpf_cifrado) as string | null | undefined),
      cpfIlegivel: decifrarResultado((m.conta_cpf_cifrado ?? m.cpf_cifrado) as string | null | undefined).ilegivel || undefined,
      ativoHoje: m.ativo_hoje,
      status: m.status,
      ordemFila: m.ordem_fila,
      diaria: m.diaria,
      diariaAlteradaEm: m.diaria_alterada_em ?? undefined,
      diariaAlteradaPor: m.diaria_alterada_por ?? undefined,
      desativado: m.desativado === true || m.status_vinculo === "desligado",
      desativadoEm: m.desativado_em ?? undefined,
      desativadoPor: m.desativado_por ?? undefined,
      // Localização só existe para a loja ativa dele.
      localizacao:
        m.conta_loja_ativa_id === lojaId
          ? (json(m.localizacao) as Banco["motoboys"][number]["localizacao"])
          : undefined,
      contaId: m.conta_id ?? undefined,
      statusVinculo: m.status_vinculo ?? "ativo",
      lojaAtiva: m.conta_id ? m.conta_loja_ativa_id === lojaId : undefined,
      convidadoPor: m.convidado_por ?? undefined,
      convidadoEm: m.convidado_em ?? undefined,
      conviteExpiraEm: m.convite_expira_em ?? undefined,
      respondidoEm: m.respondido_em ?? undefined,
      ultimaAtividadeEm: m.ultima_atividade_em ?? undefined,
      desligadoEm: m.desligado_em ?? undefined,
      desligadoPor: m.desligado_por ?? undefined,
      desligamentoMotivo: m.desligamento_motivo ?? undefined,
      bloqueadoPeloMotoboy: m.bloqueado_pelo_motoboy === true,
      aviso15DiasEm: m.aviso_15_dias_em ?? undefined,
    })) as Banco["motoboys"],
    pedidos: pedidos.map((p) => ({
      id: p.id,
      codigo: p.codigo,
      localizador: decifrar(p.localizador_cifrado as string | null | undefined),
      localizadorIlegivel: decifrarResultado(p.localizador_cifrado as string | null | undefined).ilegivel || undefined,
      ifoodOrderId: p.ifood_order_id ?? undefined,
      cliente: p.cliente,
      itensResumo: p.itens_resumo,
      endereco: p.endereco,
      bairro: p.bairro,
      lat: p.lat,
      lng: p.lng,
      pagamento: p.pagamento,
      trocoPara: p.troco_para ?? undefined,
      valorPedido: p.valor_pedido,
      temBebida: p.tem_bebida,
      bebidaSugerida: p.bebida_sugerida,
      observacaoCliente: p.observacao_cliente,
      observacaoLoja: p.observacao_loja,
      observacaoLojaAutor: p.observacao_loja_autor ?? undefined,
      observacaoLojaEm: p.observacao_loja_em ?? undefined,
      status: p.status,
      motoboyId: p.motoboy_id ?? undefined,
      ordemEntrega: p.ordem_entrega ?? undefined,
      valorRota: p.valor_rota ?? undefined,
      tabelaVersao: p.tabela_versao ?? undefined,
      criadoEm: p.criado_em,
      despachadoEm: p.despachado_em ?? undefined,
      entregueEm: p.entregue_em ?? undefined,
      codigoClienteDigitado: p.codigo_cliente_cifrado
        ? decifrar(p.codigo_cliente_cifrado as string | null | undefined)
        : undefined,
      distanciaConfirmacaoM: p.distancia_confirmacao_m ?? undefined,
      distanciaChegadaM: p.distancia_chegada_m ?? undefined,
      codigoClienteEsperado: p.codigo_cliente_esperado_cifrado
        ? decifrar(p.codigo_cliente_esperado_cifrado as string | null | undefined)
        : undefined,
      tentativasCodigo: p.tentativas_codigo,
      codigoBloqueadoAte: p.codigo_bloqueado_ate ?? undefined,
      valorRecebido: p.valor_recebido ?? undefined,
      valorACobrar: p.valor_a_cobrar ?? undefined,
      codigoDevolucao: p.codigo_devolucao_cifrado
        ? decifrar(p.codigo_devolucao_cifrado as string | null | undefined)
        : undefined,
      pagamentoRotaCancelada: json(p.pagamento_rota_cancelada) as Banco["pedidos"][number]["pagamentoRotaCancelada"],
      cancelamentoIfood: json(p.cancelamento_ifood) as Banco["pedidos"][number]["cancelamentoIfood"],
      itensIfood: json(p.itens_ifood) as Banco["pedidos"][number]["itensIfood"],
      conclusaoIfood: json(p.conclusao_ifood) as Banco["pedidos"][number]["conclusaoIfood"],
      encerramentoManual: json(p.encerramento_manual) as Banco["pedidos"][number]["encerramentoManual"],
      retornosDespacho: json(p.retornos_despacho) as Banco["pedidos"][number]["retornosDespacho"],
      naoDevolucao: json(p.nao_devolucao) as Banco["pedidos"][number]["naoDevolucao"],
      ultimoEventoIfood: json(p.ultimo_evento_ifood) as Banco["pedidos"][number]["ultimoEventoIfood"],
      logistica: json(p.logistica) as Banco["pedidos"][number]["logistica"],
      localizacaoErrada: json(p.localizacao_errada) as Banco["pedidos"][number]["localizacaoErrada"],
    })) as Banco["pedidos"],
    tabelas: tabelas.map((t) => ({
      versao: t.versao,
      criadaEm: t.criada_em,
      faixas: json(t.faixas) as Banco["tabelas"][number]["faixas"],
      regioes: json(t.regioes) as Banco["tabelas"][number]["regioes"],
    })) as Banco["tabelas"],
    lancamentos: lancamentos.map((l) => ({
      id: l.id,
      motoboyId: l.motoboy_id,
      tipo: l.tipo,
      valor: l.valor,
      descricao: l.descricao,
      pedidoCodigo: l.pedido_codigo ?? undefined,
      criadoEm: l.criado_em,
      autor: l.autor,
      turnoId: l.turno_id ?? undefined,
      turnoData: l.turno_data ?? undefined,
      pedidoId: l.pedido_id ?? undefined,
    })) as Banco["lancamentos"],
    solicitacoes: solicitacoes.map((s) => ({
      id: s.id,
      motoboyId: s.motoboy_id,
      tipo: s.tipo,
      valor: s.valor,
      status: s.status,
      criadoEm: s.criado_em,
      resolvidoEm: s.resolvido_em ?? undefined,
    })) as Banco["solicitacoes"],
    mensagens: mensagens.map((m) => ({
      id: m.id,
      motoboyId: m.motoboy_id,
      de: m.de,
      autorNome: m.autor_nome,
      texto: m.texto,
      criadoEm: m.criado_em,
      lidaPelaLojaEm: m.lida_loja_em ?? undefined,
      lidaPeloMotoboyEm: m.lida_motoboy_em ?? undefined,
    })) as Banco["mensagens"],
    saldosADevolver: saldos.map((x) => ({
      id: x.id,
      motoboyId: x.motoboy_id,
      pedidoId: x.pedido_id,
      pedidoCodigo: x.pedido_codigo,
      valor: x.valor,
      valorEsperado: x.valor_esperado ?? undefined,
      valorDeclarado: x.valor_declarado ?? undefined,
      divergencia: x.divergencia === true,
      forma: x.forma,
      status: x.status,
      criadoEm: x.criado_em,
      confirmadoPor: x.confirmado_por ?? undefined,
      confirmadoEm: x.confirmado_em ?? undefined,
    })) as Banco["saldosADevolver"],
    diariasLancadas: diarias.map((d) => `${d.motoboy_id}:${d.dia}`), // dia = "turno:AAAA-MM-DD" ou data (regra antiga)
  };
}

// ------------------------------------------- gravação por diferença
// ANTES: salvarLoja apagava e reinseria TODAS as linhas da loja, uma
// consulta por linha, a cada operação — inclusive no GET /api/estado do
// refresh de 8s. Com histórico (centenas de pedidos/lançamentos/mensagens)
// eram >1.600 consultas sequenciais segurando a trava da loja: painel,
// motoboy e polling iFood enfileiravam atrás disso (medido em
// scripts/bench-performance.ts: estado ~19,6s com 10ms de RTT).
//
// AGORA: comLoja fotografa o estado carregado e salvarLoja grava só o que
// mudou/nasceu (upsert em lote, várias linhas por consulta) e apaga só o
// que sumiu do estado. Refresh sem mudança = zero escritas. Sem fotografia
// (seed/reiniciar), grava tudo em lote, sem apagar nada além do que o
// chamador já apagou explicitamente.
export interface FotografiaLoja {
  loja: string;
  usuarios: Map<string, string>;
  motoboys: Map<string, string>;
  pedidos: Map<string, string>;
  tabelas: Map<number, string>;
  lancamentos: Map<string, string>;
  solicitacoes: Map<string, string>;
  mensagens: Map<string, string>;
  saldosADevolver: Map<string, string>;
  diariasLancadas: Set<string>;
}

const retrato = (valor: unknown): string => JSON.stringify(valor) ?? "";
const mapaRetratos = <T,>(itens: T[], chave: (item: T) => string): Map<string, string> =>
  new Map(itens.map((item) => [chave(item), retrato(item)]));

export function fotografarLoja(b: Banco): FotografiaLoja {
  return {
    loja: retrato(b.loja),
    usuarios: mapaRetratos(b.usuarios, (u) => u.id),
    motoboys: mapaRetratos(b.motoboys, (m) => m.id),
    pedidos: mapaRetratos(b.pedidos, (p) => p.id),
    tabelas: new Map(b.tabelas.map((t) => [t.versao, retrato(t)])),
    lancamentos: mapaRetratos(b.lancamentos, (l) => l.id),
    solicitacoes: mapaRetratos(b.solicitacoes, (s) => s.id),
    mensagens: mapaRetratos(b.mensagens, (m) => m.id),
    saldosADevolver: mapaRetratos(b.saldosADevolver ?? [], (x) => x.id),
    diariasLancadas: new Set(b.diariasLancadas),
  };
}

// Upsert em lote: VALUES com várias linhas por consulta (respeitando o
// teto de parâmetros do PostgreSQL com folga). `atualizar` lista as
// colunas do DO UPDATE SET col=EXCLUDED.col; vazio = DO NOTHING.
async function upsertEmLote(
  tx: Consultavel,
  tabela: string,
  colunas: string[],
  linhas: unknown[][],
  conflito: string,
  atualizar: string[],
): Promise<void> {
  if (!linhas.length) return;
  const porLote = Math.max(1, Math.floor(8000 / colunas.length));
  for (let i = 0; i < linhas.length; i += porLote) {
    const lote = linhas.slice(i, i + porLote);
    const valores = lote
      .map(
        (_, linha) =>
          `(${colunas.map((_, col) => `$${linha * colunas.length + col + 1}`).join(",")})`,
      )
      .join(",");
    const acao = atualizar.length
      ? `DO UPDATE SET ${atualizar.map((c) => `${c}=EXCLUDED.${c}`).join(", ")}`
      : "DO NOTHING";
    await tx.query(
      `INSERT INTO ${tabela} (${colunas.join(", ")}) VALUES ${valores} ON CONFLICT ${conflito} ${acao}`,
      lote.flat(),
    );
  }
}

async function apagarRemovidos(
  tx: Consultavel,
  tabela: string,
  lojaId: string,
  idsRemovidos: string[],
): Promise<void> {
  for (let i = 0; i < idsRemovidos.length; i += 500) {
    const lote = idsRemovidos.slice(i, i + 500);
    const marcadores = lote.map((_, j) => `$${j + 2}`).join(",");
    await tx.query(
      `DELETE FROM ${tabela} WHERE loja_id = $1 AND id IN (${marcadores})`,
      [lojaId, ...lote],
    );
  }
}

// Linhas novas/alteradas em relação à fotografia (sem fotografia = todas).
function alterados<T>(
  itens: T[],
  fotografia: Map<string, string> | undefined,
  chave: (item: T) => string,
): T[] {
  if (!fotografia) return itens;
  return itens.filter((item) => fotografia.get(chave(item)) !== retrato(item));
}
function removidos<T>(
  itens: T[],
  fotografia: Map<string, string> | undefined,
  chave: (item: T) => string,
): string[] {
  if (!fotografia) return [];
  const atuais = new Set(itens.map(chave));
  return [...fotografia.keys()].filter((id) => !atuais.has(id));
}

export async function salvarLoja(
  tx: Consultavel,
  b: Banco,
  antes?: FotografiaLoja,
): Promise<void> {
  const lojaId = b.loja.id;
  if (!antes) {
    // Sem fotografia (loja nova/seed): estado é a fonte, grava inteiro.
    await tx.query(
      `INSERT INTO lojas (id, nome, aberta, lat, lng, ifood_merchant_id, criada_em, turnos)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (id) DO UPDATE SET nome=EXCLUDED.nome, aberta=EXCLUDED.aberta,
         lat=EXCLUDED.lat, lng=EXCLUDED.lng, ifood_merchant_id=EXCLUDED.ifood_merchant_id,
         turnos=EXCLUDED.turnos`,
      [lojaId, b.loja.nome, b.loja.aberta, b.loja.lat, b.loja.lng, b.loja.ifoodMerchantId ?? null, b.loja.criadaEm ?? agora(),
       b.loja.turnos ? JSON.stringify(b.loja.turnos) : null],
    );
  } else if (antes.loja !== retrato(b.loja)) {
    // Com fotografia: grava SÓ os campos que mudaram nesta operação.
    // ifood_merchant_id fora do upsert cego: vínculo novo gravado por
    // escrita direta (definirMerchantIdLoja) não é sobrescrito por
    // estado velho que só mudou, por exemplo, o nome da loja; ele só é
    // gravado aqui quando a própria operação o alterou (configurações).
    const lojaAntes = JSON.parse(antes.loja) as Record<string, unknown>;
    const camposLoja: [string, string, unknown][] = [
      ["nome", "nome", b.loja.nome],
      ["aberta", "aberta", b.loja.aberta],
      ["lat", "lat", b.loja.lat],
      ["lng", "lng", b.loja.lng],
      ["ifoodMerchantId", "ifood_merchant_id", b.loja.ifoodMerchantId ?? null],
      ["turnos", "turnos", b.loja.turnos ? JSON.stringify(b.loja.turnos) : null],
    ];
    const mudancas = camposLoja.filter(
      ([campo, , valor]) =>
        retrato(lojaAntes[campo] ?? null) !==
        retrato(campo === "turnos" ? (b.loja.turnos ?? null) : valor),
    );
    if (mudancas.length) {
      await tx.query(
        `UPDATE lojas SET ${mudancas.map(([, coluna], i) => `${coluna} = $${i + 2}`).join(", ")}
          WHERE id = $1`,
        [lojaId, ...mudancas.map(([, , valor]) => valor)],
      );
    }
  }
  // Vínculo sem conta (massa antiga/seed): cria ou reaproveita a conta
  // global pelo telefone, com a senha do usuário-motoboy antigo quando
  // houver. É o mesmo caminho da migração de dados, dentro da transação.
  for (const m of b.motoboys) {
    if (m.contaId) continue;
    const telefone = m.telefone.replace(/\D/g, "");
    if (!telefone) continue;
    const existente = (
      await tx.query("SELECT id FROM contas_motoboy WHERE telefone = $1", [telefone])
    ).rows[0];
    if (existente) {
      m.contaId = existente.id;
    } else {
      const usuarioAntigo = b.usuarios.find(
        (u) => u.perfil === "motoboy" && u.motoboyId === m.id,
      );
      const contaId = novoId();
      const cpf = m.cpf.replace(/\D/g, "");
      const codigo = gerarCodigoMotoboy();
      await tx.query(
        `INSERT INTO contas_motoboy (id, nome, telefone, senha_hash, senha_temporaria,
           cpf_cifrado, cpf_hash, placa, codigo_hash, codigo_cifrado, codigo_gerado_em,
           loja_ativa_id, loja_ativa_desde, ativo, identificacao_pendente, criado_em, atualizado_em)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,true,true,$14,$14)`,
        [
          contaId, m.nome, telefone,
          usuarioAntigo?.senhaHash ?? (await hashSenhaAsync(novoId() + novoId())),
          usuarioAntigo?.senhaTemporaria === true,
          cifrar(cpf), cpfValido(cpf) ? hashSensivel(cpf, "cpf") : null, m.placa,
          hashSensivel(codigo, "codigo"), cifrar(codigo), agora(),
          m.desativado ? null : lojaId, m.desativado ? null : agora(), agora(),
        ],
      );
      m.contaId = contaId;
      m.lojaAtiva = !m.desativado;
    }
    m.statusVinculo = m.statusVinculo ?? (m.desativado ? "desligado" : "ativo");
    m.ultimaAtividadeEm = m.ultimaAtividadeEm ?? agora();
  }
  // Usuários da loja: só administrador é gravado como acesso. Despachante
  // antigo é gravado desativado (auditoria); motoboy não é usuário da loja
  // — a conta global dele vive fora do estado da loja, para a gravação de
  // uma loja nunca tocar a conta que trabalha em outras.
  await upsertEmLote(
    tx,
    "usuarios",
    ["id", "loja_id", "nome", "login", "senha_hash", "perfil", "motoboy_id", "criado_em",
     "ativo", "desativado_em", "desativado_por", "senha_temporaria"],
    alterados(
      b.usuarios.filter((u) => u.perfil !== "motoboy"),
      antes?.usuarios,
      (u) => u.id,
    ).map((u) => [
      u.id, lojaId, u.nome, u.login, u.senhaHash, u.perfil, u.motoboyId ?? null, agora(),
      u.perfil === "despachante" ? false : u.ativo !== false,
      u.perfil === "despachante" ? (u.desativadoEm ?? agora()) : (u.desativadoEm ?? null),
      u.perfil === "despachante"
        ? "plataforma (perfil despachante eliminado)"
        : (u.desativadoPor ?? null),
      u.senhaTemporaria === true,
    ]),
    "(id)",
    ["nome", "senha_hash", "perfil", "motoboy_id", "ativo", "desativado_em",
     "desativado_por", "senha_temporaria"],
  );
  // Vínculos: novo entra inteiro (upsert); existente grava SÓ os campos
  // que mudaram nesta operação. O upsert cego anterior reescrevia todas
  // as colunas do registro alterado a partir do estado carregado — um
  // aceite de convite gravado por escrita direta (status_vinculo) era
  // revertido se qualquer outro campo do vínculo mudasse na mesma
  // janela, e localizacao virava NULL quando o estado carregado a
  // mascarava (loja não ativa dele) e outro campo mudava. Campo gerido
  // por escrita direta só é gravado aqui se a própria operação o mudou.
  // Identidade (nome/telefone/placa/cpf) nunca é atualizada pelo estado
  // da loja: a fonte é a conta global.
  type MotoboyEstado = Banco["motoboys"][number];
  const camposVinculo = (
    m: MotoboyEstado,
  ): { campo: string; coluna: string; valor: unknown; comparacao: unknown }[] => [
    { campo: "ativoHoje", coluna: "ativo_hoje", valor: m.ativoHoje, comparacao: m.ativoHoje },
    { campo: "status", coluna: "status", valor: m.status, comparacao: m.status },
    { campo: "ordemFila", coluna: "ordem_fila", valor: m.ordemFila, comparacao: m.ordemFila },
    { campo: "diaria", coluna: "diaria", valor: m.diaria, comparacao: m.diaria },
    { campo: "diariaAlteradaEm", coluna: "diaria_alterada_em", valor: m.diariaAlteradaEm ?? null, comparacao: m.diariaAlteradaEm ?? null },
    { campo: "diariaAlteradaPor", coluna: "diaria_alterada_por", valor: m.diariaAlteradaPor ?? null, comparacao: m.diariaAlteradaPor ?? null },
    { campo: "localizacao", coluna: "localizacao", valor: m.localizacao ? JSON.stringify(m.localizacao) : null, comparacao: m.localizacao ?? null },
    { campo: "desativado", coluna: "desativado", valor: m.desativado === true, comparacao: m.desativado === true },
    { campo: "desativadoEm", coluna: "desativado_em", valor: m.desativadoEm ?? null, comparacao: m.desativadoEm ?? null },
    { campo: "desativadoPor", coluna: "desativado_por", valor: m.desativadoPor ?? null, comparacao: m.desativadoPor ?? null },
    { campo: "contaId", coluna: "conta_id", valor: m.contaId ?? null, comparacao: m.contaId ?? null },
    { campo: "statusVinculo", coluna: "status_vinculo", valor: m.statusVinculo ?? (m.desativado ? "desligado" : "ativo"), comparacao: m.statusVinculo ?? (m.desativado ? "desligado" : "ativo") },
    { campo: "convidadoPor", coluna: "convidado_por", valor: m.convidadoPor ?? null, comparacao: m.convidadoPor ?? null },
    { campo: "convidadoEm", coluna: "convidado_em", valor: m.convidadoEm ?? null, comparacao: m.convidadoEm ?? null },
    { campo: "conviteExpiraEm", coluna: "convite_expira_em", valor: m.conviteExpiraEm ?? null, comparacao: m.conviteExpiraEm ?? null },
    { campo: "respondidoEm", coluna: "respondido_em", valor: m.respondidoEm ?? null, comparacao: m.respondidoEm ?? null },
    { campo: "ultimaAtividadeEm", coluna: "ultima_atividade_em", valor: m.ultimaAtividadeEm ?? null, comparacao: m.ultimaAtividadeEm ?? null },
    { campo: "desligadoEm", coluna: "desligado_em", valor: m.desligadoEm ?? null, comparacao: m.desligadoEm ?? null },
    { campo: "desligadoPor", coluna: "desligado_por", valor: m.desligadoPor ?? null, comparacao: m.desligadoPor ?? null },
    { campo: "desligamentoMotivo", coluna: "desligamento_motivo", valor: m.desligamentoMotivo ?? null, comparacao: m.desligamentoMotivo ?? null },
    { campo: "bloqueadoPeloMotoboy", coluna: "bloqueado_pelo_motoboy", valor: m.bloqueadoPeloMotoboy === true, comparacao: m.bloqueadoPeloMotoboy === true },
    { campo: "aviso15DiasEm", coluna: "aviso_15_dias_em", valor: m.aviso15DiasEm ?? null, comparacao: m.aviso15DiasEm ?? null },
  ];
  const motoboysAlterados = alterados(b.motoboys, antes?.motoboys, (m) => m.id);
  const motoboysNovos = antes
    ? motoboysAlterados.filter((m) => !antes.motoboys.has(m.id))
    : motoboysAlterados;
  // DATA-01: campo cifrado ilegível NUNCA é regravado como vazio. Se o
  // valor em memória está vazio porque a leitura falhou, o texto
  // cifrado original guardado é preservado byte a byte; valor novo
  // explícito (não vazio) sobrescreve normalmente, e limpar um campo
  // legível continua limpando.
  const cifrarPreservandoIlegivel = (
    claro: string | undefined, original: unknown, vazio: string | null,
  ): string | null =>
    claro
      ? cifrar(claro)
      : typeof original === "string" && original &&
          decifrarResultado(original).ilegivel
        ? original
        : vazio;
  // Vínculo novo sem CPF em memória (conta com CPF ilegível): copia o
  // cifrado original da conta/vínculo antigo em vez de gravar "".
  const cpfOriginalPorMotoboy = new Map<string, string>();
  for (const m of motoboysNovos) {
    if (m.cpf) continue;
    const conta = m.contaId
      ? (await tx.query(
          "SELECT cpf_cifrado FROM contas_motoboy WHERE id = $1", [m.contaId],
        )).rows[0]
      : undefined;
    const vinculo = conta?.cpf_cifrado
      ? undefined
      : (await tx.query(
          "SELECT cpf_cifrado FROM motoboys WHERE id = $1", [m.id],
        )).rows[0];
    const original = conta?.cpf_cifrado ?? vinculo?.cpf_cifrado;
    if (typeof original === "string" && original) {
      cpfOriginalPorMotoboy.set(m.id, original);
    }
  }
  await upsertEmLote(
    tx,
    "motoboys",
    ["id", "loja_id", "nome", "telefone", "placa", "cpf_cifrado", "ativo_hoje", "status",
     "ordem_fila", "diaria", "diaria_alterada_em", "diaria_alterada_por", "localizacao",
     "desativado", "desativado_em", "desativado_por", "conta_id", "status_vinculo",
     "convidado_por", "convidado_em", "convite_expira_em", "respondido_em",
     "ultima_atividade_em", "desligado_em", "desligado_por", "desligamento_motivo",
     "bloqueado_pelo_motoboy", "aviso_15_dias_em"],
    motoboysNovos.map((m) => [
      m.id, lojaId, m.nome, m.telefone, m.placa,
      cifrarPreservandoIlegivel(m.cpf, cpfOriginalPorMotoboy.get(m.id), "") ?? "",
      m.ativoHoje, m.status,
      m.ordemFila, m.diaria, m.diariaAlteradaEm ?? null, m.diariaAlteradaPor ?? null,
      m.localizacao ? JSON.stringify(m.localizacao) : null,
      m.desativado === true, m.desativadoEm ?? null, m.desativadoPor ?? null,
      m.contaId ?? null, m.statusVinculo ?? (m.desativado ? "desligado" : "ativo"),
      m.convidadoPor ?? null, m.convidadoEm ?? null, m.conviteExpiraEm ?? null,
      m.respondidoEm ?? null, m.ultimaAtividadeEm ?? null, m.desligadoEm ?? null,
      m.desligadoPor ?? null, m.desligamentoMotivo ?? null,
      m.bloqueadoPeloMotoboy === true, m.aviso15DiasEm ?? null,
    ]),
    "(id)",
    ["ativo_hoje", "status", "ordem_fila",
     "diaria", "diaria_alterada_em", "diaria_alterada_por", "localizacao", "desativado",
     "desativado_em", "desativado_por", "conta_id", "status_vinculo", "convidado_por",
     "convidado_em", "convite_expira_em", "respondido_em", "ultima_atividade_em",
     "desligado_em", "desligado_por", "desligamento_motivo", "bloqueado_pelo_motoboy",
     "aviso_15_dias_em"],
  );
  if (antes) {
    for (const m of motoboysAlterados) {
      const retratoAntes = antes.motoboys.get(m.id);
      if (!retratoAntes) continue; // novo: já entrou inteiro acima
      const vinculoAntes = JSON.parse(retratoAntes) as Record<string, unknown>;
      const mudancas = camposVinculo(m).filter(
        ({ campo, comparacao }) =>
          retrato(vinculoAntes[campo] ?? null) !== retrato(comparacao ?? null),
      );
      if (!mudancas.length) continue;
      await tx.query(
        `UPDATE motoboys SET ${mudancas.map(({ coluna }, i) => `${coluna} = $${i + 3}`).join(", ")}
          WHERE id = $1 AND loja_id = $2`,
        [m.id, lojaId, ...mudancas.map(({ valor }) => valor)],
      );
    }
  }
  await apagarRemovidos(tx, "motoboys", lojaId, removidos(b.motoboys, antes?.motoboys, (m) => m.id));
  // DATA-01 (pedidos): o upsert regrava todas as colunas do pedido
  // alterado a partir da memória; sem isto, localizador/códigos
  // ilegíveis (carregados como "") seriam sobrescritos com vazio/null
  // na primeira escrita qualquer. Busca os cifrados atuais dos
  // alterados e preserva os ilegíveis.
  const pedidosAlterados = alterados(b.pedidos, antes?.pedidos, (p) => p.id);
  const cifradosOriginaisPedido = new Map<string, {
    localizador_cifrado?: string | null;
    codigo_cliente_cifrado?: string | null;
    codigo_devolucao_cifrado?: string | null;
    codigo_cliente_esperado_cifrado?: string | null;
  }>();
  if (pedidosAlterados.length) {
    const marcadores = pedidosAlterados.map((_, i) => `$${i + 2}`).join(",");
    const { rows } = await tx.query(
      `SELECT id, localizador_cifrado, codigo_cliente_cifrado,
              codigo_devolucao_cifrado, codigo_cliente_esperado_cifrado
         FROM pedidos WHERE loja_id = $1 AND id IN (${marcadores})`,
      [lojaId, ...pedidosAlterados.map((p) => p.id)],
    );
    for (const r of rows) cifradosOriginaisPedido.set(r.id, r);
  }
  await upsertEmLote(
    tx,
    "pedidos",
    ["id", "loja_id", "codigo", "localizador_cifrado", "ifood_order_id", "cliente",
     "itens_resumo", "endereco", "bairro", "lat", "lng", "pagamento", "troco_para",
     "valor_pedido", "tem_bebida", "bebida_sugerida", "observacao_cliente",
     "observacao_loja", "observacao_loja_autor", "observacao_loja_em", "status",
     "motoboy_id", "ordem_entrega", "valor_rota", "tabela_versao", "criado_em",
     "despachado_em", "entregue_em", "codigo_cliente_cifrado",
     "distancia_confirmacao_m", "distancia_chegada_m", "tentativas_codigo", "valor_recebido",
     "codigo_devolucao_cifrado", "pagamento_rota_cancelada", "localizacao_errada",
     "cancelamento_ifood", "itens_ifood", "conclusao_ifood", "ultimo_evento_ifood",
     "codigo_cliente_esperado_cifrado", "codigo_bloqueado_ate", "encerramento_manual", "retornos_despacho", "valor_a_cobrar", "nao_devolucao", "logistica"],
    pedidosAlterados.map((p) => [
      p.id, lojaId, p.codigo,
      cifrarPreservandoIlegivel(
        p.localizador, cifradosOriginaisPedido.get(p.id)?.localizador_cifrado, "") ?? "",
      p.ifoodOrderId ?? null, p.cliente,
      p.itensResumo, p.endereco, p.bairro, p.lat, p.lng, p.pagamento, p.trocoPara ?? null,
      p.valorPedido, p.temBebida, p.bebidaSugerida, p.observacaoCliente, p.observacaoLoja,
      p.observacaoLojaAutor ?? null, p.observacaoLojaEm ?? null, p.status, p.motoboyId ?? null,
      p.ordemEntrega ?? null, p.valorRota ?? null, p.tabelaVersao ?? null, p.criadoEm,
      p.despachadoEm ?? null, p.entregueEm ?? null,
      cifrarPreservandoIlegivel(p.codigoClienteDigitado,
        cifradosOriginaisPedido.get(p.id)?.codigo_cliente_cifrado, null),
      p.distanciaConfirmacaoM ?? null, p.distanciaChegadaM ?? null, p.tentativasCodigo, p.valorRecebido ?? null,
      cifrarPreservandoIlegivel(p.codigoDevolucao,
        cifradosOriginaisPedido.get(p.id)?.codigo_devolucao_cifrado, null),
      p.pagamentoRotaCancelada ? JSON.stringify(p.pagamentoRotaCancelada) : null,
      p.localizacaoErrada ? JSON.stringify(p.localizacaoErrada) : null,
      p.cancelamentoIfood ? JSON.stringify(p.cancelamentoIfood) : null,
      p.itensIfood ? JSON.stringify(p.itensIfood) : null,
      p.conclusaoIfood ? JSON.stringify(p.conclusaoIfood) : null,
      p.ultimoEventoIfood ? JSON.stringify(p.ultimoEventoIfood) : null,
      cifrarPreservandoIlegivel(p.codigoClienteEsperado,
        cifradosOriginaisPedido.get(p.id)?.codigo_cliente_esperado_cifrado, null),
      p.codigoBloqueadoAte ?? null,
      p.encerramentoManual ? JSON.stringify(p.encerramentoManual) : null,
      p.retornosDespacho ? JSON.stringify(p.retornosDespacho) : null,
      p.valorACobrar ?? null,
      p.naoDevolucao ? JSON.stringify(p.naoDevolucao) : null,
      p.logistica ? JSON.stringify(p.logistica) : null,
    ]),
    "(id)",
    ["codigo", "localizador_cifrado", "ifood_order_id", "cliente", "itens_resumo",
     "endereco", "bairro", "lat", "lng", "pagamento", "troco_para", "valor_pedido",
     "tem_bebida", "bebida_sugerida", "observacao_cliente", "observacao_loja",
     "observacao_loja_autor", "observacao_loja_em", "status", "motoboy_id",
     "ordem_entrega", "valor_rota", "tabela_versao", "criado_em", "despachado_em",
     "entregue_em", "codigo_cliente_cifrado", "distancia_confirmacao_m", "distancia_chegada_m",
     "tentativas_codigo", "valor_recebido", "codigo_devolucao_cifrado",
     "pagamento_rota_cancelada", "localizacao_errada", "cancelamento_ifood",
     "itens_ifood", "conclusao_ifood", "ultimo_evento_ifood",
     "codigo_cliente_esperado_cifrado", "codigo_bloqueado_ate", "encerramento_manual", "retornos_despacho", "valor_a_cobrar", "nao_devolucao", "logistica"],
  );
  await apagarRemovidos(tx, "pedidos", lojaId, removidos(b.pedidos, antes?.pedidos, (p) => p.id));
  // Tabelas de valores são versionadas: chave natural (loja_id, versao).
  const tabelasAlteradas = antes
    ? b.tabelas.filter((t) => antes.tabelas.get(t.versao) !== retrato(t))
    : b.tabelas;
  await upsertEmLote(
    tx,
    "tabelas_valores",
    ["id", "loja_id", "versao", "criada_em", "faixas", "regioes"],
    tabelasAlteradas.map((t) => [
      novoId(), lojaId, t.versao, t.criadaEm,
      JSON.stringify(t.faixas), JSON.stringify(t.regioes),
    ]),
    "(loja_id, versao)",
    ["criada_em", "faixas", "regioes"],
  );
  if (antes) {
    const versoesAtuais = new Set(b.tabelas.map((t) => t.versao));
    for (const versao of antes.tabelas.keys()) {
      if (!versoesAtuais.has(versao)) {
        await tx.query(
          "DELETE FROM tabelas_valores WHERE loja_id = $1 AND versao = $2",
          [lojaId, versao],
        );
      }
    }
  }
  await upsertEmLote(
    tx,
    "lancamentos",
    ["id", "loja_id", "motoboy_id", "tipo", "valor", "descricao", "pedido_codigo",
     "criado_em", "autor", "turno_id", "turno_data", "pedido_id"],
    alterados(b.lancamentos, antes?.lancamentos, (l) => l.id).map((l) => [
      l.id, lojaId, l.motoboyId, l.tipo, l.valor, l.descricao, l.pedidoCodigo ?? null,
      l.criadoEm, l.autor, l.turnoId ?? null, l.turnoData ?? null, l.pedidoId ?? null,
    ]),
    "(id)",
    ["motoboy_id", "tipo", "valor", "descricao", "pedido_codigo", "criado_em", "autor",
     "turno_id", "turno_data", "pedido_id"],
  );
  await apagarRemovidos(tx, "lancamentos", lojaId, removidos(b.lancamentos, antes?.lancamentos, (l) => l.id));
  await upsertEmLote(
    tx,
    "solicitacoes",
    ["id", "loja_id", "motoboy_id", "tipo", "valor", "status", "criado_em", "resolvido_em"],
    alterados(b.solicitacoes, antes?.solicitacoes, (s) => s.id).map((s) => [
      s.id, lojaId, s.motoboyId, s.tipo, s.valor, s.status, s.criadoEm, s.resolvidoEm ?? null,
    ]),
    "(id)",
    ["motoboy_id", "tipo", "valor", "status", "criado_em", "resolvido_em"],
  );
  await apagarRemovidos(tx, "solicitacoes", lojaId, removidos(b.solicitacoes, antes?.solicitacoes, (s) => s.id));
  await upsertEmLote(
    tx,
    "mensagens",
    ["id", "loja_id", "motoboy_id", "de", "autor_nome", "texto", "criado_em",
     "lida_loja_em", "lida_motoboy_em"],
    alterados(b.mensagens, antes?.mensagens, (m) => m.id).map((m) => [
      m.id, lojaId, m.motoboyId, m.de, m.autorNome, m.texto, m.criadoEm,
      m.lidaPelaLojaEm ?? null, m.lidaPeloMotoboyEm ?? null,
    ]),
    "(id)",
    ["motoboy_id", "de", "autor_nome", "texto", "criado_em", "lida_loja_em", "lida_motoboy_em"],
  );
  await apagarRemovidos(tx, "mensagens", lojaId, removidos(b.mensagens, antes?.mensagens, (m) => m.id));
  await upsertEmLote(
    tx,
    "saldos_a_devolver",
    ["id", "loja_id", "motoboy_id", "pedido_id", "pedido_codigo", "valor",
     "valor_esperado", "valor_declarado", "divergencia", "forma",
     "status", "criado_em", "confirmado_por", "confirmado_em"],
    alterados(b.saldosADevolver ?? [], antes?.saldosADevolver, (x) => x.id).map((x) => [
      x.id, lojaId, x.motoboyId, x.pedidoId, x.pedidoCodigo, x.valor,
      x.valorEsperado ?? null, x.valorDeclarado ?? null, x.divergencia === true,
      x.forma, x.status, x.criadoEm, x.confirmadoPor ?? null, x.confirmadoEm ?? null,
    ]),
    "(id)",
    ["motoboy_id", "pedido_id", "pedido_codigo", "valor", "valor_esperado",
     "valor_declarado", "divergencia", "forma", "status",
     "criado_em", "confirmado_por", "confirmado_em"],
  );
  await apagarRemovidos(tx, "saldos_a_devolver", lojaId, removidos(b.saldosADevolver ?? [], antes?.saldosADevolver, (x) => x.id));
  const diariasNovas = antes
    ? b.diariasLancadas.filter((chave) => !antes.diariasLancadas.has(chave))
    : b.diariasLancadas;
  await upsertEmLote(
    tx,
    "diarias_lancadas",
    ["loja_id", "motoboy_id", "dia"],
    diariasNovas.map((chave) => {
      const i = chave.indexOf(":");
      return [lojaId, chave.slice(0, i), chave.slice(i + 1)];
    }),
    "(loja_id, motoboy_id, dia)",
    [],
  );
  if (antes) {
    const atuais = new Set(b.diariasLancadas);
    for (const chave of antes.diariasLancadas) {
      if (!atuais.has(chave)) {
        const i = chave.indexOf(":");
        await tx.query(
          "DELETE FROM diarias_lancadas WHERE loja_id = $1 AND motoboy_id = $2 AND dia = $3",
          [lojaId, chave.slice(0, i), chave.slice(i + 1)],
        );
      }
    }
  }
}

// Executa uma operação no estado da loja com trava + transação: duas
// requisições simultâneas da mesma loja não se atropelam (despacho,
// confirmação e faturamento ficam consistentes). A gravação é por
// diferença (ver salvarLoja): leitura/refresh sem mudança não escreve nada.
export async function comLoja<T>(
  pool: PoolMinimo,
  lojaId: string,
  fn: (b: Banco, tx: Consultavel) => Promise<T> | T,
  { gravar = true }: { gravar?: boolean } = {},
): Promise<T> {
  return emTransacao(pool, async (tx) => {
    const b = await carregarLoja(tx, lojaId, { travar: true });
    if (!b) throw new Error("Loja não encontrada");
    const antes = gravar ? fotografarLoja(b) : undefined;
    const resultado = await fn(b, tx);
    if (gravar) await salvarLoja(tx, b, antes);
    return resultado;
  });
}

// Leitura sem trava (Fase 3 P1-3a): /api/estado, /api/meu e extrato
// geral leem direto do pool — sem transação, sem FOR UPDATE. Quem
// escreve continua em comLoja (trava + estado inteiro).
export async function lerLoja(
  pool: Consultavel,
  lojaId: string,
  opcoes: { janela?: OpcoesCarregarLoja["janela"] } = {},
): Promise<Banco> {
  const b = await carregarLoja(pool, lojaId, { janela: opcoes.janela });
  if (!b) throw new Error("Loja não encontrada");
  return b;
}

const arredondaCentavos = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;

export interface TotaisMotoboyLoja {
  saldoBruto: number;
  rotas: number;
  totalADevolver: number;
  saldo: number;
}
// Totais do histórico INTEIRO por SUM no banco (Fase 3 P1-3b): o
// refresh enxuto não carrega lançamento antigo, mas saldo/rotas/caixa
// são exatamente os mesmos da soma em memória de antes.
export async function totaisLoja(
  pool: Consultavel, lojaId: string,
): Promise<Map<string, TotaisMotoboyLoja>> {
  const [lanc, saldos] = await Promise.all([
    pool.query(
      `SELECT motoboy_id, COALESCE(SUM(valor),0) AS bruto,
              SUM(CASE WHEN tipo = 'taxa_entrega' THEN 1 ELSE 0 END) AS rotas
         FROM lancamentos WHERE loja_id = $1 GROUP BY motoboy_id`,
      [lojaId],
    ),
    pool.query(
      `SELECT motoboy_id, COALESCE(SUM(valor),0) AS devolver
         FROM saldos_a_devolver
        WHERE loja_id = $1 AND status = 'pendente' GROUP BY motoboy_id`,
      [lojaId],
    ),
  ]);
  const mapa = new Map<string, TotaisMotoboyLoja>();
  const pegar = (id: string) => {
    let t = mapa.get(id);
    if (!t) {
      t = { saldoBruto: 0, rotas: 0, totalADevolver: 0, saldo: 0 };
      mapa.set(id, t);
    }
    return t;
  };
  for (const r of lanc.rows) {
    const t = pegar(r.motoboy_id);
    t.saldoBruto = arredondaCentavos(r.bruto);
    t.rotas = Number(r.rotas) || 0;
  }
  for (const r of saldos.rows) {
    pegar(r.motoboy_id).totalADevolver = arredondaCentavos(r.devolver);
  }
  for (const t of mapa.values()) {
    t.saldo = arredondaCentavos(t.saldoBruto - t.totalADevolver);
  }
  return mapa;
}

// Não-lidas do chat por conversa, contadas no banco (a janela de
// mensagens do refresh não pode esconder bolinha antiga não lida).
export async function chatNaoLidasLoja(
  pool: Consultavel, lojaId: string,
): Promise<Record<string, number>> {
  const { rows } = await pool.query(
    `SELECT motoboy_id, COUNT(*) AS n FROM mensagens
      WHERE loja_id = $1 AND de = 'motoboy' AND lida_loja_em IS NULL
      GROUP BY motoboy_id`,
    [lojaId],
  );
  const saida: Record<string, number> = {};
  for (const r of rows) saida[r.motoboy_id] = Number(r.n) || 0;
  return saida;
}

// Lojas com devolução pendente VENCIDA (prazo = canceladoEm + 24h,
// mesma regra de dominio.prazoDevolucaoPedido). O job e as telas só
// entram em comLoja nas lojas daqui — loja sem pendência vencida não
// carrega histórico nem trava nada (Fase 3 P1-3c).
export async function lojasComDevolucaoVencida(
  pool: Consultavel, agoraMs = Date.now(),
): Promise<string[]> {
  const limite = new Date(agoraMs - 24 * 3600_000).toISOString();
  const { rows } = await pool.query(
    `SELECT DISTINCT loja_id FROM pedidos
      WHERE status = 'devolucao_pendente' AND nao_devolucao IS NULL
        AND pagamento_rota_cancelada->>'canceladoEm' IS NOT NULL
        AND pagamento_rota_cancelada->>'canceladoEm' <= $1`,
    [limite],
  );
  return rows.map((r) => r.loja_id);
}
export async function lojaTemDevolucaoVencida(
  pool: Consultavel, lojaId: string, agoraMs = Date.now(),
): Promise<boolean> {
  const limite = new Date(agoraMs - 24 * 3600_000).toISOString();
  const { rows } = await pool.query(
    `SELECT id FROM pedidos
      WHERE loja_id = $1 AND status = 'devolucao_pendente'
        AND nao_devolucao IS NULL
        AND pagamento_rota_cancelada->>'canceladoEm' IS NOT NULL
        AND pagamento_rota_cancelada->>'canceladoEm' <= $2
      LIMIT 1`,
    [lojaId, limite],
  );
  return rows.length > 0;
}

// Migração dos índices HMAC v1 -> v2 (HKDF, Fase 4 P2-3): idempotente,
// roda na subida. Decifra CPF/código guardados (v1 ou v2) e regrava o
// índice no formato v2. Linha ilegível fica como está (busca dual
// continua achando pelo v1) e é contada no log, sem dado sensível.
export async function migrarIndicesHmacV2(
  pool: Consultavel,
): Promise<{ migrados: number; ilegíveis: number }> {
  const { rows } = await pool.query(
    `SELECT id, cpf_cifrado, cpf_hash, codigo_cifrado, codigo_hash
       FROM contas_motoboy
      WHERE (cpf_hash IS NOT NULL AND cpf_hash NOT LIKE 'v2:%')
         OR codigo_hash NOT LIKE 'v2:%'`,
  );
  let migrados = 0;
  let ilegiveis = 0;
  for (const r of rows) {
    let cpfHash = r.cpf_hash;
    let codigoHash = r.codigo_hash;
    let mudou = false;
    if (cpfHash && !String(cpfHash).startsWith("v2:")) {
      const cpf = decifrar(r.cpf_cifrado).replace(/\D/g, "");
      if (cpfValido(cpf)) { cpfHash = hashSensivel(cpf, "cpf"); mudou = true; }
      else ilegiveis += 1;
    }
    if (codigoHash && !String(codigoHash).startsWith("v2:")) {
      const codigo = decifrar(r.codigo_cifrado);
      if (codigo) { codigoHash = hashSensivel(codigo, "codigo"); mudou = true; }
      else ilegiveis += 1;
    }
    if (mudou) {
      // DATA-02: UPDATE condicional (equivalente a IS NOT DISTINCT
      // FROM, forma que o pg-mem da suíte rápida também aceita) — só
      // grava se os hashes antigos
      // continuarem os que foram lidos. Se outra instância alterou a
      // conta no meio (CPF/código novos), a linha fica intacta e a
      // próxima subida migra a partir do valor novo; busca dual
      // v1+v2 cobre o intervalo. Sem lotes/SKIP LOCKED: a migração
      // roda na transação de migrar() sob advisory lock, antes do listen.
      const atualizado = await pool.query(
        `UPDATE contas_motoboy SET cpf_hash = $2, codigo_hash = $3
          WHERE id = $1
            AND (cpf_hash = $4 OR (cpf_hash IS NULL AND $4 IS NULL))
            AND (codigo_hash = $5 OR (codigo_hash IS NULL AND $5 IS NULL))
          RETURNING id`,
        [r.id, cpfHash, codigoHash, r.cpf_hash ?? null, r.codigo_hash ?? null],
      );
      if (atualizado.rows.length) migrados += 1;
    }
  }
  if (migrados || ilegiveis) {
    console.log(
      `[migracao] índices HMAC v2: ${migrados} conta(s) migrada(s), ` +
        `${ilegiveis} campo(s) ilegível(is) mantido(s) no formato antigo`,
    );
  }
  return { migrados, ilegíveis: ilegiveis };
}

// ------------------------------------------------------- usuários/sessões
export async function buscarUsuarioPorLogin(
  pool: Consultavel,
  login: string,
): Promise<(Usuario & { lojaAtiva: boolean }) | null> {
  // JOIN com a loja: o login confere "loja desativada" sem uma segunda
  // ida ao banco remoto.
  const { rows } = await pool.query(
    `SELECT u.*, l.ativa AS loja_ativa
       FROM usuarios u JOIN lojas l ON l.id = u.loja_id
      WHERE u.login = $1`,
    [login],
  );
  const u = rows[0];
  if (!u) return null;
  return {
    id: u.id,
    lojaId: u.loja_id,
    nome: u.nome,
    login: u.login,
    senhaHash: u.senha_hash,
    perfil: u.perfil,
    motoboyId: u.motoboy_id ?? undefined,
    ativo: u.ativo !== false,
    desativadoEm: u.desativado_em ?? undefined,
    desativadoPor: u.desativado_por ?? undefined,
    senhaTemporaria: u.senha_temporaria === true,
    lojaAtiva: u.loja_ativa !== false,
  };
}

// Vínculo loja <-> iFood: cada loja guarda só o seu merchantId (os segredos
// da aplicação ficam no ambiente do servidor). Usado para rotear eventos/
// pedidos do iFood para a loja certa e impedir o mesmo merchantId em duas lojas.

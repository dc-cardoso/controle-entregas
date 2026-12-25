// Conta global do motoboy, vínculo com lojas, loja ativa, faturamento por
// loja, desvinculo automático de 15 dias e visão da plataforma.
//
// Desenho (estudo 13/12/2026 + decisões aprovadas, D3 alterada):
//  - conta única com identificação COMPLETA (nome completo, CPF validado,
//    telefone, data de nascimento, endereço completo e placa), para a
//    loja poder identificar o motoboy judicialmente se houver problema;
//  - dados sensíveis cifrados (AES-256-GCM), exibição mascarada por padrão
//    e visualização completa só com senha + motivo, sempre auditada;
//  - vínculo por convite da loja (código identificador) + aceite dele;
//  - uma loja ativa por vez, resolvida no servidor (sessão em db.ts);
//  - faturamento/extrato por loja, inclusive após o desvinculo;
//  - 15 dias sem atividade desvincula (com aviso prévio e renovação).
import * as db from "./db.js";
import type { ContaMotoboy } from "./tipos.js";
import { agora, mascararCpf, novoId } from "./util.js";
import {
  ErroValidacao,
  cifrar,
  cpfValido,
  MARCADOR_ILEGIVEL,
  decifrar,
  decifrarOuIlegivel,
  decifrarResultado,
  gerarCodigoMotoboy,
  hashSensivel,
  hashesSensivel,
  normalizarCodigoMotoboy,
  textoValido,
} from "./seguranca.js";

export const TERMOS_VERSAO = "2026-12-17-v2";
export const FINALIDADE_CADASTRO =
  "Seus dados de identificação (nome completo, CPF, data de nascimento, " +
  "endereço, telefone e placa) são usados para criar sua conta única " +
  "de motoboy no RotaCerta, permitir o vínculo com as lojas onde você " +
  "trabalhar, registrar entregas, diárias, taxas e saldos, e identificar " +
  "você perante a loja e, se necessário, judicialmente em caso de problema " +
  "com uma entrega. Nas entregas de pedidos do iFood, seu nome, telefone " +
  "e tipo de veículo (moto) são enviados ao iFood para identificar você " +
  "na entrega perante a loja e o cliente. Dados sensíveis ficam cifrados, " +
  "aparecem mascarados " +
  "para as lojas e só são exibidos completos com registro de quem viu e por quê.";

const DIA_MS = 24 * 3600_000;
export const DESVINCULO_DIAS = 15;
export const AVISO_DESVINCULO_DIAS_ANTES = 3;

// ------------------------------------------------------------ validação
export interface DadosIdentificacao {
  nome: string;
  telefone: string;
  email?: string;
  cpf: string;
  dataNascimento: string;
  endereco: ContaMotoboy["endereco"];
  placa: string;
}

const UFS = "AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO".split(" ");

export function validarTelefone(valor: unknown): string {
  const telefone = String(valor ?? "").replace(/\D/g, "");
  const semPais = telefone.startsWith("55") && telefone.length > 11
    ? telefone.slice(2)
    : telefone;
  if (semPais.length < 10 || semPais.length > 11) {
    throw new ErroValidacao("Telefone inválido: digite o telefone com DDD (é o seu login)");
  }
  return semPais;
}

export function validarIdentificacao(corpo: Record<string, unknown>): DadosIdentificacao {
  const nome = textoValido(corpo.nome, "nome completo", { max: 140 });
  if (nome.split(/\s+/).filter((p) => p.length >= 2).length < 2) {
    throw new ErroValidacao("Informe o nome completo (nome e sobrenome), como no documento");
  }
  const telefone = validarTelefone(corpo.telefone);
  const cpf = String(corpo.cpf ?? "").replace(/\D/g, "");
  if (!cpfValido(cpf)) {
    throw new ErroValidacao("CPF inválido: confira os 11 dígitos do CPF");
  }
  const dataNascimento = textoValido(corpo.dataNascimento, "data de nascimento", { max: 10 });
  const nascMs = Date.parse(`${dataNascimento}T12:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dataNascimento) || !Number.isFinite(nascMs)) {
    throw new ErroValidacao("Data de nascimento inválida (use AAAA-MM-DD)");
  }
  const idadeAnos = (Date.now() - nascMs) / (365.25 * DIA_MS);
  if (idadeAnos < 18 || idadeAnos > 100) {
    throw new ErroValidacao("Data de nascimento inválida: é preciso ter 18 anos ou mais");
  }
  const end = (corpo.endereco ?? {}) as Record<string, unknown>;
  const uf = textoValido(end.uf, "UF do endereço", { max: 2 }).toUpperCase();
  if (!UFS.includes(uf)) throw new ErroValidacao("UF do endereço inválida");
  const cep = String(end.cep ?? "").replace(/\D/g, "");
  if (cep.length !== 8) throw new ErroValidacao("CEP inválido: 8 dígitos");
  const endereco: ContaMotoboy["endereco"] = {
    logradouro: textoValido(end.logradouro, "logradouro do endereço", { max: 160 }),
    numero: textoValido(end.numero, "número do endereço", { max: 20 }),
    complemento: textoValido(end.complemento, "complemento", { max: 80, obrigatorio: false }) || undefined,
    bairro: textoValido(end.bairro, "bairro do endereço", { max: 80 }),
    cidade: textoValido(end.cidade, "cidade do endereço", { max: 80 }),
    uf,
    cep,
  };
  const placa = textoValido(corpo.placa, "placa da moto", { max: 8 })
    .toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!/^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$/.test(placa)) {
    throw new ErroValidacao("Placa inválida: formato ABC1D23 (Mercosul) ou ABC1234");
  }
  let email: string | undefined;
  if (corpo.email !== undefined && corpo.email !== "") {
    email = textoValido(corpo.email, "e-mail", { max: 160 }).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ErroValidacao("E-mail inválido");
  }
  return { nome, telefone, email, cpf, dataNascimento, endereco, placa };
}

// ------------------------------------------------------------ conta
export interface LinhaConta {
  id: string;
  nome: string;
  telefone: string;
  email: string | null;
  senha_hash: string;
  senha_temporaria: boolean;
  cpf_cifrado: string;
  cpf_hash: string | null;
  data_nascimento_cifrada: string;
  endereco_cifrado: string;
  cnh_cifrada: string;
  placa: string;
  codigo_hash: string;
  codigo_cifrado: string;
  loja_ativa_id: string | null;
  ativo: boolean;
  identificacao_pendente: boolean;
  termos_aceitos_em: string | null;
  termos_versao: string | null;
  bloqueado_em?: string | null;
  bloqueado_por?: string | null;
  bloqueio_motivo?: string | null;
  suporte_token_hash?: string | null;
  suporte_token_expira_em?: string | null;
  criado_em: string;
  atualizado_em: string;
}

export async function buscarContaPorId(
  pool: db.Consultavel, id: string,
): Promise<LinhaConta | null> {
  const { rows } = await pool.query("SELECT * FROM contas_motoboy WHERE id = $1", [id]);
  return rows[0] ?? null;
}
export async function buscarContaPorTelefone(
  pool: db.Consultavel, telefone: string,
): Promise<LinhaConta | null> {
  const { rows } = await pool.query(
    "SELECT * FROM contas_motoboy WHERE telefone = $1", [telefone],
  );
  return rows[0] ?? null;
}
export async function buscarContaPorCodigo(
  pool: db.Consultavel, codigoBruto: unknown,
): Promise<LinhaConta | null> {
  const codigo = normalizarCodigoMotoboy(codigoBruto);
  if (!codigo) return null;
  const [codV2, codV1] = hashesSensivel(codigo, "codigo");
  const { rows } = await pool.query(
    "SELECT * FROM contas_motoboy WHERE codigo_hash IN ($1, $2)",
    [codV2, codV1],
  );
  return rows[0] ?? null;
}

// Visão mascarada (padrão em qualquer tela de loja/plataforma).
export function contaMascarada(c: LinhaConta) {
  // DATA-01: campo guardado ilegível aparece como "ilegível" na tela
  // administrativa, nunca como vazio/***(que pareceria "não cadastrado").
  const cpf = decifrarResultado(c.cpf_cifrado);
  const nascimento = decifrarResultado(c.data_nascimento_cifrada);
  return {
    id: c.id,
    nome: c.nome,
    telefone: c.telefone,
    email: c.email ?? undefined,
    placa: c.placa,
    cpf: cpf.ilegivel ? MARCADOR_ILEGIVEL : mascararCpf(cpf.valor),
    dataNascimento: nascimento.ilegivel
      ? MARCADOR_ILEGIVEL
      : nascimento.valor ? `**/**/${nascimento.valor.slice(0, 4)}` : "",
    ativo: c.ativo !== false,
    bloqueado: Boolean(c.bloqueado_em),
    bloqueadoEm: c.bloqueado_em ?? undefined,
    bloqueadoPor: c.bloqueado_por ?? undefined,
    bloqueioMotivo: c.bloqueio_motivo ?? undefined,
    identificacaoPendente: c.identificacao_pendente === true,
    lojaAtivaId: c.loja_ativa_id ?? undefined,
    criadoEm: c.criado_em,
  };
}

// Visão completa — só para o próprio motoboy ou com senha+motivo+auditoria.
export function contaCompleta(c: LinhaConta) {
  const parse = (s: string) => {
    const r = decifrarResultado(s);
    if (r.ilegivel) return MARCADOR_ILEGIVEL;
    try { return JSON.parse(r.valor || "{}"); } catch { return {}; }
  };
  return {
    ...contaMascarada(c),
    cpf: decifrarOuIlegivel(c.cpf_cifrado),
    dataNascimento: decifrarOuIlegivel(c.data_nascimento_cifrada),
    endereco: parse(c.endereco_cifrado),
    codigoIdentificador: decifrarOuIlegivel(c.codigo_cifrado),
    termosAceitosEm: c.termos_aceitos_em ?? undefined,
    termosVersao: c.termos_versao ?? undefined,
  };
}

export async function criarConta(
  pool: db.PoolMinimo,
  dados: DadosIdentificacao,
  senhaHash: string,
): Promise<LinhaConta> {
  const id = novoId();
  const codigo = gerarCodigoMotoboy();
  await db.emTransacao(pool, async (tx) => {
    await tx.query(
      `INSERT INTO contas_motoboy (id, nome, telefone, email, senha_hash, senha_temporaria,
         cpf_cifrado, cpf_hash, data_nascimento_cifrada, endereco_cifrado, cnh_cifrada,
         placa, codigo_hash, codigo_cifrado, codigo_gerado_em, ativo,
         identificacao_pendente, termos_aceitos_em, termos_versao, criado_em, atualizado_em)
       VALUES ($1,$2,$3,$4,$5,false,$6,$7,$8,$9,$10,$11,$12,$13,$14,true,false,$14,$15,$14,$14)`,
      [
        id, dados.nome, dados.telefone, dados.email ?? null, senhaHash,
        cifrar(dados.cpf), hashSensivel(dados.cpf, "cpf"),
        cifrar(dados.dataNascimento), cifrar(JSON.stringify(dados.endereco)),
        "", dados.placa,
        hashSensivel(codigo, "codigo"), cifrar(codigo), agora(), TERMOS_VERSAO,
      ],
    );
    await db.auditar(tx, null, id, "motoboy.conta_criada", { termosVersao: TERMOS_VERSAO });
  });
  return (await buscarContaPorId(pool, id))!;
}

// ------------------------------------------------------------ vínculos
export interface VinculoResumo {
  vinculoId: string;
  lojaId: string;
  lojaNome: string;
  lojaAtivaPlataforma: boolean;
  lojaPausada: boolean; // serviço pausado (assinatura): sem despacho novo, extrato segue visível
  statusVinculo: string;
  diaria: number;
  ativoHoje: boolean;
  status: string;
  ehLojaAtiva: boolean;
  convidadoEm?: string;
  conviteExpiraEm?: string;
  ultimaAtividadeEm?: string;
  diasParaDesvinculo?: number;
  desligadoEm?: string;
  desligadoPor?: string;
  saldo: number;
  saldoBruto: number;
  totalADevolver: number;
  rotas: number;
  pendenciaFinanceira: boolean;
  // Já trabalhou nesta loja (tem lançamento/acerto): saldo e histórico
  // aparecem em QUALQUER status do vínculo (pendente/recusado inclusive).
  temHistorico: boolean;
  // IDs de todas as linhas do vínculo nesta loja (duplicadas antigas são
  // consolidadas na leitura, sem apagar nada).
  historicoIds: string[];
}

const arredonda = (v: number) => Math.round(v * 100) / 100;

export async function vinculosDaConta(
  pool: db.Consultavel, contaId: string, agoraMs = Date.now(),
): Promise<VinculoResumo[]> {
  const conta = await buscarContaPorId(pool, contaId);
  const { rows } = await pool.query(
    `SELECT m.id AS vinculo_id, m.loja_id, l.nome AS loja_nome, l.ativa AS loja_ativa, l.servico_pausado_em,
            m.status_vinculo, m.diaria, m.ativo_hoje, m.status, m.convidado_em,
            m.convite_expira_em, m.ultima_atividade_em, m.desligado_em, m.desligado_por
       FROM motoboys m JOIN lojas l ON l.id = m.loja_id
      WHERE m.conta_id = $1
      ORDER BY l.nome`,
    [contaId],
  );
  if (!rows.length) return [];
  const ids = rows.map((r) => r.vinculo_id);
  const marcadores = ids.map((_, i) => `$${i + 1}`).join(",");
  // Totais por SUM/COUNT no banco (Fase 3): histórico grande não
  // desce linha a linha só para somar saldo/rotas no servidor.
  const [lanc, saldos, solic, pedidos] = await Promise.all([
    pool.query(
      `SELECT motoboy_id, COALESCE(SUM(valor),0) AS bruto, COUNT(*) AS n,
              SUM(CASE WHEN tipo = 'taxa_entrega' THEN 1 ELSE 0 END) AS rotas
         FROM lancamentos WHERE motoboy_id IN (${marcadores})
        GROUP BY motoboy_id`,
      ids,
    ),
    pool.query(
      `SELECT motoboy_id, COALESCE(SUM(valor),0) AS valor FROM saldos_a_devolver
        WHERE motoboy_id IN (${marcadores}) AND status = 'pendente'
        GROUP BY motoboy_id`,
      ids,
    ),
    pool.query(
      `SELECT motoboy_id FROM solicitacoes
        WHERE motoboy_id IN (${marcadores}) AND status = 'pendente'`,
      ids,
    ),
    pool.query(
      `SELECT motoboy_id, pagamento_rota_cancelada FROM pedidos
        WHERE motoboy_id IN (${marcadores})
          AND pagamento_rota_cancelada IS NOT NULL`,
      ids,
    ),
  ]);
  type LinhaValorMotoboy = { motoboy_id: string; valor?: unknown };
  const somaPor = <T extends LinhaValorMotoboy>(
    linhas: T[], filtro: (x: T) => boolean = () => true,
  ) => {
    const mapa = new Map<string, number>();
    for (const x of linhas) {
      if (filtro(x)) mapa.set(x.motoboy_id, (mapa.get(x.motoboy_id) ?? 0) + (Number(x.valor) || 0));
    }
    return mapa;
  };
  const contaPor = <T extends { motoboy_id: string }>(
    linhas: T[], filtro: (x: T) => boolean = () => true,
  ) => {
    const mapa = new Map<string, number>();
    for (const x of linhas) {
      if (filtro(x)) mapa.set(x.motoboy_id, (mapa.get(x.motoboy_id) ?? 0) + 1);
    }
    return mapa;
  };
  const brutoPor = new Map(lanc.rows.map((x) => [x.motoboy_id, Number(x.bruto) || 0]));
  const lancPor = new Map(lanc.rows.map((x) => [x.motoboy_id, Number(x.n) || 0]));
  const devolverPor = somaPor(saldos.rows);
  const rotasPor = new Map(lanc.rows.map((x) => [x.motoboy_id, Number(x.rotas) || 0]));
  const solicPor = contaPor(solic.rows);
  const decisoesPor = contaPor(pedidos.rows, (x) => {
    const prc = typeof x.pagamento_rota_cancelada === "string"
      ? JSON.parse(x.pagamento_rota_cancelada) : x.pagamento_rota_cancelada;
    return prc?.status === "pendente";
  });
  const porLinha = rows.map((r) => {
    const saldoBruto = arredonda(brutoPor.get(r.vinculo_id) ?? 0);
    const totalADevolver = arredonda(devolverPor.get(r.vinculo_id) ?? 0);
    const saldo = arredonda(saldoBruto - totalADevolver);
    const ultimaMs = r.ultima_atividade_em ? Date.parse(r.ultima_atividade_em) : NaN;
    return {
      vinculoId: r.vinculo_id,
      lojaId: r.loja_id,
      lojaNome: r.loja_nome,
      lojaAtivaPlataforma: r.loja_ativa !== false,
      lojaPausada: Boolean(r.servico_pausado_em),
      statusVinculo: r.status_vinculo,
      diaria: Number(r.diaria) || 0,
      ativoHoje: r.ativo_hoje === true,
      status: r.status,
      ehLojaAtiva: conta?.loja_ativa_id === r.loja_id,
      convidadoEm: r.convidado_em ?? undefined,
      conviteExpiraEm: r.convite_expira_em ?? undefined,
      ultimaAtividadeEm: r.ultima_atividade_em ?? undefined,
      diasParaDesvinculo:
        r.status_vinculo === "ativo" && Number.isFinite(ultimaMs)
          ? Math.max(0, Math.ceil((ultimaMs + DESVINCULO_DIAS * DIA_MS - agoraMs) / DIA_MS))
          : undefined,
      desligadoEm: r.desligado_em ?? undefined,
      desligadoPor: r.desligado_por ?? undefined,
      saldo, saldoBruto, totalADevolver,
      rotas: rotasPor.get(r.vinculo_id) ?? 0,
      pendenciaFinanceira:
        saldo !== 0 || totalADevolver > 0 ||
        (solicPor.get(r.vinculo_id) ?? 0) > 0 || (decisoesPor.get(r.vinculo_id) ?? 0) > 0,
      temHistorico:
        (lancPor.get(r.vinculo_id) ?? 0) > 0 || totalADevolver > 0 ||
        (solicPor.get(r.vinculo_id) ?? 0) > 0 || (decisoesPor.get(r.vinculo_id) ?? 0) > 0,
      historicoIds: [r.vinculo_id],
    };
  });
  // Consolida linhas duplicadas da mesma loja (legado/bug): uma loja só na
  // lista, saldos somados, extrato de todas as linhas — nada é apagado.
  const prioridade: Record<string, number> = {
    ativo: 0, suspenso: 1, pendente: 2, desligado: 3, recusado: 4,
  };
  const porLoja = new Map<string, typeof porLinha>();
  for (const v of porLinha) {
    const grupo = porLoja.get(v.lojaId) ?? [];
    grupo.push(v);
    porLoja.set(v.lojaId, grupo);
  }
  return [...porLoja.values()].map((grupo) => {
    if (grupo.length === 1) return grupo[0];
    const ordenado = [...grupo].sort(
      (a, b) => (prioridade[a.statusVinculo] ?? 9) - (prioridade[b.statusVinculo] ?? 9),
    );
    const rep = ordenado[0];
    const saldoBruto = arredonda(grupo.reduce((a, v) => a + v.saldoBruto, 0));
    const totalADevolver = arredonda(grupo.reduce((a, v) => a + v.totalADevolver, 0));
    return {
      ...rep,
      saldoBruto, totalADevolver,
      saldo: arredonda(saldoBruto - totalADevolver),
      rotas: grupo.reduce((a, v) => a + v.rotas, 0),
      pendenciaFinanceira: grupo.some((v) => v.pendenciaFinanceira),
      temHistorico: grupo.some((v) => v.temHistorico),
      historicoIds: grupo.flatMap((v) => v.historicoIds),
      desligadoEm: rep.desligadoEm ?? grupo.find((v) => v.desligadoEm)?.desligadoEm,
      desligadoPor: rep.desligadoPor ?? grupo.find((v) => v.desligadoPor)?.desligadoPor,
      convidadoEm: grupo.find((v) => v.statusVinculo === "pendente")?.convidadoEm ?? rep.convidadoEm,
      conviteExpiraEm: grupo.find((v) => v.statusVinculo === "pendente")?.conviteExpiraEm ?? rep.conviteExpiraEm,
    };
  });
}

export const classificarSaldoFinal = (saldo: number): string =>
  saldo > 0 ? "a_receber" : saldo < 0 ? "devido" : "zerado";

// Extrato de um vínculo (dado do próprio motoboy, mesmo desligado).
export interface OpcoesExtrato {
  inicio?: string; // AAAA-MM-DD (inclusive)
  fim?: string; // AAAA-MM-DD (inclusive)
  limite?: number;
  deslocamento?: number;
}
export async function extratoVinculo(
  pool: db.Consultavel, contaId: string, vinculoId: string,
  opcoes: OpcoesExtrato = {},
) {
  const vinculos = await vinculosDaConta(pool, contaId);
  const vinculo = vinculos.find(
    (v) => v.vinculoId === vinculoId || v.historicoIds.includes(vinculoId),
  );
  if (!vinculo) return null;
  const ids = vinculo.historicoIds.length ? vinculo.historicoIds : [vinculoId];
  const marcadores = ids.map((_, i) => `$${i + 2}`).join(",");
  // Paginação por período (Fase 3): sem parâmetros, extrato completo
  // de sempre (APK antigo). Com inicio/fim/limite, só a página pedida
  // desce — e os totais do período + do histórico inteiro vão junto,
  // para saldo nunca "sumir" por causa da página.
  const paginado = Boolean(opcoes.inicio || opcoes.fim || opcoes.limite);
  const limite = Math.max(1, Math.min(500, opcoes.limite ?? 100));
  const deslocamento = Math.max(0, opcoes.deslocamento ?? 0);
  const paramsLanc: unknown[] = [vinculo.lojaId, ...ids];
  let filtroPeriodo = "";
  // Datas do extrato são dias de America/Sao_Paulo (v1.29 N3), não UTC:
  // lançamento às 22h local pertence àquele dia, não ao seguinte.
  // SP é UTC-3 fixo (sem horário de verão desde 2019).
  if (opcoes.inicio) {
    paramsLanc.push(`${opcoes.inicio}T03:00:00.000Z`);
    filtroPeriodo += ` AND criado_em >= $${paramsLanc.length}`;
  }
  if (opcoes.fim) {
    const diaSeguinte = new Date(`${opcoes.fim}T12:00:00.000Z`);
    diaSeguinte.setUTCDate(diaSeguinte.getUTCDate() + 1);
    paramsLanc.push(`${diaSeguinte.toISOString().slice(0, 10)}T02:59:59.999Z`);
    filtroPeriodo += ` AND criado_em <= $${paramsLanc.length}`;
  }
  const [lanc, totalPeriodo, saldos, solic, mensagens] = await Promise.all([
    pool.query(
      `SELECT id, tipo, valor, descricao, pedido_codigo, criado_em, autor,
              turno_id, turno_data
         FROM lancamentos WHERE loja_id = $1 AND motoboy_id IN (${marcadores})${filtroPeriodo}
        ORDER BY criado_em${paginado ? ` DESC LIMIT ${limite} OFFSET ${deslocamento}` : ""}`,
      paramsLanc,
    ),
    pool.query(
      `SELECT COUNT(*) AS n, COALESCE(SUM(valor),0) AS total
         FROM lancamentos WHERE loja_id = $1 AND motoboy_id IN (${marcadores})${filtroPeriodo}`,
      paramsLanc,
    ),
    pool.query(
      `SELECT id, pedido_codigo, valor, valor_esperado, valor_declarado,
              divergencia, forma, status, criado_em,
              confirmado_por, confirmado_em
         FROM saldos_a_devolver WHERE loja_id = $1 AND motoboy_id IN (${marcadores})
        ORDER BY criado_em`,
      [vinculo.lojaId, ...ids],
    ),
    pool.query(
      `SELECT id, tipo, valor, status, criado_em, resolvido_em
         FROM solicitacoes WHERE loja_id = $1 AND motoboy_id IN (${marcadores})
        ORDER BY criado_em`,
      [vinculo.lojaId, ...ids],
    ),
    pool.query(
      `SELECT id, de, autor_nome, texto, criado_em, lida_loja_em, lida_motoboy_em
         FROM mensagens WHERE loja_id = $1 AND motoboy_id IN (${marcadores})
        ORDER BY criado_em`,
      [vinculo.lojaId, ...ids],
    ),
  ]);
  return {
    vinculo: { ...vinculo, saldoFinal: classificarSaldoFinal(vinculo.saldo) },
    paginacao: paginado
      ? {
          inicio: opcoes.inicio ?? null, fim: opcoes.fim ?? null,
          limite, deslocamento,
          totalLancamentosPeriodo: Number(totalPeriodo.rows[0]?.n) || 0,
          totalPeriodo: arredonda(Number(totalPeriodo.rows[0]?.total) || 0),
          temMais: deslocamento + lanc.rows.length <
            (Number(totalPeriodo.rows[0]?.n) || 0),
        }
      : null,
    lancamentos: (paginado ? [...lanc.rows].reverse() : lanc.rows).map((l) => ({
      id: l.id, tipo: l.tipo, valor: Number(l.valor), descricao: l.descricao,
      pedidoCodigo: l.pedido_codigo ?? undefined, criadoEm: l.criado_em,
      autor: l.autor, turnoId: l.turno_id ?? undefined, turnoData: l.turno_data ?? undefined,
    })),
    saldosADevolver: saldos.rows.map((s) => ({
      id: s.id, pedidoCodigo: s.pedido_codigo, valor: Number(s.valor),
      valorEsperado: s.valor_esperado ?? undefined,
      valorDeclarado: s.valor_declarado ?? undefined,
      divergencia: s.divergencia === true,
      forma: s.forma, status: s.status, criadoEm: s.criado_em,
      confirmadoPor: s.confirmado_por ?? undefined,
      confirmadoEm: s.confirmado_em ?? undefined,
    })),
    solicitacoes: solic.rows.map((s) => ({
      id: s.id, tipo: s.tipo, valor: Number(s.valor), status: s.status,
      criadoEm: s.criado_em, resolvidoEm: s.resolvido_em ?? undefined,
    })),
    // Chat do vínculo: aberto enquanto ativo ou com pendência (D5).
    chatAberto: vinculo.statusVinculo === "ativo" || vinculo.pendenciaFinanceira,
    mensagens: mensagens.rows.map((m) => ({
      id: m.id, de: m.de, autorNome: m.autor_nome, texto: m.texto,
      criadoEm: m.criado_em,
      lidaPelaLojaEm: m.lida_loja_em ?? undefined,
      lidaPeloMotoboyEm: m.lida_motoboy_em ?? undefined,
    })),
  };
}


// Pendências financeiras de TODAS as lojas da conta (ativas, suspensas e
// desligadas): saldo a devolver e solicitações de pagamento aguardando o
// motoboy nunca somem com o desligamento — é o acerto que continua aberto
// dos dois lados até zerar.
export async function pendenciasDaConta(pool: db.Consultavel, contaId: string) {
  const vinculos = await vinculosDaConta(pool, contaId);
  // Qualquer status: convite pendente/recusado de quem já trabalhou não
  // esconde saldo a devolver nem solicitação aguardando confirmação.
  const relevantes = vinculos;
  if (!relevantes.length) {
    return { saldosADevolver: [], solicitacoes: [], totalADevolver: 0 };
  }
  const ids = relevantes.flatMap((v) => v.historicoIds.length ? v.historicoIds : [v.vinculoId]);
  const marcadores = ids.map((_, i) => `$${i + 1}`).join(",");
  const porVinculo = new Map(relevantes.flatMap((v) =>
    (v.historicoIds.length ? v.historicoIds : [v.vinculoId]).map((id) => [id, v] as const)));
  const [saldos, solic] = await Promise.all([
    pool.query(
      `SELECT id, loja_id, motoboy_id, pedido_codigo, valor, valor_esperado,
              valor_declarado, divergencia, forma, status,
              criado_em, confirmado_por, confirmado_em
         FROM saldos_a_devolver WHERE motoboy_id IN (${marcadores})
        ORDER BY criado_em`,
      ids,
    ),
    pool.query(
      `SELECT id, loja_id, motoboy_id, tipo, valor, status, criado_em, resolvido_em
         FROM solicitacoes WHERE motoboy_id IN (${marcadores})
          AND status = 'pendente' ORDER BY criado_em`,
      ids,
    ),
  ]);
  const saldosADevolver = saldos.rows.map((x) => ({
    id: x.id, vinculoId: x.motoboy_id, lojaId: x.loja_id,
    lojaNome: porVinculo.get(x.motoboy_id)?.lojaNome ?? "",
    statusVinculo: porVinculo.get(x.motoboy_id)?.statusVinculo ?? "",
    pedidoCodigo: x.pedido_codigo, valor: Number(x.valor),
    valorEsperado: x.valor_esperado ?? undefined,
    valorDeclarado: x.valor_declarado ?? undefined,
    divergencia: x.divergencia === true, forma: x.forma,
    status: x.status, criadoEm: x.criado_em,
    confirmadoPor: x.confirmado_por ?? undefined,
    confirmadoEm: x.confirmado_em ?? undefined,
  }));
  const solicitacoes = solic.rows.map((x) => ({
    id: x.id, vinculoId: x.motoboy_id, lojaId: x.loja_id,
    lojaNome: porVinculo.get(x.motoboy_id)?.lojaNome ?? "",
    statusVinculo: porVinculo.get(x.motoboy_id)?.statusVinculo ?? "",
    tipo: x.tipo, valor: Number(x.valor), status: x.status,
    criadoEm: x.criado_em, resolvidoEm: x.resolvido_em ?? undefined,
  }));
  const totalADevolver = arredonda(
    saldosADevolver.filter((x) => x.status === "pendente")
      .reduce((a, x) => a + x.valor, 0));
  return { saldosADevolver, solicitacoes, totalADevolver };
}

// ------------------------------------------------- desvinculo automático
// Vínculo ativo sem atividade há mais de 15 dias é desfeito; faltando
// ~3 dias, registra o aviso (telas mostram diasParaDesvinculo). Não
// desvincula com pedido em rota/devolução aberta. Histórico e saldo ficam.
export async function processarDesvinculosAutomaticos(
  pool: db.PoolMinimo, agoraMs = Date.now(),
): Promise<{ desvinculados: number; avisos: number }> {
  const corte = new Date(agoraMs - DESVINCULO_DIAS * DIA_MS).toISOString();
  const corteAviso = new Date(
    agoraMs - (DESVINCULO_DIAS - AVISO_DESVINCULO_DIAS_ANTES) * DIA_MS,
  ).toISOString();
  const avisos = await pool.query(
    `UPDATE motoboys SET aviso_15_dias_em = $2
      WHERE status_vinculo = 'ativo' AND ultima_atividade_em IS NOT NULL
        AND ultima_atividade_em < $1 AND ultima_atividade_em >= $3
        AND (aviso_15_dias_em IS NULL OR aviso_15_dias_em < ultima_atividade_em)
      RETURNING id`,
    [corteAviso, new Date(agoraMs).toISOString(), corte],
  );
  const { rows: candidatos } = await pool.query(
    `SELECT id, loja_id, conta_id FROM motoboys
      WHERE status_vinculo = 'ativo' AND ultima_atividade_em IS NOT NULL
        AND ultima_atividade_em < $1`,
    [corte],
  );
  const vencidos = [];
  for (const v of candidatos) {
    const emRota = await pool.query(
      `SELECT id FROM pedidos WHERE loja_id = $1 AND motoboy_id = $2
         AND status IN ('despachado','devolucao_pendente') LIMIT 1`,
      [v.loja_id, v.id],
    );
    if (!emRota.rows.length) vencidos.push(v);
  }
  let desvinculados = 0;
  for (const v of vencidos) {
    await db.emTransacao(pool, async (tx) => {
      const { rows } = await tx.query(
        `UPDATE motoboys SET status_vinculo = 'desligado', desativado = true,
           ativo_hoje = false, status = 'offline', localizacao = NULL,
           desligado_em = $2, desligado_por = 'automatico_15_dias',
           desligamento_motivo = 'Sem atividade por mais de 15 dias'
         WHERE id = $1 AND status_vinculo = 'ativo' RETURNING id`,
        [v.id, new Date(agoraMs).toISOString()],
      );
      if (!rows.length) return;
      desvinculados += 1;
      await tx.query(
        `UPDATE contas_motoboy SET loja_ativa_id = NULL, loja_ativa_desde = NULL,
           atualizado_em = $3 WHERE id = $1 AND loja_ativa_id = $2`,
        [v.conta_id, v.loja_id, new Date(agoraMs).toISOString()],
      );
      await db.auditar(tx, v.loja_id, null, "vinculo.desligado_automatico_15_dias", {
        vinculoId: v.id, contaId: v.conta_id,
      });
    });
  }
  return { desvinculados, avisos: avisos.rows.length };
}

// ------------------------------------------------------------ plataforma
// Base de motoboys para o painel da plataforma: listar e pesquisar por
// nome, telefone ou CPF (CPF só via hash — nunca em claro na busca).
export async function listarMotoboysPlataforma(
  pool: db.Consultavel, busca = "", limite = 100,
) {
  const termo = busca.trim();
  const digitos = termo.replace(/\D/g, "");
  let condicao = "";
  const params: unknown[] = [];
  if (termo) {
    if (digitos.length === 11 && cpfValido(digitos)) {
      condicao = "WHERE c.cpf_hash IN ($1, $2)";
      params.push(...hashesSensivel(digitos, "cpf"));
    } else if (digitos.length >= 4 && /^[\d\s()+-]+$/.test(termo)) {
      condicao = "WHERE c.telefone LIKE $1";
      params.push(`%${digitos}%`);
    } else {
      condicao = "WHERE LOWER(c.nome) LIKE $1";
      params.push(`%${termo.toLowerCase().replace(/[%_\\]/g, "")}%`); // sem curingas do usuário
    }
  }
  params.push(Math.max(1, Math.min(500, limite)));
  const { rows } = await pool.query(
    `SELECT * FROM contas_motoboy c ${condicao}
      ORDER BY c.nome LIMIT $${params.length}`,
    params,
  );
  const [vinculos, lojas] = await Promise.all([
    pool.query(
      `SELECT conta_id FROM motoboys
        WHERE status_vinculo IN ('ativo','suspenso','pendente')`,
    ),
    pool.query("SELECT id, nome FROM lojas"),
  ]);
  const vivosPorConta = new Map<string, number>();
  for (const v of vinculos.rows) {
    vivosPorConta.set(v.conta_id, (vivosPorConta.get(v.conta_id) ?? 0) + 1);
  }
  const nomeLoja = new Map(lojas.rows.map((l) => [l.id, l.nome]));
  return rows.map((c) => ({
    ...contaMascarada(c as LinhaConta),
    vinculosVivos: vivosPorConta.get(c.id) ?? 0,
    lojaAtivaNome: c.loja_ativa_id ? nomeLoja.get(c.loja_ativa_id) : undefined,
  }));
}

export async function fichaMotoboyPlataforma(pool: db.Consultavel, contaId: string) {
  const conta = await buscarContaPorId(pool, contaId);
  if (!conta) return null;
  const vinculos = await vinculosDaConta(pool, contaId);
  const sessoes = await pool.query(
    `SELECT COUNT(*) AS ativas, MAX(ultimo_uso_em) AS ultimo_uso
       FROM sessoes WHERE conta_motoboy_id = $1 AND revogada_em IS NULL
        AND expira_em > $2`,
    [contaId, agora()],
  );
  return {
    motoboy: contaMascarada(conta),
    // Lojas vinculadas/ativas e histórico resumido, sem valores das lojas.
    vinculos: vinculos.map((v) => ({
      vinculoId: v.vinculoId, lojaId: v.lojaId, lojaNome: v.lojaNome,
      statusVinculo: v.statusVinculo, ehLojaAtiva: v.ehLojaAtiva,
      diaria: v.diaria, rotas: v.rotas,
      ultimaAtividadeEm: v.ultimaAtividadeEm,
      desligadoEm: v.desligadoEm, desligadoPor: v.desligadoPor,
      pendenciaFinanceira: v.pendenciaFinanceira,
    })),
    historico: {
      totalVinculos: vinculos.length,
      vinculosAtivos: vinculos.filter((v) => v.statusVinculo === "ativo").length,
      totalRotas: vinculos.reduce((s, v) => s + v.rotas, 0),
      cadastradoEm: conta.criado_em,
      sessoesAtivas: Number(sessoes.rows[0]?.ativas) || 0,
      ultimoUsoEm: sessoes.rows[0]?.ultimo_uso ?? undefined,
    },
  };
}

export { normalizarCodigoMotoboy };

// DATA-01 (busca): a busca por CPF usa o índice HMAC; conta com CPF
// cifrado ilegível e sem índice (cpf_hash nulo) não é encontrada por
// ela. "Não encontrado" não pode afirmar inexistência confirmada
// nesse caso — devolve o aviso para a tela administrativa.
export async function avisoBuscaCpf(
  pool: db.Consultavel, busca: string, encontrados: number,
): Promise<string | undefined> {
  const digitos = busca.replace(/\D/g, "");
  if (encontrados > 0 || digitos.length !== 11 || !cpfValido(digitos)) {
    return undefined;
  }
  // (Filtro em JS: IS NULL/COUNT divergem no pg-mem da suíte rápida;
  // a base de contas é pequena e a busca administrativa é rara.)
  const { rows } = await pool.query(
    "SELECT cpf_hash FROM contas_motoboy WHERE cpf_cifrado <> ''",
  );
  const n = rows.filter((r) => !r.cpf_hash).length;
  if (!n) return undefined;
  return (
    `Nenhum motoboy encontrado por este CPF, mas há ${n} conta(s) com ` +
    "CPF guardado ilegível/sem índice de busca — a busca por CPF não " +
    "alcança essas contas. Procure por nome ou telefone."
  );
}

// Repositório plataforma — refatoração etapa 11. Consultas movidas do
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
import { emTransacao, type Consultavel, type PoolMinimo } from "./nucleo.js";
import { buscarUsuarioPorLogin } from "./estado-loja.js";
import { iso, prazoInatividade, POLITICA_SESSAO, type OpcoesNovaSessao, type SessaoCriada } from "./sessoes.js";
import { auditar } from "./login-auditoria.js";

export interface AdminPlataforma {
  id: string;
  nome: string;
  login: string;
  senhaHash: string;
}

export async function existeAdminPlataforma(pool: Consultavel): Promise<boolean> {
  const { rows } = await pool.query("SELECT id FROM plataforma_admins LIMIT 1");
  return rows.length > 0;
}

export async function buscarAdminPlataformaPorLogin(
  pool: Consultavel,
  login: string,
): Promise<AdminPlataforma | null> {
  const { rows } = await pool.query("SELECT * FROM plataforma_admins WHERE login = $1", [login]);
  const a = rows[0];
  return a ? { id: a.id, nome: a.nome, login: a.login, senhaHash: a.senha_hash } : null;
}

// Valor colado no painel do Render costuma vir com espaços/quebras nas
// pontas ou aspas envolventes ("senha" / 'senha') — sem normalizar, o
// hash gravado é de outra senha e o login nunca entra. Só as
// pontas são mexidas: o miolo da senha fica intacto.
export function normalizarValorAmbiente(valor: string): string {
  let v = valor.trim();
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0]) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

// PLATAFORMA_ADMIN_REDEFINIR aceita 1/true/sim (maiúsculas e espaços
// nas pontas não importam).
export function redefinicaoSolicitada(env: NodeJS.ProcessEnv): boolean {
  const v = (env.PLATAFORMA_ADMIN_REDEFINIR ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "sim";
}

// Bootstrap do superadmin pelas variáveis de ambiente (Render). Regras:
//  - sem as variáveis: nada é criado e /plataforma fica indisponível;
//  - com as variáveis e nenhum admin com esse login: cria (só hash no banco);
//  - admin já existe: NÃO sobrescreve a senha (troca feita no painel vale);
//    recuperação só com PLATAFORMA_ADMIN_REDEFINIR=1 (remover depois do uso).
//    Se a senha da variável difere da gravada, avisa no log da subida
//    (sem registrar a senha) — trocar a variável sozinha não muda nada,
// e era isso que travava o acesso sem explicação.
export async function garantirAdminPlataforma(
  pool: PoolMinimo,
  env: NodeJS.ProcessEnv = process.env,
): Promise<"criado" | "existente" | "redefinido" | "sem-variaveis"> {
  const login = normalizarValorAmbiente(env.PLATAFORMA_ADMIN_USUARIO ?? "").toLowerCase();
  const senha = normalizarValorAmbiente(env.PLATAFORMA_ADMIN_SENHA ?? "");
  if (!login || !senha) return "sem-variaveis";
  const nome = (env.PLATAFORMA_ADMIN_NOME ?? "Administrador da plataforma").trim().slice(0, 120);
  const existente = await buscarAdminPlataformaPorLogin(pool, login);
  if (existente) {
    if (!redefinicaoSolicitada(env)) {
      if (!(await verificarSenhaAsync(senha, existente.senhaHash))) {
        console.warn(
          "AVISO: a senha de PLATAFORMA_ADMIN_SENHA difere da senha gravada do " +
            "administrador da plataforma — trocar a variável sozinha NÃO troca a senha. " +
            "Para redefinir: defina PLATAFORMA_ADMIN_REDEFINIR=1 no Render e reinicie o " +
            "serviço; depois de entrar, remova PLATAFORMA_ADMIN_REDEFINIR e reinicie de novo.",
        );
      }
      return "existente";
    }
    const senhaHash = await hashSenhaAsync(senha);
    await emTransacao(pool, async (tx) => {
      await tx.query("UPDATE plataforma_admins SET senha_hash = $2, nome = $3 WHERE id = $1", [
        existente.id, senhaHash, nome,
      ]);
      await tx.query(
        `UPDATE plataforma_sessoes SET revogada_em = $2, revogacao_motivo = 'redefinida_pelo_ambiente'
          WHERE admin_id = $1 AND revogada_em IS NULL`,
        [existente.id, agora()],
      );
      await auditar(tx, null, existente.id, "plataforma.senha_redefinida_ambiente", {});
    });
    return "redefinido";
  }
  if (await buscarUsuarioPorLogin(pool, login)) {
    throw new Error(
      "PLATAFORMA_ADMIN_USUARIO já é login de uma loja/motoboy. Escolha outro usuário para a plataforma.",
    );
  }
  const id = novoId();
  const senhaHash = await hashSenhaAsync(senha);
  await emTransacao(pool, async (tx) => {
    await tx.query(
      "INSERT INTO plataforma_admins (id, nome, login, senha_hash, criado_em) VALUES ($1,$2,$3,$4,$5)",
      [id, nome, login, senhaHash, agora()],
    );
    await auditar(tx, null, id, "plataforma.admin_criado", {});
  });
  return "criado";
}

// Sessões da plataforma: MESMA política das lojas (30 dias de inatividade
// com "manter conectado", rotação diária, detecção de reuso, revogação).
export async function criarSessaoPlataforma(
  pool: Consultavel,
  token: string,
  admin: AdminPlataforma,
  opcoes: OpcoesNovaSessao = {},
): Promise<SessaoCriada> {
  const manterConectado = opcoes.manterConectado !== false;
  const agoraMs = Date.now();
  const expiraEm = iso(agoraMs + prazoInatividade(manterConectado));
  const sessaoId = novoId();
  await pool.query(
    `INSERT INTO plataforma_sessoes (token_hash, id, familia_id, admin_id, criada_em, expira_em,
       ultimo_uso_em, manter_conectado, token_emitido_em, autenticado_em,
       aparelho_id_hash, aparelho_nome)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      hashToken(token), sessaoId, sessaoId, admin.id, iso(agoraMs), expiraEm, iso(agoraMs),
      manterConectado, iso(agoraMs), iso(agoraMs),
      opcoes.aparelhoId ? hashToken(opcoes.aparelhoId) : null,
      opcoes.aparelhoNome?.slice(0, 80) || null,
    ],
  );
  return { sessaoId, familiaId: sessaoId, manterConectado, expiraEm };
}

export interface SessaoPlataformaAutenticada {
  admin: AdminPlataforma;
  sessaoId: string;
  familiaId: string;
  manterConectado: boolean;
  expiraEm: string;
  novoToken?: string;
}

export async function autenticarSessaoPlataforma(
  pool: PoolMinimo,
  token: string,
  agoraMs: number = Date.now(),
  opcoes: { forcarRotacaoSemGraca?: boolean } = {},
): Promise<SessaoPlataformaAutenticada | null> {
  if (!token) return null;
  const hash = hashToken(token);
  return emTransacao(pool, async (tx) => {
    await tx.query(
      `SELECT id FROM plataforma_sessoes
        WHERE token_hash = $1 OR token_anterior_hash = $1 OR token_anterior2_hash = $1
        FOR UPDATE`,
      [hash],
    );
    const { rows } = await tx.query(
      `SELECT s.id AS sessao_id, s.familia_id, s.manter_conectado, s.expira_em,
              s.ultimo_uso_em, s.token_emitido_em, s.revogada_em, s.token_hash,
              s.token_anterior_hash, s.anterior_valido_ate,
              s.token_anterior2_hash, s.anterior2_valido_ate,
              a.id AS admin_id, a.nome, a.login, a.senha_hash
         FROM plataforma_sessoes s JOIN plataforma_admins a ON a.id = s.admin_id
        WHERE s.token_hash = $1 OR s.token_anterior_hash = $1 OR s.token_anterior2_hash = $1`,
      [hash],
    );
    const r = rows[0];
    if (!r || r.revogada_em) return null;
    const revogar = async (motivo: string) => {
      await tx.query(
        "UPDATE plataforma_sessoes SET revogada_em = $2, revogacao_motivo = $3 WHERE id = $1 AND revogada_em IS NULL",
        [r.sessao_id, iso(agoraMs), motivo],
      );
    };
    if (Date.parse(r.expira_em) <= agoraMs) {
      await revogar("expirada_inatividade");
      return null;
    }
    const ehAtual = r.token_hash === hash;
    const ehAnterior = !ehAtual && r.token_anterior_hash === hash;
    const ehAnterior2 = !ehAtual && !ehAnterior && r.token_anterior2_hash === hash;
    const gracaAte = ehAnterior ? r.anterior_valido_ate : ehAnterior2 ? r.anterior2_valido_ate : null;
    if (!ehAtual && !gracaAte) return null;
    if (!ehAtual && Date.parse(gracaAte) <= agoraMs) {
      await revogar("reuso_token_anterior");
      await auditar(tx, null, r.admin_id, "plataforma.sessao_reuso_token", { familiaId: r.familia_id });
      return null;
    }
    const manterConectado = r.manter_conectado !== false;
    const expiraEm = iso(agoraMs + prazoInatividade(manterConectado));
    const emitidoMs = Date.parse(r.token_emitido_em || r.ultimo_uso_em);
    // sem cascata: token anterior dentro da graça autentica sem
    // girar de novo (girar a cada uso do anterior fazia tela e serviço
    // alternarem tokens até um cair fora da graça e revogar a família).
    const deveRotacionar =
      opcoes.forcarRotacaoSemGraca === true ||
      (ehAtual && agoraMs - emitidoMs >= POLITICA_SESSAO.rotacaoTokenMs);
    let novoToken: string | undefined;
    if (deveRotacionar) {
      novoToken = novoTokenSessao();
      const graca = opcoes.forcarRotacaoSemGraca
        ? null
        : iso(agoraMs + POLITICA_SESSAO.gracaTokenAnteriorMs);
      const gracaAnterior2 = graca;
      await tx.query(
        `UPDATE plataforma_sessoes
            SET token_anterior2_hash = token_anterior_hash, anterior2_valido_ate = $6,
                token_anterior_hash = token_hash, anterior_valido_ate = $2,
                token_hash = $3, token_emitido_em = $4, ultimo_uso_em = $4, expira_em = $5
          WHERE id = $1`,
        [r.sessao_id, graca, hashToken(novoToken), iso(agoraMs), expiraEm, gracaAnterior2],
      );
    } else if (agoraMs - Date.parse(r.ultimo_uso_em) >= POLITICA_SESSAO.atualizarUsoMs) {
      await tx.query(
        "UPDATE plataforma_sessoes SET ultimo_uso_em = $2, expira_em = $3 WHERE id = $1",
        [r.sessao_id, iso(agoraMs), expiraEm],
      );
    }
    return {
      admin: { id: r.admin_id, nome: r.nome, login: r.login, senhaHash: r.senha_hash },
      sessaoId: r.sessao_id,
      familiaId: r.familia_id,
      manterConectado,
      expiraEm,
      novoToken,
    };
  });
}

export async function revogarSessaoPlataformaPorToken(
  pool: Consultavel,
  token: string,
  motivo = "logout",
): Promise<number> {
  if (!token) return 0;
  const { rows } = await pool.query(
    `UPDATE plataforma_sessoes SET revogada_em = $2, revogacao_motivo = $3
      WHERE revogada_em IS NULL
        AND (token_hash = $1 OR token_anterior_hash = $1 OR token_anterior2_hash = $1)
      RETURNING id`,
    [hashToken(token), agora(), motivo],
  );
  return rows.length;
}

export async function revogarSessoesPlataforma(
  pool: Consultavel,
  adminId: string,
  opcoes: { excetoFamiliaId?: string; motivo?: string } = {},
): Promise<number> {
  const { rows } = opcoes.excetoFamiliaId
    ? await pool.query(
        `UPDATE plataforma_sessoes SET revogada_em = $3, revogacao_motivo = $4
          WHERE admin_id = $1 AND familia_id <> $2 AND revogada_em IS NULL RETURNING id`,
        [adminId, opcoes.excetoFamiliaId, agora(), opcoes.motivo ?? "revogada"],
      )
    : await pool.query(
        `UPDATE plataforma_sessoes SET revogada_em = $2, revogacao_motivo = $3
          WHERE admin_id = $1 AND revogada_em IS NULL RETURNING id`,
        [adminId, agora(), opcoes.motivo ?? "revogada"],
      );
  return rows.length;
}

// ------------------------------------------------ gestão de lojas (plataforma)
export interface LojaPlataforma {
  id: string;
  nome: string;
  ativa: boolean;
  desativadaEm: string | null;
  desativadaPor: string | null;
  criadaEm: string;
  lat: number;
  lng: number;
  ifoodMerchantId: string | null;
  // Último erro da integração iFood (diagnóstico resumido, sem segredos).
  ifoodErroRecente: {
    em: string; operacao: string; statusHttp: number | null; mensagemSimples: string;
  } | null;
  totalMotoboys: number;
  assinatura: AssinaturaLoja;
  administradores: {
    id: string; nome: string; login: string; ativo: boolean; senhaTemporaria: boolean;
  }[];
}

// Só dados de gestão — nada de pedidos/faturamento das lojas.
export async function listarLojasPlataforma(pool: Consultavel): Promise<LojaPlataforma[]> {
  const lojas = (await pool.query("SELECT * FROM lojas ORDER BY criada_em")).rows;
  const admins = (
    await pool.query(
      "SELECT id, loja_id, nome, login, ativo, senha_temporaria FROM usuarios WHERE perfil = 'administrador' ORDER BY criado_em",
    )
  ).rows;
  const motoboys = (
    await pool.query("SELECT loja_id, COUNT(*) AS total FROM motoboys WHERE status_vinculo IN ('pendente','ativo','suspenso') GROUP BY loja_id")
  ).rows;
  const totalPorLoja = new Map(motoboys.map((m) => [m.loja_id, Number(m.total)]));
  // Erro mais recente de cada loja (indicador no painel da plataforma).
  const errosRecentes = new Map<string, LojaPlataforma["ifoodErroRecente"]>();
  try {
    const { rows: erros } = await pool.query(
      `SELECT loja_id, atualizado_em, operacao, status_http, mensagem_simples
         FROM ifood_erros_integracao
        WHERE loja_id IS NOT NULL
        ORDER BY atualizado_em DESC, criado_em DESC
        LIMIT 500`,
    );
    for (const e of erros) {
      if (errosRecentes.has(e.loja_id)) continue; // já é o mais recente dela
      errosRecentes.set(e.loja_id, {
        em: e.atualizado_em,
        operacao: e.operacao,
        statusHttp: e.status_http === null || e.status_http === undefined
          ? null : Number(e.status_http),
        mensagemSimples: e.mensagem_simples,
      });
    }
  } catch { /* tabela ainda não migrada em algum teste antigo: sem indicador */ }
  return lojas.map((l) => ({
    id: l.id,
    nome: l.nome,
    ativa: l.ativa !== false,
    desativadaEm: l.desativada_em ?? null,
    desativadaPor: l.desativada_por ?? null,
    criadaEm: l.criada_em,
    lat: l.lat,
    lng: l.lng,
    ifoodMerchantId: l.ifood_merchant_id ?? null,
    ifoodErroRecente: errosRecentes.get(l.id) ?? null,
    totalMotoboys: totalPorLoja.get(l.id) ?? 0,
    assinatura: statusAssinatura(l),
    administradores: admins
      .filter((a) => a.loja_id === l.id)
      .map((a) => ({
        id: a.id, nome: a.nome, login: a.login,
        ativo: a.ativo !== false, senhaTemporaria: a.senha_temporaria === true,
      })),
  }));
}

// Ativar/desativar loja. Desativar derruba as sessões da LOJA na hora;
// motoboy NÃO desloga (conta global): quem estava com ela ativa fica sem
// loja ativa, escolhe outra e segue; extrato dela continua consultável.
export async function definirLojaAtiva(
  pool: PoolMinimo,
  lojaId: string,
  ativa: boolean,
  autor: AdminPlataforma,
): Promise<{ encontrada: boolean; sessoesRevogadas: number }> {
  return emTransacao(pool, async (tx) => {
    const { rows } = await tx.query("SELECT id, nome FROM lojas WHERE id = $1 FOR UPDATE", [lojaId]);
    if (!rows.length) return { encontrada: false, sessoesRevogadas: 0 };
    await tx.query(
      "UPDATE lojas SET ativa = $2, desativada_em = $3, desativada_por = $4 WHERE id = $1",
      [lojaId, ativa, ativa ? null : agora(), ativa ? null : autor.nome],
    );
    let sessoesRevogadas = 0;
    if (!ativa) {
      const rev = await tx.query(
        `UPDATE sessoes SET revogada_em = $2, revogacao_motivo = 'loja_desativada'
          WHERE loja_id = $1 AND revogada_em IS NULL RETURNING id`,
        [lojaId, agora()],
      );
      sessoesRevogadas = rev.rows.length;
      await tx.query(
        `UPDATE contas_motoboy SET loja_ativa_id = NULL, loja_ativa_desde = NULL,
           atualizado_em = $2 WHERE loja_ativa_id = $1`,
        [lojaId, agora()],
      );
      await tx.query(
        `UPDATE motoboys SET ativo_hoje = false, status = 'offline', localizacao = NULL
          WHERE loja_id = $1`,
        [lojaId],
      );
    }
    await auditar(tx, lojaId, autor.id, ativa ? "plataforma.loja_reativada" : "plataforma.loja_desativada", {
      nomeLoja: rows[0].nome,
      sessoesRevogadas,
    });
    return { encontrada: true, sessoesRevogadas };
  });
}

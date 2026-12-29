// Repositório sessoes — refatoração etapa 11. Consultas movidas do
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
import { auditar } from "./login-auditoria.js";

export const POLITICA_SESSAO = {
  inatividadeManterConectadoMs: 30 * 24 * 3600_000,
  inatividadeSemManterMs: 12 * 3600_000,
  rotacaoTokenMs: 24 * 3600_000,
  // Janela em que o token anterior ainda é aceito SEM girar de novo
  //: cobre requisições simultâneas, resposta de rotação perdida
  // (rede caiu depois de o servidor girar) e o APK antigo, em que tela e
  // serviço de eventos guardavam o mesmo token em lugares diferentes —
  // girar a cada uso do anterior criava uma cascata que terminava em
  // revogação por "reuso" e login pedido a toda hora no aparelho
  // (reproduzido em teste). 24h = um ciclo de rotação: quem ficou com o
  // token anterior se recupera no uso seguinte dentro do dia; depois
  // disso, apresentar o token antigo = reuso suspeito e a família
  // inteira da sessão é revogada na hora. Tradeoff declarado: token
  // anterior roubado vale até 24h (como o atual vale 30 dias); logout,
  // troca de senha, bloqueio e desativação revogam tudo na hora.
  gracaTokenAnteriorMs: 24 * 3600_000,
  // ultimo_uso/expira só são regravados a cada 5 min (polling é de 8s).
  atualizarUsoMs: 5 * 60_000,
} as const;

export interface OpcoesNovaSessao {
  manterConectado?: boolean;
  aparelhoId?: string; // identificador estável do aparelho (guardado com hash)
  aparelhoNome?: string; // ex.: "APK do motoboy", "Painel da loja"
  // 'app' = sessão normal da tela; 'eventos' = sessão do serviço Android
  // de notificações, que SÓ pode aguardar eventos — separada da
  // tela para a rotação de um não derrubar o outro.
  escopo?: "app" | "eventos";
}

export interface SessaoCriada {
  sessaoId: string;
  familiaId: string;
  manterConectado: boolean;
  expiraEm: string;
}

export interface SessaoAutenticada {
  usuario: Usuario;
  contaMotoboyId?: string; // quando a sessão é da conta global do motoboy
  lojaAtivaId?: string; // loja ativa resolvida no servidor (motoboy)
  sessaoId: string;
  familiaId: string;
  manterConectado: boolean;
  expiraEm: string;
  ultimoUsoEm: string;
  autenticadoEm: string; // último login com senha nesta sessão
  escopo: "app" | "eventos";
  novoToken?: string; // presente quando houve rotação silenciosa
}

export const prazoInatividade = (manterConectado: boolean): number =>
  manterConectado
    ? POLITICA_SESSAO.inatividadeManterConectadoMs
    : POLITICA_SESSAO.inatividadeSemManterMs;

export const iso = (ms: number): string => new Date(ms).toISOString();
export async function criarSessao(
  pool: Consultavel,
  token: string,
  usuario: Usuario,
  opcoes: OpcoesNovaSessao = {},
): Promise<SessaoCriada> {
  if (usuario.perfil === "motoboy" && usuario.contaMotoboyId) {
    return criarSessaoContaMotoboy(pool, token, usuario.contaMotoboyId, opcoes);
  }
  const manterConectado = opcoes.manterConectado !== false;
  const agoraMs = Date.now();
  const expiraEm = iso(agoraMs + prazoInatividade(manterConectado));
  const sessaoId = novoId();
  await pool.query(
    `INSERT INTO sessoes (token_hash, usuario_id, loja_id, criada_em, expira_em, ultimo_uso_em,
       id, familia_id, manter_conectado, token_emitido_em, autenticado_em,
       aparelho_id_hash, aparelho_nome, escopo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      hashToken(token), usuario.id, usuario.lojaId, iso(agoraMs), expiraEm, iso(agoraMs),
      sessaoId, sessaoId, manterConectado, iso(agoraMs), iso(agoraMs),
      opcoes.aparelhoId ? hashToken(opcoes.aparelhoId) : null,
      opcoes.aparelhoNome?.slice(0, 80) || null,
      opcoes.escopo ?? "app",
    ],
  );
  return { sessaoId, familiaId: sessaoId, manterConectado, expiraEm };
}

// Sessão da conta global do motoboy: sem loja fixa — o contexto (loja
// ativa + vínculo) é resolvido no servidor a cada requisição. Loja
// desativada não desloga o motoboy: ele fica sem loja ativa e escolhe outra.
export async function criarSessaoContaMotoboy(
  pool: Consultavel,
  token: string,
  contaMotoboyId: string,
  opcoes: OpcoesNovaSessao = {},
): Promise<SessaoCriada> {
  const manterConectado = opcoes.manterConectado !== false;
  const agoraMs = Date.now();
  const expiraEm = iso(agoraMs + prazoInatividade(manterConectado));
  const sessaoId = novoId();
  await pool.query(
    `INSERT INTO sessoes (token_hash, usuario_id, loja_id, conta_motoboy_id,
       criada_em, expira_em, ultimo_uso_em, id, familia_id, manter_conectado,
       token_emitido_em, autenticado_em, aparelho_id_hash, aparelho_nome, escopo)
     VALUES ($1,NULL,NULL,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      hashToken(token), contaMotoboyId, iso(agoraMs), expiraEm, iso(agoraMs),
      sessaoId, sessaoId, manterConectado, iso(agoraMs), iso(agoraMs),
      opcoes.aparelhoId ? hashToken(opcoes.aparelhoId) : null,
      opcoes.aparelhoNome?.slice(0, 80) || null,
      opcoes.escopo ?? "app",
    ],
  );
  return { sessaoId, familiaId: sessaoId, manterConectado, expiraEm };
}

interface LinhaSessao {
  id: string;
  familia_id: string;
  manter_conectado: boolean;
  expira_em: string;
  ultimo_uso_em: string;
  token_emitido_em: string;
  autenticado_em: string;
  revogada_em: string | null;
  token_hash: string;
  token_anterior_hash: string | null;
  anterior_valido_ate: string | null;
  token_anterior2_hash: string | null;
  anterior2_valido_ate: string | null;
  usuario_id: string | null;
  loja_id: string | null;
  conta_motoboy_id: string | null;
  escopo?: string | null;
}

// Resolve o principal da sessão: usuário da loja (só administrador —
// despachante/motoboy antigos em `usuarios` não autenticam) ou conta
// global do motoboy (com loja ativa e vínculo resolvidos no servidor;
// nenhum endpoint aceita lojaId vindo do aplicativo como verdade).
async function resolverPrincipalSessao(
  tx: Consultavel,
  r: LinhaSessao,
): Promise<{ usuario: Usuario; contaMotoboyId?: string; lojaAtivaId?: string } | "revogar"> {
  if (r.conta_motoboy_id) {
    const conta = (
      await tx.query("SELECT * FROM contas_motoboy WHERE id = $1", [r.conta_motoboy_id])
    ).rows[0];
    if (!conta || conta.ativo === false || conta.bloqueado_em) return "revogar";
    let lojaAtivaId: string | undefined;
    let vinculoId: string | undefined;
    if (conta.loja_ativa_id) {
      const vinculo = (
        await tx.query(
          `SELECT m.id, m.status_vinculo, l.ativa AS loja_ativa
             FROM motoboys m JOIN lojas l ON l.id = m.loja_id
            WHERE m.conta_id = $1 AND m.loja_id = $2`,
          [conta.id, conta.loja_ativa_id],
        )
      ).rows[0];
      if (vinculo && vinculo.loja_ativa !== false &&
          ["ativo", "suspenso"].includes(vinculo.status_vinculo)) {
        lojaAtivaId = conta.loja_ativa_id;
        vinculoId = vinculo.id;
      }
    }
    return {
      contaMotoboyId: conta.id,
      lojaAtivaId,
      usuario: {
        id: conta.id,
        lojaId: lojaAtivaId ?? "",
        nome: conta.nome,
        login: conta.telefone,
        senhaHash: conta.senha_hash,
        perfil: "motoboy",
        motoboyId: vinculoId,
        contaMotoboyId: conta.id,
        ativo: true,
        senhaTemporaria: conta.senha_temporaria === true,
      },
    };
  }
  const u = (
    await tx.query(
      `SELECT u.*, l.ativa AS loja_ativa FROM usuarios u
         JOIN lojas l ON l.id = u.loja_id WHERE u.id = $1`,
      [r.usuario_id],
    )
  ).rows[0];
  if (!u || u.ativo === false || u.loja_ativa === false || u.perfil !== "administrador") {
    return "revogar";
  }
  return {
    usuario: {
      id: u.id,
      lojaId: u.loja_id,
      nome: u.nome,
      login: u.login,
      senhaHash: u.senha_hash,
      perfil: u.perfil,
      ativo: true,
      senhaTemporaria: u.senha_temporaria === true,
    },
  };
}

// Autentica e, de quebra, renova: desliza a expiração por inatividade e
// gira o token 1x/dia (devolvendo o novo para o cliente guardar). Token
// anterior só vale na janela de graça; depois dela, reuso derruba a sessão.
export async function autenticarSessao(
  pool: PoolMinimo,
  token: string,
  agoraMs: number = Date.now(),
  opcoes: { forcarRotacaoSemGraca?: boolean } = {},
): Promise<SessaoAutenticada | null> {
  if (!token) return null;
  const hash = hashToken(token);
  const buscar = async (tx: Consultavel): Promise<LinhaSessao | undefined> =>
    (
      await tx.query(
        `SELECT * FROM sessoes
          WHERE token_hash = $1 OR token_anterior_hash = $1 OR token_anterior2_hash = $1`,
        [hash],
      )
    ).rows[0] as LinhaSessao | undefined;
  // Caminho rápido (refresh de 8s): sessão válida, token atual, sem
  // rotação/deslize devidos = leitura simples, sem transação. Qualquer
  // ação cai no caminho transacional, que relê com trava e decide de novo.
  if (!opcoes.forcarRotacaoSemGraca) {
    const r = await buscar(pool);
    if (!r || r.revogada_em) return null;
    const emitidoMs = Date.parse(r.token_emitido_em || r.ultimo_uso_em);
    const semAcao =
      Date.parse(r.expira_em) > agoraMs &&
      r.token_hash === hash &&
      agoraMs - emitidoMs < POLITICA_SESSAO.rotacaoTokenMs &&
      agoraMs - Date.parse(r.ultimo_uso_em) < POLITICA_SESSAO.atualizarUsoMs;
    if (semAcao) {
      const principal = await resolverPrincipalSessao(pool, r);
      if (principal === "revogar") {
        // Principal inválido (desativado/perfil eliminado): revoga já.
        await pool.query(
          "UPDATE sessoes SET revogada_em = $2, revogacao_motivo = 'principal_invalido' WHERE id = $1 AND revogada_em IS NULL",
          [r.id, iso(agoraMs)],
        );
        return null;
      }
      return {
        ...principal,
        sessaoId: r.id,
        familiaId: r.familia_id,
        manterConectado: r.manter_conectado !== false,
        expiraEm: r.expira_em,
        ultimoUsoEm: iso(agoraMs),
        autenticadoEm: r.autenticado_em,
        escopo: r.escopo === "eventos" ? "eventos" : "app",
      };
    }
  }
  return emTransacao(pool, async (tx) => {
    await tx.query(
      `SELECT id FROM sessoes
        WHERE token_hash = $1 OR token_anterior_hash = $1 OR token_anterior2_hash = $1
        FOR UPDATE`,
      [hash],
    );
    const r = await buscar(tx);
    if (!r || r.revogada_em) return null;
    const revogar = async (motivo: string) => {
      await tx.query(
        "UPDATE sessoes SET revogada_em = $2, revogacao_motivo = $3 WHERE id = $1 AND revogada_em IS NULL",
        [r.id, iso(agoraMs), motivo],
      );
    };
    const principal = await resolverPrincipalSessao(tx, r);
    if (principal === "revogar") {
      await revogar("principal_invalido");
      return null;
    }
    if (Date.parse(r.expira_em) <= agoraMs) {
      await revogar("expirada_inatividade");
      return null;
    }
    const ehAtual = r.token_hash === hash;
    const ehAnterior = !ehAtual && r.token_anterior_hash === hash;
    const ehAnterior2 = !ehAtual && !ehAnterior && r.token_anterior2_hash === hash;
    const gracaAte = ehAnterior
      ? r.anterior_valido_ate
      : ehAnterior2
        ? r.anterior2_valido_ate
        : null;
    if (!ehAtual && !gracaAte) return null;
    if (!ehAtual && Date.parse(gracaAte!) <= agoraMs) {
      await revogar("reuso_token_anterior");
      await auditar(tx, r.loja_id, r.usuario_id ?? r.conta_motoboy_id, "sessao.reuso_token", {
        familiaId: r.familia_id,
      });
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
        `UPDATE sessoes
            SET token_anterior2_hash = token_anterior_hash,
                anterior2_valido_ate = $6,
                token_anterior_hash = token_hash,
                anterior_valido_ate = $2,
                token_hash = $3,
                token_emitido_em = $4,
                ultimo_uso_em = $4,
                expira_em = $5
          WHERE id = $1`,
        [r.id, graca, hashToken(novoToken), iso(agoraMs), expiraEm, gracaAnterior2],
      );
    } else if (agoraMs - Date.parse(r.ultimo_uso_em) >= POLITICA_SESSAO.atualizarUsoMs) {
      await tx.query(
        "UPDATE sessoes SET ultimo_uso_em = $2, expira_em = $3 WHERE id = $1",
        [r.id, iso(agoraMs), expiraEm],
      );
    }
    return {
      ...principal,
      sessaoId: r.id,
      familiaId: r.familia_id,
      manterConectado,
      expiraEm,
      ultimoUsoEm: iso(agoraMs),
      autenticadoEm: r.autenticado_em,
      escopo: r.escopo === "eventos" ? "eventos" : "app",
      novoToken,
    };
  });
}

export async function revogarSessaoPorToken(
  pool: Consultavel,
  token: string,
  motivo = "logout",
): Promise<number> {
  if (!token) return 0;
  const hash = hashToken(token);
  const { rows } = await pool.query(
    `UPDATE sessoes SET revogada_em = $2, revogacao_motivo = $3
      WHERE revogada_em IS NULL
        AND (token_hash = $1 OR token_anterior_hash = $1 OR token_anterior2_hash = $1)
      RETURNING id`,
    [hash, agora(), motivo],
  );
  return rows.length;
}

export async function revogarSessoesDoUsuario(
  pool: Consultavel,
  usuarioId: string,
  opcoes: { excetoFamiliaId?: string; motivo?: string } = {},
): Promise<number> {
  const { rows } = opcoes.excetoFamiliaId
    ? await pool.query(
        `UPDATE sessoes SET revogada_em = $3, revogacao_motivo = $4
          WHERE (usuario_id = $1 OR conta_motoboy_id = $1) AND familia_id <> $2 AND revogada_em IS NULL
          RETURNING id`,
        [usuarioId, opcoes.excetoFamiliaId, agora(), opcoes.motivo ?? "revogada"],
      )
    : await pool.query(
        `UPDATE sessoes SET revogada_em = $2, revogacao_motivo = $3
          WHERE (usuario_id = $1 OR conta_motoboy_id = $1) AND revogada_em IS NULL
          RETURNING id`,
        [usuarioId, agora(), opcoes.motivo ?? "revogada"],
      );
  return rows.length;
}

// Revoga só as sessões do serviço de eventos (escopo 'eventos') do
// usuário/conta: ao emitir uma nova para o aparelho e no logout da tela
// (o serviço não pode continuar notificando depois do sair).
export async function revogarSessoesEventosDoUsuario(
  pool: Consultavel,
  usuarioId: string,
  motivo = "servico_eventos_revogado",
): Promise<number> {
  const { rows } = await pool.query(
    `UPDATE sessoes SET revogada_em = $2, revogacao_motivo = $3
      WHERE (usuario_id = $1 OR conta_motoboy_id = $1)
        AND escopo = 'eventos' AND revogada_em IS NULL
      RETURNING id`,
    [usuarioId, agora(), motivo],
  );
  return rows.length;
}

// ------------------------------------------------- mensagens ao suporte
// Motoboy bloqueado pela plataforma escreve ao suporte sem sessão: o
// login com senha correta devolve um token de suporte de vida curta
// (hash guardado na conta) e a mensagem fica registrada para o
// administrador ver no painel (quem enviou e quando).
export interface MensagemSuporte {
  id: string;
  contaMotoboyId: string;
  nome: string;
  telefone: string;
  texto: string;
  criadaEm: string;
  lidaEm?: string;
  lidaPor?: string;
  contaBloqueada: boolean;
}

export async function registrarMensagemSuporte(
  pool: Consultavel,
  contaMotoboyId: string,
  texto: string,
): Promise<string> {
  const id = novoId();
  await pool.query(
    `INSERT INTO mensagens_suporte (id, conta_motoboy_id, texto, criada_em)
     VALUES ($1,$2,$3,$4)`,
    [id, contaMotoboyId, texto, agora()],
  );
  return id;
}

export async function listarMensagensSuporte(
  pool: Consultavel,
  limite = 100,
): Promise<MensagemSuporte[]> {
  const { rows } = await pool.query(
    `SELECT ms.id, ms.conta_motoboy_id, ms.texto, ms.criada_em,
            ms.lida_em, ms.lida_por, c.nome, c.telefone, c.bloqueado_em
       FROM mensagens_suporte ms
       JOIN contas_motoboy c ON c.id = ms.conta_motoboy_id
      ORDER BY ms.criada_em DESC LIMIT $1`,
    [Math.max(1, Math.min(500, limite))],
  );
  return rows.map((r) => ({
    id: r.id,
    contaMotoboyId: r.conta_motoboy_id,
    nome: r.nome,
    telefone: r.telefone,
    texto: r.texto,
    criadaEm: r.criada_em,
    lidaEm: r.lida_em ?? undefined,
    lidaPor: r.lida_por ?? undefined,
    contaBloqueada: Boolean(r.bloqueado_em),
  }));
}

export interface SessaoPublica {
  id: string;
  familiaId: string;
  usuarioId: string;
  manterConectado: boolean;
  aparelhoNome: string | null;
  criadaEm: string;
  ultimoUsoEm: string;
  expiraEm: string;
  autenticadoEm: string;
}

// Sessões ativas da loja (para o administrador ver/encerrar). Nunca expõe
// token nem hash.
export async function listarSessoesDaLoja(
  pool: Consultavel,
  lojaId: string,
): Promise<SessaoPublica[]> {
  const { rows } = await pool.query(
    `SELECT id, familia_id, usuario_id, manter_conectado, aparelho_nome,
            criada_em, ultimo_uso_em, expira_em, autenticado_em
       FROM sessoes
      WHERE loja_id = $1 AND revogada_em IS NULL AND expira_em > $2
      ORDER BY ultimo_uso_em DESC`,
    [lojaId, agora()],
  );
  return rows.map((r) => ({
    id: r.id,
    familiaId: r.familia_id,
    usuarioId: r.usuario_id,
    manterConectado: r.manter_conectado !== false,
    aparelhoNome: r.aparelho_nome ?? null,
    criadaEm: r.criada_em,
    ultimoUsoEm: r.ultimo_uso_em,
    expiraEm: r.expira_em,
    autenticadoEm: r.autenticado_em,
  }));
}


// ------------------------------------------------- bloqueio de login

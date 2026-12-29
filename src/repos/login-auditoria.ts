// Repositório login-auditoria — refatoração etapa 11. Consultas movidas do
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
import type { Consultavel } from "./nucleo.js";

const MAX_FALHAS = 5;
const BLOQUEIO_MS = 15 * 60_000;

export async function loginBloqueado(
  pool: Consultavel,
  login: string,
  ip: string,
): Promise<boolean> {
  const { rows } = await pool.query(
    "SELECT bloqueado_ate FROM login_falhas WHERE login = $1 AND ip = $2",
    [login, ip],
  );
  const ate = rows[0]?.bloqueado_ate;
  if (ate && ate <= agora()) {
    // Bloqueio vencido: zera o contador. Sem isto, a primeira falha
    // depois do vencimento somava nas tentativas antigas e rebloqueava
    // na hora, sem as novas tentativas a que o usuário tem direito.
    await pool.query(
      `UPDATE login_falhas SET tentativas = 0, bloqueado_ate = NULL
        WHERE login = $1 AND ip = $2 AND bloqueado_ate IS NOT NULL AND bloqueado_ate <= $3`,
      [login, ip, agora()],
    );
    return false;
  }
  return Boolean(ate && ate > agora());
}

export async function registrarFalhaLogin(
  pool: Consultavel,
  login: string,
  ip: string,
): Promise<void> {
  // Incremento atômico no banco: falhas simultâneas não se perdem numa
  // leitura-e-escrita (que subcontava e adiava o bloqueio). Bloqueio já
  // vencido recomeça a contagem do 1 (mesma regra de loginBloqueado,
  // para o caminho que registra falha sem consultar o bloqueio antes).
  const bloqueadoAte = new Date(Date.now() + BLOQUEIO_MS).toISOString();
  await pool.query(
    `INSERT INTO login_falhas (login, ip, tentativas, bloqueado_ate, atualizado_em)
     VALUES ($1,$2,1,NULL,$3)
     ON CONFLICT (login, ip) DO UPDATE SET
       tentativas = CASE
         WHEN login_falhas.bloqueado_ate IS NOT NULL AND login_falhas.bloqueado_ate <= $3
         THEN 1 ELSE login_falhas.tentativas + 1 END,
       bloqueado_ate = CASE
         WHEN login_falhas.bloqueado_ate IS NOT NULL AND login_falhas.bloqueado_ate <= $3
         THEN NULL ELSE login_falhas.bloqueado_ate END,
       atualizado_em = $3`,
    [login, ip, agora()],
  );
  await pool.query(
    `UPDATE login_falhas SET bloqueado_ate = $3
      WHERE login = $1 AND ip = $2 AND tentativas >= $4`,
    [login, ip, bloqueadoAte, MAX_FALHAS],
  );
}

export const limparFalhasLogin = (pool: Consultavel, login: string, ip: string) =>
  pool.query("DELETE FROM login_falhas WHERE login = $1 AND ip = $2", [login, ip]);

// Atraso progressivo POR CONTA (Fase 4 P1-2): falhas de qualquer IP
// somam na conta; a próxima tentativa espera um atraso crescente
// (teto curto), mas NUNCA há lockout permanente por conta — o dono
// com a senha certa entra depois do atraso. Contador persistido
// (login_atraso_conta): deploy não zera. O bloqueio login+IP de 15min
// acima continua valendo em paralelo.
export function atrasoLoginContaMs(falhas: number): number {
  const base = Number(process.env.ROTACERTA_LOGIN_ATRASO_BASE_MS ?? 1000);
  const baseValida = Number.isFinite(base) && base >= 0 ? base : 1000;
  if (falhas < 3) return 0;
  // 3 falhas: 1x base; dobra a cada falha, teto de 30x base (30s no
  // padrão). Terceiro atrasando o dono é minutos no pior caso somado
  // ao bloqueio por IP, nunca trava definitiva.
  return Math.min(30 * baseValida, baseValida * 2 ** (falhas - 3));
}
export async function falhasContaLogin(
  pool: Consultavel, login: string,
): Promise<number> {
  const { rows } = await pool.query(
    "SELECT falhas, ultimo_erro_em FROM login_atraso_conta WHERE login = $1",
    [login],
  );
  const r = rows[0];
  if (!r) return 0;
  // Falha velha (>1h sem novo erro) não atrasa mais ninguém.
  if (r.ultimo_erro_em && Date.parse(r.ultimo_erro_em) < Date.now() - 3600_000) {
    await pool.query("DELETE FROM login_atraso_conta WHERE login = $1", [login]);
    return 0;
  }
  return Number(r.falhas) || 0;
}
export async function registrarFalhaContaLogin(
  pool: Consultavel, login: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO login_atraso_conta (login, falhas, ultimo_erro_em, atualizado_em)
     VALUES ($1, 1, $2, $2)
     ON CONFLICT (login) DO UPDATE SET
       falhas = CASE
         WHEN login_atraso_conta.ultimo_erro_em IS NOT NULL
          AND login_atraso_conta.ultimo_erro_em < $3 THEN 1
         ELSE login_atraso_conta.falhas + 1 END,
       ultimo_erro_em = $2, atualizado_em = $2`,
    [login, agora(), new Date(Date.now() - 3600_000).toISOString()],
  );
}
export const limparFalhasContaLogin = (pool: Consultavel, login: string) =>
  pool.query("DELETE FROM login_atraso_conta WHERE login = $1", [login]);

// Reserva atômica da tentativa ANTES de verificar a senha (v1.29 N6):
// incrementa e devolve a contagem numa operação só — N tentativas
// paralelas (vários IPs) recebem contagens distintas e o atraso
// progressivo cresce para cada uma, em vez de todas lerem o mesmo
// contador e verificarem sem atraso. Sucesso limpa o contador
// (limparFalhasContaLogin); falha NÃO incrementa de novo (a reserva
// já contou). Sem lockout permanente: só atraso com teto.
export async function reservarTentativaContaLogin(
  pool: Consultavel, login: string,
): Promise<number> {
  const { rows } = await pool.query(
    `INSERT INTO login_atraso_conta (login, falhas, ultimo_erro_em, atualizado_em)
     VALUES ($1, 1, $2, $2)
     ON CONFLICT (login) DO UPDATE SET
       falhas = CASE
         WHEN login_atraso_conta.ultimo_erro_em IS NOT NULL
          AND login_atraso_conta.ultimo_erro_em < $3 THEN 1
         ELSE login_atraso_conta.falhas + 1 END,
       ultimo_erro_em = $2, atualizado_em = $2
     RETURNING falhas`,
    [login, agora(), new Date(Date.now() - 3600_000).toISOString()],
  );
  return Number(rows[0]?.falhas) || 1;
}

// ------------------------------------------------------------- auditoria
// Trilha de ações sensíveis, SEM dados sensíveis no detalhe (nada de senha,
// token, CPF, localizador ou código do cliente).
// anti-burla (só sinal): mesma conta ativa em 2+ aparelhos ou
// mesmo aparelho com 2+ contas de motoboy (sessões vivas, uso em 7 dias).
export async function sinalAparelhosConta(
  pool: Consultavel, contaMotoboyId: string,
): Promise<{ aparelhos: number; contasNoAparelho: number }> {
  const desde = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
  const { rows } = await pool.query(
    `SELECT COUNT(DISTINCT aparelho_id_hash) AS aparelhos FROM sessoes
      WHERE conta_motoboy_id = $1 AND aparelho_id_hash IS NOT NULL
        AND ultimo_uso_em >= $2 AND expira_em > $3`,
    [contaMotoboyId, desde, agora()],
  );
  const { rows: rows2 } = await pool.query(
    `SELECT COUNT(DISTINCT s2.conta_motoboy_id) AS contas FROM sessoes s1
       JOIN sessoes s2 ON s2.aparelho_id_hash = s1.aparelho_id_hash
      WHERE s1.conta_motoboy_id = $1 AND s1.aparelho_id_hash IS NOT NULL
        AND s2.conta_motoboy_id IS NOT NULL AND s2.ultimo_uso_em >= $2
        AND s2.expira_em > $3`,
    [contaMotoboyId, desde, agora()],
  );
  return { aparelhos: Number(rows[0]?.aparelhos ?? 0), contasNoAparelho: Number(rows2[0]?.contas ?? 0) };
}

// A auditoria nunca grava segredo — e isso é garantia DESTE ponto de
// escrita, não convenção de cada chamador: chave que nomeia segredo
// (senha/token/CPF/localizador/código do cliente ou de devolução...)
// sai redigida, recursivamente, e texto livre perde padrões óbvios
// (URL do banco, "senha=...", Bearer ..., CPF formatado). Código do
// PEDIDO (pedidoCodigo/code) não é segredo e continua registrado.
const CHAVES_SEGREDO_AUDITORIA =
  /(senha|password|token|segredo|secret|cpf|localizador|authorization|cookie|apikey|privatekey|chaveprivada|codigocliente|codigodevolucao|codigovinculo|codigoidentificador|codigosuporte|credencial)/;

function sanitizarTextoAuditoria(texto: string): string {
  return texto
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[url-do-banco-redigida]")
    .replace(/\b(password|senha|token|secret|authorization)\b\s*[:=]\s*[^\s,;]+/gi, "$1=[redigido]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redigido]")
    .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, "[cpf-redigido]");
}

export function sanitizarDetalheAuditoria(valor: unknown): unknown {
  if (typeof valor === "string") return sanitizarTextoAuditoria(valor);
  if (Array.isArray(valor)) return valor.map(sanitizarDetalheAuditoria);
  if (valor && typeof valor === "object") {
    const saida: Record<string, unknown> = {};
    for (const [chave, v] of Object.entries(valor as Record<string, unknown>)) {
      const normalizada = chave.toLowerCase().replace(/[^a-z0-9]/g, "");
      saida[chave] = CHAVES_SEGREDO_AUDITORIA.test(normalizada)
        ? "[redigido]"
        : sanitizarDetalheAuditoria(v);
    }
    return saida;
  }
  return valor;
}

export async function auditar(
  tx: Consultavel,
  lojaId: string | null,
  usuarioId: string | null,
  acao: string,
  detalhe: Record<string, unknown> = {},
): Promise<void> {
  await tx.query(
    "INSERT INTO auditoria (id, loja_id, usuario_id, acao, detalhe, criado_em) VALUES ($1,$2,$3,$4,$5,$6)",
    [novoId(), lojaId, usuarioId, acao, JSON.stringify(sanitizarDetalheAuditoria(detalhe)), agora()],
  );
}

// ------------------------------------------- aceite de documentos (LGPD)
// Registro imutável por pessoa+versão: repetir o aceite da mesma
// versão não duplica nem muda o horário original (ON CONFLICT DO
// NOTHING nos índices únicos parciais da migração 23).
export interface AceiteDocumentos {
  perfil: "loja" | "motoboy";
  usuarioId?: string | null;
  lojaId?: string | null;
  contaMotoboyId?: string | null;
  versao: string;
  hashDocumentos: string;
  ipHash?: string | null;
}
export async function registrarAceiteDocumentos(
  tx: Consultavel, aceite: AceiteDocumentos,
): Promise<void> {
  await tx.query(
    `INSERT INTO aceites_documentos
       (id, perfil, usuario_id, loja_id, conta_motoboy_id, versao,
        hash_documentos, ip_hash, aceito_em)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT DO NOTHING`,
    [novoId(), aceite.perfil, aceite.usuarioId ?? null,
     aceite.lojaId ?? null, aceite.contaMotoboyId ?? null,
     aceite.versao, aceite.hashDocumentos, aceite.ipHash ?? null, agora()],
  );
}
export async function aceitouDocumentos(
  pool: Consultavel,
  quem: { usuarioId?: string | null; contaMotoboyId?: string | null },
  versao: string,
  // v1.29 E: conferência por versão+HASH. Preencher a identificação
  // legal muda o texto e o hash — quem aceitou o texto com marcador
  // é consultado de novo automaticamente, sem bump manual de versão.
  hashDocumentos?: string,
): Promise<boolean> {
  const filtroHash = hashDocumentos ? " AND hash_documentos = $3" : "";
  const paramsHash = hashDocumentos ? [hashDocumentos] : [];
  if (quem.contaMotoboyId) {
    const { rows } = await pool.query(
      `SELECT 1 FROM aceites_documentos WHERE conta_motoboy_id = $1 AND versao = $2${filtroHash} LIMIT 1`,
      [quem.contaMotoboyId, versao, ...paramsHash],
    );
    if (rows.length) return true;
  }
  if (quem.usuarioId) {
    const { rows } = await pool.query(
      `SELECT 1 FROM aceites_documentos WHERE usuario_id = $1 AND versao = $2${filtroHash} LIMIT 1`,
      [quem.usuarioId, versao, ...paramsHash],
    );
    if (rows.length) return true;
  }
  return false;
}

// Usuários da loja por consulta pontual (v1.29 N10 barato): /api/usuarios
// não carrega o histórico inteiro da loja só para listar usuários.

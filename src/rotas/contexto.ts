// Contextos explícitos das rotas — refatoração etapa 10.
// O gate (sessão, CSRF, corpo, aceite, pausa) continua montado no
// server.ts, na posição atual da cadeia sequencial; cada domínio
// recebe o contexto pronto e devolve true se respondeu. Ordem das
// checagens é comportamento e não muda ao mover de arquivo.
import type { IncomingMessage, ServerResponse } from "node:http";
import type * as db from "../db.js";
import type { SincronizadorIfood } from "../ifood/ingestao.js";
import type { Limitador } from "../seguranca.js";
import type { Banco, Usuario } from "../tipos.js";

export interface ContextoBase {
  req: IncomingMessage;
  res: ServerResponse;
  metodo: string;
  caminho: string;
  url: URL;
  ip: string;
  pool: db.PoolMinimo;
  sincronizador: SincronizadorIfood;
  limites: Record<string, Limitador>;
  aceitesConfirmados: Set<string>;
  processarDesvinculosSeDevido: () => Promise<void>;
}

export interface ContextoAutenticado extends ContextoBase {
  rota: string;
  corpo: Record<string, unknown>;
  usuario: Usuario;
  ehLoja: boolean;
  ehAdmin: boolean;
  lojaId: string;
  contaMotoboyId: string | null | undefined;
  documentosLegais: Record<string, unknown>;
  assinaturaAtual: any;
  assinaturaIndisponivel: boolean;
  sessao: any;
  tokenAtual: string;
  viaCookie: boolean;
  chaveAceite: string;
  naLoja: <T>(fn: (b: Banco, tx: db.Consultavel) => Promise<T> | T, gravar?: boolean) => Promise<T>;
  fecharDevolucoesVencidas: (idLoja: string) => Promise<void>;
  avisarIfood: (acao: string, chamada: () => Promise<unknown>) => Promise<boolean>;
  avisarIfoodEmSegundoPlano: (acao: string, chamada: () => Promise<unknown>) => void;
  confirmarSenhaAdmin: () => Promise<void>;
}

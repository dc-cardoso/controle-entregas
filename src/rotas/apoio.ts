import {
  ErroValidacao, cifrar, cpfValido, erroDataEncryptionKey,
  MARCADOR_ILEGIVEL, decifrarOuIlegivel, decifrarResultado,
  gerarCodigoMotoboy, hashSensivel, hashIpAceite, hashesSensivel,
  hashSenhaDesatualizado, HASH_DUMMY, Limitador, assinaturaValida,
  corpoObjeto, gerarSenhaTemporaria, hashSenhaAsync, hashToken,
  listaIdsValida, novoTokenSessao, numeroValido, opcaoValida,
  senhaAceitavel, textoValido, verificarSenhaAsync,
} from "../seguranca.js";
// Apoio compartilhado das rotas — refatoração etapa 10.
//
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as dom from "../dominio.js";
import * as db from "../db.js";
import * as mb from "../motoboys.js";
import {
  DOCUMENTOS_VERSAO, htmlPrivacidade, htmlTermos, infoDocumentos,
} from "../documentos-legais.js";
import { gerarPdfExtratoGeral, totaisExtrato, type LinhaExtratoGeral } from "../extrato-pdf.js";
import {
  ErroIfood,
  erroCodigoEntregaRecusado,
  ifoodLigado,
  listarLojasAutorizadasIfood,
  solicitarCodigoVinculoIfood,
  statusIntegracaoIfood,
  testarConexaoIfood,
  trocarCodigoAutorizacaoIfood,
} from "../ifood/cliente.js";
import {
  confirmarEntregaDaLoja,
  despacharDaLoja,
  esquecerTokenLoja,
  guardarAccessTokenLoja,
  marcarProntoDaLoja,
  detalhesPedidoDaLoja,
  tokenDaLoja,
} from "../ifood/conexao.js";
import {
  criarSincronizadorIfood,
  processarEventoIfood,
  type SincronizadorIfood,
} from "../ifood/ingestao.js";
import {
  mensagemSimplesErroIfood,
  registrarErroIfood,
  registrarErroManualIfood,
} from "../ifood/diagnostico.js";
import { avancarLogistica, avancarLogisticaEmSegundoPlano } from "../ifood/logistica.js";
import type { Banco, Usuario } from "../tipos.js";
import { aguardarEventos, publicarEvento, publicarEventoAssinatura } from "../eventos.js";
import {
  aplicarPausasAutomaticas,
  assinaturaDaLoja,
  configurarPausaAutomatica,
  historicoPagamentos,
  pausarServico,
  reativarServico,
  registrarPagamentoERenovar,
} from "../assinatura.js";
import {
  extratoPagamentosPlataforma,
  gerarPdfExtratoPagamentos,
  gerarXlsxExtratoPagamentos,
  rotasPorLojaPlataforma,
} from "../relatorios-plataforma.js";
import {
  dadosExportacaoMotoboys,
  gerarPdfMotoboys,
  gerarXlsxMotoboys,
} from "../exportacao-motoboys.js";
import { agora, logErroSanitizado, mascararCpf, novoId } from "../util.js";
import {
  PRODUCAO, VERSAO_APLICACAO, aceitaGzip, lerCorpoBruto, pastaWeb, aplicarHeadersSeguranca,
  ErroHttp, ipDaRequisicao, lerCorpo, responder, servirComum,
  servirHtml, servirTela, servirVendor,
} from "../http/infra.js";
import {
  cadastroPublicoLojasAberto, chaveFalhaLogin, comHistorico,
  definirCookieSessao, limparCookieSessao, loginTelefoneComLetras,
  lojaTrabalhada, motoboyPublico, pedidoParaLoja, pedidoParaMotoboy,
  senhaTemporariaDigitada, solicitacaoRecente, tokenDaRequisicao,
  ultimosPorMotoboy, urlPublica, usuarioPublico,
} from "../http/visoes.js";

// Pausa automática aplicada + aviso imediato: quem aplica a
// pausa (leitura, timer do servidor) avisa loja e motoboys na hora pelo
// canal de eventos — ninguém espera o polling de 8s para refletir.
export async function aplicarPausasComEvento(
  pool: Parameters<typeof aplicarPausasAutomaticas>[0],
  lojaId?: string,
): Promise<{ aplicadas: string[]; erro: boolean }> {
  // P2-8: falha ao aplicar pausa automática NÃO é engolida —
  // loga sanitizado e sinaliza erro para quem chama falhar fechado
  // (loja vencida além da carência não opera por falha transitória).
  let aplicadas: string[];
  try {
    aplicadas = await aplicarPausasAutomaticas(pool, lojaId);
  } catch (e) {
    logErroSanitizado("aplicar pausas automáticas", e);
    return { aplicadas: [], erro: true };
  }
  for (const id of aplicadas) {
    publicarEventoAssinatura(
      id,
      "Serviço pausado",
      "Favor entrar em contato com o administrador do RotaCerta para reativar.",
    );
  }
  return { aplicadas, erro: false };
}

// P2-8: ler a assinatura falhando fechado. Antes, erro na query
// virava null e a operação seguia como se a loja não estivesse pausada.
// Quem chama decide: operação nova recusa; extrato/rota já despachada
// continuam (regra da pausa).
export async function lerAssinaturaFalhaFechada(
  pool: db.PoolMinimo,
  lojaId: string,
  contexto: string,
): Promise<{ assinatura: Awaited<ReturnType<typeof assinaturaDaLoja>>; erro: boolean }> {
  try {
    return { assinatura: await assinaturaDaLoja(pool, lojaId), erro: false };
  } catch (e) {
    logErroSanitizado(contexto, e);
    return { assinatura: null, erro: true };
  }
}

// Em produção, segredos fracos/ausentes impedem a subida (falhar fechado).
// Cadastro duplicado (Fase 4 P2-4): resposta genérica e indistinguível
// — não confirma se e-mail/telefone/CPF/merchantId já tem conta.
// Quem já tem conta recebe o caminho útil (login/recuperação) sem a
// confirmação; quem errou o dado confere e tenta de novo. O hash
// descartável iguala o tempo ao do cadastro que prossegue.
export const ERRO_CADASTRO_GENERICO =
  "Não foi possível concluir o cadastro com os dados informados. " +
  "Se você já tem conta, faça login ou use a recuperação de acesso; " +
  "se não tem, confira os dados e tente novamente.";
export async function recusarCadastroGenerico(
  res: ServerResponse, senhaParaTempo: string,
): Promise<void> {
  await hashSenhaAsync(senhaParaTempo || "tempo-constante-123").catch(() => "");
  responder(res, 409, { erro: ERRO_CADASTRO_GENERICO });
}


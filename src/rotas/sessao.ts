// Rotas: sessao — refatoração etapa 10. Código movido do handler
// único sem mudar método, caminho, status, corpo nem ordem.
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

import {
  ErroValidacao, cifrar, cpfValido, erroDataEncryptionKey,
  MARCADOR_ILEGIVEL, decifrarOuIlegivel, decifrarResultado,
  gerarCodigoMotoboy, hashSensivel, hashIpAceite, hashesSensivel,
  hashSenhaDesatualizado, HASH_DUMMY, Limitador, assinaturaValida,
  corpoObjeto, gerarSenhaTemporaria, hashSenhaAsync, hashToken,
  listaIdsValida, novoTokenSessao, numeroValido, opcaoValida,
  senhaAceitavel, textoValido, verificarSenhaAsync,
} from "../seguranca.js";
import type { ContextoAutenticado, ContextoBase } from "./contexto.js";
import { aplicarPausasComEvento, lerAssinaturaFalhaFechada, recusarCadastroGenerico, ERRO_CADASTRO_GENERICO } from "./apoio.js";

export async function rotasSessao(ctx: ContextoAutenticado): Promise<boolean> {
  const { req, res, metodo, caminho, url, ip, pool, sincronizador,
    aceitesConfirmados, processarDesvinculosSeDevido } = ctx;
  const { limiteGeral, limiteGeralIp, limiteWebhook, limiteLogin,
    limiteLoginIp, limiteCadastro, limiteIfoodIniciar,
    limiteIfoodConcluir, limiteAtualizarPedidos,
    limiteConfirmacaoSenha, limiteCodigoDevolucao, limiteConvite,
    limiteCadastroMotoboy, limiteSuporte } = ctx.limites;
  const { rota, corpo, usuario, ehLoja, ehAdmin, lojaId,
    contaMotoboyId, documentosLegais, assinaturaAtual,
    assinaturaIndisponivel, sessao, naLoja, fecharDevolucoesVencidas,
    avisarIfood, avisarIfoodEmSegundoPlano, confirmarSenhaAdmin,
    tokenAtual, viaCookie, chaveAceite } = ctx;
// Sessão própria do serviço Android de eventos: a tela
// (já autenticada) pede um token de escopo 'eventos' para o
// serviço de notificações. Antes o serviço guardava o MESMO
// token da tela em outro lugar e a rotação de um revogava a
// família inteira por "reuso" — login pedido a toda hora.
// Emitir uma nova revoga as anteriores do mesmo usuário/conta.
if (metodo === "POST" && rota === "/api/sessao/servico-eventos") {
  await db.revogarSessoesEventosDoUsuario(pool, usuario.id,
    "servico_eventos_substituido");
  const tokenServico = novoTokenSessao();
  const opcoesServico = {
    manterConectado: sessao.manterConectado,
    escopo: "eventos" as const,
    aparelhoId: typeof corpo.aparelhoId === "string"
      ? corpo.aparelhoId.slice(0, 128) : undefined,
    aparelhoNome: "Serviço de notificações",
  };
  const criada = contaMotoboyId
    ? await db.criarSessaoContaMotoboy(pool, tokenServico, contaMotoboyId, opcoesServico)
    : await db.criarSessao(pool, tokenServico, usuario, opcoesServico);
  return responder(res, 200, { token: tokenServico, expiraEm: criada.expiraEm });
}
// ---- eventos em tempo real (long-poll) ----
// Responde na hora quando surge chat/despacho/pedido/financeiro
// para este usuário; sem evento, segura até `espera` segundos
// (máx. 25) e devolve vazio. desde=0 = linha de base (sem passado).
if (metodo === "GET" && rota === "/api/eventos/aguardar") {
  const desde = Number(url.searchParams.get("desde") ?? 0);
  const esperaSeg = Math.min(25, Math.max(0,
    Number(url.searchParams.get("espera") ?? 20) || 0));
  let filtro: (ev: import("../eventos.js").EventoTempoReal) => boolean;
  if (ehLoja) {
    filtro = (ev) => ev.lojaId === lojaId &&
      (ev.destino === "loja" || ev.destino === "loja_e_motoboys");
  } else {
    const vinculos = contaMotoboyId
      ? await mb.vinculosDaConta(pool, contaMotoboyId).catch(() => [])
      : [];
    const meus = new Set(vinculos.map((v) => v.vinculoId));
    if (usuario.motoboyId) meus.add(usuario.motoboyId);
    const minhasLojas = new Set(vinculos.map((v) => v.lojaId));
    if (lojaId) minhasLojas.add(lojaId);
    filtro = (ev) =>
      (ev.destino === "motoboy" && !!ev.motoboyId && meus.has(ev.motoboyId)) ||
      (ev.destino === "loja_e_motoboys" && minhasLojas.has(ev.lojaId));
  }
  const resultado = await aguardarEventos(filtro, desde, esperaSeg * 1000, { naoSegurarProcesso: true });
  return responder(res, 200, resultado);
}
if (metodo === "POST" && rota === "/api/logout") {
  await db.revogarSessaoPorToken(pool, tokenAtual, "logout");
  await db.revogarSessoesEventosDoUsuario(pool, usuario.id, "logout");
  limparCookieSessao(res);
  return responder(res, 200, { ok: true });
}

// Sair de todos os aparelhos: revoga TODAS as sessões do usuário,
// inclusive esta (celular perdido/roubado, troca de aparelho etc.).
if (metodo === "POST" && rota === "/api/logout/todos") {
  const revogadas = await db.revogarSessoesDoUsuario(pool, usuario.id, {
    motivo: "logout_todos_aparelhos",
  });
  await db.auditar(pool, lojaId || null, usuario.id, "sessao.logout_todos", { revogadas });
  limparCookieSessao(res);
  return responder(res, 200, { ok: true, revogadas });
}

if (metodo === "POST" && rota === "/api/minha-senha") {
  const senhaErro = senhaAceitavel(corpo.novaSenha);
  if (senhaErro) throw new ErroValidacao(senhaErro);
  if (!limiteConfirmacaoSenha.permitir(`usuario:${usuario.id}`))
    return responder(res, 429, { erro: "Muitas tentativas. Tente em 15 minutos." });
  if (!(await verificarSenhaAsync(String(corpo.senhaAtual ?? ""), usuario.senhaHash))) {
    return responder(res, 401, { erro: "Senha atual incorreta" });
  }
  if (String(corpo.novaSenha) === String(corpo.senhaAtual ?? ""))
    throw new ErroValidacao(
      usuario.senhaTemporaria
        ? "Escolha uma senha nova, diferente da temporária que você recebeu"
        : "A nova senha precisa ser diferente da atual",
    );
  // Hash calculado ANTES de entrar na transação/trava da loja.
  const novaSenhaHash = await hashSenhaAsync(String(corpo.novaSenha));
  if (contaMotoboyId) {
    await pool.query(
      "UPDATE contas_motoboy SET senha_hash = $2, senha_temporaria = false, atualizado_em = $3 WHERE id = $1",
      [contaMotoboyId, novaSenhaHash, agora()],
    );
    await db.auditar(pool, lojaId || null, usuario.id, "motoboy.senha_alterada", {});
  } else {
    await naLoja(async (b, tx) => {
      const eu = b.usuarios.find((x) => x.id === usuario.id)!;
      eu.senhaHash = novaSenhaHash;
      eu.senhaTemporaria = false;
      await db.auditar(tx, lojaId, usuario.id, "usuario.senha_alterada", {});
    });
  }
  // Trocar a senha derruba as outras sessões na hora e gira o token
  // desta sem janela de graça (o antigo morre imediatamente), sem
  // obrigar quem acabou de provar a senha a relogar.
  await db.revogarSessoesDoUsuario(pool, usuario.id, {
    excetoFamiliaId: sessao.familiaId,
    motivo: "troca_senha",
  });
  const renovada = await db.autenticarSessao(pool, tokenAtual, Date.now(), {
    forcarRotacaoSemGraca: true,
  });
  if (renovada?.novoToken) {
    if (viaCookie) definirCookieSessao(req, res, renovada.novoToken, renovada.manterConectado);
    else res.setHeader("X-RotaCerta-Novo-Token", renovada.novoToken);
  }
  return responder(res, 200, {
    ok: true,
    token: renovada?.novoToken,
    expiraEm: renovada?.expiraEm,
  });
}

  return false;
}

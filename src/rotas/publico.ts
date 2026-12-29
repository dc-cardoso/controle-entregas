// Rotas: publico — refatoração etapa 10. Código movido do handler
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

export async function rotasPublico(ctx: ContextoBase): Promise<boolean> {
  const { req, res, metodo, caminho, url, ip, pool, sincronizador,
    aceitesConfirmados, processarDesvinculosSeDevido } = ctx;
  const { limiteGeral, limiteGeralIp, limiteWebhook, limiteLogin,
    limiteLoginIp, limiteCadastro, limiteIfoodIniciar,
    limiteIfoodConcluir, limiteAtualizarPedidos,
    limiteConfirmacaoSenha, limiteCodigoDevolucao, limiteConvite,
    limiteCadastroMotoboy, limiteSuporte } = ctx.limites;
// ---- arquivos web ----
if (metodo === "GET" && (caminho === "/" || caminho === "/painel")) {
  return servirHtml(req, res, "painel.html");
}
if (metodo === "GET" && caminho === "/despachante") {
  return responder(res, 404, { erro: "Página não encontrada" });
}
if (metodo === "GET" && caminho === "/plataforma") {
  return servirHtml(req, res, "plataforma.html");
}
// Documentos legais públicos (v1.28): sem login, legíveis no
// celular. /termos e /privacidade são a versão vigente; o aceite
// registrado guarda versão + hash destes textos.
if (metodo === "GET" && (caminho === "/termos" || caminho === "/privacidade")) {
  const html = caminho === "/termos" ? htmlTermos() : htmlPrivacidade();
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=300",
  });
  res.end(html); return true;
}
if (metodo === "GET" && caminho === "/api/documentos-legais") {
  return responder(res, 200, infoDocumentos());
}
if (metodo === "GET" && caminho === "/api/config-publica") {
  return responder(res, 200, {
    cadastroLojasAberto: await cadastroPublicoLojasAberto(pool),
  });
}
if (metodo === "GET" && caminho === "/motoboy") {
  return servirHtml(req, res, "motoboy.html");
}
if (metodo === "GET" && caminho === "/api/saude") {
  // Liveness rápida: responde sem tocar no banco (health check do
  // Render não acorda o Neon nem espera RTT). ?detalhe=1 também
  // testa o banco, para diagnóstico manual.
  if (url.searchParams.get("detalhe") === "1") {
    await pool.query("SELECT 1");
    return responder(res, 200, { ok: true, versao: VERSAO_APLICACAO, banco: true, ifoodLigado: ifoodLigado(), em: agora() });
  }
  return responder(res, 200, { ok: true, versao: VERSAO_APLICACAO, ifoodLigado: ifoodLigado(), em: agora() });
}

// ---- webhook iFood (assinatura HMAC; sem segredo = desligado) ----
if (metodo === "POST" && caminho === "/api/ifood/webhook") {
  const segredo = process.env.IFOOD_WEBHOOK_SECRET ?? "";
  if (!segredo) {
    await registrarErroManualIfood(pool, {
      lojaId: null, operacao: "webhook", endpoint: "/api/ifood/webhook",
      metodo: "POST", statusHttp: 503, codigoErro: "webhook_sem_segredo",
      mensagemSimples: "Webhook chamado, mas IFOOD_WEBHOOK_SECRET não está no servidor (Render → Environment).",
    });
    return responder(res, 503, { erro: "Webhook não configurado" });
  }
  const bruto = await lerCorpoBruto(req);
  const assinatura = String(req.headers["x-ifood-signature"] ?? "");
  if (!assinaturaValida(bruto, assinatura, segredo)) {
    await registrarErroManualIfood(pool, {
      lojaId: null, operacao: "webhook", endpoint: "/api/ifood/webhook",
      metodo: "POST", statusHttp: 401, codigoErro: "assinatura_invalida",
      mensagemSimples: "Webhook recusado: assinatura inválida. Confira se o segredo cadastrado no portal do iFood é o mesmo do Render.",
    });
    return responder(res, 401, { erro: "Assinatura inválida" });
  }
  let payload: unknown;
  try {
    payload = JSON.parse(bruto.toString("utf8"));
  } catch {
    await registrarErroManualIfood(pool, {
      lojaId: null, operacao: "webhook", endpoint: "/api/ifood/webhook",
      metodo: "POST", statusHttp: 400, codigoErro: "json_invalido",
      mensagemSimples: "Webhook recusado: corpo não é JSON válido.",
    });
    throw new ErroValidacao("JSON inválido");
  }
  // Um evento só ou { events: [...] } (formas documentadas). Cada um
  // passa pelo MESMO caminho idempotente do polling: merchantId
  // roteia para a loja dona, loja desativada só audita, merchant
  // desconhecido é ignorado com segurança e repetição não duplica.
  const eventos = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { events?: unknown })?.events)
      ? (payload as { events: unknown[] }).events
      : [corpoObjeto(payload)];
  let falhas = 0;
  for (const evento of eventos) {
    try {
      await processarEventoIfood(pool, evento, { origem: "webhook" });
    } catch {
      falhas += 1;
    }
  }
  // Falha transitória (detalhes/API): 502 para o iFood tentar de
  // novo; o polling de 30s também pega o evento sem ack.
  if (falhas) return responder(res, 502, { ok: false, falhas });
  return responder(res, 202, { ok: true, eventos: eventos.length });
}

  return false;
}

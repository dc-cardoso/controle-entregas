// Rotas: loja — refatoração etapa 10. Código movido do handler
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

export async function rotasLoja(ctx: ContextoAutenticado): Promise<boolean> {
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
// ---- estado geral (painel) ----
if (metodo === "GET" && rota === "/api/estado") {
  if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
  // Pausada (auditoria adversarial): estado MÍNIMO — nada de
  // pedidos/motoboys/lançamentos/chat por API direta ou APK antigo.
  // Só o necessário para a tela de serviço pausado.
  if (assinaturaAtual?.pausada || assinaturaIndisponivel) {
    const nomeLoja = await pool
      .query("SELECT nome FROM lojas WHERE id = $1", [lojaId])
      .then((r) => r.rows[0]?.nome ?? "")
      .catch(() => "");
    return responder(res, 200, {
      eu: usuarioPublico(usuario),
      loja: { nome: nomeLoja, aberta: false, assinatura: assinaturaAtual },
      servicoPausado: assinaturaAtual?.pausada === true,
      assinaturaIndisponivel,
      motoboys: [], pedidos: [], tabela: null, lancamentos: [],
      solicitacoes: [], saldosADevolver: [], mensagens: [],
      chatNaoLidas: 0, chatNaoLidasPorMotoboy: {}, usuarios: [],
      ifoodLigado: false, documentosLegais,
    });
  }
  const enxuto = req.headers["x-rotacerta-estado"] === "2";
  // Consultas independentes em paralelo (antes: 3 idas sequenciais
  // ao banco remoto antes mesmo de carregar o estado).
  const [conexaoDistribuida, sincronizacaoIfood, diagnosticoIfood] =
    await Promise.all([
      db.statusConexaoIfoodLoja(pool, lojaId),
      db.statusSincronizacaoIfood(pool, lojaId),
      // Diagnóstico técnico (erros recentes sanitizados) só para o
      db.listarErrosIntegracaoIfood(pool, lojaId, 20).catch(() => []),
    ]);
  await fecharDevolucoesVencidas(lojaId);
  // Leitura SEM trava: enxuto carrega ativos + janela recente e
  // totais por SUM; cliente antigo (sem header) recebe o
  // histórico completo de sempre, também sem travar a loja.
  const [b, totais, naoLidasSql] = await Promise.all([
    db.lerLoja(pool, lojaId, enxuto
      ? { janela: { pedidosDias: 7, recenteDias: 30 } } : {}),
    enxuto ? db.totaisLoja(pool, lojaId) : Promise.resolve(null),
    enxuto ? db.chatNaoLidasLoja(pool, lojaId) : Promise.resolve(null),
  ]);
  const estado = (() => {
    // Perfil unico da loja (administrador): estado completo.
    const pedidosAtivos = (enxuto
      ? b.pedidos.filter(
          (p) =>
            (!["entregue", "cancelado", "devolvido", "nao_devolvido"].includes(p.status) &&
              !p.conclusaoIfood && !p.encerramentoManual) ||
            p.pagamentoRotaCancelada?.status === "pendente",
        )
      : b.pedidos
    ).map(pedidoParaLoja);
    const mensagens = enxuto ? ultimosPorMotoboy(b.mensagens, 100) : b.mensagens;
    // Não lidas do chat (bolinha vermelha), por conversa.
    const chatNaoLidasPorMotoboy: Record<string, number> = naoLidasSql ?? {};
    if (!naoLidasSql) {
      for (const m of b.mensagens) {
        if (m.de === "motoboy" && !m.lidaPelaLojaEm) {
          chatNaoLidasPorMotoboy[m.motoboyId] =
            (chatNaoLidasPorMotoboy[m.motoboyId] ?? 0) + 1;
        }
      }
    }
    const chatNaoLidas = Object.values(chatNaoLidasPorMotoboy).reduce((a, v) => a + v, 0);
    // Agregados do histórico inteiro (só no v2): a tela mostra os
    // mesmos saldos/caixa de sempre sem baixar todas as linhas.
    const resumo = enxuto && totais
      ? (() => {
          const saldoPorMotoboy: Record<string, number> = {};
          const rotasPorMotoboy: Record<string, number> = {};
          const caixaPorMotoboy: Record<string, number> = {};
          for (const [mid, t] of totais) {
            saldoPorMotoboy[mid] = t.saldo;
            rotasPorMotoboy[mid] = t.rotas;
            if (t.totalADevolver) caixaPorMotoboy[mid] = t.totalADevolver;
          }
          return {
            saldoTotal: Math.round(
              Object.values(saldoPorMotoboy).reduce((a, v) => a + v, 0) * 100) / 100,
            saldoPorMotoboy,
            rotasPorMotoboy,
            caixaPorMotoboy,
          };
        })()
      : undefined;
    return {
      eu: usuarioPublico(usuario),
      loja: { ...b.loja, turnos: dom.turnosDaLoja(b), assinatura: assinaturaAtual },
      motoboys: b.motoboys.map((m) => ({
        ...motoboyPublico(m),
        presenca:
          m.statusVinculo === "pendente" ? "convite_pendente"
          : m.statusVinculo === "suspenso" ? "suspenso"
          : m.statusVinculo !== "ativo" ? "desligado"
          : m.lojaAtiva ? "nesta_loja"
          : "indisponivel_agora",
        diasParaDesvinculo:
          m.statusVinculo === "ativo" && m.ultimaAtividadeEm
            ? Math.max(0, Math.ceil(
                (Date.parse(m.ultimaAtividadeEm) + 15 * 24 * 3600_000 - Date.now()) /
                  (24 * 3600_000)))
            : undefined,
      })),
      pedidos: pedidosAtivos,
      tabela: b.tabelas[b.tabelas.length - 1],
      lancamentos: enxuto ? ultimosPorMotoboy(b.lancamentos, 30) : b.lancamentos,
      solicitacoes: enxuto
        ? b.solicitacoes.filter(solicitacaoRecente)
        : b.solicitacoes,
      saldosADevolver: b.saldosADevolver ?? [],
      mensagens,
      chatNaoLidas,
      chatNaoLidasPorMotoboy,
      ...(resumo ? { resumo } : {}),
      usuarios: b.usuarios.map(usuarioPublico),
      documentosLegais,
      ifoodLigado: ifoodLigado(),
      // Página de Configurações: status (sem valores de segredo),
      // merchantId desta loja e URL do webhook para o portal iFood.
      integracaoIfood: {
        ...statusIntegracaoIfood(),
        merchantId: b.loja.ifoodMerchantId ?? "",
        webhookUrl: `${urlPublica(req)}/api/ifood/webhook`,
        // Autorização distribuída desta loja (só status, nunca token).
        distribuido: conexaoDistribuida,
        // Última verificação/pedido/erro da ingestão (polling/webhook).
        sincronizacao: sincronizacaoIfood,
        diagnostico: diagnosticoIfood,
        // Etapas Logistics recentes (homologação): só código do
        // pedido + etapas/horários, sem dado pessoal nem código
        // de entrega.
        logistica: b.pedidos
          .filter((p) => p.ifoodOrderId && p.logistica)
          .slice(-20)
          .reverse()
          .map((p) => ({
            codigo: p.codigo,
            status: p.status,
            chegouEm: p.logistica?.chegouEm ?? null,
            codigoSolicitadoEm: p.logistica?.codigoSolicitadoEm ?? null,
            etapas: p.logistica?.etapas ?? {},
          })),
      },
    };
  })();
  return responder(res, 200, estado);
}

// ---- loja aberta/fechada, tabela, usuários da loja ----
if (metodo === "POST" && rota === "/api/loja/aberta") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  const loja = await naLoja(async (b, tx) => {
    b.loja.aberta = corpo.aberta === true;
    await db.auditar(tx, lojaId, usuario.id, b.loja.aberta ? "loja.abriu" : "loja.fechou", {});
    return b.loja;
  });
  return responder(res, 200, { loja });
}
if (metodo === "POST" && rota === "/api/loja/localizacao") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  const lat = numeroValido(corpo.lat, "latitude da loja", { min: -90, max: 90 });
  const lng = numeroValido(corpo.lng, "longitude da loja", { min: -180, max: 180 });
  const loja = await naLoja(async (b, tx) => {
    b.loja.lat = lat;
    b.loja.lng = lng;
    await db.auditar(tx, lojaId, usuario.id, "loja.localizacao_alterada", { lat, lng });
    return b.loja;
  });
  return responder(res, 200, { loja });
}
// Turnos de trabalho (manhã/tarde/noite) e diária por turno:
// só o administrador da loja configura.
if (metodo === "POST" && rota === "/api/loja/turnos") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  const turnos = await naLoja(async (b, tx) => {
    const t = dom.atualizarTurnosLoja(b, corpo.turnos);
    await db.auditar(tx, lojaId, usuario.id, "loja.turnos_alterados", {
      turnos: t.map((x) => ({ id: x.id, ativo: x.ativo, inicio: x.inicio, fim: x.fim, valorDiaria: x.valorDiaria ?? null })),
    });
    return t;
  });
  return responder(res, 200, { turnos });
}
// ---- configurações da loja e integração iFood (administrador) ----
if (metodo === "POST" && rota === "/api/loja/configuracoes") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  let nome: string | undefined;
  let merchantId: string | undefined;
  if (corpo.nome !== undefined)
    nome = textoValido(corpo.nome, "nome da loja", { max: 120 });
  if (corpo.ifoodMerchantId !== undefined) {
    merchantId = textoValido(corpo.ifoodMerchantId, "ID da loja no iFood (merchantId)", {
      max: 80,
      obrigatorio: false,
    });
    if (merchantId && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(merchantId))
      throw new ErroValidacao(
        "ID da loja no iFood inválido: copie o merchantId exatamente como aparece no portal.",
      );
    if (merchantId) {
      const dona = await db.buscarLojaIdPorMerchantId(pool, merchantId);
      if (dona && dona !== lojaId)
        return responder(res, 409, {
          erro: "Este merchantId já está vinculado a outra loja no RotaCerta.",
        });
    }
  }
  const loja = await naLoja(async (b, tx) => {
    if (nome !== undefined) b.loja.nome = nome;
    if (merchantId !== undefined)
      b.loja.ifoodMerchantId = merchantId || undefined;
    await db.auditar(tx, lojaId, usuario.id, "loja.configuracoes_alteradas", {
      nomeAlterado: nome !== undefined,
      merchantIdDefinido: Boolean(b.loja.ifoodMerchantId),
    });
    return b.loja;
  });
  return responder(res, 200, { loja });
}
if (metodo === "POST" && rota === "/api/ifood/testar-conexao") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  if (!limiteIfoodIniciar.permitir(lojaId)) return responder(res, 429, { erro: "Muitos testes de conexão. Tente em alguns minutos." });
  const resultado = await testarConexaoIfood();
  if (!resultado.ok && resultado.diagnostico) {
    await registrarErroManualIfood(pool, {
      lojaId,
      operacao: resultado.diagnostico.operacao,
      endpoint: resultado.diagnostico.endpoint,
      metodo: resultado.diagnostico.metodo,
      statusHttp: resultado.diagnostico.statusHttp,
      codigoErro: resultado.diagnostico.codigoErro,
      mensagemIfood: resultado.diagnostico.mensagemIfood,
      mensagemSimples: resultado.mensagem,
      contexto: { ...resultado.diagnostico.contexto, origem: "testar_conexao" },
    });
  }
  // Multi-loja: não revelar merchantId/nome de lojas já vinculadas
  // a OUTRA loja do RotaCerta. A descoberta continua para IDs ainda
  // não vinculados e para o merchantId desta própria loja.
  const { rows: vinculadas } = await pool.query(
    "SELECT id, ifood_merchant_id FROM lojas WHERE ifood_merchant_id IS NOT NULL",
  );
  const deOutraLoja = new Set(
    vinculadas.filter((l) => l.id !== lojaId).map((l) => l.ifood_merchant_id),
  );
  const lojasVisiveis = resultado.lojasAutorizadas.filter((l) => !deOutraLoja.has(l.id));
  await db.auditar(pool, lojaId, usuario.id, "ifood.teste_conexao", {
    ligado: resultado.ligado,
    ok: resultado.ok,
    lojasAutorizadas: lojasVisiveis.length,
  });
  const { diagnostico: _diag, ...publico } = resultado;
  return responder(res, 200, { ...publico, lojasAutorizadas: lojasVisiveis });
}
// Loja já conectada (Distribuído): verificar a sincronização com o
// token DELA — sem o teste centralizado que só gera erro confuso.
// Confirma token válido + merchantId entre as lojas autorizadas.
if (metodo === "POST" && rota === "/api/ifood/verificar-sincronizacao") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  if (!limiteAtualizarPedidos.permitir(lojaId)) return responder(res, 429, { erro: "Muitas verificações. Tente em 1 minuto." });
  const conexao = await db.statusConexaoIfoodLoja(pool, lojaId);
  if (!conexao.conectado && !conexao.precisaReconectar)
    return responder(res, 400, {
      ok: false,
      erro: "Esta loja ainda não conectou pelo fluxo Distribuído. Use “Conectar loja ao iFood”.",
    });
  try {
    const token = await tokenDaLoja(pool, lojaId);
    if (!token) throw new ErroIfood("autenticacao", 401, undefined, {
      operacao: "refresh_token", codigoErro: "sem_token_loja",
      mensagemIfood: "Loja sem token de acesso disponível.",
    });
    const lojasAutorizadas = await listarLojasAutorizadasIfood(token);
    const merchantAtual = (await pool.query(
    "SELECT ifood_merchant_id FROM lojas WHERE id = $1", [lojaId],
  )).rows[0]?.ifood_merchant_id ?? "";
    const sincronizacao = await db.statusSincronizacaoIfood(pool, lojaId);
    const merchantOk = !merchantAtual ||
      lojasAutorizadas.some((l) => l.id === merchantAtual);
    if (!merchantOk) {
      await registrarErroManualIfood(pool, {
        lojaId, operacao: "listar_lojas",
        endpoint: "/merchant/v1.0/merchants", metodo: "GET",
        statusHttp: 403, codigoErro: "merchant_nao_autorizado",
        mensagemSimples: "A autorização desta loja não cobre o merchantId vinculado. Reconecte logado na loja certa do Portal do Parceiro.",
        contexto: { origem: "verificar_sincronizacao", lojasAutorizadas: lojasAutorizadas.length },
      });
    }
    await db.auditar(pool, lojaId, usuario.id, "ifood.verificar_sincronizacao", {
      ok: merchantOk, lojasAutorizadas: lojasAutorizadas.length,
    });
    return responder(res, 200, {
      ok: merchantOk,
      sincronizacao,
      mensagem: merchantOk
        ? "Sincronização verificada: o acesso desta loja está válido e o merchantId vinculado está entre as lojas autorizadas. Pedidos novos são consultados a cada ~30s."
        : "O acesso está válido, mas o merchantId vinculado não está entre as lojas autorizadas por esta conexão. Reconecte logado na loja certa do Portal do Parceiro.",
    });
  } catch (e) {
    await registrarErroIfood(pool, e, {
      lojaId, contexto: { origem: "verificar_sincronizacao" },
    });
    return responder(res, 200, {
      ok: false,
      sincronizacao: await db.statusSincronizacaoIfood(pool, lojaId),
      mensagem: mensagemSimplesErroIfood(e),
    });
  }
}
// Botão "Atualizar pedidos": verificação imediata no iFood, além do
// ciclo automático de 30s. Respeita intervalo oficial/backoff no
// sincronizador e não duplica (mesmo caminho idempotente).
if (metodo === "POST" && rota === "/api/ifood/atualizar-pedidos") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  if (!limiteAtualizarPedidos.permitir(lojaId))
    return responder(res, 429, {
      erro: "Muitas atualizações seguidas. Aguarde alguns segundos — os pedidos também chegam sozinhos a cada ~30s.",
    });
  if (!ifoodLigado())
    return responder(res, 400, {
      erro: "Integração iFood desligada no servidor; não há pedidos para consultar.",
    });
  const resumo = await sincronizador.atualizarManual(lojaId);
  const sincronizacao = await db.statusSincronizacaoIfood(pool, lojaId);
  await db.auditar(pool, lojaId, usuario.id, "ifood.atualizar_pedidos_manual", {
    pulado: resumo.pulado === true,
    eventos: resumo.eventos,
    processados: resumo.processados,
    falhas: resumo.falhas,
  });
  const mensagem = resumo.pulado
    ? resumo.aguardarMs
      ? `Acabamos de consultar o iFood. Aguarde ${Math.ceil(resumo.aguardarMs / 1000)}s para consultar de novo (limite do iFood).`
      : "Já existe uma consulta em andamento; a tela atualiza em instantes."
    : resumo.falhas > 0 && resumo.lojasConsultadas === 0
      ? "A consulta ao iFood está em espera após uma falha recente; nova tentativa automática em instantes. Veja Configurações → Diagnóstico."
      : resumo.falhas > 0
        ? "Consultei o iFood, mas parte da consulta falhou. Veja Configurações → Diagnóstico da integração."
        : resumo.processados > 0
          ? `Pedidos atualizados: ${resumo.processados} novidade(s) do iFood.`
          : "Pedidos atualizados: nenhuma novidade no iFood agora.";
  return responder(res, 200, {
    ok: resumo.falhas === 0,
    resumo,
    sincronizacao,
    atualizadoEm: agora(),
    mensagem,
  });
}
// ---- autorização iFood distribuída (cada loja autoriza a sua) ----
// Fluxo oficial: gerar userCode -> dono autoriza no Portal do
// Parceiro e recebe um authorizationCode -> cola aqui -> servidor
// troca por access+refresh token da loja (refresh cifrado no banco).
// Verifier e tokens nunca aparecem em resposta, log ou auditoria.
if (metodo === "POST" && rota === "/api/ifood/conectar/iniciar") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  if (!limiteIfoodIniciar.permitir(lojaId))
    return responder(res, 429, { erro: "Muitas tentativas de conexão. Aguarde um pouco." });
  if (!ifoodLigado())
    return responder(res, 400, {
      erro: "A conexão com o iFood ainda não foi liberada neste sistema. Fale com o suporte do RotaCerta.",
    });
  let vinculo;
  try {
    vinculo = await solicitarCodigoVinculoIfood();
  } catch (e) {
    await registrarErroIfood(pool, e, { lojaId });
    const recusado = e instanceof ErroIfood && e.status !== undefined && e.status < 500;
    await db.auditar(pool, lojaId, usuario.id, "ifood.conexao_iniciar_falha", {
      recusado,
    });
    return responder(res, recusado ? 400 : 502, {
      erro: recusado
        ? "O iFood recusou gerar o código de vínculo. Tente de novo; se continuar, fale com o suporte do RotaCerta."
        : "O iFood não respondeu ao gerar o código de vínculo. Tente de novo em instantes.",
    });
  }
  const expiraEm = new Date(Date.now() + vinculo.expiresIn * 1000).toISOString();
  await db.salvarAutorizacaoPendenteIfood(pool, lojaId, {
    userCode: vinculo.userCode,
    verifier: vinculo.authorizationCodeVerifier,
    expiraEm,
    criadoPor: usuario.id,
  });
  await db.auditar(pool, lojaId, usuario.id, "ifood.conexao_iniciada", {});
  return responder(res, 200, {
    userCode: vinculo.userCode,
    verificationUrl: vinculo.verificationUrl,
    verificationUrlComplete: vinculo.verificationUrlComplete,
    expiraEm,
    expiresIn: vinculo.expiresIn,
    mensagem:
      "Abra o link, entre no Portal do Parceiro logado como a loja, " +
      "autorize o aplicativo e copie o código de autorização que o " +
      "portal mostrar. Depois cole o código aqui — ele vale por " +
      `${Math.max(1, Math.round(vinculo.expiresIn / 60))} minutos.`,
  });
}
if (metodo === "POST" && rota === "/api/ifood/conectar/concluir") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  if (!limiteIfoodConcluir.permitir(lojaId))
    return responder(res, 429, { erro: "Muitas tentativas. Aguarde um pouco." });
  const codigo = textoValido(corpo.authorizationCode, "código de autorização", {
    max: 200,
  });
  const pendente = await db.buscarAutorizacaoPendenteIfood(pool, lojaId);
  if (!pendente || new Date(pendente.expiraEm).getTime() <= Date.now()) {
    await db.apagarAutorizacaoPendenteIfood(pool, lojaId);
    return responder(res, 400, {
      erro: "O código de vínculo expirou (vale 10 minutos). Toque em “Conectar loja ao iFood” para gerar um novo e autorize de novo no portal.",
    });
  }
  let tokens;
  try {
    tokens = await trocarCodigoAutorizacaoIfood(codigo, pendente.verifier);
  } catch (e) {
    await registrarErroIfood(pool, e, { lojaId });
    const recusado = e instanceof ErroIfood && e.status !== undefined && e.status < 500;
    await db.auditar(pool, lojaId, usuario.id, "ifood.conexao_concluir_falha", {
      recusado,
    });
    return responder(res, recusado ? 400 : 502, {
      erro: recusado
        ? "O iFood recusou esse código de autorização. Confira se copiou o código inteiro do Portal do Parceiro e se ele ainda está dentro do prazo; se precisar, gere um código novo."
        : "O iFood não respondeu ao concluir a autorização. Tente de novo em instantes.",
    });
  }
  await db.apagarAutorizacaoPendenteIfood(pool, lojaId);
  if (!tokens.refreshToken) {
    // A documentação promete refresh token, mas não lista o campo da
    // resposta. Sem ele não há como manter a loja conectada.
    await db.auditar(pool, lojaId, usuario.id, "ifood.conexao_sem_refresh", {});
    return responder(res, 502, {
      erro: "O iFood autorizou, mas não devolveu o token de renovação (refresh token), então não deu para manter a loja conectada. Tente conectar de novo; se repetir, avise o suporte com o horário da tentativa.",
    });
  }
  // Descobre qual(is) loja(s) do iFood essa autorização cobre.
  let lojasAutorizadas: { id: string; nome: string }[] = [];
  try {
    lojasAutorizadas = await listarLojasAutorizadasIfood(tokens.accessToken);
  } catch (e) {
    await registrarErroIfood(pool, e, {
      lojaId, contexto: { origem: "conectar_concluir" },
    });
    lojasAutorizadas = [];
  }
  const merchantAtual = (await pool.query(
    "SELECT ifood_merchant_id FROM lojas WHERE id = $1", [lojaId],
  )).rows[0]?.ifood_merchant_id ?? "";
  let merchantVinculado = "";
  let precisaEscolherLoja = false;
  let conflitoMerchant = false;
  const candidata =
    lojasAutorizadas.length === 1
      ? lojasAutorizadas[0]
      : lojasAutorizadas.find((l) => l.id === merchantAtual);
  if (candidata) {
    const dona = await db.buscarLojaIdPorMerchantId(pool, candidata.id);
    if (!dona || dona === lojaId) merchantVinculado = candidata.id;
    else conflitoMerchant = true;
  } else if (lojasAutorizadas.length > 1) {
    precisaEscolherLoja = true;
  }
  await db.salvarConexaoIfood(pool, lojaId, {
    refreshToken: tokens.refreshToken,
    merchantId: merchantVinculado || null,
  });
  if (merchantVinculado) await db.definirMerchantIdLoja(pool, lojaId, merchantVinculado);
  guardarAccessTokenLoja(lojaId, tokens.accessToken, tokens.expiresIn, tokens.refreshToken);
  await db.auditar(pool, lojaId, usuario.id, "ifood.conectado", {
    merchantVinculado: Boolean(merchantVinculado),
    lojasAutorizadas: lojasAutorizadas.length,
    precisaEscolherLoja,
    conflitoMerchant,
  });
  return responder(res, 200, {
    ok: true,
    conectado: true,
    merchantId: merchantVinculado || merchantAtual,
    lojasAutorizadas,
    precisaEscolherLoja,
    mensagem: conflitoMerchant
      ? "Loja autorizada no iFood, mas esse merchantId já está vinculado a outra loja no RotaCerta. Confira se autorizou logado na loja certa do Portal do Parceiro."
      : precisaEscolherLoja
        ? "Loja autorizada no iFood. A autorização cobre mais de uma loja: escolha abaixo qual delas é esta loja do RotaCerta."
        : merchantVinculado
          ? "Loja conectada ao iFood e merchantId vinculado automaticamente. Os pedidos desta loja passam a usar a autorização dela."
          : "Loja conectada ao iFood. Não consegui confirmar o merchantId agora; ele pode ser preenchido no campo acima.",
  });
}
if (metodo === "POST" && rota === "/api/ifood/conectar/escolher-loja") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  if (!limiteIfoodConcluir.permitir(lojaId))
    return responder(res, 429, { erro: "Muitas tentativas. Aguarde um pouco." });
  const merchantId = textoValido(corpo.merchantId, "ID da loja no iFood (merchantId)", {
    max: 80,
  });
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(merchantId))
    throw new ErroValidacao("ID da loja no iFood inválido.");
  const token = await tokenDaLoja(pool, lojaId).catch(() => null);
  if (!token)
    return responder(res, 400, {
      erro: "Esta loja ainda não está conectada ao iFood. Use “Conectar loja ao iFood” primeiro.",
    });
  const lojasAutorizadas = await listarLojasAutorizadasIfood(token).catch(
    async (e) => {
      await registrarErroIfood(pool, e, {
        lojaId, contexto: { origem: "escolher_loja" },
      });
      return null;
    },
  );
  if (!lojasAutorizadas)
    return responder(res, 502, { erro: "O iFood não respondeu ao listar as lojas autorizadas." });
  if (!lojasAutorizadas.some((l) => l.id === merchantId))
    return responder(res, 400, {
      erro: "Essa loja não está entre as autorizadas por esta conexão. Escolha uma da lista.",
    });
  const dona = await db.buscarLojaIdPorMerchantId(pool, merchantId);
  if (dona && dona !== lojaId)
    return responder(res, 409, {
      erro: "Este merchantId já está vinculado a outra loja no RotaCerta.",
    });
  await db.definirMerchantIdLoja(pool, lojaId, merchantId);
  await db.auditar(pool, lojaId, usuario.id, "ifood.merchant_vinculado", {});
  return responder(res, 200, {
    ok: true,
    conectado: true,
    merchantId,
    mensagem: "MerchantId vinculado. Esta loja do RotaCerta agora representa a loja escolhida no iFood.",
  });
}
if (metodo === "POST" && rota === "/api/ifood/desconectar") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  if (!limiteConfirmacaoSenha.permitir(`usuario:${usuario.id}`))
    return responder(res, 429, { erro: "Muitas tentativas de confirmação de senha. Tente em 15 minutos." });
  if (!(await verificarSenhaAsync(String(corpo.senhaConfirmacao ?? ""), usuario.senhaHash)))
    return responder(res, 401, { erro: "Confirme sua senha para desconectar o iFood" });
  const existia = await db.apagarConexaoIfood(pool, lojaId);
  esquecerTokenLoja(lojaId);
  await db.auditar(pool, lojaId, usuario.id, "ifood.desconectado", { existia });
  return responder(res, 200, {
    ok: true,
    conectado: false,
    mensagem: existia
      ? "Loja desconectada do iFood: os tokens foram apagados. O merchantId foi mantido para reconectar depois sem redescobrir o ID. Para revogar de verdade, o dono também pode remover o aplicativo no Portal do Parceiro."
      : "Esta loja já não estava conectada ao iFood.",
  });
}
if (metodo === "POST" && rota === "/api/tabela") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  if (
    !Array.isArray(corpo.faixas) || corpo.faixas.length > 20 ||
    !Array.isArray(corpo.regioes) || corpo.regioes.length > 50
  ) {
    throw new ErroValidacao("Tabela inválida");
  }
  const tabela = await naLoja(async (b, tx) => {
    const t = dom.atualizarTabela(b, corpo.faixas as never, corpo.regioes as never);
    await db.auditar(tx, lojaId, usuario.id, "tabela.alterada", { versao: t.versao });
    return t;
  });
  return responder(res, 200, { tabela });
}
if (metodo === "POST" && rota === "/api/usuarios") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  if (!limiteConfirmacaoSenha.permitir(`usuario:${usuario.id}`))
    return responder(res, 429, { erro: "Muitas tentativas de confirmação de senha. Tente em 15 minutos." });
  if (!(await verificarSenhaAsync(String(corpo.senhaConfirmacao ?? ""), usuario.senhaHash)))
    return responder(res, 401, { erro: "Confirme sua senha para criar usuário" });
  // Senha temporária digitada por quem cadastra (campo no formulário);
  // troca obrigatória no 1º login.
  const senhaTemporaria = senhaTemporariaDigitada(corpo.senhaTemporaria);
  if (corpo.perfil !== undefined && corpo.perfil !== "administrador") {
    return responder(res, 400, {
      erro: "Só existe o perfil de administrador da loja (o despachante foi eliminado).",
    });
  }
  const perfil = "administrador" as const;
  const login = textoValido(corpo.login, "login", { max: 160 }).trim().toLowerCase();
  const [jaUsuario, jaAdminPlat] = await Promise.all([
    db.buscarUsuarioPorLogin(pool, login),
    db.buscarAdminPlataformaPorLogin(pool, login),
  ]);
  if (jaUsuario || jaAdminPlat) {
    return responder(res, 409, { erro: "Já existe conta com este login" });
  }
  const senhaHash = await hashSenhaAsync(senhaTemporaria);
  const novo = await naLoja(async (b, tx) => {
    const u: Usuario = {
      id: novoId(),
      lojaId,
      nome: textoValido(corpo.nome, "nome", { max: 120 }),
      login,
      senhaHash,
      perfil,
      ativo: true,
      senhaTemporaria: true,
    };
    b.usuarios.push(u);
    await db.auditar(tx, lojaId, usuario.id, "usuario.criado", { perfil });
    return usuarioPublico(u);
  });
  return responder(res, 201, {
    usuario: novo,
    aviso: "Usuário criado com a senha temporária digitada; a pessoa troca no primeiro login.",
  });
}

// ---- sessões e contas (administrador) ----
// Ações raras e sensíveis (desativar conta, exportar dados) pedem a
// senha do administrador de novo — confirmação pontual, sem atrapalhar
// o fluxo diário (despachar, decidir pagamento, tabela não pedem).
if (metodo === "GET" && rota === "/api/usuarios") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  const [usuarios, sessoes] = await Promise.all([
    db.listarUsuariosLoja(pool, lojaId).then((us) => us.map(usuarioPublico)),
    db.listarSessoesDaLoja(pool, lojaId),
  ]);
  return responder(res, 200, {
    usuarios: usuarios.map((u) => ({
      ...u,
      sessoesAtivas: sessoes.filter((s) => s.usuarioId === u.id).length,
      ultimoUsoEm:
        sessoes.find((s) => s.usuarioId === u.id)?.ultimoUsoEm ?? null,
    })),
    sessoes,
  });
}
const rotaUsuarioAdmin = rota.match(
  /^\/api\/usuarios\/([^/]+)\/(desativar|reativar|redefinir-senha|sessoes\/encerrar)$/,
);
if (metodo === "POST" && rotaUsuarioAdmin) {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  const [, alvoId, acao] = rotaUsuarioAdmin;
  if (acao === "desativar" || acao === "redefinir-senha") await confirmarSenhaAdmin();
  const resultado = await naLoja(async (b, tx) => {
    const alvo = b.usuarios.find((x) => x.id === alvoId);
    if (!alvo) throw new dom.ErroDominio("Usuário não encontrado");
    if (acao === "redefinir-senha") {
      if (alvo.id === usuario.id) {
        throw new dom.ErroDominio("Para trocar a sua própria senha, use a troca de senha da sua conta");
      }
      const senhaTemporaria = senhaTemporariaDigitada(corpo.senhaTemporaria);
      alvo.senhaHash = await hashSenhaAsync(senhaTemporaria);
      alvo.senhaTemporaria = true;
      const revogadas = await db.revogarSessoesDoUsuario(tx, alvo.id, {
        motivo: "senha_redefinida_admin",
      });
      await db.auditar(tx, lojaId, usuario.id, "usuario.senha_redefinida", {
        usuarioId: alvo.id,
        perfil: alvo.perfil,
        revogadas,
      });
      return {
        usuario: usuarioPublico(alvo),
        revogadas,
        aviso: "Senha resetada para a temporária digitada; as sessões caíram e a pessoa troca no próximo login.",
      };
    }
    if (acao === "desativar") {
      if (alvo.id === usuario.id) {
        throw new dom.ErroDominio("Você não pode desativar a própria conta");
      }
      if (
        alvo.perfil === "administrador" &&
        b.usuarios.filter((x) => x.perfil === "administrador" && x.ativo !== false)
          .length <= 1
      ) {
        throw new dom.ErroDominio("A loja precisa de ao menos um administrador ativo");
      }
      alvo.ativo = false;
      alvo.desativadoEm = agora();
      alvo.desativadoPor = usuario.nome;
      const m = alvo.motoboyId
        ? b.motoboys.find((x) => x.id === alvo.motoboyId)
        : undefined;
      if (m) {
        m.desativado = true;
        m.desativadoEm = alvo.desativadoEm;
        m.desativadoPor = usuario.nome;
        m.ativoHoje = false;
        m.status = "offline";
      }
      const revogadas = await db.revogarSessoesDoUsuario(tx, alvo.id, {
        motivo: "usuario_desativado",
      });
      await db.auditar(tx, lojaId, usuario.id, "usuario.desativado", {
        usuarioId: alvo.id,
        perfil: alvo.perfil,
        revogadas,
      });
      return { usuario: usuarioPublico(alvo), revogadas };
    }
    if (acao === "reativar") {
      alvo.ativo = true;
      alvo.desativadoEm = undefined;
      alvo.desativadoPor = undefined;
      const m = alvo.motoboyId
        ? b.motoboys.find((x) => x.id === alvo.motoboyId)
        : undefined;
      if (m) {
        m.desativado = false;
        m.desativadoEm = undefined;
        m.desativadoPor = undefined;
        m.ativoHoje = false;
        m.status = "offline";
      }
      await db.auditar(tx, lojaId, usuario.id, "usuario.reativado", {
        usuarioId: alvo.id,
        perfil: alvo.perfil,
      });
      return { usuario: usuarioPublico(alvo), revogadas: 0 };
    }
    const revogadas = await db.revogarSessoesDoUsuario(tx, alvo.id, {
      motivo: "encerrada_pelo_administrador",
    });
    await db.auditar(tx, lojaId, usuario.id, "sessao.encerradas_admin", {
      usuarioId: alvo.id,
      revogadas,
    });
    return { usuario: usuarioPublico(alvo), revogadas };
  });
  if (alvoId === usuario.id && acao === "sessoes/encerrar") limparCookieSessao(res);
  return responder(res, 200, { ok: true, ...resultado });
}
// ---- vínculo do motoboy com esta loja (loja não cadastra nem
// reseta senha dele: a conta é global) ----
const rotaMotoboyAdmin = rota.match(
  /^\/api\/motoboys\/([^/]+)\/(desativar|reativar|suspender|desligar|renovar|cancelar-convite|identificacao|redefinir-senha|sessoes\/encerrar)$/,
);
if (metodo === "POST" && rotaMotoboyAdmin) {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  const [, motoboyId, acao] = rotaMotoboyAdmin;
  if (acao === "redefinir-senha" || acao === "sessoes/encerrar") {
    return responder(res, 403, {
      erro: "A loja não redefine a senha nem encerra as sessões do motoboy: a conta é única dele. Recuperação de senha é pelo suporte da plataforma.",
    });
  }
  if (acao === "identificacao") {
    // Identificação completa só para loja vinculada, com senha +
    // motivo e auditoria (D3 alterada). Padrão é mascarado.
    const motivo = textoValido(corpo.motivo, "motivo da visualização", { max: 300 });
    await confirmarSenhaAdmin();
    const vinculo = (
      await pool.query(
        `SELECT conta_id, status_vinculo FROM motoboys
          WHERE id = $1 AND loja_id = $2`,
        [motoboyId, lojaId],
      )
    ).rows[0];
    if (!vinculo?.conta_id || !["ativo", "suspenso"].includes(vinculo.status_vinculo)) {
      return responder(res, 404, { erro: "Motoboy não vinculado a esta loja" });
    }
    const conta = await mb.buscarContaPorId(pool, vinculo.conta_id);
    if (!conta) return responder(res, 404, { erro: "Motoboy não encontrado" });
    await db.auditar(pool, lojaId, usuario.id,
      "loja.motoboy_identificacao_visualizada", { motoboyId, motivo });
    const completa = mb.contaCompleta(conta);
    const { codigoIdentificador: _c, ...identificacao } = completa;
    return responder(res, 200, { identificacao });
  }
  if (acao === "desativar" || acao === "desligar") await confirmarSenhaAdmin();
  const resultado = await naLoja(async (b, tx) => {
    const m = b.motoboys.find((x) => x.id === motoboyId);
    if (!m) throw new dom.ErroDominio("Motoboy não encontrado");
    if (acao === "cancelar-convite") {
      if (m.statusVinculo !== "pendente")
        throw new dom.ErroDominio("Não há convite pendente para este motoboy");
      m.statusVinculo = m.desligadoEm ? "desligado" : "recusado";
      m.respondidoEm = agora();
      m.ativoHoje = false;
      m.status = "offline";
      await db.auditar(tx, lojaId, usuario.id, "vinculo.convite_cancelado", { motoboyId });
      return { motoboy: motoboyPublico(m) };
    }
    if (acao === "renovar") {
      // Renovação antes do desvinculo de 15 dias (D4).
      if (m.statusVinculo !== "ativo")
        throw new dom.ErroDominio("Só vínculo ativo pode ser renovado");
      m.ultimaAtividadeEm = agora();
      m.aviso15DiasEm = undefined;
      await db.auditar(tx, lojaId, usuario.id, "vinculo.renovado", { motoboyId });
      return { motoboy: motoboyPublico(m) };
    }
    if (acao === "suspender") {
      if (m.statusVinculo !== "ativo")
        throw new dom.ErroDominio("Só vínculo ativo pode ser suspenso");
      if (b.pedidos.some((p) => p.motoboyId === motoboyId &&
          ["despachado", "devolucao_pendente"].includes(p.status)))
        throw new dom.ErroDominio("Conclua o pedido em rota/devolução antes de suspender");
      m.statusVinculo = "suspenso";
      m.ativoHoje = false;
      m.status = "offline";
      m.localizacao = undefined;
      await db.auditar(tx, lojaId, usuario.id, "vinculo.suspenso", { motoboyId });
      return { motoboy: motoboyPublico(m) };
    }
    if (acao === "reativar") {
      if (m.statusVinculo === "desligado" || m.statusVinculo === "recusado") {
        throw new dom.ErroDominio(
          "Para ele voltar, convide de novo pelo código identificador dele (o histórico é reaproveitado no aceite).",
        );
      }
      if (m.statusVinculo !== "suspenso")
        throw new dom.ErroDominio("Vínculo não está suspenso");
      m.statusVinculo = "ativo";
      m.desativado = false;
      m.ultimaAtividadeEm = agora();
      await db.auditar(tx, lojaId, usuario.id, "vinculo.reativado", { motoboyId });
      return { motoboy: motoboyPublico(m) };
    }
    // desligar (desativar = nome antigo da mesma ação)
    if (b.pedidos.some((p) => p.motoboyId === motoboyId &&
        ["despachado", "devolucao_pendente"].includes(p.status)))
      throw new dom.ErroDominio(
        "Há pedido em rota/devolução com ele: conclua, devolva ou retorne o pedido à fila antes de desligar",
      );
    const saldo = dom.saldoMotoboy(b, motoboyId);
    const aDevolver = dom.totalADevolverMotoboy(b, motoboyId);
    m.statusVinculo = "desligado";
    m.desativado = true;
    m.desativadoEm = agora();
    m.desativadoPor = usuario.nome;
    m.desligadoEm = m.desativadoEm;
    m.desligadoPor = "loja";
    m.desligamentoMotivo =
      textoValido(corpo.motivo, "motivo", { max: 300, obrigatorio: false }) || undefined;
    m.ativoHoje = false;
    m.status = "offline";
    m.localizacao = undefined;
    if (m.contaId) {
      await tx.query(
        `UPDATE contas_motoboy SET loja_ativa_id = NULL, loja_ativa_desde = NULL,
           atualizado_em = $3 WHERE id = $1 AND loja_ativa_id = $2`,
        [m.contaId, lojaId, agora()],
      );
    }
    await db.auditar(tx, lojaId, usuario.id, "vinculo.desligado_loja", {
      motoboyId, saldo, aDevolver,
    });
    return {
      motoboy: motoboyPublico(m), saldo, aDevolver,
      aviso: "Vínculo desligado. Extrato, saldo e chat de acerto continuam acessíveis até a pendência zerar.",
    };
  });
  return responder(res, 200, { ok: true, ...resultado });
}

// ---- convite pelo código identificador ----
if (metodo === "POST" && rota === "/api/motoboys/convidar/previa") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  if (!limiteConvite.permitir(lojaId))
    return responder(res, 429, { erro: "Muitos convites seguidos. Aguarde um pouco." });
  const conta = await mb.buscarContaPorCodigo(pool, corpo.codigo);
  // Erro genérico: código inexistente e conta desativada iguais.
  if (!conta || conta.ativo === false || conta.bloqueado_em) {
    await db.auditar(pool, lojaId, usuario.id, "vinculo.convite_codigo_invalido", {});
    return responder(res, 404, { erro: "Código não encontrado. Confira o código com o motoboy." });
  }
  const partes = conta.nome.split(/\s+/);
  const previaNome = `${partes[0]} ${partes.length > 1 ? partes[partes.length - 1][0] + "." : ""}`.trim();
  const placaMascarada = conta.placa
    ? `${conta.placa.slice(0, 3)}•${conta.placa.slice(4)}` : "";
  const { rows: vinculosPrevios } = await pool.query(
    "SELECT status_vinculo, convite_expira_em FROM motoboys WHERE loja_id = $1 AND conta_id = $2",
    [lojaId, conta.id],
  );
  return responder(res, 200, {
    previa: {
      nome: previaNome, placa: placaMascarada,
      jaVinculado: vinculosPrevios.some((v) => ["ativo", "suspenso"].includes(v.status_vinculo)),
      convitePendente: vinculosPrevios.some((v) =>
        v.status_vinculo === "pendente" && v.convite_expira_em > agora()),
      identificacaoPendente: conta.identificacao_pendente === true,
    },
    aviso: "Confira com o motoboy se é ele mesmo antes de enviar o convite.",
  });
}
if (metodo === "POST" && rota === "/api/motoboys/convidar") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  if (!limiteConvite.permitir(lojaId))
    return responder(res, 429, { erro: "Muitos convites seguidos. Aguarde um pouco." });
  const diaria = numeroValido(corpo.diaria ?? 80, "diária proposta", { min: 0, max: 100_000 });
  const conta = await mb.buscarContaPorCodigo(pool, corpo.codigo);
  if (!conta || conta.ativo === false || conta.bloqueado_em) {
    await db.auditar(pool, lojaId, usuario.id, "vinculo.convite_codigo_invalido", {});
    return responder(res, 404, { erro: "Código não encontrado. Confira o código com o motoboy." });
  }
  const resultado = await db.emTransacao(pool, async (tx) => {
    await tx.query("SELECT id FROM lojas WHERE id = $1 FOR UPDATE", [lojaId]);
    const linhas = (
      await tx.query(
        "SELECT * FROM motoboys WHERE loja_id = $1 AND conta_id = $2",
        [lojaId, conta.id],
      )
    ).rows;
    if (linhas.length > 1) {
      const comLanc = new Set((
        await tx.query(
          `SELECT DISTINCT motoboy_id FROM lancamentos
            WHERE motoboy_id IN (${linhas.map((_, i) => `$${i + 1}`).join(",")})`,
          linhas.map((l) => l.id),
        )
      ).rows.map((r) => r.motoboy_id));
      for (const l of linhas) l.tem_historico = comLanc.has(l.id);
    }
    // Reaproveita a linha com histórico (saldo/extrato ficam nela);
    // duplicadas antigas são consolidadas na leitura, nunca apagadas.
    const existente = [...linhas].sort((a, b) =>
      Number(b.tem_historico === true) - Number(a.tem_historico === true))[0];
    if (linhas.some((l) => l.bloqueado_pelo_motoboy)) {
      throw new dom.ErroDominio("Este motoboy não aceita convites desta loja.");
    }
    if (linhas.some((l) => ["ativo", "suspenso"].includes(l.status_vinculo))) {
      throw new dom.ErroDominio("Este motoboy já está vinculado a esta loja.");
    }
    if (linhas.some((l) => l.status_vinculo === "pendente" &&
        l.convite_expira_em > agora())) {
      throw new dom.ErroDominio("Já há um convite pendente para este motoboy.");
    }
    // Sem quarentena: recusou ou foi desligado, a loja pode
    // convidar de novo a qualquer momento (decisão 17/12/2026).
    const pendentesLoja = Number((
      await tx.query(
        `SELECT COUNT(*) AS total FROM motoboys
          WHERE loja_id = $1 AND status_vinculo = 'pendente'
            AND convite_expira_em > $2`,
        [lojaId, agora()],
      )
    ).rows[0].total);
    if (pendentesLoja >= 20)
      throw new dom.ErroDominio("Muitos convites pendentes nesta loja. Cancele os antigos primeiro.");
    const pendentesConta = Number((
      await tx.query(
        `SELECT COUNT(*) AS total FROM motoboys
          WHERE conta_id = $1 AND status_vinculo = 'pendente'
            AND convite_expira_em > $2`,
        [conta.id, agora()],
      )
    ).rows[0].total);
    if (pendentesConta >= 10)
      throw new dom.ErroDominio("Este motoboy já tem muitos convites pendentes. Tente depois.");
    const expira = new Date(Date.now() + 7 * 24 * 3600_000).toISOString();
    let vinculoId: string;
    if (existente) {
      vinculoId = existente.id;
      await tx.query(
        `UPDATE motoboys SET status_vinculo = 'pendente', desativado = false,
           ativo_hoje = false, status = 'offline', diaria = $2,
           diaria_alterada_em = $3, diaria_alterada_por = $4,
           convidado_por = $4, convidado_em = $3, convite_expira_em = $5,
           respondido_em = NULL
         WHERE id = $1`,
        [vinculoId, diaria, agora(), usuario.nome, expira],
      );
    } else {
      vinculoId = novoId();
      const ordem = Number((
        await tx.query(
          "SELECT COALESCE(MAX(ordem_fila), 0) AS maximo FROM motoboys WHERE loja_id = $1",
          [lojaId],
        )
      ).rows[0].maximo) + 1;
      await tx.query(
        `INSERT INTO motoboys (id, loja_id, nome, telefone, placa, cpf_cifrado,
           ativo_hoje, status, ordem_fila, diaria, diaria_alterada_em,
           diaria_alterada_por, conta_id, status_vinculo, convidado_por,
           convidado_em, convite_expira_em)
         VALUES ($1,$2,$3,$4,$5,$6,false,'offline',$7,$8,$9,$10,$11,'pendente',$10,$9,$12)`,
        [
          vinculoId, lojaId, conta.nome, conta.telefone, conta.placa,
          conta.cpf_cifrado, ordem, diaria, agora(), usuario.nome,
          conta.id, expira,
        ],
      );
    }
    await db.auditar(tx, lojaId, usuario.id, "vinculo.convite_enviado", {
      vinculoId, diaria,
    });
    return { vinculoId, expiraEm: expira };
  });
  publicarEvento({
    tipo: "atualizar", lojaId, destino: "motoboy", motoboyId: resultado.vinculoId,
    titulo: "Convite de loja para você",
    texto: "Uma loja te convidou para trabalhar. Abra o aplicativo para aceitar ou recusar.",
  });
  return responder(res, 201, {
    ok: true, ...resultado,
    aviso: "Convite enviado. O motoboy aceita no aplicativo dele; o convite vale por 7 dias.",
  });
}
if (metodo === "POST" && rota === "/api/motoboys") {
  return responder(res, 400, {
    erro: "A loja não cadastra mais o motoboy: ele cria a conta única no aplicativo e informa o código identificador; a loja convida pelo código.",
  });
}

const rotaAtivo = rota.match(/^\/api\/motoboys\/([^/]+)\/ativo$/);
if (metodo === "POST" && rotaAtivo) {
  if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
  const motoboy = await naLoja(async (b, tx) => {
    const m = dom.definirAtivoHoje(b, rotaAtivo[1], corpo.ativo === true, usuario.nome);
    await db.auditar(tx, lojaId, usuario.id, "motoboy.escala", { motoboyId: m.id, ativo: m.ativoHoje });
    return motoboyPublico(m);
  });
  return responder(res, 200, { motoboy });
}
const rotaDiaria = rota.match(/^\/api\/motoboys\/([^/]+)\/diaria$/);
if (metodo === "POST" && rotaDiaria) {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  const motoboy = await naLoja(async (b, tx) => {
    const m = dom.alterarDiariaMotoboy(
      b,
      rotaDiaria[1],
      numeroValido(corpo.diaria, "diária", { min: 0, max: 100_000 }),
      usuario.nome,
    );
    await db.auditar(tx, lojaId, usuario.id, "motoboy.diaria_alterada", { motoboyId: m.id, diaria: m.diaria });
    return motoboyPublico(m);
  });
  return responder(res, 200, { motoboy });
}

  return false;
}

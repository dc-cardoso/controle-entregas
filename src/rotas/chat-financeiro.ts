// Rotas: chat-financeiro — refatoração etapa 10. Código movido do handler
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

export async function rotasChatFinanceiro(ctx: ContextoAutenticado): Promise<boolean> {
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
// ---- chat ----
// Contexto: loja ativa do motoboy, ou vínculo informado para acerto
// após desvinculo com pendência financeira (D5). A loja conversa com
// vinculados; desligado só enquanto houver pendência.
const contextoChat = async (): Promise<{ lojaChat: string; vinculoChat: string }> => {
  if (ehLoja) {
    return { lojaChat: lojaId, vinculoChat: textoValido(corpo.motoboyId, "motoboy", { max: 64 }) };
  }
  if (typeof corpo.vinculoId === "string" && corpo.vinculoId) {
    const vinculos = await mb.vinculosDaConta(pool, contaMotoboyId!);
    const v = vinculos.find((x) => x.vinculoId === corpo.vinculoId);
    if (!v) throw new ErroHttp(404, "Loja não encontrada no seu cadastro");
    if (v.statusVinculo !== "ativo" && !v.pendenciaFinanceira) {
      throw new ErroHttp(403, "Chat encerrado: vínculo desligado e sem pendência de acerto");
    }
    return { lojaChat: v.lojaId, vinculoChat: v.vinculoId };
  }
  if (!lojaId || !usuario.motoboyId) {
    throw new ErroHttp(409, "Escolha a loja ativa ou abra o chat pelo extrato da loja do acerto");
  }
  return { lojaChat: lojaId, vinculoChat: usuario.motoboyId };
};
// Pendência financeira por SQL direto (SUM/COUNT), sem carregar
// o estado da loja para mandar uma mensagem de chat (Fase 3).
const pendenciaFinanceiraSql = async (
  idLoja: string, vinculoId: string,
): Promise<boolean> => {
  const [lanc, dev, solic, decisoes] = await Promise.all([
    pool.query(
      "SELECT COALESCE(SUM(valor),0) AS total FROM lancamentos WHERE loja_id = $1 AND motoboy_id = $2",
      [idLoja, vinculoId]),
    pool.query(
      "SELECT COALESCE(SUM(valor),0) AS total FROM saldos_a_devolver WHERE loja_id = $1 AND motoboy_id = $2 AND status = 'pendente'",
      [idLoja, vinculoId]),
    pool.query(
      "SELECT id FROM solicitacoes WHERE loja_id = $1 AND motoboy_id = $2 AND status = 'pendente' LIMIT 1",
      [idLoja, vinculoId]),
    pool.query(
      `SELECT id FROM pedidos WHERE loja_id = $1 AND motoboy_id = $2
        AND pagamento_rota_cancelada->>'status' = 'pendente' LIMIT 1`,
      [idLoja, vinculoId]),
  ]);
  const bruto = Number(lanc.rows[0]?.total) || 0;
  const devolver = Number(dev.rows[0]?.total) || 0;
  return Math.round((bruto - devolver) * 100) !== 0 || devolver > 0 ||
    solic.rows.length > 0 || decisoes.rows.length > 0;
};
if (metodo === "POST" && rota === "/api/chat") {
  const texto = textoValido(corpo.texto, "mensagem", { max: 500 });
  const { lojaChat, vinculoChat: motoboyId } = await contextoChat();
  const leituraChat = !ehLoja
    ? await lerAssinaturaFalhaFechada(pool, lojaChat, "ler assinatura da loja (chat)")
    : { assinatura: null, erro: false };
  const assChat = leituraChat.assinatura;
  // Falha ao ler = como pausada: chat operacional recusa, mas
  // rota em andamento/acerto continuam conversando (abaixo).
  const chatPausadoOuIndisponivel =
    !ehLoja && (leituraChat.erro || assChat?.pausada === true);
  // SQL direto sem travar a loja: vínculo + pendência + insert.
  const vinculoRow = (await pool.query(
    "SELECT id, status_vinculo FROM motoboys WHERE id = $1 AND loja_id = $2",
    [motoboyId, lojaChat],
  )).rows[0];
  if (!vinculoRow) throw new dom.ErroDominio("Motoboy não encontrado");
  const temPendencia = await pendenciaFinanceiraSql(lojaChat, motoboyId);
  if (chatPausadoOuIndisponivel) {
    const emRota = (await pool.query(
      `SELECT id FROM pedidos WHERE loja_id = $1 AND motoboy_id = $2
        AND status IN ('despachado','devolucao_pendente') LIMIT 1`,
      [lojaChat, motoboyId],
    )).rows.length > 0;
    if (!emRota && !temPendencia)
      throw new dom.ErroDominio(
        leituraChat.erro
          ? "Não foi possível confirmar o estado do serviço agora. Tente em instantes; seu extrato continua em Minhas lojas."
          : "O serviço desta loja está pausado. O chat volta quando ela for reativada; seu extrato continua em Minhas lojas.",
      );
  }
  if ((vinculoRow.status_vinculo === "pendente" ||
       vinculoRow.status_vinculo === "recusado") && !temPendencia) {
    throw new dom.ErroDominio("Convite ainda não aceito: chat abre após o aceite");
  }
  if (vinculoRow.status_vinculo !== "ativo" && !temPendencia) {
    throw new dom.ErroDominio("Chat encerrado: vínculo desligado e sem pendência de acerto");
  }
  const mensagem: Banco["mensagens"][number] = {
    id: novoId(),
    motoboyId,
    de: ehLoja ? "loja" : "motoboy",
    autorNome: usuario.nome,
    texto,
    criadoEm: agora(),
  };
  await pool.query(
    `INSERT INTO mensagens (id, loja_id, motoboy_id, de, autor_nome, texto, criado_em)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [mensagem.id, lojaChat, motoboyId, mensagem.de, mensagem.autorNome,
     mensagem.texto, mensagem.criadoEm],
  );
  await pool.query(
    "UPDATE motoboys SET ultima_atividade_em = $3 WHERE id = $1 AND loja_id = $2",
    [motoboyId, lojaChat, agora()],
  );
  publicarEvento({
    tipo: "chat", lojaId: lojaChat,
    destino: ehLoja ? "motoboy" : "loja", motoboyId,
    titulo: ehLoja ? "Mensagem da loja" : `Mensagem de ${usuario.nome}`,
    texto: texto.slice(0, 120),
  });
  return responder(res, 201, { mensagem });
}

// Abrir a conversa marca como lida (bolinha vermelha some).
if (metodo === "POST" && rota === "/api/chat/marcar-lido") {
  const { lojaChat, vinculoChat: motoboyId } = await contextoChat();
  const marcadas = ehLoja
    ? (await pool.query(
        `UPDATE mensagens SET lida_loja_em = $3
          WHERE loja_id = $1 AND motoboy_id = $2 AND de = 'motoboy'
            AND lida_loja_em IS NULL RETURNING id`,
        [lojaChat, motoboyId, agora()],
      )).rows.length
    : (await pool.query(
        `UPDATE mensagens SET lida_motoboy_em = $3
          WHERE loja_id = $1 AND motoboy_id = $2 AND de = 'loja'
            AND lida_motoboy_em IS NULL RETURNING id`,
        [lojaChat, motoboyId, agora()],
      )).rows.length;
  return responder(res, 200, { ok: true, marcadas });
}

// ---- faturamento: pagamento e vale ----
// Extrato geral da loja: consulta na tela (JSON) e emissão em PDF
// do mesmo recorte — entregas concluídas do período com nº do
// pedido, despacho, entrega, motoboy (inclusive desligado) e
// forma de pagamento, com filtros de período e motoboy.
if (metodo === "GET" &&
    (rota === "/api/loja/extrato-geral" || rota === "/api/loja/extrato-geral.pdf")) {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  const hojeSp = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
  const dataValida = (v: string | null, padrao: string) =>
    v && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) ? v : padrao;
  const fim = dataValida(url.searchParams.get("fim"), hojeSp);
  const inicioPadrao = new Date(Date.parse(fim) - 29 * 24 * 3600_000)
    .toISOString().slice(0, 10);
  const inicio = dataValida(url.searchParams.get("inicio"), inicioPadrao);
  if (inicio > fim) throw new ErroValidacao("Período inválido: início depois do fim");
  const motoboyFiltro = url.searchParams.get("motoboyId") || "";
  const bExtrato = await db.lerLoja(pool, lojaId);
  const { linhas, lojaNome, motoboyNome } = (() => { const b = bExtrato;
    const nomePorId = new Map(b.motoboys.map((m) => [m.id, m]));
    const linhas: LinhaExtratoGeral[] = b.pedidos
      .filter((ped) => ped.entregueEm && ped.motoboyId &&
        (!motoboyFiltro || ped.motoboyId === motoboyFiltro))
      .filter((ped) => {
        const dia = new Date(ped.entregueEm!).toLocaleDateString("en-CA",
          { timeZone: "America/Sao_Paulo" });
        return dia >= inicio && dia <= fim;
      })
      .sort((a, c) => (a.entregueEm! < c.entregueEm! ? -1 : 1))
      .map((ped) => {
        const m = nomePorId.get(ped.motoboyId!);
        return {
          pedidoCodigo: ped.codigo,
          despachadoEm: ped.despachadoEm,
          entregueEm: ped.entregueEm,
          motoboyNome: m?.nome ?? "Motoboy removido",
          motoboyDesligado: m?.statusVinculo === "desligado",
          pagamento: ped.pagamento,
          valorRota: ped.valorRota ?? 0,
          valorRecebido: ped.valorRecebido ?? 0,
        };
      });
    return {
      linhas, lojaNome: b.loja.nome,
      motoboyNome: motoboyFiltro ? nomePorId.get(motoboyFiltro)?.nome : undefined,
    };
  })();
  if (rota.endsWith(".pdf")) {
    await db.auditar(pool, lojaId, usuario.id, "loja.extrato_geral_pdf", {
      inicio, fim, motoboyId: motoboyFiltro || null, entregas: linhas.length,
    });
    const pdf = gerarPdfExtratoGeral(linhas, {
      lojaNome, inicio, fim, motoboyNome, emitidoEm: agora(),
    });
    res.writeHead(200, {
      "Content-Type": "application/pdf",
      "Content-Disposition":
        `attachment; filename="extrato-geral-${inicio}-a-${fim}.pdf"`,
      "Content-Length": pdf.length,
      "Cache-Control": "no-store",
      "X-RotaCerta-Entregas": String(linhas.length),
    });
    res.end(pdf); return true;
  }
  return responder(res, 200, {
    lojaNome, inicio, fim, motoboyNome,
    linhas, totais: totaisExtrato(linhas),
  });
}
if (metodo === "POST" && rota === "/api/financeiro/solicitar") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  const motoboyId = textoValido(corpo.motoboyId, "motoboy", { max: 64 });
  const tipo = opcaoValida(corpo.tipo, "tipo", ["pagamento", "vale"] as const);
  const valor = numeroValido(corpo.valor, "valor", { min: 0.01, max: 1_000_000 });
  const solicitacao = await naLoja(async (b, tx) => {
    if (!b.motoboys.some((m) => m.id === motoboyId)) throw new dom.ErroDominio("Motoboy não encontrado");
    const s = dom.solicitarFinanceiro(b, motoboyId, tipo, valor);
    await db.auditar(tx, lojaId, usuario.id, `financeiro.${tipo}_solicitado`, { motoboyId, valor });
    return s;
  });
  publicarEvento({
    tipo: "pagamento_solicitado", lojaId, destino: "motoboy", motoboyId,
    titulo: tipo === "pagamento" ? "Pagamento registrado pela loja" : "Vale registrado pela loja",
    texto: "Confirme o recebimento no app para valer no seu saldo.",
  });
  return responder(res, 201, { solicitacao });
}
const rotaFin = rota.match(/^\/api\/financeiro\/([^/]+)\/resolver$/);
if (metodo === "POST" && rotaFin) {
  if (!contaMotoboyId) return responder(res, 403, { erro: "Só o motoboy confirma/aceita" });
  let lojaFin = lojaId;
  let vinculoFin = usuario.motoboyId;
  let historicoFin: string[] = [];
  if (typeof corpo.vinculoId === "string" && corpo.vinculoId) {
    const vinculos = await mb.vinculosDaConta(pool, contaMotoboyId);
    const v = vinculos.find((x) => x.vinculoId === corpo.vinculoId);
    if (!v) return responder(res, 404, { erro: "Loja não encontrada no seu cadastro" });
    lojaFin = v.lojaId;
    vinculoFin = v.vinculoId;
    historicoFin = v.historicoIds ?? [];
  }
  if (!lojaFin || !vinculoFin) return responder(res, 409, { erro: "Escolha a loja do acerto" });
  const resultado = await db.comLoja(pool, lojaFin, async (b, tx) => {
    // Solicitação antiga pode estar numa linha duplicada do vínculo
    // consolidado: resolve pelo id dono da solicitação (D9).
    const sol = b.solicitacoes.find((x) => x.id === rotaFin[1]);
    const dono = sol && historicoFin.includes(sol.motoboyId) ? sol.motoboyId : vinculoFin!;
    const s = dom.resolverFinanceiro(b, rotaFin[1], dono, corpo.aceitar === true, usuario.nome);
    await db.auditar(tx, lojaFin, usuario.id, `financeiro.${s.tipo}_${s.status}`, { valor: s.valor });
    return { solicitacao: s, saldo: dom.saldoMotoboy(b, vinculoFin!) };
  });
  publicarEvento({
    tipo: "pagamento_resolvido", lojaId: lojaFin, destino: "loja",
    motoboyId: vinculoFin ?? undefined,
    titulo: resultado.solicitacao.status === "confirmada"
      ? "Motoboy confirmou o recebimento" : "Motoboy recusou a solicitação",
    texto: `${usuario.nome} respondeu à solicitação de ${resultado.solicitacao.tipo}.`,
  });
  return responder(res, 200, resultado);
}

// ---- administração: exportação e expurgo LGPD ----
if (metodo === "POST" && rota === "/api/admin/exportar") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  await confirmarSenhaAdmin();
  const bExport = await db.lerLoja(pool, lojaId);
  const dados = ((b) => ({
      exportadoEm: agora(),
      loja: b.loja,
      motoboys: b.motoboys.map(motoboyPublico),
      // Exportação não leva código de devolução vigente nem
      // localizador/código do cliente (pedidoParaLoja já os tira).
      pedidos: b.pedidos.map((p) => {
        const { codigoDevolucao: _d, ...resto } = pedidoParaLoja(p);
        return resto;
      }),
      tabelas: b.tabelas,
      lancamentos: b.lancamentos,
      solicitacoes: b.solicitacoes,
    }))(bExport);
  await db.auditar(pool, lojaId, usuario.id, "lgpd.exportacao", {
    pedidos: dados.pedidos.length,
    motoboys: dados.motoboys.length,
  });
  return responder(res, 200, dados);
}
if (metodo === "POST" && rota === "/api/admin/expurgo") {
  if (!ehAdmin) return responder(res, 403, { erro: "Só administrador" });
  await confirmarSenhaAdmin();
  const resultado = await db.expurgarDadosAntigos(pool, 90, 180, lojaId);
  await db.auditar(pool, lojaId, usuario.id, "lgpd.expurgo", { ...resultado });
  return responder(res, 200, resultado);
}

  return false;
}

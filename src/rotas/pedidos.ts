// Rotas: pedidos — refatoração etapa 10. Código movido do handler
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

export async function rotasPedidos(ctx: ContextoAutenticado): Promise<boolean> {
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
// ---- pedidos ----
const validarNovoPedido = (c: Record<string, unknown>): dom.NovoPedido => ({
  codigo: textoValido(c.codigo, "código do pedido", { max: 32 }),
  localizador:
    c.localizador === undefined
      ? undefined
      : textoValido(c.localizador, "localizador", { max: 64, obrigatorio: false }) || undefined,
  cliente: textoValido(c.cliente, "cliente", { max: 120 }),
  itensResumo: textoValido(c.itensResumo, "itens", { max: 500, obrigatorio: false }),
  endereco: textoValido(c.endereco, "endereço", { max: 300, obrigatorio: false }),
  bairro: textoValido(c.bairro, "bairro", { max: 80, obrigatorio: false }),
  lat: numeroValido(c.lat, "latitude", { min: -90, max: 90 }),
  lng: numeroValido(c.lng, "longitude", { min: -180, max: 180 }),
  pagamento: opcaoValida(c.pagamento, "pagamento", ["online", "dinheiro", "maquininha"] as const),
  trocoPara:
    c.trocoPara === undefined || c.trocoPara === null
      ? undefined
      : Math.round(numeroValido(c.trocoPara, "troco para", { min: 0, max: 100_000 }) * 100) / 100,
  valorPedido:
    Math.round(numeroValido(c.valorPedido ?? 0, "valor do pedido", { min: 0, max: 1_000_000 }) * 100) / 100,
  // A cobrar na entrega: informado pela loja ou, em dinheiro/
  // maquininha sem informe, o próprio valor do pedido manual.
  valorACobrar:
    c.valorACobrar === undefined || c.valorACobrar === null
      ? c.pagamento === "dinheiro" || c.pagamento === "maquininha"
        ? Math.round(numeroValido(c.valorPedido ?? 0, "valor do pedido", { min: 0, max: 1_000_000 }) * 100) / 100 || undefined
        : undefined
      : Math.round(numeroValido(c.valorACobrar, "valor a cobrar", { min: 0, max: 1_000_000 }) * 100) / 100,
  temBebida: typeof c.temBebida === "boolean" ? c.temBebida : undefined,
  observacaoCliente: textoValido(c.observacaoCliente, "observação do cliente", {
    max: 500,
    obrigatorio: false,
  }),
  // Pedido manual: código que o cliente informa na entrega, se a
  // loja quiser conferir localmente (guardado cifrado, sem tela).
  codigoClienteEsperado:
    c.codigoClienteEsperado === undefined || c.codigoClienteEsperado === ""
      ? undefined
      : dom.codigoEntregaValido(
          textoValido(c.codigoClienteEsperado, "código do cliente", { max: 32 }),
        ),
});
if (metodo === "POST" && rota === "/api/pedidos") {
  if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
  const pedido = await naLoja((b) => pedidoParaLoja(dom.criarPedido(b, validarNovoPedido(corpo))));
  return responder(res, 201, { pedido });
}
if (metodo === "POST" && rota === "/api/despachar") {
  if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
  const pedidoIds = listaIdsValida(corpo.pedidoIds, "pedidos");
  const motoboyId = textoValido(corpo.motoboyId, "motoboy", { max: 64 });
  // Motoboy bloqueado pela plataforma não recebe despacho
  // novo — trava no servidor, não só escondendo na tela.
  const bloqueadoDespacho = await pool.query(
    `SELECT c.bloqueado_em FROM motoboys m
       JOIN contas_motoboy c ON c.id = m.conta_id
      WHERE m.id = $1 AND m.loja_id = $2`,
    [motoboyId, lojaId],
  );
  if (bloqueadoDespacho.rows[0]?.bloqueado_em) {
    return responder(res, 403, {
      erro: "Este motoboy está bloqueado pelo administrador do RotaCerta e não pode receber despacho novo. Despache para outro motoboy.",
      contaBloqueada: true,
    });
  }
  // Motoboy que ainda não aceitou os documentos vigentes não
  // recebe rota nova (extrato/acerto dele seguem visíveis).
  const contaDespacho = await pool.query(
    `SELECT m.conta_id, u.id AS usuario_id FROM motoboys m
       LEFT JOIN usuarios u ON u.motoboy_id = m.id AND u.loja_id = m.loja_id
      WHERE m.id = $1 AND m.loja_id = $2`,
    [motoboyId, lojaId],
  );
  const linhaDespacho = contaDespacho.rows[0];
  if (linhaDespacho && !(await db.aceitouDocumentos(pool, {
    usuarioId: linhaDespacho.usuario_id ?? null,
    contaMotoboyId: linhaDespacho.conta_id ?? null,
  }, DOCUMENTOS_VERSAO, infoDocumentos().hash))) {
    return responder(res, 403, {
      erro: "Este motoboy ainda não aceitou os Termos de Uso e o Aviso de Privacidade vigentes e não pode receber rota nova. Peça para ele abrir o aplicativo atualizado e aceitar; o extrato e o acerto dele continuam visíveis.",
      aceiteDocumentosPendente: true,
      documentosLegais: infoDocumentos(),
    });
  }
  const { pedidos, orderIdsIfood, idsIfoodInternos } = await naLoja(async (b, tx) => {
    const despachados = dom.despachar(b, pedidoIds, motoboyId);
    await db.auditar(tx, lojaId, usuario.id, "pedidos.despachados", {
      motoboyId,
      codigos: despachados.map((p) => p.codigo),
    });
    return {
      pedidos: despachados.map(pedidoParaLoja),
      orderIdsIfood: despachados
        .map((p) => p.ifoodOrderId)
        .filter((x): x is string => Boolean(x)),
      idsIfoodInternos: despachados
        .filter((p) => p.ifoodOrderId)
        .map((p) => p.id),
    };
  });
  // Dispatch oficial por pedido do iFood, com o token da loja, em
  // SEGUNDO PLANO: a resposta ao painel sai assim que o despacho
  // local grava, sem somar a latência do iFood (clique repetido
  // não duplica: o pedido já saiu do estado despachável).
  for (const orderId of orderIdsIfood) {
    avisarIfoodEmSegundoPlano("dispatch", () =>
      despacharDaLoja(pool, lojaId, orderId),
    );
  }
  // Módulo Logistics: sequência automatizada até "saiu
  // para entrega" — assignDriver → goingToOrigin →
  // arrivedAtOrigin → dispatch, em segundo plano, idempotente.
  // Pedido manual não entra aqui (sem ifoodOrderId).
  for (const pedidoIdInterno of idsIfoodInternos) {
    avancarLogisticaEmSegundoPlano(pool, lojaId, pedidoIdInterno, "dispatch");
  }
  publicarEvento({
    tipo: "despacho", lojaId, destino: "motoboy", motoboyId,
    titulo: pedidos.length > 1
      ? `${pedidos.length} pedidos despachados para você`
      : "Novo despacho para você",
    texto: pedidos.map((p) => `#${p.codigo}`).join(", "),
    pedidoCodigo: pedidos[0]?.codigo,
  });
  return responder(res, 200, {
    pedidos,
    ifoodAviso: !orderIdsIfood.length
      ? "sem_pedidos_ifood"
      : ifoodLigado()
        ? "pendente"
        : "desligado",
  });
}
const rotaSaldo = rota.match(/^\/api\/saldos-a-devolver\/([^/]+)\/confirmar$/);
if (metodo === "POST" && rotaSaldo) {
  // A loja confirma o recebimento (o nome de quem confirmou aparece
  // para o motoboy); motoboy não confirma o próprio.
  if (!ehLoja) return responder(res, 403, { erro: "Só a loja confirma o recebimento de valores" });
  const saldo = await naLoja(async (b, tx) => {
    const confirmado = dom.confirmarRecebimentoValor(b, rotaSaldo[1], usuario.nome);
    await db.auditar(tx, lojaId, usuario.id, "valor.recebimento_confirmado", {
      saldoId: confirmado.id, motoboyId: confirmado.motoboyId,
      pedidoCodigo: confirmado.pedidoCodigo, valor: confirmado.valor,
      forma: confirmado.forma,
    });
    return confirmado;
  });
  return responder(res, 200, { saldo });
}
const rotaPedido = rota.match(/^\/api\/pedidos\/([^/]+)\/([a-z-]+)$/);
if (metodo === "POST" && rotaPedido) {
  const [, id, acao] = rotaPedido;
  // Cancelamento não existe no RotaCerta (logística): a loja cancela
  // direto no painel do iFood. Decisão de pagamento da rota
  // cancelada e encerramento manual são só do administrador;
  // despachar/retornar/código de devolução são da loja.
  if (
    ["decidir-pagamento-cancelamento", "encerrar-preso", "aprovar-localizacao", "nao-devolvido"].includes(acao) &&
    !ehAdmin
  ) {
    return responder(res, 403, { erro: "Só administrador" });
  }
  if (acao === "retornar" && ehLoja) {
    // Retornar pedido despachado dentro do app (troca de motoboy):
    // desfaz só o despacho local, sem comunicar nada ao iFood.
    const pedido = await naLoja(async (b, tx) => {
      const p = dom.retornarPedidoDespachado(b, id, usuario.nome);
      const ultimo = p.retornosDespacho?.[p.retornosDespacho.length - 1];
      await db.auditar(tx, lojaId, usuario.id, "pedido.despacho_retornado", {
        codigo: p.codigo,
        motoboyAnteriorId: ultimo?.motoboyAnteriorId,
        perfil: usuario.perfil,
      });
      return pedidoParaLoja(p);
    });
    return responder(res, 200, {
      pedido,
      mensagem: "Pedido retornado para a fila. Despache para o motoboy certo quando quiser — nada foi comunicado ao iFood.",
    });
  }
  if (acao === "encerrar-preso" && ehAdmin) {
    // Saída manual de emergência: pedido despachado preso já
    // concluído/cancelado fora do app. Exige confirmação
    // explícita, encerra só localmente (sem chamar o iFood),
    // taxa uma vez e auditoria completa.
    if (corpo.confirmar !== true)
      return responder(res, 400, {
        erro: "Confirme o encerramento manual: use só se o pedido já foi concluído ou cancelado fora do app.",
      });
    const pedido = await naLoja(async (b, tx) => {
      const p = dom.encerrarPedidoPreso(b, id, usuario.nome);
      await db.auditar(tx, lojaId, usuario.id, "pedido.encerramento_manual", {
        codigo: p.codigo, statusAnterior: p.encerramentoManual?.statusAnterior,
      });
      return pedidoParaLoja(p);
    });
    return responder(res, 200, {
      pedido, removerDaTela: true,
      mensagem: "Pedido encerrado manualmente e removido da fila.",
    });
  }
  if (acao === "pronto" && ehLoja) {
    const { pedido, ifoodOrderId } = await naLoja((b) => {
      const p = dom.marcarPronto(b, id);
      return { pedido: pedidoParaLoja(p), ifoodOrderId: p.ifoodOrderId };
    });
    if (ifoodOrderId) {
      avisarIfoodEmSegundoPlano("ready_to_pickup", () =>
        marcarProntoDaLoja(pool, lojaId, ifoodOrderId),
      );
    }
    return responder(res, 200, {
      pedido,
      ifoodAviso: !ifoodOrderId
        ? "sem_pedidos_ifood"
        : ifoodLigado()
          ? "pendente"
          : "desligado",
    });
  }
  if (acao === "editar" && ehLoja) {
    const mudancas: { observacaoLoja?: string; temBebida?: boolean } = {};
    if (corpo.observacaoLoja !== undefined)
      mudancas.observacaoLoja = textoValido(corpo.observacaoLoja, "observação", {
        max: 500,
        obrigatorio: false,
      });
    if (corpo.temBebida !== undefined) {
      if (typeof corpo.temBebida !== "boolean") throw new ErroValidacao("temBebida inválido");
      mudancas.temBebida = corpo.temBebida;
    }
    return responder(res, 200, {
      pedido: await naLoja((b) => pedidoParaLoja(dom.editarAntesDoDespacho(b, id, mudancas, usuario.nome))),
    });
  }
  if (acao === "nao-devolvido") {
    // Pedido não devolvido: decisão financeira só da loja.
    // Cancela o prazo automático de 24h.
    if (!ehAdmin)
      return responder(res, 403, { erro: "Só a loja decide o desconto de pedido não devolvido" });
    const opcao = opcaoValida(corpo.opcao, "opção", ["nenhum", "parcial", "total"] as const);
    const valorInformado =
      corpo.valorPedido === undefined || corpo.valorPedido === null
        ? undefined
        : numeroValido(corpo.valorPedido, "valor do pedido", { min: 0, max: 1_000_000 });
    const pedido = await naLoja(async (b, tx) => {
      const p = dom.encerrarNaoDevolvido(b, id, opcao, usuario.nome, valorInformado);
      await db.auditar(tx, lojaId, usuario.id, "pedido.nao_devolvido", {
        codigo: p.codigo, motoboyId: p.motoboyId, opcao,
        valorDescontado: p.naoDevolucao?.valorDescontado,
      });
      return pedidoParaLoja(p);
    });
    return responder(res, 200, { pedido });
  }
  if (acao === "decidir-pagamento-cancelamento") {
    if (!ehAdmin)
      return responder(res, 403, { erro: "Só administrador decide o pagamento da rota cancelada" });
    const opcao = opcaoValida(corpo.opcao, "opção", ["integral", "parcial", "nenhum"] as const);
    const pedido = await naLoja(async (b, tx) => {
      const p = dom.decidirPagamentoRotaCancelada(b, id, opcao, usuario.nome);
      await db.auditar(tx, lojaId, usuario.id, "rota_cancelada.decisao", {
        codigo: p.codigo,
        opcao,
        valorPago: p.pagamentoRotaCancelada?.valorPago,
      });
      return pedidoParaLoja(p);
    });
    return responder(res, 200, { pedido });
  }
  if (acao === "gerar-codigo-devolucao" && ehLoja) {
    return responder(res, 200, {
      pedido: await naLoja((b) => pedidoParaLoja(dom.gerarCodigoDevolucao(b, id))),
    });
  }
  if (acao === "aprovar-localizacao" && ehAdmin) {
    const pedido = await naLoja(async (b, tx) => {
      const p = dom.aprovarLocalizacaoErrada(b, id, corpo.aprovar === true, usuario.nome);
      await db.auditar(tx, lojaId, usuario.id, "localizacao.decisao", {
        codigo: p.codigo,
        aprovada: corpo.aprovar === true,
      });
      return pedidoParaLoja(p);
    });
    return responder(res, 200, { pedido });
  }
  if (usuario.perfil === "motoboy" && usuario.motoboyId) {
    const meuId = usuario.motoboyId;
    if (acao === "cheguei") {
      // Botão CHEGUEI: registra a chegada ao cliente
      // (persistida; idempotente) e avisa o iFood em segundo
      // plano (arrivedAtDestination, retomando etapas pendentes
      // antes). Falha do iFood não bloqueia o campo do código.
      // Pedido manual: só registro local. Cancelado/devolução:
      // registrarChegada recusa (fluxo próprio, sem CHEGUEI).
      const gpsChegada =
        corpo.gps && typeof corpo.gps === "object"
          ? {
              lat: numeroValido((corpo.gps as Record<string, unknown>).lat, "latitude", { min: -90, max: 90 }),
              lng: numeroValido((corpo.gps as Record<string, unknown>).lng, "longitude", { min: -180, max: 180 }),
            }
          : undefined;
      const { pedido, ehIfood } = await naLoja(async (b, tx) => {
        const p = dom.registrarChegada(b, id, meuId, gpsChegada);
        await db.auditar(tx, lojaId, usuario.id, "pedido.chegou_ao_cliente", {
          codigo: p.codigo,
          distanciaChegadaM: p.distanciaChegadaM ?? null,
          // só sinal: chegou "longe" não bloqueia o código.
          sinalDistancia: (p.distanciaChegadaM ?? 0) > 300,
        });
        return { pedido: pedidoParaMotoboy(p), ehIfood: Boolean(p.ifoodOrderId) };
      });
      if (ehIfood) {
        avancarLogisticaEmSegundoPlano(pool, lojaId, id, "arrivedAtDestination");
      }
      return responder(res, 200, {
        pedido,
        mensagem: "Chegada registrada. Peça o código ao cliente e confirme a entrega.",
      });
    }
    if (acao === "confirmar-entrega") {
      const codigoBruto = textoValido(corpo.codigoCliente, "código do cliente", { max: 32 });
      const gps =
        corpo.gps && typeof corpo.gps === "object"
          ? {
              lat: numeroValido((corpo.gps as Record<string, unknown>).lat, "latitude", { min: -90, max: 90 }),
              lng: numeroValido((corpo.gps as Record<string, unknown>).lng, "longitude", { min: -180, max: 180 }),
            }
          : undefined;
      const valorRecebido =
        corpo.valorRecebido === undefined || corpo.valorRecebido === null
          ? undefined
          : numeroValido(corpo.valorRecebido, "valor recebido", { min: 0, max: 100_000 });

      // 1) Prepara: pedido em rota com este motoboy, formato do
      // código e bloqueio temporário. Grava já (ex.: bloqueio
      // vencido zerando o contador).
      const preparo = await naLoja((b) => {
        const { pedido: p, codigo } = dom.prepararConfirmacaoEntrega(b, id, meuId, codigoBruto);
        return {
          codigo,
          ifoodOrderId: p.ifoodOrderId,
          codigoEsperado: p.codigoClienteEsperado,
          chegou: Boolean(p.logistica?.chegouEm),
          chegadaAvisada: Boolean(p.logistica?.etapas?.arrivedAtDestination),
          // pedido no fluxo Logistics verifica o código
          // pelo endpoint Logistics (última etapa da sequência
          // oficial); fora dele, segue pelo módulo Order.
          viaLogistica: Boolean(
            p.logistica?.chegouEm ||
            p.logistica?.codigoSolicitadoEm ||
            p.logistica?.etapas?.assignDriver,
          ),
        };
      });
      const { codigo } = preparo;

      // Tentativa recusada: grava em transação PRÓPRIA (não se perde
      // no rollback do erro) e audita sem o código digitado.
      const registrarRecusa = async (origem: "ifood" | "local") =>
        naLoja(async (b, tx) => {
          const r = dom.registrarTentativaCodigoRecusada(b, id);
          const p = b.pedidos.find((x) => x.id === id)!;
          await db.auditar(tx, lojaId, usuario.id, "pedido.codigo_entrega_recusado", {
            codigo: p.codigo, origem, tentativas: r.tentativas,
            bloqueado: Boolean(r.bloqueadoAte),
          });
          return r;
        });
      const mensagemRecusa = (origem: "ifood" | "local", bloqueadoAte?: string) =>
        bloqueadoAte
          ? "Código recusado. Muitas tentativas neste pedido: aguarde 15 min ou fale com a loja pelo chat."
          : origem === "ifood"
            ? "Código recusado pelo iFood. Confira o código com o cliente e tente novamente — o pedido continua em rota."
            : "Código incorreto. Confira o código com o cliente e tente novamente — o pedido continua em rota.";

      // 2) Quem valida: pedido iFood -> o iFood, com EXATAMENTE o
      // código digitado (nunca o localizador). Só entrega/lança a
      // taxa se o iFood aceitar. Manual com código cadastrado ->
      // conferência local. Manual sem código -> prova interna.
      if (preparo.ifoodOrderId) {
        if (!ifoodLigado()) {
          return responder(res, 503, {
            erro: "A integração com o iFood está desligada no servidor, então não consigo validar o código agora. O pedido continua em rota — fale com a loja.",
          });
        }
        // CHEGUEI avisa arrivedAtDestination em segundo plano;
        // se o motoboy digitar o código antes de confirmar, o
        // iFood pode recusar o verify com 412 (chegada não
        // registrada). Espera a etapa concluir (teto curto)
        // antes de validar — só quando ela está pendente.
        if (preparo.chegou && !preparo.chegadaAvisada) {
          await Promise.race([
            avancarLogistica(pool, lojaId, id, "arrivedAtDestination"),
            new Promise((r) => setTimeout(r, 8_000)),
          ]).catch(() => {});
        }
        try {
          await confirmarEntregaDaLoja(pool, lojaId, preparo.ifoodOrderId, codigo, {
            viaLogistica: preparo.viaLogistica,
          });
        } catch (e) {
          // Pedido JÁ CONCLUÍDO no iFood (concluído no Gestor, por
          // timeout ou outro caminho): o iFood recusa o código —
          // inclusive com 400 — mas isso NÃO é código errado.
          // Confere os detalhes primeiro: se concluiu, reconcilia
          // na hora, sai da tela do motoboy e não conta tentativa.
          let conferenciaFalhou = false;
          {
            // Evidência de pedido já terminal: status nos
            // detalhes (quando a API manda — a lista oficial de
            // campos pode não trazer status) OU recusa por
            // inelegibilidade/estado (404/409/412) OU mensagem
            // de já concluído/verificado. Sem evidência e sem
            // conseguir conferir, NÃO chamamos de código errado.
            let jaConcluido = false;
            const erroVerify = e as { status?: number; codigoErro?: string; mensagemIfood?: string };
            const textoErro = `${erroVerify.codigoErro ?? ""} ${erroVerify.mensagemIfood ?? ""}`.toLowerCase();
            if (
              [404, 409, 412].includes(erroVerify.status ?? 0) ||
              /already|concluded|delivered|verified|já conclu|ja conclu|finalizad/.test(textoErro)
            ) jaConcluido = true;
            if (!jaConcluido) {
              try {
                const detalhes = (await detalhesPedidoDaLoja(
                  pool, lojaId, preparo.ifoodOrderId,
                )) as Record<string, unknown> | null;
                const st = String(
                  detalhes?.orderStatus ?? detalhes?.status ?? detalhes?.state ??
                  (detalhes?.delivery as Record<string, unknown> | undefined)?.status ?? "",
                ).toUpperCase();
                jaConcluido = ["CONCLUDED", "DELIVERED", "CON", "DLV", "CANCELLED", "CAN"].includes(st);
                if (!st) {
                  await db.auditar(pool, lojaId, usuario.id, "ifood.reconciliacao_sem_remocao", {
                    orderId: preparo.ifoodOrderId, origem: "confirmar_entrega",
                    statusDetalhes: null,
                    camposDetalhes: detalhes ? Object.keys(detalhes).slice(0, 40) : [],
                  }).catch(() => {});
                }
              } catch { conferenciaFalhou = true; }
            }
            if (jaConcluido) {
              const pedido = await naLoja(async (b, tx) => {
                const p = dom.concluirPedidoIfood(b, id);
                if (!p.codigoClienteDigitado) p.codigoClienteDigitado = codigo;
                if (valorRecebido !== undefined && p.valorRecebido === undefined)
                  p.valorRecebido = Math.round(valorRecebido * 100) / 100;
                await db.auditar(tx, lojaId, usuario.id, "pedido.entregue", {
                  codigo: p.codigo, reconciliadoIfood: true,
                });
                return pedidoParaMotoboy(p);
              });
              await db.auditar(pool, lojaId, usuario.id, "ifood.verify_delivery_code", {
                ok: true, reconciliado: true,
              }).catch(() => {});
              return responder(res, 200, {
                pedido, ifoodAvisado: true, jaConcluidoNoIfood: true,
                removerDaTela: true,
                mensagem: "Este pedido já estava concluído no iFood. Ele foi removido da sua tela — boa rota!",
              });
            }
          }
          if (conferenciaFalhou && (e as { status?: number }).status !== 422) {
            await registrarErroIfood(pool, e, {
              lojaId, contexto: { origem: "confirmar_entrega", conferenciaFalhou: true },
            });
            return responder(res, 502, {
              erro: "Não consegui confirmar com o iFood se este pedido já foi concluído, então não vou tratar como código errado. O pedido continua em rota — tente de novo em instantes ou peça para a loja verificar.",
            });
          }
          if (erroCodigoEntregaRecusado(e)) {
            const r = await registrarRecusa("ifood");
            await registrarErroIfood(pool, e, {
              lojaId, tentativa: r.tentativas,
              contexto: { origem: "confirmar_entrega", tentativas: r.tentativas },
            });
            return responder(res, 422, {
              erro: mensagemRecusa("ifood", r.bloqueadoAte),
              tentativasCodigo: r.tentativas,
              ...(r.bloqueadoAte ? { bloqueadoAte: r.bloqueadoAte } : {}),
            });
          }
          // API fora/token/estado inválido: NÃO entrega, NÃO conta
          // como código errado. Diagnóstico sanitizado + mensagem
          // específica para o motoboy tentar de novo/falar com a loja.
          await registrarErroIfood(pool, e, {
            lojaId, contexto: { origem: "confirmar_entrega" },
          });
          await db.auditar(pool, lojaId, usuario.id, "ifood.verify_delivery_code", {
            ok: false,
          }).catch(() => {});
          return responder(res, 502, {
            erro: `${mensagemSimplesErroIfood(e)} O pedido continua em rota — tente novamente ou fale com a loja pelo chat.`,
          });
        }
        await db.auditar(pool, lojaId, usuario.id, "ifood.verify_delivery_code", {
          ok: true,
        }).catch(() => {});
      } else if (preparo.codigoEsperado && codigo !== preparo.codigoEsperado) {
        const r = await registrarRecusa("local");
        return responder(res, 422, {
          erro: mensagemRecusa("local", r.bloqueadoAte),
          tentativasCodigo: r.tentativas,
          ...(r.bloqueadoAte ? { bloqueadoAte: r.bloqueadoAte } : {}),
        });
      }

      // 3) Validado: conclui localmente e lança a taxa uma vez.
      // Se o evento CONCLUDED chegou no meio, concluirEntregaLocal
      // é idempotente (já entregue = não lança de novo).
      const pedido = await naLoja(async (b, tx) => {
        const p = dom.concluirEntregaLocal(b, id, meuId, codigo, gps, valorRecebido);
        await db.auditar(tx, lojaId, usuario.id, "pedido.entregue", {
          codigo: p.codigo,
          distanciaM: p.distanciaConfirmacaoM ?? null,
          sinalDistancia: (p.distanciaConfirmacaoM ?? 0) > 300,
          validacao: preparo.ifoodOrderId ? "ifood" : "local",
        });
        return pedidoParaMotoboy(p);
      });
      return responder(res, 200, {
        pedido,
        ifoodAvisado: Boolean(preparo.ifoodOrderId),
        removerDaTela: true,
        mensagem: "Entrega confirmada. Boa rota!",
      });
    }
    if (acao === "solicitar-codigo-devolucao") {
      // Pedido cancelado já despachado: motoboy retorna à loja e
      // pede o código de devolução. O pedido vai para o chat da
      // loja (bolinha de notificação) e fica auditado; a devolução
      // só conclui digitando o código informado pela loja.
      const resultado = await naLoja(async (b, tx) => {
        const p = b.pedidos.find((x) => x.id === id);
        if (!p || p.motoboyId !== meuId || p.status !== "devolucao_pendente") {
          throw new dom.ErroDominio("Este pedido não está aguardando devolução com você");
        }
        const msg: Banco["mensagens"][number] = {
          id: novoId(),
          motoboyId: meuId,
          de: "motoboy",
          autorNome: usuario.nome,
          texto: `Pedido #${p.codigo} foi cancelado e estou retornando à loja para devolver. Pode me passar o código de devolução?`,
          criadoEm: agora(),
        };
        b.mensagens.push(msg);
        await db.auditar(tx, lojaId, usuario.id, "pedido.codigo_devolucao_solicitado", {
          codigo: p.codigo,
        });
        return { mensagem: msg };
      });
      return responder(res, 200, {
        ...resultado,
        aviso: "Pedido de código enviado para a loja no chat. Ao chegar, digite aqui o código que a loja informar.",
      });
    }
    if (acao === "confirmar-devolucao") {
      if (!limiteCodigoDevolucao.permitir(`${usuario.id}:${id}`))
        return responder(res, 429, {
          erro: "Muitas tentativas de código de devolução. Fale com a loja pelo chat e tente em 15 minutos.",
        });
      const codigo = textoValido(corpo.codigo, "código de devolução", { max: 16 });
      return responder(res, 200, {
        pedido: await naLoja((b) => pedidoParaMotoboy(dom.confirmarDevolucao(b, id, meuId, codigo))),
      });
    }
    if (acao === "localizacao-errada") {
      const lat = numeroValido(corpo.lat, "latitude", { min: -90, max: 90 });
      const lng = numeroValido(corpo.lng, "longitude", { min: -180, max: 180 });
      return responder(res, 200, {
        pedido: await naLoja((b) => pedidoParaMotoboy(dom.relatarLocalizacaoErrada(b, id, meuId, lat, lng))),
      });
    }
  }
  return responder(res, 403, { erro: "Ação não permitida para este perfil" });
}

  return false;
}

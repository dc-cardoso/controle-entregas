// Rotas: motoboy — refatoração etapa 10. Código movido do handler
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

export async function rotasMotoboy(ctx: ContextoAutenticado): Promise<boolean> {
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
// ---- conta global do motoboy ----
if (usuario.perfil === "motoboy" && contaMotoboyId) {
  const contaAtual = async () => {
    const conta = await mb.buscarContaPorId(pool, contaMotoboyId);
    if (!conta) throw new ErroHttp(404, "Conta não encontrada");
    return conta;
  };
  const resumoConta = async () => {
    const conta = await contaAtual();
    const vinculos = await mb.vinculosDaConta(pool, contaMotoboyId);
    const agoraIso = agora();
    return {
      conta: mb.contaMascarada(conta),
      codigoIdentificador: decifrarOuIlegivel(conta.codigo_cifrado),
      finalidadeCadastro: mb.FINALIDADE_CADASTRO,
      lojaAtivaId: conta.loja_ativa_id ?? undefined,
      vinculos: vinculos.filter((v) => ["ativo", "suspenso"].includes(v.statusVinculo)),
      convites: vinculos.filter(
        (v) => v.statusVinculo === "pendente" &&
          (!v.conviteExpiraEm || v.conviteExpiraEm > agoraIso),
      ),
      lojasTrabalhadas: vinculos
        .filter(lojaTrabalhada)
        .map((v) => ({ ...v, saldoFinal: mb.classificarSaldoFinal(v.saldo) })),
    };
  };
  if (metodo === "GET" && rota === "/api/motoboy/conta") {
    return responder(res, 200, await resumoConta());
  }
  if (metodo === "GET" && rota === "/api/motoboy/conta/exportar") {
    const resumo = await resumoConta();
    const extratos = [];
    for (const v of [...resumo.vinculos, ...resumo.lojasTrabalhadas]) {
      extratos.push(await mb.extratoVinculo(pool, contaMotoboyId, v.vinculoId));
    }
    await db.auditar(pool, null, contaMotoboyId, "motoboy.dados_exportados", {});
    // Exportação é o único lugar com os dados completos do próprio
    // motoboy; respostas rotineiras vão mascaradas (M3).
    const contaPropria = await contaAtual();
    return responder(res, 200, {
      exportadoEm: agora(), ...resumo,
      conta: mb.contaCompleta(contaPropria), extratos,
    });
  }
  if (metodo === "POST" && rota === "/api/motoboy/conta/completar-identificacao") {
    // Conta migrada do modelo antigo completa a identificação (D3).
    // Nome/CPF já guardados valem se o formulário não os enviar
    // (o formulário não tinha esses campos e o servidor os
    // exigia — beco sem saída). Se enviar, o enviado prevalece,
    // pois a conta antiga pode ter só o primeiro nome.
    const conta = await contaAtual();
    if (corpo.aceiteTermos !== true) {
      return responder(res, 400, { erro: "É preciso aceitar os termos para completar a identificação." });
    }
    const aceitouDocsCompletar = corpo.versaoDocumentos === DOCUMENTOS_VERSAO;
    const cpfGuardadoResultado = decifrarResultado(conta.cpf_cifrado);
    const cpfEnviado = typeof corpo.cpf === "string" &&
      corpo.cpf.replace(/\D/g, "");
    // DATA-01: CPF guardado ilegível e formulário sem CPF: pede o
    // CPF explicitamente em vez de falhar como "CPF inválido" ou
    // sobrescrever o cifrado com vazio. Com CPF enviado, o valor
    // novo explícito substitui (correção deliberada).
    if (cpfGuardadoResultado.ilegivel && !cpfEnviado) {
      return responder(res, 400, {
        erro: "Seu CPF guardado está ilegível no sistema. Informe o CPF para completar a identificação.",
        cpfIlegivel: true,
      });
    }
    const cpfGuardado = cpfGuardadoResultado.valor;
    const dados = mb.validarIdentificacao({
      ...corpo,
      nome: (typeof corpo.nome === "string" && corpo.nome.trim()) ? corpo.nome : conta.nome,
      cpf: (typeof corpo.cpf === "string" && corpo.cpf.replace(/\D/g, "")) ? corpo.cpf : cpfGuardado,
      telefone: conta.telefone,
    });
    const [cpfV2, cpfV1] = hashesSensivel(dados.cpf, "cpf");
    const jaCpf = await pool.query(
      "SELECT id FROM contas_motoboy WHERE cpf_hash IN ($1, $2) AND id <> $3",
      [cpfV2, cpfV1, contaMotoboyId],
    );
    if (jaCpf.rows.length)
      return responder(res, 409, { erro: ERRO_CADASTRO_GENERICO });
    await pool.query(
      // cnh_cifrada (coluna legada) NÃO é tocada: CPF só, sem CNH,
      // e campo guardado nunca é apagado por esta escrita.
      `UPDATE contas_motoboy SET nome = $2, email = $3, cpf_cifrado = $4,
         cpf_hash = $5, data_nascimento_cifrada = $6, endereco_cifrado = $7,
         placa = $8, identificacao_pendente = false,
         termos_aceitos_em = COALESCE(termos_aceitos_em, $9),
         termos_versao = COALESCE(termos_versao, $10), atualizado_em = $9
       WHERE id = $1`,
      [
        contaMotoboyId, dados.nome, dados.email ?? conta.email,
        cifrar(dados.cpf), hashSensivel(dados.cpf, "cpf"),
        cifrar(dados.dataNascimento), cifrar(JSON.stringify(dados.endereco)),
        dados.placa, agora(), mb.TERMOS_VERSAO,
      ],
    );
    if (aceitouDocsCompletar) {
      await db.registrarAceiteDocumentos(pool, {
        perfil: "motoboy", usuarioId: usuario.id,
        contaMotoboyId, versao: DOCUMENTOS_VERSAO,
        hashDocumentos: infoDocumentos().hash, ipHash: hashIpAceite(ip),
      });
      aceitesConfirmados.add(chaveAceite);
    }
    await db.auditar(pool, null, contaMotoboyId, "motoboy.identificacao_completada", {});
    return responder(res, 200, { ok: true, ...(await resumoConta()) });
  }
  if (metodo === "POST" && rota === "/api/motoboy/conta/editar") {
    // Edita dados de contato/veículo/endereço. CPF e telefone só pelo
    // suporte (identidade/login não mudam por aqui).
    const conta = await contaAtual();
    if (conta.identificacao_pendente) {
      return responder(res, 400, {
        erro: "Complete sua identificação primeiro (nome completo, CPF, nascimento, endereço).",
        identificacaoPendente: true,
      });
    }
    const atual = mb.contaCompleta(conta);
    // DATA-01: campo guardado ilegível não bloqueia editar o resto
    // nem é sobrescrito. CPF não é gravado nesta rota; nascimento/
    // endereço ilegíveis e não reenviados mantêm o cifrado original
    // byte a byte. Os valores de preenchimento abaixo servem SÓ
    // para a validação dos demais campos e nunca são persistidos
    // (a gravação usa o cifrado original nesses casos).
    const cpfIlegivel = decifrarResultado(conta.cpf_cifrado).ilegivel;
    const nascIlegivel =
      decifrarResultado(conta.data_nascimento_cifrada).ilegivel;
    const endIlegivel = decifrarResultado(conta.endereco_cifrado).ilegivel;
    const dados = mb.validarIdentificacao({
      nome: corpo.nome ?? atual.nome,
      telefone: conta.telefone,
      email: corpo.email ?? atual.email,
      cpf: cpfIlegivel ? "52998224725" : atual.cpf,
      dataNascimento: corpo.dataNascimento ??
        (nascIlegivel ? "1990-01-01" : atual.dataNascimento),
      endereco: corpo.endereco ?? (endIlegivel
        ? { logradouro: "ilegível", numero: "0", bairro: "ilegível",
            cidade: "ilegível", uf: "DF", cep: "70000000" }
        : atual.endereco),
      placa: corpo.placa ?? atual.placa,
    });
    await pool.query(
      `UPDATE contas_motoboy SET nome = $2, email = $3,
         data_nascimento_cifrada = $4, endereco_cifrado = $5,
         placa = $6, atualizado_em = $7 WHERE id = $1`,
      [
        contaMotoboyId, dados.nome, dados.email ?? null,
        corpo.dataNascimento === undefined && nascIlegivel
          ? conta.data_nascimento_cifrada
          : cifrar(dados.dataNascimento),
        corpo.endereco === undefined && endIlegivel
          ? conta.endereco_cifrado
          : cifrar(JSON.stringify(dados.endereco)),
        dados.placa, agora(),
      ],
    );
    await db.auditar(pool, null, contaMotoboyId, "motoboy.conta_editada", {});
    return responder(res, 200, { ok: true, ...(await resumoConta()) });
  }
  if (metodo === "POST" && rota === "/api/motoboy/codigo/regenerar") {
    const conta = await contaAtual();
    if (!limiteConfirmacaoSenha.permitir(`conta:${contaMotoboyId}`))
      return responder(res, 429, { erro: "Muitas tentativas. Tente em 15 minutos." });
    if (!(await verificarSenhaAsync(String(corpo.senhaAtual ?? ""), conta.senha_hash)))
      return responder(res, 401, { erro: "Senha atual incorreta" });
    const codigo = gerarCodigoMotoboy();
    await pool.query(
      `UPDATE contas_motoboy SET codigo_hash = $2, codigo_cifrado = $3,
         codigo_gerado_em = $4, atualizado_em = $4 WHERE id = $1`,
      [contaMotoboyId, hashSensivel(codigo, "codigo"), cifrar(codigo), agora()],
    );
    await db.auditar(pool, null, contaMotoboyId, "motoboy.codigo_regenerado", {});
    return responder(res, 200, {
      ok: true, codigoIdentificador: codigo,
      aviso: "Código novo gerado. O código antigo não vale mais para convites.",
    });
  }
  const rotaConvite = rota.match(/^\/api\/motoboy\/convites\/([^/]+)\/responder$/);
  if (metodo === "POST" && rotaConvite) {
    // O app envia {resposta:"aceitar"|"recusar"|"bloquear"}; o
    // formato antigo {aceitar:boolean} continua aceito. (Bug
    // 17/12: servidor só lia `aceitar` e todo aceite virava recusa.)
    const resposta = typeof corpo.resposta === "string" ? corpo.resposta : undefined;
    if (resposta !== undefined && !["aceitar", "recusar", "bloquear"].includes(resposta)) {
      return responder(res, 400, { erro: "Resposta ao convite inválida" });
    }
    const aceitar = corpo.aceitar === true || resposta === "aceitar";
    const bloquear = corpo.bloquear === true || resposta === "bloquear";
    const conta = await contaAtual();
    if (aceitar && conta.identificacao_pendente) {
      return responder(res, 400, {
        erro: "Complete sua identificação antes de aceitar um novo vínculo.",
        identificacaoPendente: true,
      });
    }
    const resultado = await db.emTransacao(pool, async (tx) => {
      const vinculo = (
        await tx.query(
          `SELECT m.*, l.nome AS loja_nome FROM motoboys m
             JOIN lojas l ON l.id = m.loja_id
            WHERE m.id = $1 AND m.conta_id = $2 FOR UPDATE`,
          [rotaConvite[1], contaMotoboyId],
        )
      ).rows[0];
      if (!vinculo || vinculo.status_vinculo !== "pendente" ||
          (vinculo.convite_expira_em && vinculo.convite_expira_em <= agora())) {
        throw new dom.ErroDominio("Convite não encontrado ou expirado");
      }
      // Recusar convite de loja onde já trabalhou volta o vínculo
      // para "desligado" (histórico/saldo intactos), não apaga nada.
      const statusFinal = aceitar ? "ativo"
        : vinculo.desligado_em ? "desligado" : "recusado";
      await tx.query(
        `UPDATE motoboys SET status_vinculo = $2, respondido_em = $3,
           bloqueado_pelo_motoboy = $4, desativado = $5,
           ativo_hoje = false, status = 'offline',
           ultima_atividade_em = CASE WHEN $2 = 'ativo' THEN $3
                                      ELSE ultima_atividade_em END,
           aviso_15_dias_em = NULL,
           desligado_em = CASE WHEN $2 = 'ativo' THEN NULL ELSE desligado_em END,
           desligado_por = CASE WHEN $2 = 'ativo' THEN NULL ELSE desligado_por END,
           desligamento_motivo = CASE WHEN $2 = 'ativo' THEN NULL ELSE desligamento_motivo END
         WHERE id = $1`,
        [vinculo.id, statusFinal, agora(), bloquear, !aceitar],
      );
      await db.auditar(tx, vinculo.loja_id, contaMotoboyId,
        aceitar ? "vinculo.convite_aceito" : "vinculo.convite_recusado",
        { vinculoId: vinculo.id, bloquear });
      return { lojaNome: vinculo.loja_nome, lojaId: vinculo.loja_id };
    });
    publicarEvento({
      tipo: "atualizar", lojaId: resultado.lojaId, destino: "loja",
      titulo: aceitar ? "Convite aceito" : "Convite recusado",
      texto: aceitar ? "Um motoboy aceitou o convite da loja." : "Um motoboy recusou o convite da loja.",
    });
    return responder(res, 200, {
      ok: true, ...resultado,
      aviso: aceitar
        ? `Vínculo com ${resultado.lojaNome} ativo. Toque em "Trabalhar nesta loja" para entrar na escala.`
        : "Convite recusado.",
      ...(await resumoConta()),
    });
  }
  const rotaSairVinculo = rota.match(/^\/api\/motoboy\/vinculos\/([^/]+)\/sair$/);
  if (metodo === "POST" && rotaSairVinculo) {
    const resultado = await db.emTransacao(pool, async (tx) => {
      const vinculo = (
        await tx.query(
          `SELECT * FROM motoboys WHERE id = $1 AND conta_id = $2 FOR UPDATE`,
          [rotaSairVinculo[1], contaMotoboyId],
        )
      ).rows[0];
      if (!vinculo || !["ativo", "suspenso"].includes(vinculo.status_vinculo)) {
        throw new dom.ErroDominio("Vínculo não encontrado");
      }
      const emRota = (
        await tx.query(
          `SELECT id FROM pedidos WHERE loja_id = $1 AND motoboy_id = $2
             AND status IN ('despachado','devolucao_pendente') LIMIT 1`,
          [vinculo.loja_id, vinculo.id],
        )
      ).rows.length;
      if (emRota) {
        throw new dom.ErroDominio(
          "Conclua o pedido em rota/devolução antes de sair desta loja",
        );
      }
      await tx.query(
        `UPDATE motoboys SET status_vinculo = 'desligado', desativado = true,
           ativo_hoje = false, status = 'offline', localizacao = NULL,
           desligado_em = $2, desligado_por = 'motoboy'
         WHERE id = $1`,
        [vinculo.id, agora()],
      );
      await tx.query(
        `UPDATE contas_motoboy SET loja_ativa_id = NULL, loja_ativa_desde = NULL,
           atualizado_em = $3 WHERE id = $1 AND loja_ativa_id = $2`,
        [contaMotoboyId, vinculo.loja_id, agora()],
      );
      await db.auditar(tx, vinculo.loja_id, contaMotoboyId, "vinculo.desligado_motoboy", {
        vinculoId: vinculo.id,
      });
      return { ok: true };
    });
    return responder(res, 200, { ...resultado, ...(await resumoConta()) });
  }
  if (metodo === "POST" && rota === "/api/motoboy/loja-ativa") {
    const vinculoId = textoValido(corpo.vinculoId, "loja", { max: 64 });
    const conta = await contaAtual();
    const resultado = await db.emTransacao(pool, async (tx) => {
      // Travas em ordem fixa (loja -> conta) contra corrida com despacho.
      const alvo = (
        await tx.query(
          `SELECT m.id, m.loja_id, m.status_vinculo, l.nome AS loja_nome,
                  l.ativa AS loja_ativa, l.servico_pausado_em
             FROM motoboys m JOIN lojas l ON l.id = m.loja_id
            WHERE m.id = $1 AND m.conta_id = $2`,
          [vinculoId, contaMotoboyId],
        )
      ).rows[0];
      if (!alvo || alvo.status_vinculo !== "ativo") {
        throw new dom.ErroDominio("Você não está vinculado ativo a esta loja");
      }
      if (alvo.loja_ativa === false) {
        throw new dom.ErroDominio("Esta loja está desativada no RotaCerta");
      }
      if (alvo.servico_pausado_em) {
        throw new dom.ErroDominio(
          "O serviço desta loja está pausado. Seu extrato e acerto continuam em Minhas lojas.",
        );
      }
      if (conta.identificacao_pendente &&
          conta.loja_ativa_id && conta.loja_ativa_id !== alvo.loja_id) {
        throw new dom.ErroDominio(
          "Complete sua identificação antes de trocar de loja",
        );
      }
      await tx.query("SELECT id FROM lojas WHERE id = $1 FOR UPDATE", [alvo.loja_id]);
      if (conta.loja_ativa_id && conta.loja_ativa_id !== alvo.loja_id) {
        await tx.query("SELECT id FROM lojas WHERE id = $1 FOR UPDATE", [
          conta.loja_ativa_id,
        ]);
        const pendente = (
          await tx.query(
            `SELECT p.codigo, p.status FROM pedidos p
               JOIN motoboys m ON m.id = p.motoboy_id
              WHERE p.loja_id = $1 AND m.conta_id = $2
                AND p.status IN ('despachado','devolucao_pendente') LIMIT 1`,
            [conta.loja_ativa_id, contaMotoboyId],
          )
        ).rows[0];
        if (pendente) {
          throw new dom.ErroDominio(
            pendente.status === "devolucao_pendente"
              ? `Conclua a devolução do pedido #${pendente.codigo} na loja atual antes de trocar`
              : `Conclua o pedido #${pendente.codigo} em rota na loja atual antes de trocar`,
          );
        }
        // Sai da escala/status/localização da loja anterior.
        await tx.query(
          `UPDATE motoboys SET ativo_hoje = false, status = 'offline',
             localizacao = NULL
           WHERE conta_id = $1 AND loja_id = $2`,
          [contaMotoboyId, conta.loja_ativa_id],
        );
      }
      await tx.query(
        `UPDATE contas_motoboy SET loja_ativa_id = $2, loja_ativa_desde = $3,
           atualizado_em = $3 WHERE id = $1`,
        [contaMotoboyId, alvo.loja_id, agora()],
      );
      // D1: selecionar a loja já entra na escala dela.
      await tx.query(
        `UPDATE motoboys SET ativo_hoje = true, status = 'na_loja',
           ultima_atividade_em = $2, aviso_15_dias_em = NULL WHERE id = $1`,
        [alvo.id, agora()],
      );
      await db.auditar(tx, alvo.loja_id, contaMotoboyId, "motoboy.loja_ativa_selecionada", {
        vinculoId: alvo.id,
      });
      return { lojaId: alvo.loja_id, lojaNome: alvo.loja_nome, vinculoId: alvo.id };
    });
    return responder(res, 200, { ok: true, ...resultado, ...(await resumoConta()) });
  }
  if (metodo === "GET" && rota === "/api/motoboy/faturamento") {
    // Todas as lojas já vinculadas (ativas, suspensas e desligadas):
    // extrato e acerto continuam visíveis após o desligamento.
    const vinculos = await mb.vinculosDaConta(pool, contaMotoboyId);
    const resumoLoja = (v: (typeof vinculos)[number]) => ({
      vinculoId: v.vinculoId, lojaNome: v.lojaNome, saldo: v.saldo,
      saldoBruto: v.saldoBruto, totalADevolver: v.totalADevolver,
      rotas: v.rotas, ehLojaAtiva: v.ehLojaAtiva,
      statusVinculo: v.statusVinculo,
      saldoFinal: mb.classificarSaldoFinal(v.saldo),
      pendenciaFinanceira: v.pendenciaFinanceira,
      desligadoEm: v.desligadoEm, lojaPausada: v.lojaPausada,
    });
    return responder(res, 200, {
      lojas: vinculos.filter(comHistorico).map(resumoLoja),
      lojasTrabalhadas: vinculos.filter(lojaTrabalhada).map(resumoLoja),
    });
  }
  const rotaExtrato = rota.match(/^\/api\/motoboy\/faturamento\/([^/]+)$/);
  if (metodo === "GET" && rotaExtrato) {
    const dataOk = (v: string | null) =>
      v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined;
    const extrato = await mb.extratoVinculo(pool, contaMotoboyId, rotaExtrato[1], {
      inicio: dataOk(url.searchParams.get("inicio")),
      fim: dataOk(url.searchParams.get("fim")),
      limite: Number(url.searchParams.get("limite")) || undefined,
      deslocamento: Number(url.searchParams.get("deslocamento")) || undefined,
    });
    if (!extrato) return responder(res, 404, { erro: "Loja não encontrada no seu cadastro" });
    return responder(res, 200, extrato);
  }
}

// ---- visão do motoboy (só os dados dele, só da loja dele) ----
if (metodo === "GET" && rota === "/api/meu") {
  if (usuario.perfil !== "motoboy" || !contaMotoboyId) {
    return responder(res, 403, { erro: "Só motoboy" });
  }
  if (!lojaId || !usuario.motoboyId) {
    const conta = await mb.buscarContaPorId(pool, contaMotoboyId);
    const vinculos = await mb.vinculosDaConta(pool, contaMotoboyId);
    const pendencias = await mb.pendenciasDaConta(pool, contaMotoboyId);
    const saldoTodas = Math.round(vinculos
      .filter(comHistorico)
      .reduce((a, v) => a + v.saldo, 0) * 100) / 100;
    return responder(res, 200, {
      semLojaAtiva: true,
      loja: null,
      eu: conta ? mb.contaMascarada(conta) : null,
      codigoIdentificador: conta ? decifrarOuIlegivel(conta.codigo_cifrado) : "",
      identificacaoPendente: conta?.identificacao_pendente === true,
      vinculos: vinculos.filter((v) => ["ativo", "suspenso"].includes(v.statusVinculo)),
      convites: vinculos.filter((v) => v.statusVinculo === "pendente" && (!v.conviteExpiraEm || v.conviteExpiraEm > agora())),
      lojasTrabalhadas: vinculos
        .filter(lojaTrabalhada)
        .map((v) => ({ ...v, saldoFinal: mb.classificarSaldoFinal(v.saldo) })),
      pedidos: [], lancamentos: [],
      // Acerto de todas as lojas (inclusive desligadas) continua aqui.
      saldosADevolver: pendencias.saldosADevolver,
      solicitacoes: pendencias.solicitacoes,
      mensagens: [], chatNaoLidas: 0,
      documentosLegais,
      saldo: saldoTodas,
      saldoBruto: Math.round((saldoTodas + pendencias.totalADevolver) * 100) / 100,
      totalADevolver: pendencias.totalADevolver, entregasTotal: 0,
    });
  }
  const id = usuario.motoboyId;
  const enxuto = req.headers["x-rotacerta-estado"] === "2";
  await fecharDevolucoesVencidas(lojaId);
  const [b, totaisMeu] = await Promise.all([
    db.lerLoja(pool, lojaId, enxuto
      ? { janela: { pedidosDias: 7, recenteDias: 30 } } : {}),
    enxuto ? db.totaisLoja(pool, lojaId) : Promise.resolve(null),
  ]);
  const meu = (() => {
    const eu = b.motoboys.find((m) => m.id === id);
    if (!eu) throw new ErroHttp(404, "Motoboy não encontrado");
    const meusLancamentos = b.lancamentos.filter((l) => l.motoboyId === id);
    return {
      loja: { nome: b.loja.nome, lat: b.loja.lat, lng: b.loja.lng },
      eu: motoboyPublico(eu),
      pedidos: b.pedidos
        .filter(
          (p) =>
            p.motoboyId === id && p.status !== "nao_devolvido" &&
            !p.conclusaoIfood && !p.encerramentoManual &&
            (["despachado", "devolucao_pendente"].includes(p.status) ||
              p.pagamentoRotaCancelada?.status === "pendente"),
        )
        .sort((a, c) => (a.ordemEntrega ?? 99) - (c.ordemEntrega ?? 99))
        .map(pedidoParaMotoboy),
      tabela: b.tabelas[b.tabelas.length - 1],
      // v2: extrato/chat recentes + total de entregas agregado
      // (saldo já era agregado). Sem o header, histórico completo.
      lancamentos: enxuto ? meusLancamentos.slice(-100) : meusLancamentos,
      entregasTotal: totaisMeu
        ? (totaisMeu.get(id)?.rotas ?? 0)
        : meusLancamentos.filter((l) => l.tipo === "taxa_entrega").length,
      saldo: totaisMeu ? (totaisMeu.get(id)?.saldo ?? 0) : dom.saldoMotoboy(b, id),
      saldoBruto: totaisMeu
        ? (totaisMeu.get(id)?.saldoBruto ?? 0) : dom.saldoBrutoMotoboy(b, id),
      totalADevolver: totaisMeu
        ? (totaisMeu.get(id)?.totalADevolver ?? 0)
        : dom.totalADevolverMotoboy(b, id),
      saldosADevolver: (b.saldosADevolver ?? []).filter((x) => x.motoboyId === id),
      solicitacoes: b.solicitacoes.filter(
        (s) => s.motoboyId === id && (!enxuto || solicitacaoRecente(s)),
      ),
      mensagens: (() => {
        const minhas = b.mensagens.filter((m) => m.motoboyId === id);
        return enxuto ? minhas.slice(-100) : minhas;
      })(),
      chatNaoLidas: b.mensagens.filter(
        (m) => m.motoboyId === id && m.de === "loja" && !m.lidaPeloMotoboyEm,
      ).length,
    };
  })();
  const leituraMeu = await lerAssinaturaFalhaFechada(
    pool, lojaId, "ler assinatura da loja (motoboy)");
  const assinaturaMeu = leituraMeu.assinatura;
  const [contaMeu, vinculosMeu, pendenciasMeu] = await Promise.all([
    mb.buscarContaPorId(pool, contaMotoboyId),
    mb.vinculosDaConta(pool, contaMotoboyId),
    mb.pendenciasDaConta(pool, contaMotoboyId),
  ]);
  return responder(res, 200, {
    ...meu,
    // Loja pausada: motoboy vê aviso, conclui rota já despachada e
    // mantém extrato/acerto; nada novo é despachado.
    // Falha ao ler = trata como pausada p/ despacho novo, mas o
    // extrato/saldo/rota já despachada acima seguem visíveis.
    lojaPausada: assinaturaMeu?.pausada === true || leituraMeu.erro,
    assinaturaIndisponivel: leituraMeu.erro,
    assinaturaLoja: assinaturaMeu,
    // Saldo a devolver e pagamentos aguardando confirmação de TODAS
    // as lojas (a ativa e as desligadas com acerto aberto).
    saldosADevolverTodas: pendenciasMeu.saldosADevolver,
    solicitacoesTodas: pendenciasMeu.solicitacoes,
    totalADevolverTodas: pendenciasMeu.totalADevolver,
    semLojaAtiva: false,
    codigoIdentificador: contaMeu ? decifrarOuIlegivel(contaMeu.codigo_cifrado) : "",
    identificacaoPendente: contaMeu?.identificacao_pendente === true,
    vinculos: vinculosMeu.filter((v) => ["ativo", "suspenso"].includes(v.statusVinculo)),
    convites: vinculosMeu.filter((v) => v.statusVinculo === "pendente" && (!v.conviteExpiraEm || v.conviteExpiraEm > agora())),
    lojasTrabalhadas: vinculosMeu
      .filter(lojaTrabalhada)
      .map((v) => ({ ...v, saldoFinal: mb.classificarSaldoFinal(v.saldo) })),
    documentosLegais,
  });
}
if (metodo === "POST" && rota === "/api/meu/reordenar") {
  if (!usuario.motoboyId) return responder(res, 403, { erro: "Só motoboy" });
  const ids = listaIdsValida(corpo.pedidoIds, "pedidos");
  await naLoja((b) => dom.reordenarEntregas(b, usuario.motoboyId!, ids));
  return responder(res, 200, { ok: true });
}
if (metodo === "POST" && rota === "/api/meu/localizacao") {
  if (!usuario.motoboyId) return responder(res, 403, { erro: "Só motoboy" });
  const leituraLoc = lojaId
    ? await lerAssinaturaFalhaFechada(pool, lojaId, "ler assinatura da loja (localização)")
    : { assinatura: null, erro: false };
  if (leituraLoc.erro)
    return responder(res, 503, {
      erro: "Não foi possível confirmar o estado do serviço agora. Tente em instantes; seu extrato e acerto continuam em Minhas lojas.",
      assinaturaIndisponivel: true,
    });
  const assLoc = leituraLoc.assinatura;
  if (assLoc?.pausada)
    return responder(res, 403, {
      erro: "O serviço desta loja está pausado. Seu extrato e acerto continuam em Minhas lojas.",
      servicoPausado: true,
    });
  const lat = numeroValido(corpo.lat, "latitude", { min: -90, max: 90 });
  const lng = numeroValido(corpo.lng, "longitude", { min: -180, max: 180 });
  // anti-burla (só sinal, nunca bloqueia): plausibilidade
  // de velocidade/salto + frequência mínima entre pontos.
  let suspeito = false;
  // SQL direto, sem carregar/travar a loja (Fase 3): GPS é a
  // escrita mais frequente e não pode enfileirar atrás do estado.
  const linhaGps = (await pool.query(
    "SELECT localizacao FROM motoboys WHERE id = $1 AND loja_id = $2",
    [usuario.motoboyId, lojaId],
  )).rows[0];
  if (linhaGps) {
    const anterior = (typeof linhaGps.localizacao === "string"
      ? JSON.parse(linhaGps.localizacao) : linhaGps.localizacao) ?? undefined;
    if (!(anterior && Date.now() - Date.parse(anterior.em) < 1500)) {
      const avaliacao = dom.avaliarPlausibilidadeLocalizacao(anterior, { lat, lng });
      suspeito = avaliacao.suspeito;
      const novaLoc = {
        lat, lng, em: agora(),
        ...(suspeito ? { suspeito: true, velocidadeKmh: avaliacao.velocidadeKmh } : {}),
      };
      await pool.query(
        "UPDATE motoboys SET localizacao = $3 WHERE id = $1 AND loja_id = $2",
        [usuario.motoboyId, lojaId, JSON.stringify(novaLoc)],
      );
      if (suspeito) {
        await db.auditar(pool, lojaId, usuario.id, "antiburla.localizacao_suspeita", {
          velocidadeKmh: avaliacao.velocidadeKmh ?? null,
          distanciaM: avaliacao.distanciaM ?? null,
          sinal: true,
        });
      }
    }
  }
  return responder(res, 200, { ok: true, suspeito });
}

  return false;
}

// Rotas: auth — refatoração etapa 10. Código movido do handler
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

export async function rotasAuth(ctx: ContextoBase): Promise<boolean> {
  const { req, res, metodo, caminho, url, ip, pool, sincronizador,
    aceitesConfirmados, processarDesvinculosSeDevido } = ctx;
  const { limiteGeral, limiteGeralIp, limiteWebhook, limiteLogin,
    limiteLoginIp, limiteCadastro, limiteIfoodIniciar,
    limiteIfoodConcluir, limiteAtualizarPedidos,
    limiteConfirmacaoSenha, limiteCodigoDevolucao, limiteConvite,
    limiteCadastroMotoboy, limiteSuporte } = ctx.limites;
// ---- cadastro de loja nova (loja + administrador) ----
if (metodo === "POST" && caminho === "/api/lojas/cadastro") {
  if (!(await cadastroPublicoLojasAberto(pool))) {
    return responder(res, 403, {
      erro: "Cadastro público fechado: novas lojas são criadas pelo painel da plataforma.",
    });
  }
  if (!limiteCadastro.permitir(ip)) return responder(res, 429, { erro: "Muitas tentativas" });
  const corpo = await lerCorpo(req);
  const senhaErro = senhaAceitavel(corpo.senhaAdmin);
  if (senhaErro) throw new ErroValidacao(senhaErro);
  const email = textoValido(corpo.emailAdmin, "e-mail do administrador", { max: 160 }).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ErroValidacao("E-mail inválido");
  const [jaUsuario, jaAdminPlat] = await Promise.all([
    db.buscarUsuarioPorLogin(pool, email),
    db.buscarAdminPlataformaPorLogin(pool, email),
  ]);
  if (jaUsuario || jaAdminPlat) {
    await recusarCadastroGenerico(res, String(corpo.senhaAdmin ?? "")); return true;
  }
  let merchantCadastro: string | undefined;
  if (corpo.ifoodMerchantId !== undefined) {
    merchantCadastro =
      textoValido(corpo.ifoodMerchantId, "merchantId iFood", { max: 80, obrigatorio: false }) ||
      undefined;
    if (merchantCadastro && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(merchantCadastro))
      throw new ErroValidacao("ID da loja no iFood inválido: copie o merchantId exatamente como aparece no portal.");
    if (merchantCadastro && (await db.buscarLojaIdPorMerchantId(pool, merchantCadastro))) {
      await recusarCadastroGenerico(res, String(corpo.senhaAdmin ?? "")); return true;
    }
  }
  const { lojaId, admin } = await db.criarLoja(pool, {
    nomeLoja: textoValido(corpo.nomeLoja, "nome da loja", { max: 120 }),
    nomeAdmin: textoValido(corpo.nomeAdmin, "nome do administrador", { max: 120 }),
    emailAdmin: email,
    senhaAdmin: String(corpo.senhaAdmin),
    lat: numeroValido(corpo.lat, "latitude da loja", { min: -90, max: 90 }),
    lng: numeroValido(corpo.lng, "longitude da loja", { min: -180, max: 180 }),
    ifoodMerchantId: merchantCadastro,
  });
  // Login automático: quem acabou de criar a loja já entra, com a
  // mesma sessão longa "manter conectado" do login normal — recarregar
  // a página não pede senha de novo.
  const token = novoTokenSessao();
  const sessao = await db.criarSessao(pool, token, admin, {
    manterConectado: true,
    aparelhoId:
      typeof corpo.aparelhoId === "string" ? corpo.aparelhoId.slice(0, 128) : undefined,
    aparelhoNome: "Painel da loja",
  });
  await db.auditar(pool, lojaId, admin.id, "loja.criada", {});
  // Aceite dos documentos no cadastro só vale se a tela declarou
  // a versão vigente; payload antigo cria a conta, mas opera só
  // após aceitar em /termos + /privacidade (gate abaixo).
  const aceitouNoCadastro =
    corpo.aceiteDocumentos === true &&
    corpo.versaoDocumentos === DOCUMENTOS_VERSAO;
  if (aceitouNoCadastro) {
    await db.registrarAceiteDocumentos(pool, {
      perfil: "loja", usuarioId: admin.id, lojaId,
      versao: DOCUMENTOS_VERSAO, hashDocumentos: infoDocumentos().hash,
      ipHash: hashIpAceite(ip),
    });
  }
  definirCookieSessao(req, res, token, true);
  return responder(res, 201, {
    lojaId,
    token,
    expiraEm: sessao.expiraEm,
    usuario: usuarioPublico(admin),
    documentosLegais: { ...infoDocumentos(), aceito: aceitouNoCadastro },
  });
}


// ---- cadastro único do motoboy (conta global, sem loja) ----
// Identificação completa obrigatória (D3 alterada) com finalidade e
// consentimento registrados. Sem cadastro assistido pela loja (D6):
// a loja só convida pelo código identificador.
if (metodo === "POST" && caminho === "/api/motoboy/cadastro") {
  if (!limiteCadastroMotoboy.permitir(ip))
    return responder(res, 429, { erro: "Muitas tentativas de cadastro. Tente em instantes." });
  const corpo = await lerCorpo(req);
  if (corpo.aceiteTermos !== true) {
    throw new ErroValidacao(
      "É preciso aceitar os termos e a finalidade do cadastro para continuar",
    );
  }
  const senhaErro = senhaAceitavel(corpo.senha);
  if (senhaErro) throw new ErroValidacao(senhaErro);
  const dados = mb.validarIdentificacao(corpo);
  const [jaConta, jaUsuario, jaPlat, jaCpf] = await Promise.all([
    mb.buscarContaPorTelefone(pool, dados.telefone),
    db.buscarUsuarioPorLogin(pool, dados.telefone),
    db.buscarAdminPlataformaPorLogin(pool, dados.telefone),
    pool.query("SELECT id FROM contas_motoboy WHERE cpf_hash IN ($1, $2)",
      hashesSensivel(dados.cpf, "cpf")),
  ]);
  if (jaConta || jaUsuario || jaPlat || jaCpf.rows.length) {
    await recusarCadastroGenerico(res, String(corpo.senha ?? "")); return true;
  }
  const conta = await mb.criarConta(pool, dados, await hashSenhaAsync(String(corpo.senha)));
  const aceitouNoCadastroMoto = corpo.versaoDocumentos === DOCUMENTOS_VERSAO;
  if (aceitouNoCadastroMoto) {
    await db.registrarAceiteDocumentos(pool, {
      perfil: "motoboy", usuarioId: conta.id, contaMotoboyId: conta.id,
      versao: DOCUMENTOS_VERSAO, hashDocumentos: infoDocumentos().hash,
      ipHash: hashIpAceite(ip),
    });
  }
  const token = novoTokenSessao();
  const sessao = await db.criarSessaoContaMotoboy(pool, token, conta.id, {
    manterConectado: corpo.manterConectado !== false,
    aparelhoId:
      typeof corpo.aparelhoId === "string" ? corpo.aparelhoId.slice(0, 128) : undefined,
    aparelhoNome: "Aplicativo do motoboy",
  });
  definirCookieSessao(req, res, token, corpo.manterConectado !== false);
  return responder(res, 201, {
    token,
    expiraEm: sessao.expiraEm,
    usuario: {
      id: conta.id, nome: conta.nome, login: conta.telefone,
      perfil: "motoboy", contaMotoboyId: conta.id, ativo: true,
      senhaTemporaria: false,
    },
    conta: mb.contaMascarada(conta),
    codigoIdentificador: decifrarOuIlegivel(conta.codigo_cifrado),
    documentosLegais: { ...infoDocumentos(), aceito: aceitouNoCadastroMoto },
    aviso:
      "Conta criada. Informe seu código identificador à loja onde você " +
      "vai trabalhar: ela envia o convite e você aceita aqui no aplicativo.",
  });
}

// ---- login ----
// Mensagem ao suporte do motoboy bloqueado: sem sessão — o
// login com a senha correta devolve um token de suporte de 30 min
// (só o hash fica no banco) que autoriza SÓ enviar esta mensagem.
// Limite por IP e por token; texto limitado; nada de sessão nasce
// daqui (não é brecha de autenticação).
if (metodo === "POST" && caminho === "/api/suporte/mensagem") {
  const corpo = await lerCorpo(req);
  const suporteToken = typeof corpo.suporteToken === "string" ? corpo.suporteToken : "";
  if (!suporteToken || suporteToken.length > 200)
    return responder(res, 401, { erro: "Sessão de suporte expirada. Faça login de novo para falar com o suporte." });
  if (!limiteSuporte.permitir(`ip:${ip}`) ||
      !limiteSuporte.permitir(`suporte:${hashToken(suporteToken)}`))
    return responder(res, 429, { erro: "Muitas mensagens ao suporte. Aguarde um pouco e tente de novo." });
  const texto = textoValido(corpo.texto, "mensagem ao suporte", { max: 1000 });
  const { rows } = await pool.query(
    `SELECT id, bloqueado_em, suporte_token_expira_em FROM contas_motoboy
      WHERE suporte_token_hash = $1`,
    [hashToken(suporteToken)],
  );
  const conta = rows[0];
  if (!conta || !conta.suporte_token_expira_em ||
      Date.parse(conta.suporte_token_expira_em) <= Date.now())
    return responder(res, 401, { erro: "Sessão de suporte expirada. Faça login de novo para falar com o suporte." });
  const mensagemId = await db.registrarMensagemSuporte(pool, conta.id, texto);
  await db.auditar(pool, null, conta.id, "suporte.mensagem_bloqueado", {
    mensagemId, contaBloqueada: Boolean(conta.bloqueado_em),
  });
  return responder(res, 201, {
    ok: true,
    mensagem: "Mensagem enviada ao suporte. O administrador do RotaCerta vai ler e pode desbloquear sua conta.",
  });
}
if (metodo === "POST" && caminho === "/api/login") {
  const corpo = await lerCorpo(req);
  const login = textoValido(corpo.login, "login", { max: 160 }).trim().toLowerCase();
  if (!limiteLogin.permitir(`${ip}:${chaveFalhaLogin(login)}`) ||
      !limiteLoginIp.permitir(ip))
    return responder(res, 429, { erro: "Muitas tentativas de login" });
  // P1-1: contador de falhas sempre pela chave normalizada
  // (telefone só dígitos sem 55; e-mail minúsculo) — formato
  // variado do mesmo identificador soma no mesmo contador.
  const chaveLogin = chaveFalhaLogin(login);
  const senha = typeof corpo.senha === "string" ? corpo.senha : "";
  // Consultas independentes em paralelo (banco remoto: cada ida é um
  // RTT) e scrypt assíncrono (não trava as outras requisições).
  const telefoneBruto = login.replace(/\D/g, "");
  const telefoneLogin = telefoneBruto.startsWith("55") && telefoneBruto.length > 11 ? telefoneBruto.slice(2) : telefoneBruto;
  const telefoneInvalido = loginTelefoneComLetras(login);
  const [bloqueado, u, contaMotoboy] = await Promise.all([
    db.loginBloqueado(pool, chaveLogin, ip),
    telefoneInvalido ? Promise.resolve(null) : db.buscarUsuarioPorLogin(pool, login),
    !telefoneInvalido && telefoneLogin.length >= 10
      ? mb.buscarContaPorTelefone(pool, telefoneLogin)
      : Promise.resolve(null),
  ]);
  if (bloqueado) {
    return responder(res, 429, {
      erro: "Login temporariamente bloqueado por tentativas. Tente em 15 minutos.",
    });
  }
  // Atraso progressivo por conta (todos os IPs): espera antes de
  // verificar; dono com senha certa entra após o atraso, sem
  // lockout permanente. Falha velha (>1h) não atrasa.
  // Reserva atômica antes de verificar (N6): paralelas recebem
  // contagens distintas; atraso pela contagem anterior à reserva.
  const tentativasConta = await db.reservarTentativaContaLogin(pool, chaveLogin);
  const atrasoMs = db.atrasoLoginContaMs(tentativasConta - 1);
  if (atrasoMs > 0) await new Promise((r) => setTimeout(r, atrasoMs));
  // Verifica mesmo sem usuário (tempo constante) e não revela se existe
  // nem se a conta está desativada.
  // Motoboy: login é a conta global (telefone). Loja: administrador.
  // Usuário antigo de despachante/motoboy em `usuarios` não entra mais.
  if (contaMotoboy && !(u && u.perfil === "administrador")) {
    const okConta =
      (await verificarSenhaAsync(senha, contaMotoboy.senha_hash)) &&
      contaMotoboy.ativo !== false;
    if (!okConta) {
      await Promise.all([
        db.registrarFalhaLogin(pool, chaveLogin, ip),
        db.auditar(pool, null, null, "login.falha", {}),
      ]);
      return responder(res, 401, { erro: "Login ou senha incorretos" });
    }
    // Conta bloqueada pela plataforma: senha correta NÃO
    // cria sessão — mostra "conta bloqueada" e libera só o canal
    // de mensagem ao suporte (token curto, hash no banco). Senha
    // errada caiu no erro genérico acima, sem revelar o bloqueio.
    if (contaMotoboy.bloqueado_em) {
      const suporteToken = novoTokenSessao();
      await Promise.all([
        pool.query(
          `UPDATE contas_motoboy SET suporte_token_hash = $2,
             suporte_token_expira_em = $3, atualizado_em = $4 WHERE id = $1`,
          [contaMotoboy.id, hashToken(suporteToken),
           new Date(Date.now() + 30 * 60_000).toISOString(), agora()],
        ),
        db.limparFalhasLogin(pool, chaveLogin, ip),
        db.limparFalhasContaLogin(pool, chaveLogin),
        db.auditar(pool, contaMotoboy.loja_ativa_id, contaMotoboy.id,
          "login.conta_bloqueada", {}),
      ]);
      return responder(res, 403, {
        erro: "Conta bloqueada. Sua conta foi bloqueada pelo administrador do RotaCerta e você não consegue entrar nem receber entregas agora. Seus dados, extrato e saldo estão preservados. Envie uma mensagem ao suporte abaixo para pedir a revisão do bloqueio.",
        contaBloqueada: true,
        suporteToken,
      });
    }
    const manterConectadoConta = corpo.manterConectado !== false;
    const tokenConta = novoTokenSessao();
    const [sessaoConta] = await Promise.all([
      db.criarSessaoContaMotoboy(pool, tokenConta, contaMotoboy.id, {
        manterConectado: manterConectadoConta,
        aparelhoId:
          typeof corpo.aparelhoId === "string" ? corpo.aparelhoId.slice(0, 128) : undefined,
        aparelhoNome:
          typeof corpo.aparelhoNome === "string"
            ? corpo.aparelhoNome.slice(0, 80) : "Aplicativo do motoboy",
      }),
      db.limparFalhasLogin(pool, chaveLogin, ip),
      db.limparFalhasContaLogin(pool, chaveLogin),
      // Hash antigo regravado no custo atual do scrypt.
      hashSenhaDesatualizado(contaMotoboy.senha_hash)
        ? hashSenhaAsync(senha).then((h) => pool.query(
            "UPDATE contas_motoboy SET senha_hash = $2, atualizado_em = $3 WHERE id = $1",
            [contaMotoboy.id, h, agora()]))
        : Promise.resolve(),
    ]);
    await db.auditar(pool, contaMotoboy.loja_ativa_id, contaMotoboy.id, "login.sucesso", {
      perfil: "motoboy", manterConectado: manterConectadoConta,
    });
    // anti-burla (só sinal, não bloqueia): conta em dois
    // aparelhos / aparelho com várias contas vira auditoria.
    const sinalAp = await db.sinalAparelhosConta(pool, contaMotoboy.id).catch(() => null);
    if (sinalAp && (sinalAp.aparelhos >= 2 || sinalAp.contasNoAparelho >= 2)) {
      await db.auditar(pool, contaMotoboy.loja_ativa_id, contaMotoboy.id,
        "antiburla.conta_dois_aparelhos", { ...sinalAp, sinal: true });
    }
    definirCookieSessao(req, res, tokenConta, manterConectadoConta);
    return responder(res, 200, {
      token: tokenConta,
      expiraEm: sessaoConta.expiraEm,
      sessao: {
        manterConectado: manterConectadoConta,
        expiraEm: sessaoConta.expiraEm,
        expiraAposInatividade: manterConectadoConta ? "30 dias" : "12 horas",
      },
      usuario: {
        id: contaMotoboy.id, nome: contaMotoboy.nome,
        login: contaMotoboy.telefone, perfil: "motoboy",
        contaMotoboyId: contaMotoboy.id,
        lojaId: contaMotoboy.loja_ativa_id ?? undefined,
        ativo: true, senhaTemporaria: contaMotoboy.senha_temporaria === true,
      },
      trocarSenhaObrigatoria: contaMotoboy.senha_temporaria === true,
    });
  }
  const ok =
    (await verificarSenhaAsync(senha, u?.senhaHash ?? HASH_DUMMY)) &&
    Boolean(u) && u!.ativo !== false && u!.perfil === "administrador";
  if (!ok || !u) {
    if (u && u.perfil === "despachante" &&
        (await verificarSenhaAsync(senha, u.senhaHash))) {
      return responder(res, 403, {
        erro: "Este acesso foi encerrado: o perfil de despachante não existe mais. Use o aplicativo da loja com o login do administrador.",
      });
    }
    await Promise.all([
      db.registrarFalhaLogin(pool, chaveLogin, ip),
      db.auditar(pool, u?.lojaId ?? null, null, "login.falha", {}),
    ]);
    return responder(res, 401, { erro: "Login ou senha incorretos" });
  }
  if (!u.lojaAtiva) {
    await db.auditar(pool, u.lojaId, u.id, "login.loja_desativada", {});
    return responder(res, 403, {
      erro: "Esta loja está desativada no RotaCerta. Fale com a administração da plataforma.",
    });
  }
  // "Manter conectado" é o padrão (APK sempre; painel vem marcado):
  // só expira após 30 dias SEM uso. Desmarcar = 12h sem uso e cookie
  // só da sessão do navegador (computador compartilhado).
  const manterConectado = corpo.manterConectado !== false;
  const token = novoTokenSessao();
  const [sessao] = await Promise.all([
    db.criarSessao(pool, token, u, {
      manterConectado,
      aparelhoId:
        typeof corpo.aparelhoId === "string" ? corpo.aparelhoId.slice(0, 128) : undefined,
      aparelhoNome:
        typeof corpo.aparelhoNome === "string" ? corpo.aparelhoNome.slice(0, 80) : undefined,
    }),
    db.limparFalhasLogin(pool, chaveLogin, ip),
    db.limparFalhasContaLogin(pool, chaveLogin),
    hashSenhaDesatualizado(u.senhaHash)
      ? hashSenhaAsync(senha).then((h) => pool.query(
          "UPDATE usuarios SET senha_hash = $2 WHERE id = $1", [u.id, h]))
      : Promise.resolve(),
  ]);
  await db.auditar(pool, u.lojaId, u.id, "login.sucesso", {
    perfil: u.perfil,
    manterConectado,
  });
  definirCookieSessao(req, res, token, manterConectado);
  // Token também no corpo para o APK (Bearer). A web usa o cookie.
  return responder(res, 200, {
    token,
    expiraEm: sessao.expiraEm,
    sessao: {
      manterConectado,
      expiraEm: sessao.expiraEm,
      expiraAposInatividade: manterConectado ? "30 dias" : "12 horas",
    },
    usuario: usuarioPublico(u),
    trocarSenhaObrigatoria: u.senhaTemporaria === true,
  });
}

  return false;
}

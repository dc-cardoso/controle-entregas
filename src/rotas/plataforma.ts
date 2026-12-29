// Rotas: plataforma — refatoração etapa 10. Código movido do handler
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

export async function rotasPlataforma(ctx: ContextoBase): Promise<boolean> {
  const { req, res, metodo, caminho, url, ip, pool, sincronizador,
    aceitesConfirmados, processarDesvinculosSeDevido } = ctx;
  const { limiteGeral, limiteGeralIp, limiteWebhook, limiteLogin,
    limiteLoginIp, limiteCadastro, limiteIfoodIniciar,
    limiteIfoodConcluir, limiteAtualizarPedidos,
    limiteConfirmacaoSenha, limiteCodigoDevolucao, limiteConvite,
    limiteCadastroMotoboy, limiteSuporte } = ctx.limites;
// ---- painel da plataforma (superadministrador) ----
// Acesso separado das lojas: cookie próprio, tabelas próprias. Quem é
// de uma loja NÃO entra aqui; o superadmin NÃO usa endpoints de loja.
if (metodo === "POST" && caminho === "/api/plataforma/login") {
  const corpo = await lerCorpo(req);
  const login = textoValido(corpo.login, "login", { max: 160 }).trim().toLowerCase();
  if (!limiteLogin.permitir(`${ip}:plataforma:${chaveFalhaLogin(login)}`) ||
      !limiteLoginIp.permitir(ip))
    return responder(res, 429, { erro: "Muitas tentativas de login" });
  const senha = typeof corpo.senha === "string" ? corpo.senha : "";
  const chaveFalha = `plataforma:${chaveFalhaLogin(login)}`;
  const [bloqueado, admin] = await Promise.all([
    db.loginBloqueado(pool, chaveFalha, ip),
    db.buscarAdminPlataformaPorLogin(pool, login),
  ]);
  if (bloqueado) {
    return responder(res, 429, {
      erro: "Login temporariamente bloqueado por tentativas. Tente em 15 minutos.",
    });
  }
  const tentativasPlat = await db.reservarTentativaContaLogin(pool, chaveFalha);
  const atrasoPlatMs = db.atrasoLoginContaMs(tentativasPlat - 1);
  if (atrasoPlatMs > 0) await new Promise((r) => setTimeout(r, atrasoPlatMs));
  const ok =
    (await verificarSenhaAsync(senha, admin?.senhaHash ?? HASH_DUMMY)) && Boolean(admin);
  if (!ok || !admin) {
    await Promise.all([
      db.registrarFalhaLogin(pool, chaveFalha, ip),
      db.auditar(pool, null, null, "plataforma.login_falha", {}),
    ]);
    return responder(res, 401, { erro: "Login ou senha incorretos" });
  }
  const manterConectado = corpo.manterConectado !== false;
  const token = novoTokenSessao();
  const sessao = await db.criarSessaoPlataforma(pool, token, admin, {
    manterConectado,
    aparelhoId:
      typeof corpo.aparelhoId === "string" ? corpo.aparelhoId.slice(0, 128) : undefined,
    aparelhoNome: "Painel da plataforma",
  });
  await Promise.all([
    db.limparFalhasLogin(pool, chaveFalha, ip),
    db.limparFalhasContaLogin(pool, chaveFalha),
    hashSenhaDesatualizado(admin.senhaHash)
      ? hashSenhaAsync(senha).then((h) => pool.query(
          "UPDATE plataforma_admins SET senha_hash = $2 WHERE id = $1",
          [admin.id, h]))
      : Promise.resolve(),
    db.auditar(pool, null, admin.id, "plataforma.login_sucesso", { manterConectado }),
  ]);
  definirCookieSessao(req, res, token, manterConectado, "rotacerta_plataforma");
  return responder(res, 200, {
    token,
    expiraEm: sessao.expiraEm,
    sessao: {
      manterConectado,
      expiraEm: sessao.expiraEm,
      expiraAposInatividade: manterConectado ? "30 dias" : "12 horas",
    },
    admin: { id: admin.id, nome: admin.nome, login: admin.login },
  });
}
if (caminho.startsWith("/api/plataforma/")) {
  const { token: tokenPlat, viaCookie: viaCookiePlat } = tokenDaRequisicao(
    req,
    "rotacerta_plataforma",
  );
  const sessaoPlat = await db.autenticarSessaoPlataforma(pool, tokenPlat);
  if (!sessaoPlat) return responder(res, 401, { erro: "Faça login na plataforma" });
  // Cota por sessão só depois de validar o token (A/N5).
  if (!limiteGeral.permitir(`sessao-plat:${sessaoPlat.familiaId}`))
    return responder(res, 429, { erro: "Muitas requisições, tente em instantes" });
  const adminPlat = sessaoPlat.admin;
  const tokenPlatAtual = sessaoPlat.novoToken ?? tokenPlat;
  if (sessaoPlat.novoToken) {
    if (viaCookiePlat)
      definirCookieSessao(req, res, sessaoPlat.novoToken, sessaoPlat.manterConectado, "rotacerta_plataforma");
    else res.setHeader("X-RotaCerta-Novo-Token", sessaoPlat.novoToken);
  }
  res.setHeader("X-RotaCerta-Sessao-Expira", sessaoPlat.expiraEm);
  if (viaCookiePlat && metodo === "POST" && req.headers["x-rotacerta"] !== "1") {
    return responder(res, 403, { erro: "Requisição recusada (CSRF)" });
  }
  const corpo = metodo === "POST" ? await lerCorpo(req) : {};
  const confirmarSenhaPlataforma = async () => {
    if (!limiteConfirmacaoSenha.permitir(`plataforma:${adminPlat.id}`))
      throw new ErroHttp(429, "Muitas tentativas de confirmação de senha. Tente em 15 minutos.");
    if (!(await verificarSenhaAsync(String(corpo.senhaConfirmacao ?? ""), adminPlat.senhaHash))) {
      throw new ErroHttp(401, "Confirme sua senha para continuar");
    }
  };
  const validarMerchantId = async (valor: unknown): Promise<string | undefined> => {
    if (valor === undefined) return undefined;
    const merchantId = textoValido(valor, "ID da loja no iFood (merchantId)", {
      max: 80,
      obrigatorio: false,
    });
    if (!merchantId) return undefined;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(merchantId))
      throw new ErroValidacao(
        "ID da loja no iFood inválido: copie o merchantId exatamente como aparece no portal.",
      );
    if (await db.buscarLojaIdPorMerchantId(pool, merchantId))
      throw new ErroHttp(409, "Este merchantId já está vinculado a outra loja no RotaCerta.");
    return merchantId;
  };
  const validarEmailAdminLoja = async (valor: unknown): Promise<string> => {
    const email = textoValido(valor, "e-mail do administrador", { max: 160 }).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ErroValidacao("E-mail inválido");
    const [jaUsuario, jaAdminPlat] = await Promise.all([
      db.buscarUsuarioPorLogin(pool, email),
      db.buscarAdminPlataformaPorLogin(pool, email),
    ]);
    if (jaUsuario || jaAdminPlat)
      throw new ErroHttp(409, "Já existe conta com este e-mail");
    return email;
  };

  if (metodo === "GET" && caminho === "/api/plataforma/estado") {
    await aplicarPausasComEvento(pool);
    const [lojas, cadastroAberto] = await Promise.all([
      db.listarLojasPlataforma(pool),
      cadastroPublicoLojasAberto(pool),
    ]);
    return responder(res, 200, {
      eu: { id: adminPlat.id, nome: adminPlat.nome, login: adminPlat.login },
      lojas,
      ifoodLigado: ifoodLigado(),
      cadastroPublicoLojasAberto: cadastroAberto,
      documentosLegais: infoDocumentos(),
    });
  }
  if (metodo === "POST" && caminho === "/api/plataforma/logout") {
    await db.revogarSessaoPlataformaPorToken(pool, tokenPlatAtual, "logout");
    limparCookieSessao(res, "rotacerta_plataforma");
    return responder(res, 200, { ok: true });
  }
  if (metodo === "POST" && caminho === "/api/plataforma/logout/todos") {
    const revogadas = await db.revogarSessoesPlataforma(pool, adminPlat.id, {
      motivo: "logout_todos_aparelhos",
    });
    await db.auditar(pool, null, adminPlat.id, "plataforma.logout_todos", { revogadas });
    limparCookieSessao(res, "rotacerta_plataforma");
    return responder(res, 200, { ok: true, revogadas });
  }
  if (metodo === "POST" && caminho === "/api/plataforma/minha-senha") {
    const senhaErro = senhaAceitavel(corpo.novaSenha);
    if (senhaErro) throw new ErroValidacao(senhaErro);
    if (!limiteConfirmacaoSenha.permitir(`plataforma:${adminPlat.id}`))
      return responder(res, 429, { erro: "Muitas tentativas. Tente em 15 minutos." });
    if (!(await verificarSenhaAsync(String(corpo.senhaAtual ?? ""), adminPlat.senhaHash))) {
      return responder(res, 401, { erro: "Senha atual incorreta" });
    }
    if (String(corpo.novaSenha) === String(corpo.senhaAtual ?? ""))
      throw new ErroValidacao("A nova senha precisa ser diferente da atual");
    await pool.query("UPDATE plataforma_admins SET senha_hash = $2 WHERE id = $1", [
      adminPlat.id,
      await hashSenhaAsync(String(corpo.novaSenha)),
    ]);
    await db.auditar(pool, null, adminPlat.id, "plataforma.senha_alterada", {});
    await db.revogarSessoesPlataforma(pool, adminPlat.id, {
      excetoFamiliaId: sessaoPlat.familiaId,
      motivo: "troca_senha",
    });
    const renovada = await db.autenticarSessaoPlataforma(pool, tokenPlatAtual, Date.now(), {
      forcarRotacaoSemGraca: true,
    });
    if (renovada?.novoToken) {
      if (viaCookiePlat)
        definirCookieSessao(req, res, renovada.novoToken, renovada.manterConectado, "rotacerta_plataforma");
      else res.setHeader("X-RotaCerta-Novo-Token", renovada.novoToken);
    }
    return responder(res, 200, { ok: true, token: renovada?.novoToken, expiraEm: renovada?.expiraEm });
  }
  // Provisionamento: criar loja já com administrador inicial e senha
  // temporária (mostrada uma única vez, troca obrigatória no 1º login).
  if (metodo === "POST" && caminho === "/api/plataforma/lojas") {
    await confirmarSenhaPlataforma();
    const email = await validarEmailAdminLoja(corpo.emailAdmin);
    const merchantId = await validarMerchantId(corpo.ifoodMerchantId);
    const senhaTemporaria = gerarSenhaTemporaria();
    const { lojaId, admin } = await db.criarLoja(pool, {
      nomeLoja: textoValido(corpo.nomeLoja, "nome da loja", { max: 120 }),
      nomeAdmin: textoValido(corpo.nomeAdmin, "nome do administrador", { max: 120 }),
      emailAdmin: email,
      senhaAdmin: senhaTemporaria,
      senhaAdminTemporaria: true,
      lat: numeroValido(corpo.lat, "latitude da loja", { min: -90, max: 90 }),
      lng: numeroValido(corpo.lng, "longitude da loja", { min: -180, max: 180 }),
      ifoodMerchantId: merchantId,
    });
    await db.auditar(pool, lojaId, adminPlat.id, "plataforma.loja_criada", {
      adminLogin: email,
      merchantIdDefinido: Boolean(merchantId),
    });
    return responder(res, 201, {
      lojaId,
      administrador: { id: admin.id, nome: admin.nome, login: admin.login },
      senhaTemporaria,
      aviso: "Anote e repasse a senha temporária: ela só aparece agora e a loja troca no primeiro login.",
    });
  }
  const rotaLojaPlat = caminho.match(/^\/api\/plataforma\/lojas\/([^/]+)\/(desativar|reativar)$/);
  if (metodo === "POST" && rotaLojaPlat) {
    const [, lojaAlvoId, acao] = rotaLojaPlat;
    if (acao === "desativar") {
      if (corpo.confirmar !== true)
        throw new ErroValidacao("Confirme a desativação da loja para continuar");
      await confirmarSenhaPlataforma();
    }
    const resultado = await db.definirLojaAtiva(pool, lojaAlvoId, acao === "reativar", adminPlat);
    if (!resultado.encontrada) return responder(res, 404, { erro: "Loja não encontrada" });
    return responder(res, 200, { ok: true, ...resultado });
  }
  const rotaAdminsPlat = caminho.match(/^\/api\/plataforma\/lojas\/([^/]+)\/administradores$/);
  if (metodo === "GET" && rotaAdminsPlat) {
    const lojas = await db.listarLojasPlataforma(pool);
    const loja = lojas.find((l) => l.id === rotaAdminsPlat[1]);
    if (!loja) return responder(res, 404, { erro: "Loja não encontrada" });
    return responder(res, 200, { administradores: loja.administradores });
  }
  if (metodo === "POST" && rotaAdminsPlat) {
    await confirmarSenhaPlataforma();
    const lojaAlvoId = rotaAdminsPlat[1];
    const { rows: lojaRows } = await pool.query("SELECT id FROM lojas WHERE id = $1", [lojaAlvoId]);
    if (!lojaRows.length) return responder(res, 404, { erro: "Loja não encontrada" });
    const email = await validarEmailAdminLoja(corpo.login);
    const senhaTemporaria = gerarSenhaTemporaria();
    const novoAdmin: Usuario = {
      id: novoId(),
      lojaId: lojaAlvoId,
      nome: textoValido(corpo.nome, "nome", { max: 120 }),
      login: email,
      senhaHash: await hashSenhaAsync(senhaTemporaria),
      perfil: "administrador",
      ativo: true,
      senhaTemporaria: true,
    };
    await db.emTransacao(pool, async (tx) => {
      await tx.query(
        `INSERT INTO usuarios (id, loja_id, nome, login, senha_hash, perfil, motoboy_id,
           criado_em, ativo, senha_temporaria)
         VALUES ($1,$2,$3,$4,$5,'administrador',NULL,$6,true,true)`,
        [novoAdmin.id, lojaAlvoId, novoAdmin.nome, email, novoAdmin.senhaHash, agora()],
      );
      await db.auditar(tx, lojaAlvoId, adminPlat.id, "plataforma.admin_loja_criado", {
        adminLogin: email,
      });
    });
    return responder(res, 201, {
      administrador: { id: novoAdmin.id, nome: novoAdmin.nome, login: email },
      senhaTemporaria,
      aviso: "Anote e repasse a senha temporária: ela só aparece agora e a loja troca no primeiro login.",
    });
  }
  const rotaAdminPlat = caminho.match(
    /^\/api\/plataforma\/lojas\/([^/]+)\/administradores\/([^/]+)\/(redefinir-senha|desativar|reativar)$/,
  );
  if (metodo === "POST" && rotaAdminPlat) {
    const [, lojaAlvoId, usuarioAlvoId, acao] = rotaAdminPlat;
    if (acao !== "reativar") await confirmarSenhaPlataforma();
    const resultado = await db.emTransacao(pool, async (tx) => {
      const { rows } = await tx.query(
        `SELECT id, nome, login, ativo FROM usuarios
          WHERE id = $1 AND loja_id = $2 AND perfil = 'administrador' FOR UPDATE`,
        [usuarioAlvoId, lojaAlvoId],
      );
      const alvo = rows[0];
      if (!alvo) return null;
      if (acao === "redefinir-senha") {
        const senhaTemporaria = gerarSenhaTemporaria();
        await tx.query(
          "UPDATE usuarios SET senha_hash = $2, senha_temporaria = true WHERE id = $1",
          [usuarioAlvoId, await hashSenhaAsync(senhaTemporaria)],
        );
        const revogadas = await db.revogarSessoesDoUsuario(tx, usuarioAlvoId, {
          motivo: "senha_redefinida_plataforma",
        });
        await db.auditar(tx, lojaAlvoId, adminPlat.id, "plataforma.admin_loja_senha_redefinida", {
          adminLogin: alvo.login,
          revogadas,
        });
        return {
          administrador: { id: alvo.id, nome: alvo.nome, login: alvo.login },
          senhaTemporaria,
          aviso: "Anote e repasse a senha temporária: ela só aparece agora e a loja troca no primeiro login.",
        };
      }
      const ativar = acao === "reativar";
      await tx.query(
        "UPDATE usuarios SET ativo = $2, desativado_em = $3, desativado_por = $4 WHERE id = $1",
        [usuarioAlvoId, ativar, ativar ? null : agora(), ativar ? null : adminPlat.nome],
      );
      const revogadas = ativar
        ? 0
        : await db.revogarSessoesDoUsuario(tx, usuarioAlvoId, {
            motivo: "admin_desativado_plataforma",
          });
      await db.auditar(
        tx,
        lojaAlvoId,
        adminPlat.id,
        ativar ? "plataforma.admin_loja_reativado" : "plataforma.admin_loja_desativado",
        { adminLogin: alvo.login, revogadas },
      );
      return {
        administrador: { id: alvo.id, nome: alvo.nome, login: alvo.login, ativo: ativar },
        revogadas,
      };
    });
    if (!resultado) return responder(res, 404, { erro: "Administrador não encontrado nesta loja" });
    return responder(res, 200, { ok: true, ...resultado });
  }


  // ---- assinatura mensal da loja ----
  // Fluxo principal (Daniel): a loja paga (Pix etc.), o admin
  // confirma aqui e o sistema renova +1 mês automaticamente
  // (empilha se renovar antes de vencer; reativa se pausada).
  const rotaAssinatura = caminho.match(
    /^\/api\/plataforma\/lojas\/([^/]+)\/assinatura(?:\/(confirmar-pagamento|pausar|reativar|pausa-automatica))?$/,
  );
  if (rotaAssinatura && (metodo === "GET" || metodo === "POST")) {
    const [, lojaAlvoId, acaoAssinatura] = rotaAssinatura;
    if (metodo === "GET" && !acaoAssinatura) {
      await aplicarPausasComEvento(pool, lojaAlvoId);
      const assinatura = await assinaturaDaLoja(pool, lojaAlvoId);
      if (!assinatura) return responder(res, 404, { erro: "Loja não encontrada" });
      return responder(res, 200, {
        assinatura,
        pagamentos: await historicoPagamentos(pool, lojaAlvoId),
      });
    }
    if (metodo === "POST" && acaoAssinatura === "confirmar-pagamento") {
      const resultado = await registrarPagamentoERenovar(
        pool, lojaAlvoId, adminPlat, corpo,
      );
      if (!resultado.encontrada)
        return responder(res, 404, { erro: "Loja não encontrada" });
      publicarEventoAssinatura(
        lojaAlvoId, "Assinatura renovada",
        resultado.assinatura?.mensagem ?? "Pagamento confirmado.",
      );
      return responder(res, 200, { ok: true, assinatura: resultado.assinatura });
    }
    if (metodo === "POST" && acaoAssinatura === "pausar") {
      if (corpo.confirmar !== true)
        throw new ErroValidacao("Confirme a pausa do serviço para continuar");
      await confirmarSenhaPlataforma();
      const resultado = await pausarServico(pool, lojaAlvoId, adminPlat, corpo.motivo);
      if (!resultado.encontrada)
        return responder(res, 404, { erro: "Loja não encontrada" });
      publicarEventoAssinatura(
        lojaAlvoId, "Serviço pausado",
        "Favor entrar em contato com o administrador do RotaCerta para reativar.",
      );
      return responder(res, 200, { ok: true, assinatura: resultado.assinatura });
    }
    if (metodo === "POST" && acaoAssinatura === "reativar") {
      const resultado = await reativarServico(pool, lojaAlvoId, adminPlat);
      if (!resultado.encontrada)
        return responder(res, 404, { erro: "Loja não encontrada" });
      publicarEventoAssinatura(
        lojaAlvoId, "Serviço reativado",
        "O RotaCerta voltou a funcionar para a sua loja.",
      );
      return responder(res, 200, { ok: true, assinatura: resultado.assinatura });
    }
    if (metodo === "POST" && acaoAssinatura === "pausa-automatica") {
      const resultado = await configurarPausaAutomatica(
        pool, lojaAlvoId, adminPlat, corpo.ligada === true,
      );
      if (!resultado.encontrada)
        return responder(res, 404, { erro: "Loja não encontrada" });
      // Ligar com período já vencido além da carência pausa já.
      await aplicarPausasComEvento(pool, lojaAlvoId);
      return responder(res, 200, {
        ok: true,
        assinatura: await assinaturaDaLoja(pool, lojaAlvoId),
      });
    }
  }
  // ---- relatórios do admin ----
  // Extrato de pagamentos de assinatura (todas as lojas) e
  // lojas × rotas realizadas. Só plataforma (sessão acima);
  // exportação financeira exige senha + auditoria, como a de
  // motoboys. Sem dado pessoal de cliente/motoboy.
  if (metodo === "GET" && caminho === "/api/plataforma/pagamentos") {
    const extrato = await extratoPagamentosPlataforma(pool, {
      lojaId: url.searchParams.get("lojaId") ?? undefined,
      inicio: url.searchParams.get("inicio") ?? undefined,
      fim: url.searchParams.get("fim") ?? undefined,
    });
    return responder(res, 200, extrato);
  }
  if (metodo === "POST" && caminho === "/api/plataforma/pagamentos/exportar") {
    const formato = corpo.formato === "xlsx" ? "xlsx" : "pdf";
    await confirmarSenhaPlataforma();
    const extrato = await extratoPagamentosPlataforma(pool, {
      lojaId: corpo.lojaId, inicio: corpo.inicio, fim: corpo.fim,
    });
    await db.auditar(pool, null, adminPlat.id, "plataforma.pagamentos_exportados", {
      formato, total: extrato.total, quantidade: extrato.quantidade,
      lojaId: extrato.lojaId, inicio: extrato.inicio, fim: extrato.fim,
    });
    const hojeArquivo = new Date().toLocaleDateString("en-CA", {
      timeZone: "America/Sao_Paulo",
    });
    const arquivo = formato === "xlsx"
      ? gerarXlsxExtratoPagamentos(extrato)
      : gerarPdfExtratoPagamentos(extrato, agora());
    res.writeHead(200, {
      "Content-Type": formato === "xlsx"
        ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        : "application/pdf",
      "Content-Disposition":
        `attachment; filename="extrato-pagamentos-rotacerta-${hojeArquivo}.${formato}"`,
      "Content-Length": arquivo.length,
      "Cache-Control": "no-store",
      "X-RotaCerta-Total": String(extrato.quantidade),
    });
    res.end(arquivo); return true;
  }
  if (metodo === "GET" && caminho === "/api/plataforma/rotas-por-loja") {
    const relatorio = await rotasPorLojaPlataforma(pool, {
      dias: url.searchParams.get("dias") ?? undefined,
      busca: url.searchParams.get("busca") ?? undefined,
      ordenar: url.searchParams.get("ordenar") ?? undefined,
    });
    return responder(res, 200, relatorio);
  }
  // Exportação da lista de motoboys (PDF/Excel): ação sensível —
  // confirmação de senha, auditoria, CPF mascarado por padrão.
  if (metodo === "POST" && caminho === "/api/plataforma/motoboys/exportar") {
    const formato = corpo.formato === "xlsx" ? "xlsx" : "pdf";
    const cpfCompleto = corpo.cpfCompleto === true;
    await confirmarSenhaPlataforma();
    const linhas = await dadosExportacaoMotoboys(pool, { cpfCompleto });
    await db.auditar(pool, null, adminPlat.id, "plataforma.motoboys_exportados", {
      formato, cpfCompleto, total: linhas.length,
    });
    const hojeArquivo = new Date().toLocaleDateString("en-CA", {
      timeZone: "America/Sao_Paulo",
    });
    if (formato === "xlsx") {
      const arquivo = gerarXlsxMotoboys(linhas);
      res.writeHead(200, {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition":
          `attachment; filename="motoboys-rotacerta-${hojeArquivo}.xlsx"`,
        "Content-Length": arquivo.length,
        "Cache-Control": "no-store",
        "X-RotaCerta-Total": String(linhas.length),
      });
      res.end(arquivo); return true;
    }
    const pdf = gerarPdfMotoboys(linhas, { emitidoEm: agora(), cpfCompleto });
    res.writeHead(200, {
      "Content-Type": "application/pdf",
      "Content-Disposition":
        `attachment; filename="motoboys-rotacerta-${hojeArquivo}.pdf"`,
      "Content-Length": pdf.length,
      "Cache-Control": "no-store",
      "X-RotaCerta-Total": String(linhas.length),
    });
    res.end(pdf); return true;
  }

  // ---- base de motoboys (plataforma) ----
  // Listar/pesquisar por nome, telefone ou CPF; ficha com lojas e
  // histórico resumido (sem valores das lojas); identificação
  // completa só com senha + motivo, sempre auditada.
  if (metodo === "GET" && caminho === "/api/plataforma/motoboys") {
    const busca = url.searchParams.get("busca") ?? "";
    const motoboys = await mb.listarMotoboysPlataforma(pool, busca);
    // DATA-01: busca por CPF que não acha não afirma inexistência
    // se houver conta com CPF ilegível/sem índice.
    const avisoBusca = await mb.avisoBuscaCpf(pool, busca, motoboys.length);
    return responder(res, 200, {
      motoboys, total: motoboys.length,
      ...(avisoBusca ? { avisoBusca } : {}),
    });
  }
  // Mensagens ao suporte de motoboys bloqueados: quem
  // enviou, quando, texto e se a conta segue bloqueada — para o
  // administrador agir (desbloquear na ficha) a partir daqui.
  if (metodo === "GET" && caminho === "/api/plataforma/suporte/mensagens") {
    const mensagens = await db.listarMensagensSuporte(pool);
    return responder(res, 200, {
      mensagens,
      naoLidas: mensagens.filter((m) => !m.lidaEm).length,
    });
  }
  const rotaSuporteLida = caminho.match(
    /^\/api\/plataforma\/suporte\/mensagens\/([^/]+)\/lida$/,
  );
  if (metodo === "POST" && rotaSuporteLida) {
    const { rows } = await pool.query(
      `UPDATE mensagens_suporte SET lida_em = $2, lida_por = $3
        WHERE id = $1 RETURNING id`,
      [rotaSuporteLida[1], agora(), adminPlat.nome],
    );
    if (!rows.length) return responder(res, 404, { erro: "Mensagem não encontrada" });
    return responder(res, 200, { ok: true });
  }
  const rotaMotoboyPlat = caminho.match(
    /^\/api\/plataforma\/motoboys\/([^/]+)(?:\/(dados-sensiveis|redefinir-senha|desativar|reativar|telefone|anonimizar|bloquear|desbloquear))?$/,
  );
  if (rotaMotoboyPlat && (metodo === "GET" || metodo === "POST")) {
    const [, contaId, acaoPlat] = rotaMotoboyPlat;
    if (metodo === "GET" && !acaoPlat) {
      const ficha = await mb.fichaMotoboyPlataforma(pool, contaId);
      if (!ficha) return responder(res, 404, { erro: "Motoboy não encontrado" });
      return responder(res, 200, ficha);
    }
    if (metodo === "POST" && acaoPlat) {
      const conta = await mb.buscarContaPorId(pool, contaId);
      if (!conta) return responder(res, 404, { erro: "Motoboy não encontrado" });
      if (acaoPlat === "dados-sensiveis") {
        const motivo = textoValido(corpo.motivo, "motivo da visualização", { max: 300 });
        await confirmarSenhaPlataforma();
        await db.auditar(pool, null, adminPlat.id,
          "plataforma.motoboy_dados_sensiveis_visualizados",
          { contaId, motivo });
        return responder(res, 200, { motoboy: mb.contaCompleta(conta) });
      }
      if (acaoPlat === "redefinir-senha") {
        // Recuperação via suporte (D7): temporária mostrada uma vez,
        // troca obrigatória, sessões derrubadas, auditoria.
        await confirmarSenhaPlataforma();
        const senhaTemporaria = gerarSenhaTemporaria();
        await pool.query(
          "UPDATE contas_motoboy SET senha_hash = $2, senha_temporaria = true, atualizado_em = $3 WHERE id = $1",
          [contaId, await hashSenhaAsync(senhaTemporaria), agora()],
        );
        const revogadas = await db.revogarSessoesDoUsuario(pool, contaId, {
          motivo: "senha_redefinida_suporte",
        });
        await db.auditar(pool, null, adminPlat.id, "plataforma.motoboy_senha_redefinida", {
          contaId, revogadas,
        });
        return responder(res, 200, {
          ok: true, senhaTemporaria, revogadas,
          aviso: "Anote e repasse a senha temporária: ela só aparece agora e o motoboy troca no próximo login.",
        });
      }
      if (acaoPlat === "desativar" || acaoPlat === "reativar") {
        if (acaoPlat === "desativar") await confirmarSenhaPlataforma();
        const ativar = acaoPlat === "reativar";
        await pool.query(
          `UPDATE contas_motoboy SET ativo = $2, desativado_em = $3,
             desativado_por = $4, atualizado_em = $5 WHERE id = $1`,
          [contaId, ativar, ativar ? null : agora(),
           ativar ? null : adminPlat.nome, agora()],
        );
        const revogadas = ativar ? 0
          : await db.revogarSessoesDoUsuario(pool, contaId, {
              motivo: "conta_desativada_plataforma",
            });
        await db.auditar(pool, null, adminPlat.id,
          ativar ? "plataforma.motoboy_reativado" : "plataforma.motoboy_desativado",
          { contaId, revogadas });
        return responder(res, 200, { ok: true, ativo: ativar, revogadas });
      }
      if (acaoPlat === "telefone") {
        // Troca de número pelo suporte: mantém conta, vínculos e código.
        await confirmarSenhaPlataforma();
        const telefone = mb.validarTelefone(corpo.telefone);
        const [jaConta, jaUsuario] = await Promise.all([
          mb.buscarContaPorTelefone(pool, telefone),
          db.buscarUsuarioPorLogin(pool, telefone),
        ]);
        if ((jaConta && jaConta.id !== contaId) || jaUsuario) {
          return responder(res, 409, { erro: "Já existe conta com este telefone" });
        }
        await pool.query(
          "UPDATE contas_motoboy SET telefone = $2, atualizado_em = $3 WHERE id = $1",
          [contaId, telefone, agora()],
        );
        await db.auditar(pool, null, adminPlat.id, "plataforma.motoboy_telefone_alterado", {
          contaId,
        });
        return responder(res, 200, { ok: true, telefone });
      }
      if (acaoPlat === "bloquear" || acaoPlat === "desbloquear") {
        // Bloqueio pela plataforma: ação sensível — senha
        // de confirmação + auditoria nos dois sentidos. Bloquear
        // encerra TODAS as sessões (tela e serviço de eventos) e
        // impede login/despacho novo no servidor; dados, extrato,
        // saldo e histórico NÃO são apagados nem zerados, e
        // loja/admin seguem vendo o acerto. Rota já despachada
        // fica despachada: a loja pode retornar à fila e
        // despachar para outro motoboy (ou encerrar manualmente);
        // ao desbloquear, se ainda estiver com ele, ele volta a
        // ver e pode concluir. Desbloquear restaura o acesso com
        // o mesmo histórico/saldo.
        await confirmarSenhaPlataforma();
        if (acaoPlat === "bloquear") {
          const motivo = textoValido(corpo.motivo, "motivo do bloqueio", {
            max: 300, obrigatorio: false,
          });
          await pool.query(
            `UPDATE contas_motoboy SET bloqueado_em = $2, bloqueado_por = $3,
               bloqueio_motivo = $4, atualizado_em = $2 WHERE id = $1`,
            [contaId, agora(), adminPlat.nome, motivo || null],
          );
          const revogadas = await db.revogarSessoesDoUsuario(pool, contaId, {
            motivo: "conta_bloqueada_plataforma",
          });
          const emAndamento = await pool.query(
            `SELECT COUNT(*) AS total FROM pedidos p
               JOIN motoboys m ON m.id = p.motoboy_id
              WHERE m.conta_id = $1
                AND p.status IN ('despachado','devolucao_pendente')`,
            [contaId],
          );
          const rotasEmAndamento = Number(emAndamento.rows[0]?.total) || 0;
          await db.auditar(pool, null, adminPlat.id,
            "plataforma.motoboy_bloqueado",
            { contaId, motivo: motivo || null, revogadas, rotasEmAndamento });
          return responder(res, 200, {
            ok: true, bloqueado: true, revogadas, rotasEmAndamento,
            aviso: rotasEmAndamento > 0
              ? `Conta bloqueada e sessões encerradas. Atenção: há ${rotasEmAndamento} rota(s) em andamento com ele — a loja pode retornar o pedido à fila e despachar para outro motoboy. Extrato e saldo ficam preservados.`
              : "Conta bloqueada e sessões encerradas. Ele verá \"conta bloqueada\" ao entrar e poderá enviar mensagem ao suporte. Extrato e saldo ficam preservados.",
          });
        }
        await pool.query(
          `UPDATE contas_motoboy SET bloqueado_em = NULL, bloqueado_por = NULL,
             bloqueio_motivo = NULL, suporte_token_hash = NULL,
             suporte_token_expira_em = NULL, atualizado_em = $2 WHERE id = $1`,
          [contaId, agora()],
        );
        await db.auditar(pool, null, adminPlat.id,
          "plataforma.motoboy_desbloqueado", { contaId });
        return responder(res, 200, {
          ok: true, bloqueado: false,
          aviso: "Conta desbloqueada. Ele entra de novo com a mesma senha, histórico e saldo.",
        });
      }
      if (acaoPlat === "anonimizar") {
        // Exclusão pedida pelo titular: anonimiza a conta e bloqueia o
        // login, mantendo vínculos/lançamentos pseudonimizados pelo
        // prazo de retenção financeira das lojas.
        if (corpo.confirmar !== true)
          throw new ErroValidacao("Confirme a anonimização para continuar");
        await confirmarSenhaPlataforma();
        const codigo = gerarCodigoMotoboy();
        await db.emTransacao(pool, async (tx) => {
          await tx.query(
            `UPDATE contas_motoboy SET nome = '(removido)', telefone = $2,
               email = NULL, cpf_cifrado = '', cpf_hash = NULL,
               data_nascimento_cifrada = '', endereco_cifrado = '',
               cnh_cifrada = '', placa = '', codigo_hash = $3,
               codigo_cifrado = $4, loja_ativa_id = NULL, ativo = false,
               bloqueado_em = NULL, bloqueado_por = NULL,
               bloqueio_motivo = NULL, suporte_token_hash = NULL,
               suporte_token_expira_em = NULL,
               desativado_em = $5, desativado_por = $6, atualizado_em = $5
             WHERE id = $1`,
            [contaId, `removido-${contaId}`, hashSensivel(codigo, "codigo"),
             cifrar(codigo), agora(), adminPlat.nome],
          );
          // Mensagens ao suporte podem conter dado pessoal: apaga.
          await tx.query(
            "DELETE FROM mensagens_suporte WHERE conta_motoboy_id = $1",
            [contaId],
          );
          await tx.query(
            `UPDATE motoboys SET status_vinculo = 'desligado', desativado = true,
               ativo_hoje = false, status = 'offline', localizacao = NULL,
               desligado_em = $2, desligado_por = 'plataforma',
               desligamento_motivo = 'Conta anonimizada a pedido do titular'
             WHERE conta_id = $1 AND status_vinculo IN ('pendente','ativo','suspenso')`,
            [contaId, agora()],
          );
          await db.auditar(tx, null, adminPlat.id, "plataforma.motoboy_anonimizado", {
            contaId,
          });
        });
        const revogadas = await db.revogarSessoesDoUsuario(pool, contaId, {
          motivo: "conta_anonimizada",
        });
        return responder(res, 200, { ok: true, revogadas });
      }
    }
  }
  return responder(res, 404, { erro: "Rota não encontrada" });
}

  return false;
}

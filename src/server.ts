// Servidor da nossa API + arquivos web (painel da loja e visão do motoboy).
//
// Multi-loja com PostgreSQL (src/db.ts) e segurança em camadas:
//  - senha com scrypt + política + bloqueio de login após falhas;
//  - sessão longa com renovação silenciosa: expira só após 30 dias sem uso
//    ("manter conectado", padrão) ou 12h sem uso; token opaco com hash no
//    banco gira 1x/dia sem pedir senha, com detecção de reuso do anterior;
//    cookie httpOnly+SameSite p/ web, Bearer no APK, revogação imediata;
//  - autorização por perfil conferida em TODAS as rotas, no servidor;
//  - isolamento por loja: só se carrega o estado da loja do usuário;
//  - headers de segurança, CORS por lista de origens, limite de payload,
//    validação de toda entrada, rate limiting, CSRF p/ cookie;
//  - logs e auditoria sem dados sensíveis; localizador/CPF/códigos nunca
//    vão para a tela (CPF só mascarado).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as dom from "./dominio.js";
import * as db from "./db.js";
import * as mb from "./motoboys.js";
import {
  DOCUMENTOS_VERSAO, htmlPrivacidade, htmlTermos, infoDocumentos,
} from "./documentos-legais.js";
import { gerarPdfExtratoGeral, totaisExtrato, type LinhaExtratoGeral } from "./extrato-pdf.js";
import {
  ErroIfood,
  erroCodigoEntregaRecusado,
  ifoodLigado,
  listarLojasAutorizadasIfood,
  solicitarCodigoVinculoIfood,
  statusIntegracaoIfood,
  testarConexaoIfood,
  trocarCodigoAutorizacaoIfood,
} from "./ifood/cliente.js";
import {
  confirmarEntregaDaLoja,
  despacharDaLoja,
  esquecerTokenLoja,
  guardarAccessTokenLoja,
  marcarProntoDaLoja,
  detalhesPedidoDaLoja,
  tokenDaLoja,
} from "./ifood/conexao.js";
import {
  criarSincronizadorIfood,
  processarEventoIfood,
  type SincronizadorIfood,
} from "./ifood/ingestao.js";
import {
  mensagemSimplesErroIfood,
  registrarErroIfood,
  registrarErroManualIfood,
} from "./ifood/diagnostico.js";
import { avancarLogistica, avancarLogisticaEmSegundoPlano } from "./ifood/logistica.js";
import type { Banco, Usuario } from "./tipos.js";
import { aguardarEventos, publicarEvento, publicarEventoAssinatura } from "./eventos.js";
import {
  aplicarPausasAutomaticas,
  assinaturaDaLoja,
  configurarPausaAutomatica,
  historicoPagamentos,
  pausarServico,
  reativarServico,
  registrarPagamentoERenovar,
} from "./assinatura.js";
import {
  extratoPagamentosPlataforma,
  gerarPdfExtratoPagamentos,
  gerarXlsxExtratoPagamentos,
  rotasPorLojaPlataforma,
} from "./relatorios-plataforma.js";
import {
  dadosExportacaoMotoboys,
  gerarPdfMotoboys,
  gerarXlsxMotoboys,
} from "./exportacao-motoboys.js";
import { agora, logErroSanitizado, mascararCpf, novoId } from "./util.js";
import {
  PRODUCAO, VERSAO_APLICACAO, aceitaGzip, lerCorpoBruto, pastaWeb, aplicarHeadersSeguranca,
  ErroHttp, ipDaRequisicao, lerCorpo, responder, servirComum,
  servirHtml, servirTela, servirVendor,
} from "./http/infra.js";
import {
  cadastroPublicoLojasAberto, chaveFalhaLogin, comHistorico,
  definirCookieSessao, limparCookieSessao, loginTelefoneComLetras,
  lojaTrabalhada, motoboyPublico, pedidoParaLoja, pedidoParaMotoboy,
  senhaTemporariaDigitada, solicitacaoRecente, tokenDaRequisicao,
  ultimosPorMotoboy, urlPublica, usuarioPublico,
} from "./http/visoes.js";
export { VERSAO_APLICACAO, chaveFalhaLogin, loginTelefoneComLetras };
import { aplicarPausasComEvento, lerAssinaturaFalhaFechada } from "./rotas/apoio.js";
import { rotasPublico } from "./rotas/publico.js";
import { rotasAuth } from "./rotas/auth.js";
import { rotasPlataforma } from "./rotas/plataforma.js";
import { rotasSessao } from "./rotas/sessao.js";
import { rotasLoja } from "./rotas/loja.js";
import { rotasPedidos } from "./rotas/pedidos.js";
import { rotasMotoboy } from "./rotas/motoboy.js";
import { rotasChatFinanceiro } from "./rotas/chat-financeiro.js";
import type { ContextoAutenticado, ContextoBase } from "./rotas/contexto.js";
import {
  ErroValidacao,
  cifrar,
  cpfValido,
  erroDataEncryptionKey,
  MARCADOR_ILEGIVEL,
  decifrarOuIlegivel,
  decifrarResultado,
  gerarCodigoMotoboy,
  hashSensivel,
  hashIpAceite,
  hashesSensivel,
  hashSenhaDesatualizado,
  HASH_DUMMY,
  Limitador,
  assinaturaValida,
  corpoObjeto,
  gerarSenhaTemporaria,
  hashSenhaAsync,
  hashToken,
  listaIdsValida,
  novoTokenSessao,
  numeroValido,
  opcaoValida,
  senhaAceitavel,
  textoValido,
  verificarSenhaAsync,
} from "./seguranca.js";


export function conferirAmbienteProducao(
  ambiente: NodeJS.ProcessEnv = process.env,
  producao: boolean = PRODUCAO,
): void {
  if (!producao) return;
  const faltas: string[] = [];
  if (!ambiente.DATABASE_URL) faltas.push("DATABASE_URL");
  if (!ambiente.SESSION_SECRET || ambiente.SESSION_SECRET.length < 32)
    faltas.push("SESSION_SECRET (mín. 32 caracteres)");
  // Mesma validação de quem cifra (src/seguranca.ts): uma regra só,
  // para a subida nunca aceitar chave que a cifragem recusaria depois.
  const erroChave = erroDataEncryptionKey(ambiente.DATA_ENCRYPTION_KEY);
  if (erroChave) faltas.push(erroChave);
  if (faltas.length) throw new Error(`Ambiente de produção incompleto: ${faltas.join(", ")}`);
}

export interface OpcoesServidor {
  pool: db.PoolMinimo;
  sincronizadorIfood?: SincronizadorIfood;
}

export function criarServidor({ pool, sincronizadorIfood }: OpcoesServidor) {
  // Mesmo sincronizador do polling automático (botão "Atualizar pedidos"
  // compartilha trava, intervalo oficial e backoff com o ciclo de 30s).
  const sincronizador = sincronizadorIfood ?? criarSincronizadorIfood(pool);
  // Fase 4 P2-5: requisição autenticada conta por SESSÃO/usuário
  // (chave = hash do token), não por IP — motoboys atrás do mesmo NAT
  // de operadora não dividem cota. Sem token, conta por IP.
  const limiteGeral = new Limitador(300, 60_000); // 300 req/min por sessão validada
  // v1.29 A/N5: teto por IP SEMPRE ativo, mesmo com token (antes,
  // token falso rotativo nunca recebia 429). 1500/min é largo para
  // NAT de operadora: tela em polling de 8s faz ~8 req/min por
  // usuário, então o teto comporta dezenas de motoboys/lojas atrás
  // do mesmo IP sem estrangular uso legítimo; a cota fina continua
  // sendo a de sessão (300/min) após validar o token. Webhook iFood
  // mantém cota própria fora daqui.
  const limiteGeralIp = new Limitador(1500, 60_000);
  // Webhook iFood tem cota PRÓPRIA, fora do limite geral: rajada de
  // eventos não é barrada pelo tráfego das telas (assinatura HMAC
  // continua exigida antes de processar).
  const limiteWebhook = new Limitador(600, 60_000);
  // Login: 20/15min por (IP+login) — motoboys no mesmo IP com logins
  // diferentes não dividem — mais teto largo por IP contra varredura
  // de muitos logins. Contador de falhas/bloqueio é persistido no
  // banco (login_falhas + login_atraso_conta): deploy não zera.
  const limiteLogin = new Limitador(20, 15 * 60_000);
  const limiteLoginIp = new Limitador(100, 15 * 60_000);
  const limiteCadastro = new Limitador(5, 60 * 60_000);
  // Autorização iFood distribuída: gerar código e concluir são ações raras;
  // limite por loja contra abuso/erro em loop.
  const limiteIfoodIniciar = new Limitador(10, 60 * 60_000);
  const limiteIfoodConcluir = new Limitador(20, 60 * 60_000);
  const limiteAtualizarPedidos = new Limitador(12, 60_000); // por loja/min
  // Confirmação de senha (exportar/desativar/trocar): sem limite próprio,
  // uma sessão roubada poderia testar senhas a 300/min (limite geral).
  const limiteConfirmacaoSenha = new Limitador(20, 15 * 60_000);
  // Código de devolução tem 4 dígitos: limitar tentativas por pedido.
  const limiteCodigoDevolucao = new Limitador(10, 15 * 60_000);
  const limiteConvite = new Limitador(30, 60 * 60_000); // convites/previas por loja
  const limiteCadastroMotoboy = new Limitador(10, 60 * 60_000);
  // Mensagem ao suporte de conta bloqueada (sem sessão): limite curto
  // por IP e por token de suporte contra spam.
  const limiteSuporte = new Limitador(5, 60 * 60_000);
  let ultimoProcessoDesvinculo = 0;
  // Cache de aceite dos documentos (v1.28): aceite é imutável por
  // versão, então só o "sim" é cacheado (1 instância, decisão D7);
  // "não" sempre reconsulta — aceitar em outro aparelho destrava já.
  const aceitesConfirmados = new Set<string>();
  const processarDesvinculosSeDevido = async () => {
    if (Date.now() - ultimoProcessoDesvinculo < 5 * 60_000) return;
    ultimoProcessoDesvinculo = Date.now();
    await mb.processarDesvinculosAutomaticos(pool).catch((e) =>
      logErroSanitizado("job de desvinculos automáticos", e));
  };

  const servidor = createServer(async (req, res) => {
    // P0-1: handler INTEIRO dentro do try, inclusive o parse da
    // URL e os headers. Antes, `new URL` ficava fora: um GET //[
    // sem login lançava ERR_INVALID_URL fora de qualquer catch e o
    // processo morria (DoS trivial). URL inválida agora responde 400
    // e o servidor continua de pé para a próxima requisição.
    let metodo = req.method ?? "GET";
    let caminho = "/";
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      caminho = url.pathname;
      // Traversal cru ("..") no caminho: o parser de URL normaliza
      // "/comum/../painel.html" para "/painel.html" e ele cairia na
      // autenticação (401) em vez de 404. Arquivo nenhum era servido,
      // mas caminho com ".." não é rota legítima: 404 direto.
      if (/(^|\/)\.\.(\/|$)/.test((req.url ?? "").split("?")[0])) {
        aplicarHeadersSeguranca(req, res);
        return responder(res, 404, { erro: "Página não encontrada" });
      }
      metodo = req.method ?? "GET";
      const ip = ipDaRequisicao(req);
      aceitaGzip.set(res, /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? "")));
      aplicarHeadersSeguranca(req, res);
      if (metodo === "OPTIONS") {
        res.writeHead(204);
        return res.end();
      }
      const ehWebhook = metodo === "POST" && caminho === "/api/ifood/webhook";
      if (ehWebhook) {
        if (!limiteWebhook.permitir(ip))
          return responder(res, 429, { erro: "Muitas requisições, tente em instantes" });
      } else if (!limiteGeralIp.permitir(`ip:${ip}`)) {
        return responder(res, 429, { erro: "Muitas requisições, tente em instantes" });
      }
      if (metodo === "GET" && caminho.startsWith("/vendor/")) {
        if (servirVendor(req, res, caminho)) return;
        return responder(res, 404, { erro: "Página não encontrada" });
      }
      if (metodo === "GET" && caminho.startsWith("/comum/")) {
        if (servirComum(req, res, caminho)) return;
        return responder(res, 404, { erro: "Página não encontrada" });
      }
      if (metodo === "GET" && /^\/(painel|motoboy|plataforma)\//.test(caminho)) {
        if (servirTela(req, res, caminho)) return;
        return responder(res, 404, { erro: "Página não encontrada" });
      }

      const ctxBase: ContextoBase = {
        req, res, metodo, caminho, url, ip, pool, sincronizador,
        limites: { limiteGeral, limiteGeralIp, limiteWebhook, limiteLogin,
          limiteLoginIp, limiteCadastro, limiteIfoodIniciar,
          limiteIfoodConcluir, limiteAtualizarPedidos,
          limiteConfirmacaoSenha, limiteCodigoDevolucao, limiteConvite,
          limiteCadastroMotoboy, limiteSuporte },
        aceitesConfirmados, processarDesvinculosSeDevido,
      };
      // Cadeia sequencial na ordem original (ordem é comportamento).
      if (await rotasPublico(ctxBase)) return;
      if (await rotasAuth(ctxBase)) return;
      if (await rotasPlataforma(ctxBase)) return;

      // ---- daqui em diante exige sessão de loja/motoboy ----
      // autenticarSessao já renova em silêncio: desliza a expiração por
      // inatividade e gira o token 1x/dia. O token novo vai no cookie (web)
      // ou no header X-RotaCerta-Novo-Token (APK) — ninguém reloga no uso
      // normal, só após 30 dias sem usar (ou 12h sem "manter conectado").
      const { token, viaCookie } = tokenDaRequisicao(req);
      const sessao = await db.autenticarSessao(pool, token);
      if (!sessao) return responder(res, 401, { erro: "Faça login" });
      // Cota por sessão/usuário só depois de validar o token (A/N5):
      // token falso não ganha cota própria nem enche o limitador.
      if (!limiteGeral.permitir(`sessao:${sessao.familiaId}`))
        return responder(res, 429, { erro: "Muitas requisições, tente em instantes" });
      const usuario = sessao.usuario;
      const tokenAtual = sessao.novoToken ?? token;
      if (sessao.novoToken) {
        if (viaCookie) definirCookieSessao(req, res, sessao.novoToken, sessao.manterConectado);
        else res.setHeader("X-RotaCerta-Novo-Token", sessao.novoToken);
      }
      res.setHeader("X-RotaCerta-Sessao-Expira", sessao.expiraEm);
      // Sessão do serviço de eventos (escopo 'eventos'): SÓ aguarda
      // eventos. Token vazado do serviço não opera, não lê extrato, não
      // despacha — e a rotação dele não derruba a sessão da tela.
      if (sessao.escopo === "eventos" &&
          !(metodo === "GET" && caminho === "/api/eventos/aguardar")) {
        return responder(res, 403, { erro: "Sessão do serviço de notificações: só eventos." });
      }
      // CSRF: requisição mutante autenticada por cookie exige header próprio
      // (site malicioso não consegue mandar header customizado sem CORS).
      if (viaCookie && metodo === "POST" && req.headers["x-rotacerta"] !== "1") {
        return responder(res, 403, { erro: "Requisição recusada (CSRF)" });
      }
      // Senha temporária (gerada pela plataforma): troca obrigatória antes
      // de qualquer uso — só trocar a senha e sair são permitidos.
      if (
        usuario.senhaTemporaria === true &&
        !(metodo === "POST" && ["/api/minha-senha", "/api/logout", "/api/logout/todos",
          "/api/motoboy/minha-senha", "/api/motoboy/logout", "/api/motoboy/logout/todos",
          "/api/loja/minha-senha", "/api/loja/logout", "/api/loja/logout/todos"].includes(caminho))
      ) {
        return responder(res, 403, {
          erro: "Troque a senha temporária para continuar.",
          trocarSenhaObrigatoria: true,
        });
      }
      const ehLoja = usuario.perfil === "administrador";
      const ehAdmin = ehLoja;
      const corpo = metodo === "POST" ? await lerCorpo(req) : {};
      // Fronteira logica de APIs: /api/loja/* so loja, /api/motoboy/* so
      // motoboy, /api/plataforma/* ja tratado acima. Rotas antigas seguem
      // como apelidos (APK instalado nao quebra).
      if (caminho.startsWith("/api/loja/") && !ehLoja)
        return responder(res, 403, { erro: "Sem acesso" });
      if (caminho.startsWith("/api/motoboy/") && usuario.perfil !== "motoboy")
        return responder(res, 403, { erro: "Só motoboy" });
      let rota = caminho;
      const aliasExato: Record<string, string> = {
        "/api/loja/estado": "/api/estado",
        "/api/loja/usuarios": "/api/usuarios",
        "/api/loja/pedidos": "/api/pedidos",
        "/api/loja/despachar": "/api/despachar",
        "/api/loja/tabela": "/api/tabela",
        "/api/loja/chat": "/api/chat",
        "/api/loja/chat/marcar-lido": "/api/chat/marcar-lido",
        "/api/loja/financeiro/solicitar": "/api/financeiro/solicitar",
        "/api/motoboy/operacao": "/api/meu",
        "/api/motoboy/reordenar": "/api/meu/reordenar",
        "/api/motoboy/localizacao": "/api/meu/localizacao",
        "/api/motoboy/chat": "/api/chat",
        "/api/motoboy/chat/marcar-lido": "/api/chat/marcar-lido",
        "/api/motoboy/minha-senha": "/api/minha-senha",
        "/api/motoboy/logout": "/api/logout",
        "/api/motoboy/logout/todos": "/api/logout/todos",
        "/api/loja/logout": "/api/logout",
        "/api/loja/logout/todos": "/api/logout/todos",
        "/api/loja/minha-senha": "/api/minha-senha",
      };
      if (aliasExato[rota]) rota = aliasExato[rota];
      rota = rota
        .replace(/^\/api\/loja\/usuarios\//, "/api/usuarios/")
        .replace(/^\/api\/loja\/pedidos\//, "/api/pedidos/")
        .replace(/^\/api\/loja\/motoboys\//, "/api/motoboys/")
        .replace(/^\/api\/loja\/saldos-a-devolver\//, "/api/saldos-a-devolver/")
        .replace(/^\/api\/motoboy\/pedidos\//, "/api/pedidos/")
        .replace(/^\/api\/motoboy\/financeiro\//, "/api/financeiro/");
      const lojaId = usuario.lojaId;
      const contaMotoboyId = sessao.contaMotoboyId;
      // ---- aceite dos documentos legais (v1.28, LGPD/Termos) ----
      // Loja e motoboy só OPERAM após aceitar a versão vigente de
      // /termos + ciência de /privacidade. Sem aceite: leitura
      // (extrato/saldo/histórico), chat de acerto, concluir rota já
      // despachada e acertar valores continuam; operação nova
      // (despachar, receber rota, convite novo, config) é recusada
      // no servidor — APK antigo sem tela de aceite não fura a regra
      // e recebe mensagem com o caminho (web/APK novo) para aceitar.
      const infoDocsAtual = infoDocumentos();
      const chaveAceite = contaMotoboyId
        ? `conta:${contaMotoboyId}:${DOCUMENTOS_VERSAO}:${infoDocsAtual.hash}`
        : `usuario:${usuario.id}:${DOCUMENTOS_VERSAO}:${infoDocsAtual.hash}`;
      let documentosAceitos = aceitesConfirmados.has(chaveAceite);
      if (!documentosAceitos) {
        documentosAceitos = await db.aceitouDocumentos(pool,
          { usuarioId: usuario.id, contaMotoboyId }, DOCUMENTOS_VERSAO,
          infoDocsAtual.hash)
          .catch(() => false);
        if (documentosAceitos) aceitesConfirmados.add(chaveAceite);
      }
      const documentosLegais = { ...infoDocumentos(), aceito: documentosAceitos };
      if (metodo === "POST" && rota === "/api/aceite-documentos") {
        if (corpo.aceite !== true || corpo.versao !== DOCUMENTOS_VERSAO) {
          return responder(res, 400, {
            erro: "Para aceitar, leia os Termos de Uso e o Aviso de Privacidade vigentes e confirme o aceite da versão atual.",
            documentosLegais,
          });
        }
        await db.registrarAceiteDocumentos(pool, {
          perfil: ehLoja ? "loja" : "motoboy",
          usuarioId: usuario.id,
          lojaId: ehLoja ? lojaId : null,
          contaMotoboyId: contaMotoboyId ?? null,
          versao: DOCUMENTOS_VERSAO,
          hashDocumentos: documentosLegais.hash,
          ipHash: hashIpAceite(ip),
        });
        aceitesConfirmados.add(chaveAceite);
        await db.auditar(pool, lojaId || null, usuario.id,
          "documentos.aceitos", { versao: DOCUMENTOS_VERSAO });
        return responder(res, 200, {
          ok: true,
          documentosLegais: { ...documentosLegais, aceito: true },
          aviso: "Aceite registrado. Você já pode operar normalmente.",
        });
      }
      if (!documentosAceitos && metodo === "POST") {
        const acaoPedido = rota.match(/^\/api\/pedidos\/[^/]+\/([a-z-]+)$/)?.[1];
        const concluirRotaDespachada = acaoPedido !== undefined &&
          ["cheguei", "confirmar-entrega", "solicitar-codigo-devolucao",
           "confirmar-devolucao", "localizacao-errada", "gerar-codigo-devolucao",
           "nao-devolvido", "decidir-pagamento-cancelamento",
           "encerrar-preso", "aprovar-localizacao"].includes(acaoPedido);
        const conviteSemAceitar =
          /^\/api\/motoboy\/convites\/[^/]+\/responder$/.test(rota) &&
          corpo.aceitar !== true && corpo.resposta !== "aceitar";
        const rotaLivreSemAceite =
          ["/api/logout", "/api/logout/todos", "/api/minha-senha",
           "/api/sessao/servico-eventos", "/api/chat", "/api/chat/marcar-lido",
           "/api/meu/reordenar", "/api/meu/localizacao",
           "/api/motoboy/conta/completar-identificacao",
           "/api/motoboy/conta/editar", "/api/motoboy/codigo/regenerar",
           "/api/admin/exportar", "/api/admin/expurgo",
          ].includes(rota) ||
          /^\/api\/financeiro\/[^/]+\/resolver$/.test(rota) ||
          /^\/api\/saldos-a-devolver\/[^/]+\/confirmar$/.test(rota) ||
          /^\/api\/motoboy\/vinculos\/[^/]+\/sair$/.test(rota) ||
          (rota === "/api/financeiro/solicitar" && corpo.tipo === "pagamento") ||
          conviteSemAceitar || concluirRotaDespachada;
        if (!rotaLivreSemAceite) {
          return responder(res, 403, {
            erro: "Antes de operar, leia e aceite os Termos de Uso e o Aviso de Privacidade vigentes em /termos e /privacidade (no aplicativo atualizado ou no navegador). Seu extrato, saldo e histórico continuam visíveis e rota já despachada pode ser concluída.",
            aceiteDocumentosPendente: true,
            documentosLegais,
          });
        }
      }
      // Assinatura: pausa automática devida é aplicada antes de
      // qualquer operação da loja; loja pausada só vê a mensagem de
      // serviço pausado (estado/logout/senha), sem operar. Motoboy não
      // é bloqueado: extrato/acerto seguem, despacho novo é da loja.
      let assinaturaAtual: Awaited<ReturnType<typeof assinaturaDaLoja>> = null;
      let assinaturaIndisponivel = false;
      if (ehLoja && lojaId) {
        // P2-8 falhar fechado: se aplicar a pausa automática ou
        // ler a assinatura falhar (falha transitória de 1 query), a
        // operação nova é recusada — nunca liberada como "não pausada".
        // Estado mínimo, eventos, logout e troca de senha seguem livres.
        const pausaAuto = await aplicarPausasComEvento(pool, lojaId);
        const leitura = await lerAssinaturaFalhaFechada(
          pool, lojaId, "ler assinatura da loja");
        assinaturaAtual = leitura.assinatura;
        assinaturaIndisponivel = pausaAuto.erro || leitura.erro;
        const rotaLivrePausada =
          (metodo === "GET" && rota === "/api/estado") ||
          (metodo === "GET" && rota === "/api/eventos/aguardar") ||
          (metodo === "POST" &&
            ["/api/logout", "/api/logout/todos", "/api/minha-senha"].includes(rota));
        if (assinaturaAtual?.pausada && !rotaLivrePausada) {
          return responder(res, 403, {
            erro: "Serviço pausado. Favor entrar em contato com o administrador do RotaCerta para reativar.",
            servicoPausado: true,
            assinatura: assinaturaAtual,
          });
        }
        if (assinaturaIndisponivel && !rotaLivrePausada) {
          return responder(res, 503, {
            erro: "Não foi possível confirmar o estado do serviço agora. Tente em instantes — nada foi alterado.",
            assinaturaIndisponivel: true,
          });
        }
      }
      // Motoboy sem loja ativa: conta/convites/faturamento funcionam;
      // operacao (pedidos) pede para escolher a loja primeiro.
      if (
        usuario.perfil === "motoboy" && !lojaId &&
        !rota.startsWith("/api/motoboy/") &&
        !["/api/meu", "/api/logout", "/api/logout/todos", "/api/minha-senha",
          "/api/chat", "/api/chat/marcar-lido", "/api/eventos/aguardar",
          "/api/sessao/servico-eventos"].includes(rota) &&
        !/^\/api\/financeiro\/[^/]+\/resolver$/.test(rota)
      ) {
        return responder(res, 409, {
          erro: "Escolha em qual loja você vai trabalhar agora (Minhas lojas).",
          semLojaAtiva: true,
        });
      }
      await processarDesvinculosSeDevido();
      const naLoja = <T,>(fn: (b: Banco, tx: db.Consultavel) => Promise<T> | T, gravar = true) =>
        db.comLoja(pool, lojaId, fn, { gravar });
      // Devolução vencida fecha sob trava (escrita); sem vencida, a
      // leitura nem toca a trava (Fase 3 P1-3a/c).
      const fecharDevolucoesVencidas = async (idLoja: string) => {
        if (!(await db.lojaTemDevolucaoVencida(pool, idLoja))) return;
        await db.comLoja(pool, idLoja, async (b, tx) => {
          for (const ped of dom.verificarPrazosDevolucao(b)) {
            await db.auditar(tx, idLoja, usuario.id, "pedido.nao_devolvido_automatico", {
              codigo: ped.codigo, motoboyId: ped.motoboyId,
            });
          }
        });
      };

      // Aviso oficial ao iFood (pronto/despacho/entrega) com o token DA
      // LOJA quando ela autorizou (distribuído); sem autorização, o do
      // aplicativo (centralizado). Melhor esforço: se o iFood falhar, a
      // operação local já registrada não é desfeita — fica na auditoria.
      const avisarIfood = async (
        acao: string,
        chamada: () => Promise<unknown>,
      ): Promise<boolean> => {
        if (!ifoodLigado()) return false;
        try {
          await chamada();
          await db.auditar(pool, lojaId, usuario.id, `ifood.${acao}`, { ok: true });
          return true;
        } catch (e) {
          await registrarErroIfood(pool, e, { lojaId, contexto: { acao } });
          await db
            .auditar(pool, lojaId, usuario.id, `ifood.${acao}`, { ok: false })
            .catch(() => {});
          return false;
        }
      };

      // Aviso ao iFood em segundo plano: o despacho local já está
      // gravado e a resposta ao painel NÃO espera a latência do iFood
      // (era a lentidão percebida ao despachar). Falha fica na
      // auditoria/diagnóstico, sem desfazer a operação local.
      const avisarIfoodEmSegundoPlano = (
        acao: string,
        chamada: () => Promise<unknown>,
      ): void => {
        if (!ifoodLigado()) return;
        setImmediate(() => {
          void avisarIfood(acao, chamada).catch(() => {});
        });
      };

      const confirmarSenhaAdmin = async () => {
        if (!limiteConfirmacaoSenha.permitir(`usuario:${usuario.id}`))
          throw new ErroHttp(429, "Muitas tentativas de confirmação de senha. Tente em 15 minutos.");
        if (!(await verificarSenhaAsync(String(corpo.senhaConfirmacao ?? ""), usuario.senhaHash))) {
          throw new ErroHttp(401, "Confirme sua senha para continuar");
        }
      };
      const ctx: ContextoAutenticado = {
        ...ctxBase, rota, corpo, usuario, ehLoja, ehAdmin, lojaId,
        contaMotoboyId, documentosLegais, assinaturaAtual,
        assinaturaIndisponivel, sessao, naLoja,
        fecharDevolucoesVencidas, avisarIfood,
        avisarIfoodEmSegundoPlano, confirmarSenhaAdmin,
        tokenAtual, viaCookie, chaveAceite,
      };
      if (await rotasSessao(ctx)) return;
      if (await rotasLoja(ctx)) return;
      if (await rotasPedidos(ctx)) return;
      if (await rotasMotoboy(ctx)) return;
      if (await rotasChatFinanceiro(ctx)) return;

      return responder(res, 404, { erro: "Rota não encontrada" });
    } catch (e) {
      // Resposta já começada/encerrada: nada mais a mandar nesta conexão.
      if (res.writableEnded || res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      if ((e as { code?: string })?.code === "ERR_INVALID_URL") {
        return responder(res, 400, { erro: "URL inválida" });
      }
      if (e instanceof ErroHttp) {
        if (e.status === 413) {
          // Corpo não consumido: fecha a conexão para não contaminar a próxima.
          res.setHeader("Connection", "close");
          res.on("finish", () => req.socket?.destroy());
        }
        return responder(res, e.status, { erro: e.message });
      }
      if (e instanceof ErroValidacao || e instanceof dom.ErroDominio) {
        return responder(res, 400, { erro: e.message });
      }
      if ((e as { code?: string })?.code === "23505") {
        // Corrida em cadastro simultâneo (login/merchantId duplicado).
        return responder(res, 409, { erro: "Já existe um registro com esses dados" });
      }
      // Log sem corpo/headers: nunca registrar senha, token ou dados do cliente.
      console.error("Erro interno", metodo, caminho, e instanceof Error ? e.message : "");
      return responder(res, 500, { erro: "Erro interno" });
    }
  });
  // Conexão lenta/pendurada não segura o processo: cabeçalho em 10s,
  // requisição inteira em 60s.
  servidor.headersTimeout = 10_000;
  servidor.requestTimeout = 60_000;
  return servidor;
}

// ---- encerramento gracioso (deploy/restart não corta requisição) ----
// SIGTERM/SIGINT: para intervalos e polling, para de aceitar conexão,
// espera as requisições em andamento, fecha o pool e sai com 0 — com
// teto de 10s (long-poll de eventos segura até 25s: passado o teto,
// força). Segundo sinal durante o encerramento força na hora (exit 1).
// unhandledRejection: log sanitizado e segue (uma promise esquecida
// não pode derrubar loja/motoboys). uncaughtException: log sanitizado
// e encerramento gracioso com exit 1 — estado do processo é
// desconhecido, continuar operando pode corromper dado; o supervisor
// (Render) sobe uma instância limpa. Só o processo principal registra
// handlers: criarServidor (testes) não vaza handler nenhum.
export interface RecursosEncerramento {
  servidor: {
    close(cb: (erro?: Error) => void): unknown;
    closeIdleConnections?: () => void;
    closeAllConnections?: () => void;
  };
  intervalos?: NodeJS.Timeout[];
  pararPolling?: () => void;
  pool: { end?: () => Promise<void> };
}
export interface OpcoesEncerramento {
  prazoMs?: number;
  sair?: (codigo: number) => void;
  log?: (mensagem: string) => void;
}
export function criarControladorEncerramento(
  recursos: RecursosEncerramento,
  opcoes: OpcoesEncerramento = {},
): { encerrar(motivo: string, codigo?: number): Promise<void> } {
  const prazoMs = opcoes.prazoMs ?? 10_000;
  const sair = opcoes.sair ?? ((codigo: number) => process.exit(codigo));
  const log = opcoes.log ?? ((m: string) => console.log(m));
  let encerramento: Promise<void> | null = null;
  return {
    encerrar(motivo: string, codigo = 0): Promise<void> {
      if (encerramento) {
        log(`[rotacerta] encerramento forçado (${motivo})`);
        sair(1);
        return encerramento;
      }
      encerramento = (async () => {
        log(`[rotacerta] encerrando (${motivo})…`);
        for (const intervalo of recursos.intervalos ?? [])
          clearInterval(intervalo);
        try { recursos.pararPolling?.(); } catch { /* segue fechando */ }
        const fecharServidor = new Promise<void>((resolve) => {
          try {
            recursos.servidor.close(() => resolve());
            recursos.servidor.closeIdleConnections?.();
          } catch { resolve(); }
        });
        const trabalho = (async () => {
          await fecharServidor;
          await recursos.pool.end?.();
        })();
        let estourou = false;
        await Promise.race([
          trabalho,
          new Promise<void>((resolve) => {
            const teto = setTimeout(() => { estourou = true; resolve(); }, prazoMs);
            teto.unref?.();
          }),
        ]);
        if (estourou) {
          log(`[rotacerta] teto de ${prazoMs}ms no encerramento: forçando`);
          try { recursos.servidor.closeAllConnections?.(); } catch { /* idem */ }
        }
        sair(codigo);
      })();
      return encerramento;
    },
  };
}
export function registrarHandlersProcesso(
  controlador: { encerrar(motivo: string, codigo?: number): Promise<void> },
  processo: Pick<NodeJS.Process, "on"> = process,
): void {
  processo.on("SIGTERM", () => void controlador.encerrar("SIGTERM"));
  processo.on("SIGINT", () => void controlador.encerrar("SIGINT"));
  processo.on("unhandledRejection", (motivo) => {
    logErroSanitizado("promise rejeitada sem tratamento (processo segue)", motivo);
  });
  processo.on("uncaughtException", (erro) => {
    logErroSanitizado("exceção não tratada (encerrando p/ subir limpo)", erro);
    void controlador.encerrar("exceção não tratada", 1);
  });
}

async function principal(): Promise<void> {
  conferirAmbienteProducao();
  const pool = db.criarPool();
  await db.migrar(pool);
  const plataforma = await db.garantirAdminPlataforma(pool);
  if (plataforma === "criado") console.log("Administrador da plataforma criado pelas variáveis de ambiente (/plataforma)");
  if (plataforma === "redefinido")
    console.log("Senha do administrador da plataforma redefinida pelas variáveis — remova PLATAFORMA_ADMIN_REDEFINIR");
  if (plataforma === "sem-variaveis" && PRODUCAO)
    console.log("Painel da plataforma indisponível: defina PLATAFORMA_ADMIN_USUARIO e PLATAFORMA_ADMIN_SENHA no ambiente");
  // P2-8: job que falha loga (sanitizado) em vez de engolir em silêncio.
  await db.expurgarDadosAntigos(pool).catch((e) =>
    logErroSanitizado("job de expurgo de dados antigos (subida)", e));
  const intervalos: NodeJS.Timeout[] = [];
  intervalos.push(setInterval(() => void db.expurgarDadosAntigos(pool).catch((e) =>
    logErroSanitizado("job de expurgo de dados antigos", e)), 24 * 3600_000).unref());
  // Prazo de 24h da devolução: encerra automático (sem desconto) mesmo
  // sem ninguém abrir a tela.
  const verificarPrazos = async () => {
    await mb.processarDesvinculosAutomaticos(pool).catch((e) =>
      logErroSanitizado("job de prazos: desvinculos automáticos", e));
    // Só lojas com devolução pendente vencida entram em comLoja;
    // loja sem pendência não carrega histórico (Fase 3 P1-3c).
    const lojasVencidas = await db.lojasComDevolucaoVencida(pool).catch((e) => {
      logErroSanitizado("job de prazos: buscar devoluções vencidas", e);
      return [] as string[];
    });
    for (const lojaIdVencida of lojasVencidas) {
      await db.comLoja(pool, lojaIdVencida, async (b, tx) => {
        for (const p of dom.verificarPrazosDevolucao(b)) {
          await db.auditar(tx, lojaIdVencida, "sistema", "pedido.nao_devolvido_automatico", {
            codigo: p.codigo, motoboyId: p.motoboyId,
          });
        }
      }).catch((e) =>
        logErroSanitizado(`job de prazos: devoluções da loja ${lojaIdVencida}`, e));
    }
  };
  intervalos.push(setInterval(() => void verificarPrazos(), 5 * 60_000).unref());
  // Pausa automática: o servidor aplica sozinho a cada minuto e
  // avisa loja+motoboys na hora — não depende de alguém abrir a tela
  // (antes era preguiçosa, só na leitura, e parecia demora).
  intervalos.push(setInterval(() => void aplicarPausasComEvento(pool), 60_000).unref());
  void aplicarPausasComEvento(pool);
  const porta = Number(process.env.PORT ?? 3333);
  // Polling de eventos do iFood (30s) só com a integração ligada; falha da
  // API nunca impede a subida nem derruba o servidor (backoff interno).
  const sincronizadorIfood = criarSincronizadorIfood(pool);
  const pollingIfood = sincronizadorIfood.iniciar();
  const servidor = criarServidor({ pool, sincronizadorIfood });
  registrarHandlersProcesso(criarControladorEncerramento({
    servidor, intervalos, pool,
    pararPolling: () => sincronizadorIfood.parar(),
  }));
  servidor.listen(porta, () => {
    console.log(`RotaCerta em http://localhost:${porta} (painel /painel, motoboy /motoboy, plataforma /plataforma)`);
    console.log(
      `Integração iFood: ${ifoodLigado() ? "LIGADA" : "desligada"}` +
        (pollingIfood ? " · polling de eventos a cada 30s" : ""),
    );
    if (!existsSync(join(pastaWeb, "painel.html"))) console.warn("Aviso: web/painel.html não encontrado");
  });
}

const ehEntradaPrincipal =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (process.env.SEM_SERVIDOR !== "1" && ehEntradaPrincipal) {
  principal().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}

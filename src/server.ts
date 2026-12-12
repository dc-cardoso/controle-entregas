// Servidor da nossa API + arquivos web (painel da loja e visão do motoboy).
// Sem framework: usa só o módulo http do Node, para o protótipo ser fácil de
// ler e rodar em qualquer lugar. Rotas documentadas em docs/arquitetura.md.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { carregarBanco, reiniciarBanco, salvarBanco } from "./banco.js";
import * as dom from "./dominio.js";
import { ifoodLigado } from "./ifood/cliente.js";
import { pedidoSimulado } from "./ifood/simulador.js";
import type { Usuario } from "./tipos.js";
import { agora, hashSenha, mascararCpf, novoId } from "./util.js";

const PORTA = Number(process.env.PORT ?? 3333);
const pastaWeb = join(dirname(fileURLToPath(import.meta.url)), "..", "web");

// Sessões em memória (protótipo). Token opaco devolvido no login.
const sessoes = new Map<string, string>(); // token -> usuarioId

function responder(res: ServerResponse, status: number, corpo: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(corpo));
}

async function lerCorpo(req: IncomingMessage): Promise<Record<string, any>> {
  const partes: Buffer[] = [];
  for await (const p of req) partes.push(p as Buffer);
  if (partes.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(partes).toString("utf8"));
  } catch {
    return {};
  }
}

function usuarioDaRequisicao(req: IncomingMessage): Usuario | null {
  const token = (req.headers.authorization ?? "").replace("Bearer ", "");
  const id = sessoes.get(token);
  return carregarBanco().usuarios.find((u) => u.id === id) ?? null;
}

// Visões seguras: nunca expor senhaHash; CPF sempre mascarado; código de
// devolução só aparece para a loja (nunca para o motoboy).
const motoboyPublico = (m: ReturnType<typeof carregarBanco>["motoboys"][number]) => ({
  ...m,
  cpf: mascararCpf(m.cpf),
});
const pedidoParaLoja = (p: ReturnType<typeof carregarBanco>["pedidos"][number]) => p;
const pedidoParaMotoboy = (p: ReturnType<typeof carregarBanco>["pedidos"][number]) => {
  const { codigoDevolucao: _oculto, localizador: _loc, ...resto } = p;
  return resto;
};

const servidor = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORTA}`);
  const caminho = url.pathname;
  const metodo = req.method ?? "GET";
  const b = carregarBanco();

  // CORS: o APK de teste pode apontar para esta API hospedada (origem
  // capacitor://localhost). Sem cookies — autenticação é por token Bearer.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (metodo === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  try {
    // ---- arquivos web ----
    if (metodo === "GET" && (caminho === "/" || caminho === "/painel")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(readFileSync(join(pastaWeb, "painel.html")));
    }
    if (metodo === "GET" && caminho === "/motoboy") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(readFileSync(join(pastaWeb, "motoboy.html")));
    }
    if (metodo === "GET" && caminho === "/api/saude") {
      return responder(res, 200, { ok: true, ifoodLigado: ifoodLigado(), em: agora() });
    }

    // ---- login ----
    if (metodo === "POST" && caminho === "/api/login") {
      const { login, senha } = await lerCorpo(req);
      const u = b.usuarios.find(
        (x) => x.login === String(login) && x.senhaHash === hashSenha(String(senha)),
      );
      if (!u) return responder(res, 401, { erro: "Login ou senha incorretos" });
      const token = novoId();
      sessoes.set(token, u.id);
      return responder(res, 200, {
        token,
        usuario: { id: u.id, nome: u.nome, perfil: u.perfil, motoboyId: u.motoboyId },
      });
    }

    const usuario = usuarioDaRequisicao(req);
    if (!usuario) return responder(res, 401, { erro: "Faça login" });
    const ehLoja = usuario.perfil !== "motoboy";
    const corpo = metodo === "POST" ? await lerCorpo(req) : {};
    const salvar = () => salvarBanco();

    // ---- estado geral (painel) ----
    if (metodo === "GET" && caminho === "/api/estado") {
      if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
      return responder(res, 200, {
        loja: b.loja,
        motoboys: b.motoboys.map(motoboyPublico),
        pedidos: b.pedidos.map(pedidoParaLoja),
        tabela: b.tabelas[b.tabelas.length - 1],
        lancamentos: b.lancamentos,
        solicitacoes: b.solicitacoes,
        mensagens: b.mensagens,
        ifoodLigado: ifoodLigado(),
      });
    }

    // ---- loja aberta/fechada e tabela de valores ----
    if (metodo === "POST" && caminho === "/api/loja/aberta") {
      if (usuario.perfil !== "administrador") return responder(res, 403, { erro: "Só administrador" });
      b.loja.aberta = Boolean(corpo.aberta);
      salvar();
      return responder(res, 200, { loja: b.loja });
    }
    if (metodo === "POST" && caminho === "/api/tabela") {
      if (usuario.perfil !== "administrador") return responder(res, 403, { erro: "Só administrador" });
      const tabela = dom.atualizarTabela(b, corpo.faixas ?? [], corpo.regioes ?? []);
      salvar();
      return responder(res, 200, { tabela });
    }

    // ---- motoboys ----
    if (metodo === "POST" && caminho === "/api/motoboys") {
      if (usuario.perfil !== "administrador") return responder(res, 403, { erro: "Só administrador" });
      const m = {
        id: novoId(),
        nome: String(corpo.nome),
        telefone: String(corpo.telefone),
        placa: String(corpo.placa ?? ""),
        cpf: String(corpo.cpf ?? ""),
        ativoHoje: false,
        status: "offline" as const,
        ordemFila: b.motoboys.length + 1,
        diaria: Number(corpo.diaria ?? 80),
      };
      b.motoboys.push(m);
      b.usuarios.push({
        id: novoId(),
        nome: m.nome,
        login: m.telefone,
        senhaHash: hashSenha(String(corpo.senha ?? "1234")),
        perfil: "motoboy",
        motoboyId: m.id,
      });
      salvar();
      return responder(res, 201, { motoboy: motoboyPublico(m) });
    }
    const rotaAtivo = caminho.match(/^\/api\/motoboys\/([^/]+)\/ativo$/);
    if (metodo === "POST" && rotaAtivo) {
      if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
      const m = dom.definirAtivoHoje(b, rotaAtivo[1], Boolean(corpo.ativo), usuario.nome);
      salvar();
      return responder(res, 200, { motoboy: motoboyPublico(m) });
    }

    const rotaDiaria = caminho.match(/^\/api\/motoboys\/([^/]+)\/diaria$/);
    if (metodo === "POST" && rotaDiaria) {
      if (usuario.perfil !== "administrador") return responder(res, 403, { erro: "Só administrador" });
      const m = dom.alterarDiariaMotoboy(b, rotaDiaria[1], Number(corpo.diaria), usuario.nome);
      salvar();
      return responder(res, 200, { motoboy: motoboyPublico(m) });
    }

    // ---- pedidos ----
    if (metodo === "POST" && caminho === "/api/pedidos") {
      if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
      const p = dom.criarPedido(b, corpo as dom.NovoPedido);
      salvar();
      return responder(res, 201, { pedido: pedidoParaLoja(p) });
    }
    if (metodo === "POST" && caminho === "/api/pedidos/simulado") {
      if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
      const p = dom.criarPedido(b, pedidoSimulado());
      salvar();
      return responder(res, 201, { pedido: pedidoParaLoja(p) });
    }
    if (metodo === "POST" && caminho === "/api/despachar") {
      if (!ehLoja) return responder(res, 403, { erro: "Sem acesso" });
      const despachados = dom.despachar(b, corpo.pedidoIds ?? [], String(corpo.motoboyId));
      // Com sandbox ligado: readyToPickup + dispatch oficiais por pedido.
      // Desligado (padrão): só registro interno, documentado em docs/ifood-sandbox.md.
      salvar();
      return responder(res, 200, { pedidos: despachados.map(pedidoParaLoja), ifoodAvisado: ifoodLigado() });
    }
    const rotaPedido = caminho.match(/^\/api\/pedidos\/([^/]+)\/([a-z-]+)$/);
    if (metodo === "POST" && rotaPedido) {
      const [, id, acao] = rotaPedido;
      if (acao === "pronto" && ehLoja) {
        const p = dom.marcarPronto(b, id);
        salvar();
        return responder(res, 200, { pedido: pedidoParaLoja(p) });
      }
      if (acao === "editar" && ehLoja) {
        const p = dom.editarAntesDoDespacho(b, id, corpo, usuario.nome);
        salvar();
        return responder(res, 200, { pedido: pedidoParaLoja(p) });
      }
      if (acao === "cancelar" && ehLoja) {
        const p = dom.cancelarPedido(b, id, usuario.nome);
        salvar();
        return responder(res, 200, { pedido: pedidoParaLoja(p) });
      }
      if (acao === "decidir-pagamento-cancelamento") {
        // Decisão financeira da loja: só administrador (despachante não
        // altera valores). O valor só entra no extrato após esta escolha.
        if (usuario.perfil !== "administrador") {
          return responder(res, 403, { erro: "Só administrador decide o pagamento da rota cancelada" });
        }
        const p = dom.decidirPagamentoRotaCancelada(b, id, corpo.opcao, usuario.nome);
        salvar();
        return responder(res, 200, { pedido: pedidoParaLoja(p) });
      }
      if (acao === "gerar-codigo-devolucao" && ehLoja) {
        const p = dom.gerarCodigoDevolucao(b, id);
        salvar();
        return responder(res, 200, { pedido: pedidoParaLoja(p) });
      }
      if (acao === "aprovar-localizacao" && ehLoja) {
        const p = dom.aprovarLocalizacaoErrada(b, id, Boolean(corpo.aprovar), usuario.nome);
        salvar();
        return responder(res, 200, { pedido: pedidoParaLoja(p) });
      }
      // Ações do motoboy (só os pedidos dele — regra conferida no domínio)
      if (usuario.perfil === "motoboy" && usuario.motoboyId) {
        if (acao === "confirmar-entrega") {
          const p = dom.confirmarEntrega(
            b, id, usuario.motoboyId, String(corpo.codigoCliente ?? ""),
            corpo.gps, corpo.valorRecebido === undefined ? undefined : Number(corpo.valorRecebido),
          );
          salvar();
          return responder(res, 200, { pedido: pedidoParaMotoboy(p) });
        }
        if (acao === "confirmar-devolucao") {
          const p = dom.confirmarDevolucao(b, id, usuario.motoboyId, String(corpo.codigo ?? ""));
          salvar();
          return responder(res, 200, { pedido: pedidoParaMotoboy(p) });
        }
        if (acao === "localizacao-errada") {
          const p = dom.relatarLocalizacaoErrada(
            b, id, usuario.motoboyId, Number(corpo.lat), Number(corpo.lng),
          );
          salvar();
          return responder(res, 200, { pedido: pedidoParaMotoboy(p) });
        }
      }
      return responder(res, 403, { erro: "Ação não permitida para este perfil" });
    }

    // ---- visão do motoboy ----
    if (metodo === "GET" && caminho === "/api/meu") {
      if (usuario.perfil !== "motoboy" || !usuario.motoboyId) {
        return responder(res, 403, { erro: "Só motoboy" });
      }
      const id = usuario.motoboyId;
      return responder(res, 200, {
        loja: { nome: b.loja.nome, lat: b.loja.lat, lng: b.loja.lng },
        eu: motoboyPublico(b.motoboys.find((m) => m.id === id)!),
        pedidos: b.pedidos
          .filter(
            (p) =>
              p.motoboyId === id &&
              (["despachado", "devolucao_pendente"].includes(p.status) ||
                // já devolveu, mas a loja ainda não decidiu o pagamento da rota
                p.pagamentoRotaCancelada?.status === "pendente"),
          )
          .sort((a, c) => (a.ordemEntrega ?? 99) - (c.ordemEntrega ?? 99))
          .map(pedidoParaMotoboy),
        tabela: b.tabelas[b.tabelas.length - 1],
        lancamentos: b.lancamentos.filter((l) => l.motoboyId === id),
        saldo: dom.saldoMotoboy(b, id),
        solicitacoes: b.solicitacoes.filter((s) => s.motoboyId === id),
        mensagens: b.mensagens.filter((m) => m.motoboyId === id),
      });
    }
    if (metodo === "POST" && caminho === "/api/meu/reordenar") {
      if (!usuario.motoboyId) return responder(res, 403, { erro: "Só motoboy" });
      dom.reordenarEntregas(b, usuario.motoboyId, corpo.pedidoIds ?? []);
      salvar();
      return responder(res, 200, { ok: true });
    }
    if (metodo === "POST" && caminho === "/api/meu/localizacao") {
      if (!usuario.motoboyId) return responder(res, 403, { erro: "Só motoboy" });
      const m = b.motoboys.find((x) => x.id === usuario.motoboyId)!;
      m.localizacao = { lat: Number(corpo.lat), lng: Number(corpo.lng), em: agora() };
      salvar();
      return responder(res, 200, { ok: true });
    }

    // ---- chat ----
    if (metodo === "POST" && caminho === "/api/chat") {
      const motoboyId = ehLoja ? String(corpo.motoboyId) : usuario.motoboyId!;
      const msg = {
        id: novoId(),
        motoboyId,
        de: ehLoja ? ("loja" as const) : ("motoboy" as const),
        autorNome: usuario.nome,
        texto: String(corpo.texto ?? "").slice(0, 500),
        criadoEm: agora(),
      };
      if (!msg.texto.trim()) return responder(res, 400, { erro: "Mensagem vazia" });
      b.mensagens.push(msg);
      salvar();
      return responder(res, 201, { mensagem: msg });
    }

    // ---- faturamento: pagamento e vale ----
    if (metodo === "POST" && caminho === "/api/financeiro/solicitar") {
      if (usuario.perfil !== "administrador") return responder(res, 403, { erro: "Só administrador" });
      const s = dom.solicitarFinanceiro(b, String(corpo.motoboyId), corpo.tipo, Number(corpo.valor));
      salvar();
      return responder(res, 201, { solicitacao: s });
    }
    const rotaFin = caminho.match(/^\/api\/financeiro\/([^/]+)\/resolver$/);
    if (metodo === "POST" && rotaFin) {
      if (!usuario.motoboyId) return responder(res, 403, { erro: "Só o motoboy confirma/aceita" });
      const s = dom.resolverFinanceiro(b, rotaFin[1], usuario.motoboyId, Boolean(corpo.aceitar), usuario.nome);
      salvar();
      return responder(res, 200, { solicitacao: s, saldo: dom.saldoMotoboy(b, usuario.motoboyId) });
    }

    // ---- recomeçar demonstração ----
    if (metodo === "POST" && caminho === "/api/reiniciar") {
      if (usuario.perfil !== "administrador") return responder(res, 403, { erro: "Só administrador" });
      reiniciarBanco();
      sessoes.clear();
      return responder(res, 200, { ok: true, aviso: "Banco reiniciado para o seed de demonstração; faça login de novo" });
    }

    return responder(res, 404, { erro: "Rota não encontrada" });
  } catch (e) {
    if (e instanceof dom.ErroDominio) return responder(res, 400, { erro: e.message });
    console.error(e);
    return responder(res, 500, { erro: "Erro interno" });
  }
});

if (process.env.SEM_SERVIDOR !== "1") {
  servidor.listen(PORTA, () => {
    console.log(`Controle de Entregas (protótipo) em http://localhost:${PORTA}`);
    console.log(`  Painel da loja:  http://localhost:${PORTA}/painel`);
    console.log(`  Visão motoboy:   http://localhost:${PORTA}/motoboy`);
    console.log(`  Integração iFood: ${ifoodLigado() ? "LIGADA" : "desligada (modo manual/simulador)"}`);
    if (!existsSync(join(pastaWeb, "painel.html"))) console.warn("Aviso: web/painel.html não encontrado");
  });
}

export { servidor };

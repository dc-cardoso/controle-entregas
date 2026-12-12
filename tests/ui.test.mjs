// Testes de interface (jsdom): seleção de despacho + motoboy preservados no
// refresh automático, abas, mapa SVG, safe-area, rota genérica geo: (popup do
// Android), foco/teclado preservados, diária editável, raio digitável e
// seleção circular moderna.
// Rodar: node tests/ui.test.mjs   (requer jsdom; JSDOM_PATH aponta p/ a lib)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

let JSDOM;
let VirtualConsole;
try { ({ JSDOM, VirtualConsole } = await import("jsdom")); }
catch { ({ JSDOM, VirtualConsole } = await import(process.env.JSDOM_PATH || "/tmp/rotacerta-test/node_modules/jsdom/lib/api.js")); }

const raiz = join(dirname(fileURLToPath(import.meta.url)), "..");
const apkWww = join(raiz, "..", "controle-entregas-apk", "app", "www");
let passou = 0, falhou = 0;
const ok = (cond, nome) => { cond ? (passou++, console.log("  ok -", nome)) : (falhou++, console.log("  FALHOU -", nome)); };

const pedido = (id, codigo) => ({
  id, codigo, cliente: "Cliente " + codigo, itensResumo: "1x item", endereco: "Rua A, 1",
  bairro: "Centro", lat: -15.82, lng: -48.1, pagamento: "online", valorPedido: 50,
  temBebida: false, observacaoCliente: "", observacaoLoja: "", status: "confirmado",
});
const estadoFake = () => ({
  loja: { nome: "Sushi Demo", aberta: true, lat: -15.8267, lng: -48.1139 },
  ifoodLigado: false,
  pedidos: [pedido("p1", "1001"), pedido("p2", "1002"), pedido("p3", "1003")],
  motoboys: [
    { id: "m1", nome: "Carlos", placa: "ABC1D23", cpf: "***.***.***-01", ativoHoje: true, status: "na_loja", ordemFila: 1, diaria: 80 },
    { id: "m2", nome: "Rafael", placa: "XYZ9K87", cpf: "***.***.***-02", ativoHoje: true, status: "na_loja", ordemFila: 2, diaria: 80 },
  ],
  lancamentos: [], mensagens: [], solicitacoes: [],
  tabela: { versao: 1, faixas: [{ ateKm: 3, valor: 7 }, { ateKm: 6, valor: 10 }],
            regioes: [{ nome: "Águas Claras", lat: -15.842, lng: -48.028, raioKm: 2.5, valor: 15 }] },
});

function abrirPainel(html, chamadas) {
  const dom = new JSDOM(html, {
    url: "http://localhost/painel.html", runScripts: "dangerously", pretendToBeVisual: true,
    beforeParse(window) {
      window.fetch = async (caminho, opts = {}) => {
        chamadas.push({ caminho, corpo: opts.body ? JSON.parse(opts.body) : null });
        let corpo = {};
        if (caminho === "/api/estado") corpo = window.__estadoPosDespacho || estadoFake();
        if (caminho === "/api/despachar") corpo = { ifoodAvisado: false };
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => corpo };
      };
      window.scrollTo = () => {};
      window.confirm = () => true;
    },
  });
  return dom.window;
}

for (const [rotulo, caminho] of [
  ["web", join(raiz, "web", "painel.html")],
  ["apk", join(apkWww, "painel.html")],
]) {
  console.log(`Painel (${rotulo}):`);
  const html = readFileSync(caminho, "utf8");
  ok(html.includes("viewport-fit=cover") && html.includes("safe-area-inset-top") && html.includes("safe-area-inset-bottom"),
     "safe-area (topo/rodapé) + viewport-fit=cover");
  ok(!html.includes("unpkg.com") && !html.includes("leaflet"), "sem CDN do Leaflet (mapa offline)");
  ok(html.includes('id="manterConectado" checked') && html.includes("30 dias sem usar"),
     "login com 'manter conectado' marcado por padrão (30 dias sem uso)");
  ok(html.includes("sairTodos()") && html.includes("Sair de todos"),
     "botão sair de todos os aparelhos no painel");

  const chamadas = [];
  const w = abrirPainel(html, chamadas);
  const d = w.document;
  w.eval(`estado = ${JSON.stringify(estadoFake())}; render();`);
  d.getElementById("app").style.display = "block"; // como após o login

  const checks = [...d.querySelectorAll(".selPedido")];
  ok(checks.length === 3, "3 pedidos selecionáveis na fila");
  ok(d.querySelectorAll(".seletor-pedido .circulo-selecao svg path").length === 3,
     "seleção é círculo moderno com check SVG (sem quadradinho)");
  checks.forEach(c => c.click());
  ok([...d.querySelectorAll(".pedido.selecionado")].length === 3 &&
     [...d.querySelectorAll(".selo-selecionado")].every(el => el.textContent.includes("Selecionado")),
     "card acende com selo 'Selecionado' ao marcar");
  // Toque em área livre do card também seleciona/desseleciona
  d.querySelector('[data-pedido-card="p1"] .cliente').click();
  ok(d.querySelectorAll(".selPedido:checked").length === 2 &&
     !d.querySelector('[data-pedido-card="p1"]').classList.contains("selecionado"),
     "toque no card desseleciona");
  d.querySelector('[data-pedido-card="p1"] .cliente').click();
  ok(d.querySelectorAll(".selPedido:checked").length === 3, "toque no card seleciona de novo");
  const sel = d.getElementById("motoboyDespacho");
  sel.value = "m2"; sel.dispatchEvent(new w.Event("change"));
  d.getElementById("chatTexto").value = "mensagem sendo digitada";

  // Refresh automático (o polling de 8s chama render de novo)
  w.eval("render(); render();");
  const marcados = [...d.querySelectorAll(".selPedido:checked")];
  ok(marcados.length === 3, "após refresh, os 3 pedidos continuam selecionados");
  ok(d.getElementById("motoboyDespacho").value === "m2", "após refresh, motoboy escolhido (Rafael) continua selecionado");
  ok(d.getElementById("contagemSelecao").textContent.includes("3"), "contador mostra 3 selecionados");
  ok(d.getElementById("chatTexto").value === "mensagem sendo digitada", "texto do chat preservado no refresh");

  // Foco/teclado: campo em edição continua focado, com valor e cursor, no refresh
  w.eval("trocarAba('chat')");
  const chat = d.getElementById("chatTexto");
  chat.focus(); chat.setSelectionRange(8, 8);
  ok(w.eval("campoEmEdicao()?.id") === "chatTexto", "polling reconhece campo em edição (pausa p/ não fechar teclado)");
  w.eval("render();");
  ok(d.activeElement.id === "chatTexto" && d.activeElement.value === "mensagem sendo digitada" &&
     d.activeElement.selectionStart === 8, "foco, valor e cursor preservados no refresh");

  // Diária editável por motoboy
  w.eval("trocarAba('motoboys')");
  const campoDiaria = d.getElementById("diaria-m1");
  ok(campoDiaria && campoDiaria.value === "80.00", "diária do Carlos editável no card (R$ 80,00)");
  campoDiaria.focus(); campoDiaria.value = "95.50";
  w.eval("render();");
  ok(d.activeElement.id === "diaria-m1" && d.activeElement.value === "95.50",
     "diária sendo digitada não perde foco/valor no refresh");
  await w.eval("salvarDiaria('m1')");
  await new Promise(r => setTimeout(r, 20));
  const postDiaria = chamadas.find(c => c.caminho === "/api/motoboys/m1/diaria");
  ok(postDiaria && postDiaria.corpo.diaria === 95.5, "salvar diária envia o valor novo para a API");

  // Abas: uma por vez, estado preservado ao alternar
  w.eval("trocarAba('mapa')");
  ok(d.querySelector('[data-aba="mapa"]').classList.contains("ativa") &&
     !d.querySelector('[data-aba="pedidos"]').classList.contains("ativa"), "aba Mapa e valores ativa, Pedidos oculta");
  ok(d.querySelectorAll("#mapaSvg svg .anel").length === 2, "mapa SVG desenha os 2 anéis de raio");
  ok(d.querySelectorAll("#mapaSvg svg .regiao-circulo").length === 1, "mapa SVG desenha a região nomeada");
  ok(d.querySelector("#mapaSvg").textContent.includes("Águas Claras"), "região com nome e valor visíveis no mapa");
  ok(d.querySelector('#editorTabela input[type="range"]').disabled, "loja aberta: editor de valores travado");
  ok(d.getElementById("faixaRaioNum-0").disabled && d.getElementById("regiaoRaioNum-0").disabled,
     "loja aberta: raios digitáveis também travados");
  await w.eval("salvarTabela()");
  ok(!chamadas.some(c => c.caminho === "/api/tabela"), "loja aberta: salvar tabela é recusado (sem chamada)");

  // Loja fechada: editar raio/valor e salvar nova versão
  w.eval("estado.loja.aberta = false; render();");
  ok(!d.querySelector('#editorTabela input[type="range"]').disabled, "loja fechada: editor liberado");
  // Digitar raio e valor (não só slider)
  const digitar = (id, valor) => {
    const el = d.getElementById(id);
    el.focus(); el.value = valor;
    el.dispatchEvent(new w.Event("input", { bubbles: true }));
    return el;
  };
  const campoRaio = digitar("faixaRaioNum-0", "4.5");
  ok(d.querySelector("#mapaSvg").textContent.includes("até 4.5 km"), "anel atualiza ao DIGITAR o raio");
  ok(d.getElementById("faixaRaioRange-0").value === "4.5", "slider sincroniza com o raio digitado");
  w.eval("render();");
  ok(d.activeElement.id === "faixaRaioNum-0" && d.activeElement.value === "4.5",
     "campo de raio em edição não perde foco/valor no refresh");
  digitar("faixaValor-0", "8.50");
  digitar("regiaoRaioNum-0", "3.2");
  digitar("regiaoValor-0", "18.25");
  ok(d.getElementById("regiaoRaioRange-0").value === "3.2", "slider da região sincroniza com o raio digitado");
  // Valor inválido é destacado e bloqueia o salvamento
  const campoInvalido = digitar("faixaRaioNum-0", "0");
  ok(campoInvalido.classList.contains("invalido"), "raio zero digitado é destacado como inválido");
  const chamadasAntes = chamadas.filter(c => c.caminho === "/api/tabela").length;
  await w.eval("salvarTabela()");
  ok(chamadas.filter(c => c.caminho === "/api/tabela").length === chamadasAntes,
     "salvar com raio inválido é recusado na tela");
  digitar("faixaRaioNum-0", "4.5");
  await w.eval("salvarTabela()");
  const postTabela = chamadas.find(c => c.caminho === "/api/tabela");
  ok(postTabela && postTabela.corpo.faixas.some(f => f.ateKm === 4.5 && f.valor === 8.5) &&
     postTabela.corpo.regioes[0].raioKm === 3.2 && postTabela.corpo.regioes[0].valor === 18.25,
     "salvar envia raios/valores digitados (faixa 4,5 km/R$ 8,50; região 3,2 km/R$ 18,25)");

  w.eval("trocarAba('pedidos')");
  ok([...d.querySelectorAll(".selPedido:checked")].length === 3 &&
     d.getElementById("motoboyDespacho").value === "m2",
     "voltar à aba Pedidos mantém seleção e motoboy");

  // Despacho dos 3 para o motoboy escolhido
  const pos = estadoFake();
  pos.pedidos = pos.pedidos.map(p => ({ ...p, status: "despachado", motoboyId: "m2", valorRota: 7 }));
  w.__estadoPosDespacho = pos;
  await w.eval("despachar()");
  const postDespacho = chamadas.find(c => c.caminho === "/api/despachar");
  ok(postDespacho && postDespacho.corpo.pedidoIds.length === 3 && postDespacho.corpo.motoboyId === "m2",
     "despacho sai com os 3 pedidos para o motoboy escolhido");
  ok(w.eval("selecionados.size") === 0 && w.eval("motoboyDespachoSel") === "",
     "seleção e motoboy limpos após despachar");

  // Rota cancelada: pagamento pendente de decisão da loja (não entra sozinho)
  const posCancel = estadoFake();
  posCancel.pedidos = [{ ...pedido("p9", "1009"), status: "devolucao_pendente", motoboyId: "m1",
    valorRota: 15, despachadoEm: new Date(Date.now() - 20 * 60000).toISOString(),
    pagamentoRotaCancelada: { status: "pendente", valorRota: 15, motoboyId: "m1",
      canceladoEm: new Date().toISOString(), canceladoPor: "Admin Demo" } }];
  w.__estadoPosDespacho = posCancel;
  w.eval(`estado = ${JSON.stringify(posCancel)}; render();`);
  ok(d.getElementById("alertasDecisao").textContent.includes("aguarda") &&
     d.getElementById("alertasDecisao").textContent.includes("não entrou"),
     "alerta de pendência de decisão visível no topo da fila");
  const radios = [...d.querySelectorAll('input[name="opcao-cancel-p9"]')];
  ok(radios.length === 3 &&
     d.querySelector('[data-decisao="p9"]').textContent.includes("15,00") &&
     d.querySelector('[data-decisao="p9"]').textContent.includes("7,50") &&
     d.querySelector('[data-decisao="p9"]').textContent.includes("0,00"),
     "três opções com valores: integral, metade e nenhum");
  ok(d.getElementById("opcao-cancel-p9-integral").checked,
     "sugestão pré-marcada: integral (já estava em rota)");
  d.getElementById("opcao-cancel-p9-parcial").click();
  w.eval("render();"); // refresh automático não troca a escolha
  ok(d.getElementById("opcao-cancel-p9-parcial").checked,
     "opção escolhida preservada no refresh");
  await w.eval("decidirPagamentoCancelamento('p9')");
  await new Promise(r => setTimeout(r, 20));
  const postDecisao = chamadas.find(c => c.caminho === "/api/pedidos/p9/decidir-pagamento-cancelamento");
  ok(postDecisao && postDecisao.corpo.opcao === "parcial",
     "confirmar decisão envia a opção escolhida (parcial) para a API");
  // Faturamento também mostra a pendência
  w.eval("trocarAba('faturamento'); render();");
  ok(d.getElementById("faturamento").textContent.includes("aguardando sua decisão"),
     "pendência de decisão visível também no Faturamento");
  w.close();
}

// Visão do motoboy: abas + campo digitado preservado + safe-area
console.log("Motoboy (web + apk):");
for (const caminho of [join(raiz, "web", "motoboy.html"), join(apkWww, "motoboy.html")]) {
  const html = readFileSync(caminho, "utf8");
  ok(html.includes("safe-area-inset-top") && html.includes("safe-area-inset-bottom"), "safe-area topo/rodapé");
  ok(html.includes('id="manterConectado" checked') && html.includes("30 dias sem usar"),
     "motoboy: manter conectado marcado por padrão");
  ok(html.includes("Sair de todos os aparelhos"), "motoboy: botão sair de todos os aparelhos");
  const navegacoes = []; // cada location.href = 1 tentativa de navegação no jsdom
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => { if (/navigation/i.test(e.message)) navegacoes.push(e.message); });
  const dom = new JSDOM(html, {
    url: "http://localhost/motoboy.html", runScripts: "dangerously", pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(window) { window.scrollTo = () => {}; window.fetch = async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) }); },
  });
  const w = dom.window, d = w.document;
  w.eval(`dados = { eu:{nome:'Carlos',status:'em_rota'}, loja:{nome:'Sushi Demo'}, saldo:87,
    pedidos:[
      {id:'p1',codigo:'1001',cliente:'Ana',itensResumo:'1x combo',endereco:'Rua A, 10',bairro:'Centro',
        lat:-15.82,lng:-48.1,pagamento:'dinheiro',trocoPara:100,valorRota:7,temBebida:true,
        observacaoCliente:'Portaria azul',observacaoLoja:'Levar guardanapo',status:'despachado'},
      {id:'p2',codigo:'1002',cliente:'Bruno',itensResumo:'2x temaki',endereco:'Rua B, 20',bairro:'Águas Claras',
        lat:-15.84,lng:-48.03,pagamento:'maquininha',valorRota:10,temBebida:false,
        observacaoCliente:'',observacaoLoja:'',status:'despachado'},
      {id:'p3',codigo:'1003',cliente:'Clara',itensResumo:'1x yakisoba',endereco:'Rua C, 30',bairro:'Taguatinga',
        lat:-15.83,lng:-48.05,pagamento:'online',valorRota:9,temBebida:false,
        observacaoCliente:'',observacaoLoja:'',status:'devolucao_pendente',
        pagamentoRotaCancelada:{status:'pendente',valorRota:9,motoboyId:'m1'}}],
    mensagens:[], solicitacoes:[], lancamentos:[],
    tabela:{versao:1,faixas:[{ateKm:3,valor:7}],regioes:[]} }; render();`);
  d.getElementById("app").style.display = "block"; // como após o login
  // Lista compacta: nenhum detalhe/ação aberto até selecionar um pedido
  ok(d.querySelectorAll(".pedido.compacto").length === 3 && d.querySelectorAll(".detalhes-pedido").length === 0,
     "lista do motoboy começa compacta, sem detalhes abertos");
  ok(!d.getElementById("pedidos").textContent.includes("Ana") &&
     !d.getElementById("pedidos").textContent.includes("Rua A") &&
     !d.getElementById("pedidos").textContent.includes("Portaria azul") &&
     !d.querySelector("button.rota") && !d.getElementById("cod-p1"),
     "fechado não mostra cliente, endereço, observação, rota nem código");
  ok(d.querySelector('[data-pedido="p1"]').textContent.includes("#1001") &&
     d.querySelector('[data-pedido="p1"]').textContent.includes("Centro") &&
     d.querySelector('[data-pedido="p1"]').textContent.includes("DINHEIRO") &&
     d.querySelector('[data-pedido="p1"]').textContent.includes("TEM BEBIDA"),
     "resumo fechado mostra código, bairro, rota e destaques resumidos");
  ok(d.querySelector('[data-pedido="p3"]').classList.contains("cancelado") &&
     d.querySelector('[data-pedido="p3"]').textContent.includes("DEVOLVER NA LOJA"),
     "cancelado continua com alerta vermelho mesmo fechado");
  ok(d.querySelector('[data-pedido="p3"]').textContent.includes("PAGAMENTO AGUARDANDO A LOJA") &&
     d.getElementById("alertas").textContent.includes("aguardando definição da loja") &&
     d.getElementById("alertas").textContent.includes("não entrou no seu saldo"),
     "motoboy vê pagamento da rota cancelada aguardando definição da loja");
  ok(d.querySelectorAll(".ordem.compacta button").length === 4,
     "reordenar continua possível sem abrir os detalhes");
  // Abrir um: só ele mostra informações e ações
  d.querySelector('[data-pedido="p1"] .resumo-pedido').click();
  ok(d.querySelectorAll(".pedido.aberto").length === 1 &&
     d.querySelector('[data-pedido="p1"]').classList.contains("aberto") &&
     d.querySelector('[data-pedido="p1"] .detalhes-pedido').textContent.includes("Ana") &&
     d.querySelector('[data-pedido="p1"] .detalhes-pedido').textContent.includes("Rua A, 10") &&
     !d.querySelector('[data-pedido="p2"] .detalhes-pedido'),
     "abrir um pedido mostra detalhes só dele");
  // Refresh e troca de abas mantêm o mesmo pedido aberto
  w.eval("render(); trocarAba('chat'); trocarAba('entregas');");
  ok(w.eval("pedidoAbertoId") === "p1" && d.querySelector('[data-pedido="p1"]').classList.contains("aberto"),
     "refresh e troca de abas mantêm o pedido aberto");
  // Abrir outro fecha o anterior
  d.querySelector('[data-pedido="p2"] .resumo-pedido').click();
  ok(d.querySelectorAll(".pedido.aberto").length === 1 &&
     d.querySelector('[data-pedido="p2"]').classList.contains("aberto") &&
     !d.querySelector('[data-pedido="p1"] .detalhes-pedido'),
     "abrir outro pedido fecha o anterior");
  // Tocar de novo fecha e volta à lista compacta
  d.querySelector('[data-pedido="p2"] .resumo-pedido').click();
  ok(w.eval("pedidoAbertoId") === null && d.querySelectorAll(".detalhes-pedido").length === 0,
     "tocar de novo fecha o pedido");
  // Cancelado aberto mostra fluxo de devolução
  d.querySelector('[data-pedido="p3"] .resumo-pedido').click();
  ok(!!d.getElementById("dev-p3") && d.querySelector('[data-pedido="p3"]').textContent.includes("Confirmar devolução"),
     "cancelado aberto mostra código e confirmação de devolução");
  ok(d.querySelector('[data-pedido="p3"] .aviso-aguardando') &&
     d.querySelector('[data-pedido="p3"]').textContent.includes("integral, parcial (metade) ou nenhum"),
     "cancelado aberto explica as opções que a loja vai escolher");
  // Se o aberto sair da lista (concluído), fecha com elegância
  w.eval("dados.pedidos = dados.pedidos.filter(p=>p.id!=='p3'); render();");
  ok(w.eval("pedidoAbertoId") === null && d.querySelectorAll(".pedido").length === 2,
     "pedido aberto que sai da lista é fechado sem quebrar a tela");
  // Reabre p1 para os testes de rota/teclado abaixo
  d.querySelector('[data-pedido="p1"] .resumo-pedido').click();
  // UM botão "Iniciar rota" com intenção genérica geo: (popup do Android
  // "só uma vez / sempre"), sem botões separados Waze/Maps
  const botoesRota = [...d.querySelectorAll("button.rota")];
  ok(botoesRota.length === 1 && botoesRota[0].textContent.includes("Iniciar rota"),
     "um único botão 'Iniciar rota' (sem seletor dentro do app)");
  ok(!html.includes("waze://") && !html.includes("google.navigation") &&
     !botoesRota.some(b => /Waze|Google Maps/.test(b.textContent)),
     "sem botões/deep links separados de Waze ou Maps");
  ok(w.eval("urlRotaGenerica(-15.82,-48.1)") === "geo:-15.82,-48.1?q=-15.82,-48.1",
     "intent genérica geo: com as coordenadas do cliente");
  ok(botoesRota[0].getAttribute("onclick").includes("iniciarRota(-15.82,-48.1)"),
     "botão dispara a rota para as coordenadas do pedido");
  // Bug v1.4: fallback por timer abria o Google Maps sozinho enquanto o
  // popup do Android esperava a escolha. Um clique = UM disparo geo:, só.
  ok(!html.includes("google.com/maps"), "sem fallback automático para Google Maps");
  navegacoes.length = 0;
  botoesRota[0].click();
  botoesRota[0].click(); // clique duplo rápido não pode duplicar
  ok(navegacoes.length === 1, "um clique dispara exatamente uma navegação (a intent geo:)");
  await new Promise(r => setTimeout(r, 1600)); // > timer do fallback antigo
  ok(navegacoes.length === 1, "nenhum segundo disparo com o passar do tempo (sem timer)");
  // Foco/teclado digitando código e valor
  const cod = d.getElementById("cod-p1");
  cod.focus(); cod.value = "4321"; cod.setSelectionRange(2, 2);
  d.getElementById("chatTexto").value = "cheguei";
  ok(w.eval("campoEmEdicao()?.id") === "cod-p1", "polling pausa enquanto digita o código (teclado não some)");
  w.eval("render();"); // refresh automático
  ok(d.getElementById("cod-p1").value === "4321", "código do cliente digitado preservado no refresh");
  ok(d.activeElement.id === "cod-p1" && d.activeElement.selectionStart === 2,
     "foco e cursor do código preservados no refresh");
  const rec = d.getElementById("rec-p1");
  rec.focus(); rec.value = "100";
  w.eval("render();");
  ok(d.activeElement.id === "rec-p1" && d.activeElement.value === "100",
     "valor recebido em edição mantém foco/valor no refresh");
  ok(d.getElementById("chatTexto").value === "cheguei", "chat preservado no refresh");
  w.eval("trocarAba('faturamento')");
  ok(d.querySelector('[data-aba="faturamento"]').classList.contains("ativa") &&
     !d.querySelector('[data-aba="entregas"]').classList.contains("ativa"), "abas Entregas/Faturamento/Chat funcionam");
  // Já devolveu, mas a loja ainda não decidiu: aviso continua, sem form de devolução
  w.eval(`trocarAba('entregas'); dados.pedidos = [{id:'p9',codigo:'1009',cliente:'Duda',
    itensResumo:'1x combo',endereco:'Rua D, 40',bairro:'Ceilândia',lat:-15.82,lng:-48.11,
    pagamento:'online',valorRota:7,temBebida:false,observacaoCliente:'',observacaoLoja:'',
    status:'devolvido',pagamentoRotaCancelada:{status:'pendente',valorRota:7,motoboyId:'m1'}}];
    pedidoAbertoId='p9'; render();`);
  ok(d.querySelector('[data-pedido="p9"]').textContent.includes("Cancelado — devolvido") &&
     d.querySelector('[data-pedido="p9"] .aviso-aguardando') &&
     !d.getElementById("dev-p9"),
     "devolvido com decisão pendente: aviso continua, sem pedir código de novo");
  w.close();
}

// Barra de troca de papel do APK com safe-area
const mainTs = readFileSync(join(raiz, "..", "controle-entregas-apk", "app", "src", "main.ts"), "utf8");
ok(mainTs.includes("env(safe-area-inset-top"), "barra de troca de papel respeita a barra de notificações");

console.log(`\nUI: ${passou} passaram, ${falhou} falharam`);
process.exit(falhou ? 1 : 0);

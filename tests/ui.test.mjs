// Testes de interface (jsdom): seleção de despacho + motoboy preservados no
// refresh automático, abas, mapa SVG, safe-area, rota genérica geo: (popup do
// Android), foco/teclado preservados, diária editável, raio digitável e
// seleção circular moderna.
// Rodar: node tests/ui.test.mjs   (requer jsdom; JSDOM_PATH aponta p/ a lib)
import { readFileSync as readFileSyncBruto, existsSync } from "node:fs";
// Refatoração: CSS/JS das telas moram em arquivos externos
// (comum/, painel/, motoboy/, plataforma/). Para os testes, a "tela"
// é HTML + arquivos locais embutidos na ordem de carregamento —
// mesmas expectativas de conteúdo/comportamento de antes.
function readFileSync(caminho, codificacao) {
  const texto = readFileSyncBruto(caminho, codificacao);
  if (typeof texto !== "string" || !String(caminho).endsWith(".html")) return texto;
  const pasta = dirname(String(caminho));
  return texto
    .replace(/<link rel="stylesheet" href="((?:comum|painel|motoboy|plataforma)\/[^"]+)">/g,
      (tag, href) => tag + "\n<style>\n" + readFileSyncBruto(join(pasta, href), "utf8") + "</style>")
    .replace(/<script src="((?:comum|painel|motoboy|plataforma)\/[^"]+)"><\/script>/g,
      (tag, src) => tag + "\n<script>\n" + readFileSyncBruto(join(pasta, src), "utf8") + "</script>");
}
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

let JSDOM;
let VirtualConsole;
try { ({ JSDOM, VirtualConsole } = await import("jsdom")); }
catch { ({ JSDOM, VirtualConsole } = await import(process.env.JSDOM_PATH || "/tmp/rotacerta-test/node_modules/jsdom/lib/api.js")); }

const raiz = join(dirname(fileURLToPath(import.meta.url)), "..");
const apkWww = join(raiz, "..", "controle-entregas-apk", "app", "www");
// No CI só este repo é baixado: sem o repo irmão do APK, as checagens das
// telas do APK são puladas e contadas (nunca fingidas). Localmente, com o
// irmão presente, rodam todas. (Run #6 do CI, 24/12/2026: ENOENT aqui.)
const apkDisponivel = existsSync(join(apkWww, "painel.html"));
let puladosApk = 0;
const comApk = (lista) => apkDisponivel ? lista
  : lista.filter((item) => { const caminho = Array.isArray(item) ? item[1] : item;
      if (String(caminho).startsWith(apkWww)) { puladosApk++; return false; } return true; });
let passou = 0, falhou = 0;
const ok = (cond, nome) => { cond ? (passou++, console.log("  ok -", nome)) : (falhou++, console.log("  FALHOU -", nome)); };

const pedido = (id, codigo) => ({
  id, codigo, cliente: "Cliente " + codigo, itensResumo: "1x item", endereco: "Rua A, 1",
  bairro: "Centro", lat: -15.82, lng: -48.1, pagamento: "online", valorPedido: 50,
  temBebida: false, observacaoCliente: "", observacaoLoja: "", status: "confirmado",
});
const estadoFake = () => ({
  loja: { nome: "Sushi Demo", aberta: true, lat: -15.8267, lng: -48.1139, ifoodMerchantId: "merchant-demo-1",
    turnos: [
      { id: "manha", nome: "Manhã", ativo: true, inicio: "06:00", fim: "12:00" },
      { id: "tarde", nome: "Tarde", ativo: true, inicio: "12:00", fim: "18:00" },
      { id: "noite", nome: "Noite", ativo: true, inicio: "18:00", fim: "23:59" } ] },
  eu: { id: "u1", nome: "Admin", perfil: "administrador" },
  ifoodLigado: false,
  integracaoIfood: { ligado: false, credenciaisPresentes: false, webhookConfigurado: false,
    merchantId: "merchant-demo-1", webhookUrl: "https://rotacerta-teste.onrender.com/api/ifood/webhook",
    distribuido: { conectado: false, precisaReconectar: false, conectadoEm: null },
    sincronizacao: { ultimaVerificacaoEm: "2026-12-12T20:00:00.000Z",
      ultimoPedidoEm: "2026-12-12T19:59:00.000Z", ultimoErroEm: null, ultimoErro: null },
    diagnostico: [{ id: "erro-1", lojaId: "l1",
      criadoEm: "2026-12-12T21:21:07.000Z", atualizadoEm: "2026-12-12T21:21:07.000Z",
      operacao: "polling_eventos", endpoint: "/events/v1.0/events:polling",
      metodo: "GET", statusHttp: 403, codigoErro: "FORBIDDEN",
      mensagemIfood: "Token sem permissão para o merchant.",
      mensagemSimples: "O iFood negou a consulta de pedidos (403): o token não tem permissão para o merchantId vinculado.",
      contexto: {}, tentativa: 2, repeticoes: 3 }] },
  pedidos: [pedido("p1", "1001"), pedido("p2", "1002"), pedido("p3", "1003")],
  motoboys: [
    { id: "m1", nome: "Carlos", placa: "ABC1D23", cpf: "***.***.***-01", telefone: "61988887777", ativoHoje: true, status: "na_loja", ordemFila: 1, diaria: 80, statusVinculo: "ativo", presenca: "nesta_loja" },
    { id: "m2", nome: "Rafael", placa: "XYZ9K87", cpf: "***.***.***-02", telefone: "61988886666", ativoHoje: true, status: "na_loja", ordemFila: 2, diaria: 80, statusVinculo: "ativo", presenca: "nesta_loja" },
  ],
  lancamentos: [], mensagens: [], solicitacoes: [], chatNaoLidas: 0, chatNaoLidasPorMotoboy: {},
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
        if (caminho === "/api/estado") {
          corpo = window.__estadoPosDespacho || estadoFake();
          if (window.__estadoMerchant) {
            corpo = JSON.parse(JSON.stringify(corpo));
            corpo.loja.ifoodMerchantId = window.__estadoMerchant;
            corpo.integracaoIfood.merchantId = window.__estadoMerchant;
          }
        }
        if (caminho === "/api/despachar") corpo = { ifoodAviso: "pendente", pedidos: [] };
        if (caminho === "/api/ifood/atualizar-pedidos")
          corpo = { ok: true, atualizadoEm: "2026-12-12T21:38:00.000Z",
            mensagem: "Pedidos atualizados: 1 evento(s) verificado(s) no iFood." };
        if (caminho === "/api/loja/configuracoes") {
          const c = opts.body ? JSON.parse(opts.body) : {};
          corpo = { loja: { ...estadoFake().loja, nome: c.nome, ifoodMerchantId: c.ifoodMerchantId } };
        }
        if (caminho === "/api/ifood/testar-conexao")
          corpo = window.__testeIfood || { ligado: false, ok: false, lojasAutorizadas: [],
            mensagem: "A conexão com o iFood ainda não foi liberada neste sistema. Fale com o suporte do RotaCerta." };
        if (caminho === "/api/ifood/conectar/iniciar")
          corpo = { userCode: "ABCD-EFGH",
            verificationUrl: "https://portal.ifood.com.br/apps/code",
            verificationUrlComplete: "https://portal.ifood.com.br/apps/code?c=ABCD-EFGH",
            expiraEm: new Date(Date.now() + 600000).toISOString(), expiresIn: 600,
            mensagem: "Abra o link e autorize." };
        if (caminho === "/api/ifood/conectar/concluir") {
          if (!window.__concluirIfood) window.__estadoMerchant = "merchant-conectado-1";
          corpo = window.__concluirIfood || { ok: true, conectado: true,
            merchantId: "merchant-conectado-1", lojasAutorizadas: [],
            precisaEscolherLoja: false, mensagem: "Loja conectada ao iFood." };
        }
        if (caminho === "/api/ifood/conectar/escolher-loja") {
          const c = opts.body ? JSON.parse(opts.body) : {};
          window.__estadoMerchant = c.merchantId;
          corpo = { ok: true, conectado: true, merchantId: c.merchantId,
            mensagem: "MerchantId vinculado." };
        }
        if (caminho === "/api/ifood/verificar-sincronizacao")
          corpo = { ok: true, mensagem: "Sincronização verificada: o acesso desta loja está válido." };
        if (caminho === "/api/ifood/desconectar")
          corpo = { ok: true, conectado: false, mensagem: "Loja desconectada do iFood." };
        if (caminho === "/api/loja/localizacao") {
          const c = opts.body ? JSON.parse(opts.body) : {};
          corpo = { loja: { ...estadoFake().loja, lat: c.lat, lng: c.lng } };
        }
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => corpo };
      };
      window.scrollTo = () => {};
      window.confirm = () => true;
    },
  });
  return dom.window;
}

for (const [rotulo, caminho] of comApk([
  ["web", join(raiz, "web", "painel.html")],
  ["apk", join(apkWww, "painel.html")],
])) {
  console.log(`Painel (${rotulo}):`);
  const html = readFileSync(caminho, "utf8");
  ok(html.includes("viewport-fit=cover") && html.includes("safe-area-inset-top") && html.includes("safe-area-inset-bottom"),
     "safe-area (topo/rodapé) + viewport-fit=cover");
  if (rotulo === "web") {
    ok(html.includes('href="vendor/maplibre-gl-4.7.1.css"') &&
       html.includes('src="vendor/maplibre-gl-4.7.1.js"') &&
       html.includes('src="comum/mapa.js"') && !html.includes("unpkg.com") &&
       !html.includes("vendor/leaflet") && !html.includes("tile.openstreetmap.org/{z}"),
       "MapLibre local (vendor, sem CDN) e sem Leaflet/OSM raster no painel web");
    ok(html.includes("tiles.openfreemap.org/styles/liberty") &&
       html.includes("tiles.openfreemap.org/styles/fiord") &&
       html.includes("openstreetmap.org/copyright"),
       "mapa OpenFreeMap claro/escuro com atribuição");
    ok(html.includes('id="mapaCadastroLoja"') && html.includes('id="mapaEditarLoja"') &&
       html.includes('id="cadUsarLocalizacao"') && html.includes('id="locUsarLocalizacao"') &&
       html.includes('id="btnSalvarLocalizacao"') && html.includes("Usar minha localização"),
       "mapa+pin no cadastro e na edição, com botão de localização");
  } else {
    ok(html.includes('src="vendor/maplibre-gl-4.7.1.js"') && html.includes('src="api-hospedada.js"'),
       "APK: mesma tela do web (mapa real, MapLibre local) + interceptador da API");
  }
  ok(html.includes('id="manterConectado" checked') && html.includes("30 dias sem usar"),
     "login com 'manter conectado' marcado por padrão (30 dias sem uso)");
  ok(html.includes("sairTodos()") && html.includes("Sair de todos"),
     "botão sair de todos os aparelhos no painel");

  if (rotulo === "web") {
    // Seletor de localização da loja: lógica testável com MapLibre simulado
    const wLoc = abrirPainel(html, []);
    const dLoc = wLoc.document;
    const dormir = ms => new Promise(r => setTimeout(r, ms));
    ok(wLoc.eval("validarCoordenadas('-15,8267','-48,1139').ok"),
       "coordenadas com vírgula decimal são aceitas");
    ok(wLoc.eval("validarCoordenadas('-91','0').erro").includes("Latitude inválida"),
       "latitude fora da faixa: mensagem amigável");
    ok(wLoc.eval("validarCoordenadas('0','-181').erro").includes("Longitude inválida"),
       "longitude fora da faixa: mensagem amigável");
    ok(wLoc.eval("validarCoordenadas('','').ok") === false,
       "coordenadas vazias são recusadas");
    const stubMapLibre = `
      window.__mapas = []; window.__pins = [];
      maplibregl = {
        setWorkerUrl(u){ window.__workerUrl = u; },
        NavigationControl: class { },
        Popup: class { setLngLat(){ return this; } setText(){ return this; } addTo(){ return this; } },
        Map: class {
          constructor(opts){ this.el = opts.container; this.estilo = opts.style;
            this.centro = {lng:opts.center[0], lat:opts.center[1]};
            this.zoom = opts.zoom; this.handlers = {}; this.fontes = {}; this.camadas = {};
            this.touchZoomRotate = { disableRotation(){} };
            window.__mapas.push(this); }
          addControl(){}
          on(ev, fn){ (this.handlers[ev] = this.handlers[ev] || []).push(fn); return this; }
          disparar(ev, arg){ (this.handlers[ev] || []).forEach(fn => fn(arg)); }
          jumpTo(o){ if(o.center) this.centro = {lng:o.center[0], lat:o.center[1]};
            if(o.zoom) this.zoom = o.zoom; this.disparar('move'); }
          easeTo(o){ if(o.center && o.center.lng != null) this.centro = {lng:o.center.lng, lat:o.center.lat};
            else if(o.center) this.centro = {lng:o.center[0], lat:o.center[1]};
            this.disparar('move'); }
          getCenter(){ return this.centro; } getZoom(){ return this.zoom; }
          resize(){} remove(){} fitBounds(){}
          getSource(id){ return this.fontes[id]; }
          addSource(id, def){ this.fontes[id] = { dados:def.data, setData(d){ this.dados = d; } }; }
          getLayer(id){ return this.camadas[id]; }
          addLayer(def){ this.camadas[def.id] = def; }
          getCanvas(){ return { style:{} }; }
        },
        Marker: class {
          constructor(opts){ this.opts = opts; this.handlers = {}; window.__pins.push(this); }
          setLngLat(c){ this.lngLat = Array.isArray(c) ? {lng:c[0], lat:c[1]} : {lng:c.lng, lat:c.lat}; return this; }
          getLngLat(){ return this.lngLat; }
          addTo(){ return this; } remove(){} setPopup(){ return this; }
          on(ev, fn){ this.handlers[ev] = fn; return this; }
        },
      };`;
    wLoc.eval(stubMapLibre);
    wLoc.eval("alternarCadastro()");
    await dormir(60);
    const mapaCad = wLoc.eval("window.__mapas[0]");
    // v1.24/D4: mapa abre centrado em Ceilândia, mas os campos nascem
    // VAZIOS (placeholder é exemplo) e sem marcar não salva.
    ok(!!mapaCad && mapaCad.centro.lat === -15.819 && mapaCad.centro.lng === -48.108
       && dLoc.getElementById("cadLat").value === ""
       && dLoc.getElementById("cadLng").value === ""
       && wLoc.eval("garantirSeletorCadastro().obter().ok") === false
       && wLoc.eval("garantirSeletorCadastro().obter().erro").includes("sem coordenada marcada"),
       "v1.24 cadastro: mapa centrado, campos vazios, sem marcação recusa");
    ok(wLoc.eval("window.__mapas[0].estilo").includes("tiles.openfreemap.org/styles/") &&
       wLoc.eval("window.__pins[0].opts.draggable") === true &&
       html.includes("vendor/maplibre-gl-worker-4.7.1.js"),
       "estilo OpenFreeMap, pin arrastável e worker local");
    // Arrastar o mapa move o pin central e os campos acompanham
    mapaCad.centro = {lat:-15.83, lng:-48.12}; mapaCad.disparar('move');
    ok(dLoc.getElementById("cadLat").value === "-15.830000" &&
       dLoc.getElementById("cadLng").value === "-48.120000" &&
       wLoc.eval("window.__pins[0].lngLat.lat") === -15.83,
       "arrastar o mapa atualiza pin e latitude/longitude ao vivo");
    // Tocar no mapa posiciona
    mapaCad.disparar('click', {lngLat:{lat:-15.84, lng:-48.13}});
    ok(dLoc.getElementById("cadLat").value === "-15.840000",
       "tocar no mapa posiciona o pin");
    // Arrastar o próprio pin
    const pinCad = wLoc.eval("window.__pins[0]");
    pinCad.lngLat = {lat:-15.845, lng:-48.135};
    pinCad.handlers.dragstart(); pinCad.handlers.drag();
    ok(dLoc.getElementById("cadLat").value === "-15.845000",
       "arrastar o pin atualiza os campos");
    pinCad.handlers.dragend();
    ok(mapaCad.centro.lat === -15.845, "soltar o pin recentra o mapa nele");
    // Editar o campo move o pin (ajuste fino)
    const campoLat = dLoc.getElementById("cadLat");
    campoLat.value = "-15.850000";
    campoLat.dispatchEvent(new wLoc.Event("input"));
    ok(mapaCad.centro.lat === -15.85 && pinCad.lngLat.lat === -15.85,
       "editar latitude move mapa e pin");
    campoLat.value = "-100";
    campoLat.dispatchEvent(new wLoc.Event("input"));
    ok(dLoc.getElementById("cadLocalErro").textContent.includes("Latitude inválida"),
       "latitude digitada inválida mostra erro amigável");
    // Usar minha localização
    Object.defineProperty(wLoc.navigator, "geolocation", { configurable:true,
      value:{ getCurrentPosition(okCb){ okCb({coords:{latitude:-15.86, longitude:-48.14}}); } } });
    wLoc.eval("usarMinhaLocalizacao('cadastro')");
    ok(dLoc.getElementById("cadLat").value === "-15.860000" &&
       dLoc.getElementById("cadLng").value === "-48.140000",
       "'Usar minha localização' centra o pin no aparelho");

    // Edição na aba Configurações, a partir das coordenadas salvas
    const chamadasLoc = [];
    const wEd = abrirPainel(html, chamadasLoc);
    const dEd = wEd.document;
    wEd.eval(stubMapLibre);
    wEd.eval(`estado = ${JSON.stringify(estadoFake())}; render(); trocarAba('config');`);
    await dormir(60);
    ok(dEd.getElementById("locLat").value === "-15.826700" &&
       dEd.getElementById("locLng").value === "-48.113900",
       "edição abre centrada nas coordenadas salvas da loja");
    const mapaEd = wEd.eval("window.__mapas[0]");
    mapaEd.centro = {lat:-15.827, lng:-48.114}; mapaEd.disparar('move');
    wEd.eval("render();"); // refresh automático não desfaz pin não salvo
    ok(dEd.getElementById("locLat").value === "-15.827000",
       "refresh automático preserva o pin ainda não salvo");
    await wEd.eval("salvarLocalizacaoLoja()");
    const postLoc = chamadasLoc.find(c => c.caminho === "/api/loja/localizacao");
    ok(postLoc && postLoc.corpo.lat === -15.827 && postLoc.corpo.lng === -48.114,
       "salvar localização envia as coordenadas do pin");

    // Aba Configurações: dados da loja + integração iFood (sem infra p/ o lojista)
    ok(!!dEd.querySelector('[data-aba-btn="config"]') &&
       !!dEd.querySelector('[data-aba="config"]'),
       "aba Configurações existe no painel");
    ok(dEd.getElementById("cfgNomeLoja").value === "Sushi Demo" &&
       dEd.getElementById("cfgMerchantId").value === "merchant-demo-1",
       "configurações preenchem nome da loja e merchantId salvos");
    ok(dEd.getElementById("cfgStatusIfood").textContent.includes("iFood ainda não ligado"),
       "status do iFood aparece nas configurações");
    const textoCfg = dEd.querySelector('[data-aba="config"]').textContent;
    ok(!textoCfg.includes("Render") && !textoCfg.includes("IFOOD_") &&
       !textoCfg.includes("client_secret") && !textoCfg.includes("passo a passo") &&
       textoCfg.includes("Conectar loja ao iFood"),
       "U4: lojista não vê Render/variáveis/passo a passo, só conectar + estado");
    dEd.getElementById("cfgMerchantId").value = "merchant-novo-2";
    await wEd.eval("salvarConfiguracoes()");
    const postCfg = chamadasLoc.find(c => c.caminho === "/api/loja/configuracoes");
    ok(postCfg && postCfg.corpo.ifoodMerchantId === "merchant-novo-2",
       "salvar configurações envia o merchantId");
    await wEd.eval("testarConexaoIfood()");
    ok(dEd.getElementById("cfgTesteResultado").textContent.includes("suporte do RotaCerta") &&
       !dEd.getElementById("cfgTesteResultado").textContent.includes("IFOOD_"),
       "testar conexão mostra o estado sem infra nem segredo");
    // Com credenciais: lista lojas autorizadas, marca a vinculada e preenche o ID
    wEd.__testeIfood = { ligado: true, ok: true,
      mensagem: "Conexão com o iFood funcionando. 2 lojas autorizadas encontradas.",
      lojasAutorizadas: [
        { id: "merchant-demo-1", nome: "Sushi Teste" },
        { id: "merchant-teste-9", nome: "Outra Loja Teste" },
      ] };
    await wEd.eval("testarConexaoIfood()");
    const linhasLojas = [...dEd.querySelectorAll("#cfgLojasAutorizadas .loja-autorizada")];
    ok(linhasLojas.length === 2 &&
       linhasLojas[0].textContent.includes("Sushi Teste") &&
       linhasLojas[0].textContent.includes("vinculado") &&
       linhasLojas[1].textContent.includes("merchant-teste-9"),
       "testar conexão lista lojas autorizadas e marca a vinculada");
    const botaoUsar = [...linhasLojas[1].querySelectorAll("button")]
      .find(b => b.textContent.includes("Usar este ID"));
    ok(!!botaoUsar, "cada loja autorizada tem botão 'Usar este ID'");
    botaoUsar.click();
    ok(dEd.getElementById("cfgMerchantId").value === "merchant-teste-9" &&
       dEd.getElementById("cfgMerchantId").dataset.sujo === "1",
       "'Usar este ID' preenche o merchantId para o admin salvar");
    ok(textoCfg.includes("Diagnóstico da integração") && textoCfg.includes("Testar conexão"),
       "escolher a loja e diagnóstico continuam nas configurações");
    ok(dEd.getElementById("cfgStatusSincronizacao").textContent.includes("Sincronização de pedidos") &&
       dEd.getElementById("cfgStatusSincronizacao").textContent.includes("última verificação") &&
       dEd.getElementById("cfgStatusSincronizacao").textContent.includes("último pedido recebido"),
       "configurações mostram última verificação e último pedido da sincronização");
    ok(textoCfg.includes("Diagnóstico da integração") &&
       dEd.getElementById("cfgErrosIfood").textContent.includes("negou a consulta de pedidos (403)") &&
       dEd.getElementById("cfgErrosIfood").textContent.includes("repetiu 3x") &&
       dEd.getElementById("cfgErrosIfood").textContent.includes("/events/v1.0/events:polling") &&
       dEd.getElementById("cfgErrosIfood").textContent.includes("Detalhe técnico"),
       "diagnóstico lista erro recente em linguagem simples + detalhe técnico");
    ok(dEd.getElementById("btnTestarConexaoIfood").textContent.includes("Testar conexão"),
       "antes de conectar, botão é 'Testar conexão'");
    // Loja conectada: botão vira Verificar sincronização (sem erro confuso)
    const estadoConectado = estadoFake();
    estadoConectado.integracaoIfood.distribuido =
      { conectado: true, precisaReconectar: false, conectadoEm: "2026-12-12T21:21:07.000Z" };
    wEd.eval(`estado = ${JSON.stringify(estadoConectado)}; render();`);
    ok(dEd.getElementById("btnTestarConexaoIfood").textContent.includes("Verificar sincronização"),
       "loja conectada: botão vira 'Verificar sincronização'");
    await wEd.eval("testarOuVerificarIfood()");
    await dormir(30);
    ok(chamadasLoc.some(c => c.caminho === "/api/ifood/verificar-sincronizacao") &&
       dEd.getElementById("cfgTesteResultado").textContent.includes("Sincronização verificada"),
       "verificar sincronização chama o endpoint com o token da loja");
    // Sem despachante: painel não oferece o perfil nem cadastro de motoboy
    ok(!dEd.body.textContent.toLowerCase().includes("despachante"),
       "painel sem nenhuma menção a despachante");
    ok(dEd.body.textContent.includes("Adicionar motoboy pelo código") &&
       dEd.getElementById("mbCodigo"),
       "loja convida motoboy pelo código identificador");
    ok(dEd.body.textContent.includes("Nesta loja agora"),
       "presença do vínculo aparece no card do motoboy");
    // Fluxo distribuído: conectar loja ao iFood (userCode -> código do portal)
    ok(textoCfg.includes("Conectar loja ao iFood") &&
       textoCfg.includes("Portal do Parceiro") && !textoCfg.includes("Centralizado"),
       "configurações mostram conectar + Portal do Parceiro, sem modos de infra");
    ok(dEd.getElementById("cfgStatusDistribuido").textContent.includes("ainda não autorizou"),
       "status distribuído: loja ainda não conectada");
    await wEd.eval("conectarIfoodIniciar()");
    ok(dEd.getElementById("fluxoConectarIfood").style.display === "block" &&
       dEd.getElementById("cfgUserCode").textContent === "ABCD-EFGH" &&
       dEd.getElementById("cfgVerificationUrl").href.includes("portal.ifood.com.br/apps/code"),
       "iniciar conexão mostra código de vínculo e link do Portal do Parceiro");
    dEd.getElementById("cfgAuthorizationCode").value = "CODIGO-DO-PORTAL";
    await wEd.eval("conectarIfoodConcluir()");
    const postConcluir = chamadasLoc.find(c => c.caminho === "/api/ifood/conectar/concluir");
    ok(postConcluir && postConcluir.corpo.authorizationCode === "CODIGO-DO-PORTAL",
       "'Já autorizei' envia o código de autorização colado do portal");
    ok(dEd.getElementById("cfgConectarResultado").textContent.includes("Loja conectada") &&
       dEd.getElementById("cfgMerchantId").value === "merchant-conectado-1",
       "concluir conexão confirma e preenche o merchantId vinculado");
    // Várias lojas na autorização: escolher qual é esta loja
    wEd.__concluirIfood = { ok: true, conectado: true, merchantId: "",
      precisaEscolherLoja: true, mensagem: "Escolha qual é esta loja.",
      lojasAutorizadas: [
        { id: "merchant-multi-1", nome: "Unidade Um" },
        { id: "merchant-multi-2", nome: "Unidade Dois" },
      ] };
    await wEd.eval("conectarIfoodIniciar()");
    dEd.getElementById("cfgAuthorizationCode").value = "CODIGO-MULTI";
    await wEd.eval("conectarIfoodConcluir()");
    const linhasEscolha = [...dEd.querySelectorAll("#cfgEscolhaLojaIfood .loja-autorizada")];
    ok(linhasEscolha.length === 2 && linhasEscolha[1].textContent.includes("Unidade Dois"),
       "autorização com várias lojas lista as opções para escolher");
    const botaoEscolher = [...linhasEscolha[1].querySelectorAll("button")]
      .find(b => b.textContent.includes("Esta é a minha loja"));
    botaoEscolher.click();
    await dormir(30);
    const postEscolha = chamadasLoc.find(c => c.caminho === "/api/ifood/conectar/escolher-loja");
    ok(postEscolha && postEscolha.corpo.merchantId === "merchant-multi-2" &&
       dEd.getElementById("cfgMerchantId").value === "merchant-multi-2",
       "escolher a loja vincula o merchantId certo");
    const promessaDesconectar = wEd.eval("desconectarIfood()");
    await dormir(10);
    dEd.getElementById("modalConfirmar").click(); // confirma desconectar
    await dormir(10);
    dEd.getElementById("modalCampo").value = "senha-admin-teste";
    ok(dEd.getElementById("modalCampo").type === "password",
       "S2 painel: senha de desconectar mascarada no modal");
    dEd.getElementById("modalConfirmar").click();
    await promessaDesconectar;
    ok(chamadasLoc.some(c => c.caminho === "/api/ifood/desconectar" &&
         c.corpo.senhaConfirmacao === "senha-admin-teste") &&
       dEd.getElementById("cfgConectarResultado").textContent.includes("desconectada"),
       "desconectar chama a API e confirma na tela");
    // Pedido do iFood aguardando confirmação: aparece na fila, sem selecionar p/ despacho
    const estadoAguardando = estadoFake();
    estadoAguardando.pedidos = [{ ...pedido("p-aguardando", "9001"),
      status: "aguardando_confirmacao" }];
    wEd.eval(`estado = ${JSON.stringify(estadoAguardando)}; render();`);
    const cardAguardando = dEd.querySelector('[data-pedido-card="p-aguardando"]');
    ok(!!cardAguardando &&
       cardAguardando.textContent.includes("Aguardando confirmação no iFood") &&
       cardAguardando.textContent.includes("Confirme este pedido do jeito que a loja já faz") &&
       !cardAguardando.querySelector(".selPedido") &&
       dEd.getElementById("kpiFila").textContent === "1",
       "pedido aguardando confirmação aparece na fila, mas não é selecionável p/ despacho");
    // Reload: restauração tenta o cookie sempre, sem depender de flag local
    ok(html.includes("token = 'cookie'; carregar();") &&
       !html.includes("if(localStorage.getItem('rotacerta_logado'))"),
       "abrir/recarregar tenta restaurar a sessão pelo cookie, sem flag local");
  }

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
  sel.value = "m2"; sel.dispatchEvent(new w.Event("change", { bubbles: true }));
  d.getElementById("chatTexto").value = "mensagem sendo digitada";

  // Refresh automático (o polling de 8s chama render de novo)
  w.eval("render(); render();");
  const marcados = [...d.querySelectorAll(".selPedido:checked")];
  ok(marcados.length === 3, "após refresh, os 3 pedidos continuam selecionados");
  ok(d.getElementById("motoboyDespacho").value === "m2", "após refresh, motoboy escolhido (Rafael) continua selecionado");
  ok(d.getElementById("contagemSelecao").textContent.includes("3"), "contador mostra 3 selecionados");
  ok(d.getElementById("chatTexto").value === "mensagem sendo digitada", "texto do chat preservado no refresh");

  // Foco/teclado: campo em edição continua focado, com valor e cursor, no refresh
  w.eval("alternarChatFlutuante(); selecionarContatoChat('m1');");
  const chat = d.getElementById("chatTexto");
  chat.focus(); chat.setSelectionRange(8, 8);
  ok(w.eval("campoEmEdicao()?.id") === "chatTexto", "polling reconhece campo em edição (pausa p/ não fechar teclado)");
  w.eval("render();");
  ok(d.activeElement.id === "chatTexto" && d.activeElement.value === "mensagem sendo digitada" &&
     d.activeElement.selectionStart === 8, "foco, valor e cursor preservados no refresh");

  // Diária editável por motoboy
  w.eval("trocarAba('motoboys')");
  const campoDiaria = d.getElementById("diaria-m1");
  ok(campoDiaria && ["80.00","80,00"].includes(campoDiaria.value), "diária do Carlos editável no card (R$ 80,00)");
  campoDiaria.focus(); campoDiaria.value = "95.50";
  w.eval("render();");
  ok(d.activeElement.id === "diaria-m1" && d.activeElement.value === "95.50",
     "diária sendo digitada não perde foco/valor no refresh");
  await w.eval("salvarDiaria('m1')");
  await new Promise(r => setTimeout(r, 20));
  const postDiaria = chamadas.find(c => c.caminho === "/api/motoboys/m1/diaria");
  ok(postDiaria && postDiaria.corpo.diaria === 95.5, "salvar diária envia o valor novo para a API");

  // Abas: uma por vez, estado preservado ao alternar
  {
    // MapLibre simulado p/ o mapa de raios: registra fontes/marcadores
    w.eval(`
      window.__mapas = []; window.__pins = [];
      maplibregl = {
        setWorkerUrl(){},
        NavigationControl: class { },
        Popup: class { setLngLat(){ return this; } setText(){ return this; } addTo(){ return this; } },
        Map: class {
          constructor(opts){ this.el = opts.container; this.estilo = opts.style;
            this.centro = {lng:opts.center[0], lat:opts.center[1]};
            this.zoom = opts.zoom; this.handlers = {}; this.fontes = {}; this.camadas = {};
            this.touchZoomRotate = { disableRotation(){} };
            window.__mapas.push(this); window.__mapaRaiosMock = this; }
          addControl(){}
          on(ev, a, b){ const fn = typeof a === 'function' ? a : b;
            (this.handlers[ev] = this.handlers[ev] || []).push(fn);
            if(ev === 'style.load') fn();
            return this; }
          jumpTo(o){ if(o.center) this.centro = {lng:o.center[0], lat:o.center[1]}; }
          easeTo(){}
          getCenter(){ return this.centro; } getZoom(){ return this.zoom; }
          resize(){} remove(){} fitBounds(b){ this.bounds = b; }
          getSource(id){ return this.fontes[id]; }
          addSource(id, def){ this.fontes[id] = { dados:def.data, setData(d){ this.dados = d; } }; }
          getLayer(id){ return this.camadas[id]; }
          addLayer(def){ this.camadas[def.id] = def; }
          getCanvas(){ return { style:{} }; }
        },
        Marker: class {
          constructor(opts){ this.opts = opts; this.handlers = {}; window.__pins.push(this); }
          setLngLat(c){ this.lngLat = Array.isArray(c) ? {lng:c[0], lat:c[1]} : c; return this; }
          getLngLat(){ return this.lngLat; }
          addTo(){ return this; } remove(){} setPopup(){ return this; }
          on(ev, fn){ this.handlers[ev] = fn; return this; }
        },
      };`);
  }
  w.eval("trocarAba('mapa')");
  await new Promise(r => setTimeout(r, 60));
  ok(d.querySelector('[data-aba="mapa"]').classList.contains("ativa") &&
     !d.querySelector('[data-aba="pedidos"]').classList.contains("ativa"), "aba Mapa e valores ativa, Pedidos oculta");
  {
    const raios = w.eval("window.__mapaRaiosMock.fontes.raios.dados.features");
    const extensaoKm = f => {
      const lats = f.geometry.coordinates[0].map(c => c[1]);
      return (Math.max(...lats) - Math.min(...lats)) / 2 * 110.574;
    };
    ok(!!d.getElementById("mapaRaios") && raios.length === 2 &&
       raios.some(f => Math.abs(extensaoKm(f) - 3) < 0.01) &&
       raios.some(f => Math.abs(extensaoKm(f) - 6) < 0.01),
       "mapa de verdade desenha os círculos de raio (3 km e 6 km)");
    ok(raios.every(f => {
      const lats = f.geometry.coordinates[0].map(c => c[1]);
      const lngs = f.geometry.coordinates[0].map(c => c[0]);
      return Math.abs((Math.max(...lats) + Math.min(...lats)) / 2 - (-15.8267)) < 1e-6 &&
             Math.abs((Math.max(...lngs) + Math.min(...lngs)) / 2 - (-48.1139)) < 1e-6;
    }), "raios partem da localização salva da loja");
    ok(w.eval("window.__pins.some(p => p.opts.element && p.opts.element.textContent.includes('Águas Claras'))"),
       "região nomeada com valor no mapa");
    ok(html.includes("Configurações → Localização da loja"),
       "sem localização salva, orienta configurar nas Configurações");
  }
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
  ok(w.eval("window.__pins.some(p => p.opts.element && p.opts.element.textContent.includes('até 4.5 km'))"),
     "círculo atualiza ao DIGITAR o raio (4,5 km)");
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
  ok(d.getElementById("btnDespachar") && !d.getElementById("btnDespachar").disabled &&
     d.getElementById("avisoDespacho").textContent.includes("avisando o iFood"),
     "despacho rápido: botão liberado e aviso de iFood em segundo plano");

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
// v1.13: botão de pagamento visível no topo do Faturamento + tema + eventos
for (const [rotulo, caminho] of comApk([
  ["web painel", join(raiz, "web", "painel.html")],
  ["apk painel", join(apkWww, "painel.html")],
])) {
  const html = readFileSync(caminho, "utf8");
  ok(html.includes("Registrar pagamento ao motoboy")
     && html.includes('id="blocoPagamentoMotoboy"')
     && html.indexOf('id="blocoPagamentoMotoboy"') < html.indexOf('id="faturamento"')
     && html.includes("prepararPagamento("),
     rotulo + ": pagamento ao motoboy em destaque no topo do Faturamento, com botão por card");
  ok(html.includes("data-tema-opcao=\"claro\"") && html.includes("data-tema-opcao=\"escuro\"")
     && html.includes("data-tema-opcao=\"automatico\"") && html.includes("rotacerta-tema"),
     rotulo + ": tema claro/escuro/automático nas Configurações, persistido");
  ok(html.includes("/api/eventos/aguardar") && html.includes("aguardarEventosTempoReal"),
     rotulo + ": eventos em tempo real (long-poll) ligados");
}
for (const [rotulo, caminho] of comApk([
  ["web motoboy", join(raiz, "web", "motoboy.html")],
  ["apk motoboy", join(apkWww, "motoboy.html")],
])) {
  const html = readFileSync(caminho, "utf8");
  ok(html.includes("data-tema-opcao=\"escuro\"") && html.includes("definirTema(")
     && html.includes("/api/eventos/aguardar"),
     rotulo + ": tema nas Configurações + eventos em tempo real");
}

console.log("Motoboy (web + apk):");
for (const caminho of comApk([join(raiz, "web", "motoboy.html"), join(apkWww, "motoboy.html")])) {
  const html = readFileSync(caminho, "utf8");
  ok(html.includes("safe-area-inset-top") && html.includes("safe-area-inset-bottom"), "safe-area topo/rodapé");
  ok(html.includes('id="manterConectado" checked') && html.includes("30 dias sem usar"),
     "motoboy: manter conectado marcado por padrão");
  ok(html.includes("Sair de todos os aparelhos"), "motoboy: botão sair de todos os aparelhos");
  ok(html.includes("dados.pedidos = dados.pedidos.filter(p=>p.id!==id)") &&
     html.includes("d.mensagem"),
     "motoboy: entrega confirmada/já concluída sai da tela na mesma resposta");
  const navegacoes = []; // cada location.href = 1 tentativa de navegação no jsdom
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => { if (/navigation/i.test(e.message)) navegacoes.push(e.message); });
  const dom = new JSDOM(html, {
    url: "http://localhost/motoboy.html", runScripts: "dangerously", pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(window) { window.scrollTo = () => {}; window.fetch = async () => ({ ok: false, status: 401, headers: { get: () => null }, json: async () => ({ erro: "Faça login" }) }); },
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
  w.eval("render(); trocarAba('faturamento'); trocarAba('entregas');");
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
  // v1.17 CHEGUEI: antes do campo do código, botão grande; ao
  // pressionar, some e aparece o campo do código + confirmar.
  ok(!!d.getElementById("cheguei-p1") && !d.getElementById("cod-p1")
     && d.getElementById("cheguei-p1").textContent.includes("CHEGUEI"),
     "CHEGUEI aparece antes do campo do código");
  w.eval(`window.__cheguei = [];
    api = async (caminho, metodo, corpo) => {
      window.__cheguei.push(caminho);
      return { pedido: { id:'p1', logistica:{ chegouEm:new Date().toISOString() } },
               mensagem:'Chegada registrada.' };
    };
    recarregar = async () => {};`);
  d.getElementById("cheguei-p1").click();
  await new Promise(r => setTimeout(r, 50));
  ok(w.eval("window.__cheguei.length") === 1
     && w.eval("window.__cheguei[0]") === "/api/pedidos/p1/cheguei",
     "CHEGUEI chama a rota de chegada uma vez");
  ok(!d.getElementById("cheguei-p1") && !!d.getElementById("cod-p1"),
     "após CHEGUEI o botão some e o campo do código aparece");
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
  ok(botoesRota[0].getAttribute("data-acao") === "iniciarRota" && botoesRota[0].getAttribute("data-args") === "-15.82,-48.1",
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
  // Confirmação de entrega: código curto não envia; recusa mantém o
  // pedido aberto e o foco no campo para conferir com o cliente.
  ok(cod.getAttribute("minlength") === "4" && cod.getAttribute("aria-label").includes("cliente"),
     "campo do código do cliente com mínimo e rótulo claros");
  w.eval(`window.__confirmacoes = [];
    api = async (caminho, metodo, corpo) => {
      window.__confirmacoes.push({ caminho, corpo });
      throw new Error("Código recusado pelo iFood. Confira o código com o cliente e tente novamente — o pedido continua em rota.");
    };
    gpsAtual = async () => undefined;`);
  d.getElementById("cod-p1").value = "99";
  await w.eval("confirmar('p1')");
  ok(w.eval("window.__confirmacoes.length") === 0,
     "código curto/vazio não é enviado");
  d.getElementById("cod-p1").value = "1234";
  await w.eval("confirmar('p1')");
  ok(w.eval("window.__confirmacoes.length") === 1
     && w.eval("window.__confirmacoes[0].corpo.codigoCliente") === "1234",
     "confirmação envia exatamente o código digitado");
  ok(w.eval("pedidoAbertoId") === "p1" && d.activeElement.id === "cod-p1",
     "código recusado mantém pedido aberto e foco no campo");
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

// APK sem barra de papel/servidor: entrada enxuta, API hospedada fixa
if (apkDisponivel) {
  const mainTs = readFileSync(join(raiz, "..", "controle-entregas-apk", "app", "src", "main.ts"), "utf8");
  ok(!mainTs.includes("barraPapel") && !mainTs.includes("reiniciarDemo"),
     "APK sem barra de troca de papel nem demonstração");
} else puladosApk++;


// ===== Painel da plataforma (/plataforma) + cadastro fechado/troca obrigatória
{
  console.log("Plataforma:");
  const htmlPlat = readFileSync(join(raiz, "web", "plataforma.html"), "utf8");
  ok(htmlPlat.includes("ADMINISTRAÇÃO DA PLATAFORMA") && htmlPlat.includes('id="manterConectado" checked')
     && htmlPlat.includes("30 dias sem usar"),
     "login da plataforma com 'manter conectado' marcado (30 dias sem uso)");
  ok(htmlPlat.includes("/api/plataforma/login") && htmlPlat.includes("/api/plataforma/estado")
     && htmlPlat.includes("/api/plataforma/lojas") && htmlPlat.includes("desativarLoja")
     && htmlPlat.includes("senha temporária") && htmlPlat.includes('id="mapaNovaLoja"')
     && htmlPlat.includes('src="vendor/maplibre-gl-4.7.1.js"') && htmlPlat.includes("tiles.openfreemap.org"),
     "lista de lojas, desativar, senha temporária e mapa na nova loja");
  ok(!htmlPlat.includes("/api/estado'") && !htmlPlat.includes('"/api/estado"'),
     "plataforma não usa endpoint de operação da loja");

  const estadoPlat = {
    eu: { id: "p1", nome: "Daniel", login: "daniel@rotacerta.com" },
    ifoodLigado: false, cadastroPublicoLojasAberto: false,
    lojas: [
      { id: "l1", nome: "Sushi Demo", ativa: true, criadaEm: "2026-12-01T00:00:00Z",
        totalMotoboys: 2, ifoodMerchantId: "merchant-1",
        ifoodErroRecente: { em: "2026-12-12T21:21:07.000Z", operacao: "polling_eventos",
          statusHttp: 403, mensagemSimples: "O iFood negou a consulta de pedidos (403)." },
        administradores: [{ id: "a1", nome: "Ana", login: "ana@sushi.com", ativo: true, senhaTemporaria: false }] },
      { id: "l2", nome: "Pizza Pausada", ativa: false, criadaEm: "2026-11-01T00:00:00Z",
        desativadaEm: "2026-12-10T00:00:00Z", desativadaPor: "Daniel",
        totalMotoboys: 0, ifoodMerchantId: null,
        administradores: [{ id: "a2", nome: "Beto", login: "beto@pizza.com", ativo: true, senhaTemporaria: true }] },
    ],
  };
  const chamadasPlat = [];
  const domPlat = new JSDOM(htmlPlat, {
    url: "http://localhost/plataforma", runScripts: "dangerously", pretendToBeVisual: true,
    beforeParse(window) {
      window.fetch = async (caminho, opts = {}) => {
        chamadasPlat.push({ caminho, corpo: opts.body ? JSON.parse(opts.body) : null });
        let corpo = {};
        if (caminho === "/api/plataforma/estado") corpo = estadoPlat;
        if (caminho === "/api/plataforma/lojas") corpo = {
          lojaId: "l3", administrador: { id: "a3", nome: "Cida", login: "cida@nova.com" },
          senhaTemporaria: "Abcd-2345-Efgh-6789" };
        if (caminho.startsWith("/api/plataforma/motoboys?") || caminho === "/api/plataforma/motoboys") corpo = {
          motoboys: [{ id: "c1", nome: "Carlos Entregador", telefone: "61988887777",
            cpf: "***.***.***-01", placa: "ABC1D23", ativo: true,
            identificacaoPendente: false, vinculosVivos: 1, lojaAtivaNome: "Sushi Demo" }] };
        // Shape real do servidor (fichaMotoboyPlataforma): {motoboy, vinculos, historico}
        if (caminho === "/api/plataforma/motoboys/c1") corpo = {
          motoboy: { id: "c1", nome: "Carlos Entregador", telefone: "61988887777",
            cpf: "***.***.***-01", placa: "ABC1D23", ativo: true,
            identificacaoPendente: false, criadoEm: "2026-12-01T00:00:00Z" },
          vinculos: [{ vinculoId: "v1", lojaId: "l1", lojaNome: "Sushi Demo", statusVinculo: "ativo",
            ehLojaAtiva: true, diaria: 80, rotas: 3, pendenciaFinanceira: false,
            ultimaAtividadeEm: "2026-12-13T10:00:00Z" }],
          historico: { totalVinculos: 1, vinculosAtivos: 1, totalRotas: 3,
            cadastradoEm: "2026-12-01T00:00:00Z", sessoesAtivas: 1,
            ultimoUsoEm: "2026-12-13T10:00:00Z" } };
        if (caminho.includes("/redefinir-senha")) corpo = {
          ok: true, administrador: { id: "a1", nome: "Ana", login: "ana@sushi.com" },
          senhaTemporaria: "Wxyz-9876-Abcd-5432" };
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => corpo };
      };
      window.scrollTo = () => {};
      window.confirm = () => true;
      window.prompt = () => "senha-da-plataforma";
      window.HTMLElement.prototype.scrollIntoView = () => {};
    },
  });
  const wP = domPlat.window, dP = wP.document;
  const dormirP = ms => new Promise(r => setTimeout(r, ms));
  await dormirP(80);
  ok(dP.getElementById("app").style.display === "block"
     && dP.getElementById("listaLojas").textContent.includes("Sushi Demo")
     && dP.getElementById("listaLojas").textContent.includes("Pizza Pausada")
     && dP.getElementById("listaLojas").textContent.includes("Desativada")
     && dP.getElementById("listaLojas").textContent.includes("merchant-1")
     && dP.getElementById("listaLojas").textContent.includes("senha temporária pendente"),
     "sessão restaurada pelo cookie e lojas listadas com status/iFood/admins");
  ok(dP.getElementById("listaLojas").textContent.includes("Erro iFood recente") &&
     dP.getElementById("listaLojas").textContent.includes("HTTP 403"),
     "plataforma mostra indicador de erro iFood recente por loja");
  ok(dP.getElementById("descCadastro").textContent.includes("Cadastro público fechado"),
     "aviso de cadastro público fechado");
  ok(dP.getElementById("listaMotoboys").textContent.includes("Carlos Entregador")
     && dP.getElementById("listaMotoboys").textContent.includes("trabalhando em")
     && dP.getElementById("listaMotoboys").textContent.includes("***.***.***-01"),
     "plataforma lista motoboys mascarados com loja ativa");
  await wP.eval("abrirFichaMotoboy('c1')");
  ok(dP.getElementById("fichaMotoboy").textContent.includes("Lojas vinculadas")
     && dP.getElementById("fichaMotoboy").textContent.includes("Sushi Demo")
     && dP.getElementById("fichaMotoboy").textContent.includes("Ver identificação completa"),
     "ficha do motoboy com vínculos e identificação auditada");
  dP.getElementById("buscaLoja").value = "pizza";
  wP.eval("renderLojas()");
  ok(!dP.getElementById("listaLojas").textContent.includes("Sushi Demo")
     && dP.getElementById("listaLojas").textContent.includes("Pizza Pausada"),
     "busca filtra as lojas");
  dP.getElementById("buscaLoja").value = "";
  wP.eval("renderLojas()");
  // v1.28: senha no modal próprio (não mais prompt) — digita e confirma.
  const promessaRedefinir = wP.eval("redefinirSenhaAdmin('l1','a1','ana@sushi.com')");
  await dormirP(10);
  dP.getElementById("modalConfirmar").click(); // confirma redefinir
  await dormirP(10);
  dP.getElementById("modalCampo").value = "senha-da-plataforma";
  dP.getElementById("modalConfirmar").click();
  await promessaRedefinir;
  await dormirP(30);
  ok(dP.getElementById("senhaTemporariaBox").textContent.includes("Wxyz-9876-Abcd-5432"),
     "senha temporária redefinida aparece uma vez para repassar");
  wP.eval("alternarNovaLoja()");
  await dormirP(60);
  dP.getElementById("nlNomeLoja").value = "Nova Loja";
  dP.getElementById("nlNomeAdmin").value = "Cida";
  dP.getElementById("nlEmailAdmin").value = "cida@nova.com";
  // v1.24/D4: sem marcar a localização, não cria nem chama a API.
  await wP.eval("criarLojaPlataforma()");
  await dormirP(30);
  ok(!chamadasPlat.some(c => c.caminho === "/api/plataforma/lojas")
     && dP.getElementById("nlLat").value === ""
     && dP.getElementById("nlLocalErro").textContent.includes("sem coordenada marcada"),
     "v1.24 plataforma: loja nova sem coordenada marcada é recusada com aviso");
  // Marcando (digitando coordenada válida), salva a marcada.
  dP.getElementById("nlLat").value = "-15.830000";
  dP.getElementById("nlLng").value = "-48.120000";
  dP.getElementById("nlLat").dispatchEvent(new wP.Event("input"));
  const promessaCriarLoja = wP.eval("criarLojaPlataforma()");
  await dormirP(10);
  dP.getElementById("modalCampo").value = "senha-da-plataforma";
  dP.getElementById("modalConfirmar").click();
  await promessaCriarLoja;
  await dormirP(30);
  const criacao = chamadasPlat.find(c => c.caminho === "/api/plataforma/lojas");
  ok(criacao && criacao.corpo.nomeLoja === "Nova Loja"
     && Math.abs(criacao.corpo.lat - -15.83) < 0.001
     && Math.abs(criacao.corpo.lng - -48.12) < 0.001
     && dP.getElementById("senhaTemporariaBox").textContent.includes("Abcd-2345-Efgh-6789"),
     "provisionar loja envia dados+coordenadas e mostra a senha temporária");
  wP.close();

  // Painel da loja: cadastro fechado some; troca obrigatória aparece
  const htmlPainel = readFileSync(join(raiz, "web", "painel.html"), "utf8");
  ok(htmlPainel.includes('id="trocaSenhaObrigatoria"') && htmlPainel.includes("confirmarTrocaSenha")
     && htmlPainel.includes("/api/config-publica") && htmlPainel.includes('id="btnAbrirCadastro"'),
     "painel tem troca obrigatória e esconde cadastro fechado");
  const chamadasPainel = [];
  const wPainel = abrirPainel(htmlPainel, chamadasPainel);
  // abrirPainel devolve {} p/ config-publica; força o caminho fechado direto:
  wPainel.eval("document.getElementById('btnAbrirCadastro').style.display='none'");
  ok(wPainel.document.getElementById("btnAbrirCadastro").style.display === "none",
     "botão de criar loja pode ser ocultado com cadastro fechado");
  wPainel.eval("mostrarTrocaSenhaObrigatoria('temp-1234')");
  ok(wPainel.document.getElementById("trocaSenhaObrigatoria").style.display === "block"
     && wPainel.document.getElementById("trocaSenhaAtual").value === "temp-1234",
     "overlay de troca obrigatória abre com a senha temporária preenchida");
  wPainel.close();
}

// ===== Login sem piscar nem "senha incorreta" falsa (todas as telas) =====
{
  console.log("Login (painel, plataforma, motoboy):");
  const dormirL = ms => new Promise(r => setTimeout(r, ms));
  const telas = [
    { nome: "painel da loja", arq: join(raiz, "web", "painel.html"), perfilLogin: "administrador",
      estado: "/api/estado", login: "/api/login", corpoEstado: () => estadoFake() },
    { nome: "plataforma", arq: join(raiz, "web", "plataforma.html"),
      estado: "/api/plataforma/estado", login: "/api/plataforma/login",
      corpoEstado: () => ({ eu: { id: "p1", nome: "Daniel", login: "daniel@rotacerta.com" },
        ifoodLigado: false, cadastroPublicoLojasAberto: false, lojas: [] }) },
    { nome: "motoboy", arq: join(raiz, "web", "motoboy.html"), perfilLogin: "motoboy",
      estado: "/api/meu", login: "/api/login",
      corpoEstado: () => ({ eu: { nome: "Carlos", status: "na_loja" }, loja: { nome: "Sushi Demo" },
        saldo: 0, pedidos: [], mensagens: [], solicitacoes: [], lancamentos: [],
        tabela: { versao: 1, faixas: [{ ateKm: 3, valor: 7 }], regioes: [] } }) },
  ];
  const resp = (status, corpo) => ({ ok: status < 300, status,
    headers: { get: () => null }, json: async () => corpo });
  function abrirTela(tela, controle) {
    const dom = new JSDOM(readFileSync(tela.arq, "utf8"), {
      url: "http://localhost/", runScripts: "dangerously", pretendToBeVisual: true,
      beforeParse(window) {
        window.scrollTo = () => {};
        window.fetch = (caminho) => {
          if (caminho === tela.estado) {
            const r = controle.sessaoValida
              ? resp(200, tela.corpoEstado()) : resp(401, { erro: "Faça login" });
            return controle.segurarEstado
              ? new Promise(res => { controle.liberarEstado = () => res(r); })
              : Promise.resolve(r);
          }
          if (caminho === tela.login) {
            controle.chamadasLogin++;
            const r = controle.senhaCerta
              ? resp(200, { usuario: { perfil: tela.perfilLogin || "administrador" }, token: "tok" })
              : resp(401, { erro: "Login ou senha incorretos" });
            return controle.segurarLogin
              ? new Promise(res => { controle.liberarLogin = () => res(r); })
              : Promise.resolve(r);
          }
          return Promise.resolve(resp(200, {}));
        };
      },
    });
    return dom.window;
  }
  for (const tela of telas) {
    // 1) Reload com sessão válida: só "carregando", login nunca aparece
    let c = { sessaoValida: true, segurarEstado: true, chamadasLogin: 0 };
    let w = abrirTela(tela, c); let d = w.document;
    ok(w.getComputedStyle(d.getElementById("login")).display === "none"
       && d.getElementById("carregandoSessao").style.display !== "none"
       && d.getElementById("loginErro").textContent === "",
       tela.nome + ": reload com sessão mostra só carregando, sem login nem erro");
    c.liberarEstado(); await dormirL(60);
    ok(d.getElementById("app").style.display === "block"
       && d.getElementById("login").style.display === "none"
       && d.getElementById("carregandoSessao").style.display === "none"
       && d.getElementById("loginErro").textContent === "",
       tela.nome + ": sessão restaurada entra direto, sem erro");
    w.close();

    // 2) Reload sem sessão: login limpo, sem erro
    c = { sessaoValida: false, chamadasLogin: 0 };
    w = abrirTela(tela, c); d = w.document;
    await dormirL(60);
    ok(d.getElementById("login").style.display === "block"
       && d.getElementById("carregandoSessao").style.display === "none"
       && d.getElementById("loginErro").textContent === "",
       tela.nome + ": sem sessão mostra login limpo, sem 'senha incorreta'");
    // 3) Senha errada de verdade: erro uma vez, sem duplo envio
    d.getElementById("loginUsuario").value = "alguem@teste.com";
    d.getElementById("loginSenha").value = "errada";
    const p1 = w.eval("entrar()"); const p2 = w.eval("entrar()");
    await Promise.all([p1, p2]); await dormirL(20);
    ok(c.chamadasLogin === 1
       && d.getElementById("loginErro").textContent === "Login ou senha incorretos"
       && d.getElementById("login").style.display === "block"
       && !d.getElementById("btnEntrar").disabled,
       tela.nome + ": senha errada mostra erro uma vez, botão liberado");
    // 4) Login certo: limpa o erro, botão travado durante, entra sem erro
    c.senhaCerta = true; c.sessaoValida = true; c.segurarLogin = true;
    d.getElementById("loginSenha").value = "certa";
    const p3 = w.eval("entrar()");
    await dormirL(10);
    ok(d.getElementById("loginErro").textContent === ""
       && d.getElementById("btnEntrar").disabled
       && d.getElementById("btnEntrar").textContent === "Entrando…",
       tela.nome + ": ao tentar de novo limpa o erro e trava o botão");
    c.liberarLogin(); await p3; await dormirL(60);
    ok(d.getElementById("app").style.display === "block"
       && d.getElementById("loginErro").textContent === "",
       tela.nome + ": login certo entra sem mostrar erro em nenhum momento");
    w.close();
  }
  // APK compartilha a mesma lógica nas duas telas dele
  for (const arq of ["painel.html", "motoboy.html"]) {
    if (!apkDisponivel) { puladosApk++; continue; }
    const h = readFileSync(join(apkWww, arq), "utf8");
    ok(h.includes('id="carregandoSessao"') && h.includes("mostrarLoginLimpo()")
       && h.includes("mostrarCarregandoSessao()") && h.includes('id="btnEntrar"')
       && !h.includes("$('loginErro').textContent = e.message; }\n}"),
       "APK " + arq + ": mesma entrada sem piscar nem erro falso");
  }
}


// ===== Convite pelo código + senha temporária só do administrador =====
{
  console.log("Convite pelo código (painel web + APK, motoboy):");
  const dormirS = ms => new Promise(r => setTimeout(r, ms));
  for (const [rotulo, caminho] of comApk([
    ["web", join(raiz, "web", "painel.html")],
    ["apk", join(apkWww, "painel.html")],
  ])) {
    const html = readFileSync(caminho, "utf8");
    ok(html.includes('id="mbCodigo"') && html.includes("convidarMotoboy")
       && html.includes("/api/loja/motoboys/convidar")
       && !html.includes('id="mbSenhaTemporaria"')
       && !html.includes("cadastrarMotoboy"),
       rotulo + ": loja convida pelo código, sem cadastrar motoboy nem senha dele");
    ok(html.includes('id="usSenhaTemporaria"')
       && html.includes("Senha temporária (você digita e repassa)")
       && html.includes("alternarMostrarSenha") && html.includes('id="resetSenha"'),
       rotulo + ": administrador novo continua com senha temporária digitada");
    ok(!html.toLowerCase().includes("despachante"),
       rotulo + ": nenhuma menção a despachante no painel");
    const chamadas = [];
    const w = abrirPainel(html, chamadas);
    await dormirS(80);
    const d = w.document;
    // Reset de administrador: digita nova temporária no modal e confirma
    w.eval("abrirResetSenha('usuario','u9','Ana')");
    ok(d.getElementById("resetSenha").style.display === "block",
       rotulo + ": modal Resetar senha abre");
    d.getElementById("resetSenhaNova").value = "nova-temp-888";
    // v1.30 S2: a confirmação de senha é modal mascarado nas duas
    // variantes (web e APK) — o ramo APK antigo esperava para sempre.
    const promessaReset = w.eval("confirmarResetSenha()");
    await dormirS(10);
    d.getElementById("modalCampo").value = "senha-admin-teste";
    d.getElementById("modalConfirmar").click();
    await promessaReset;
    const reset = chamadas.find(c => c.caminho === "/api/usuarios/u9/redefinir-senha");
    ok(reset && reset.corpo.senhaTemporaria === "nova-temp-888"
       && d.getElementById("resetSenha").style.display === "none",
       rotulo + ": reset do administrador envia a temporária e fecha o modal");
    w.close();
  }
  for (const [rotulo, caminho] of comApk([
    ["web", join(raiz, "web", "motoboy.html")],
    ["apk", join(apkWww, "motoboy.html")],
  ])) {
    const html = readFileSync(caminho, "utf8");
    ok(html.includes('id="trocaSenhaObrigatoria"') && html.includes("confirmarTrocaSenha")
       && html.includes("trocarSenhaObrigatoria") && html.includes("/api/minha-senha"),
       rotulo + " motoboy: troca obrigatória no primeiro login presente");
    ok(html.includes('id="cadCpf"') && !html.includes('id="cadCnhNumero"')
       && !html.includes("CNH")
       && html.includes('id="cadAceite"') && html.includes("/api/motoboy/cadastro")
       && html.includes("código identificador"),
       rotulo + " motoboy: cadastro sem CNH, só CPF, com aceite");
    ok(html.indexOf('id="cadCep"') < html.indexOf('id="cadLogradouro"')
       && html.includes("viacep.com.br") && html.includes("buscarCep")
       && html.includes("preenchimento manual") || html.includes("manualmente"),
       rotulo + " motoboy: CEP primeiro com preenchimento automático e fallback");
    ok(html.includes("Lojas") && html.includes("detalheLoja")
       && html.includes("Trabalhar nesta loja") && html.includes("/api/motoboy/loja-ativa")
       && html.includes("Nada some com o desligamento"),
       rotulo + " motoboy: lista de lojas com detalhe e extrato pós-desligamento");
    ok(html.includes('id="codigoConfig"') && !html.includes('id="codigoCard"')
       && html.includes("Configurações"),
       rotulo + " motoboy: código identificador só em Configurações");
  }
}


// Cancelamento iFood com motivo + botão Atualizar pedidos + sem pedido de teste
for (const [rotulo, caminho] of comApk([
  ["web", join(raiz, "web", "painel.html")],
  ["apk", join(apkWww, "painel.html")],
])) {
  const html = readFileSync(caminho, "utf8");
  ok(!html.includes("Pedido de teste") && !html.includes("pedidoSimulado"),
     rotulo + ": sem botão/função de pedido de teste");
  ok(html.includes('id="btnAtualizarPedidos"') && html.includes("Atualizar pedidos")
     && html.includes("/api/ifood/atualizar-pedidos"),
     rotulo + ": botão Atualizar pedidos presente");
  ok(html.includes("Extrato geral de entregas") && html.includes("consultarExtratoGeral")
     && html.includes("/api/loja/extrato-geral?") && html.includes("emitirExtratoPdf")
     && html.includes("/api/loja/extrato-geral.pdf?"),
     rotulo + ": extrato geral consultável na tela com botão de PDF");
  ok(html.includes("Remover da fila (pedido preso)") && html.includes("encerrarPedidoPreso")
     && html.includes("/encerrar-preso"),
     rotulo + ": saída manual de emergência para pedido preso presente");
  const chamadas = [];
  const w = abrirPainel(html, chamadas);
  const d = w.document;
  await new Promise(r => setTimeout(r, 80));
  const est = estadoFake();
  est.pedidos[0].ifoodOrderId = "order-ui-1";
  est.pedidos[0].cancelamentoIfood = { status: "recusado", motivo: "Item indisponível",
    mensagem: "O iFood recusou o cancelamento. O pedido continua válido." };
  w.__estadoPosDespacho = est;
  await w.eval("recarregar()");
  ok(d.getElementById("pedidos").textContent.includes("Cancelamento recusado pelo iFood"),
     rotulo + ": banner de cancelamento recusado no card");
  // Seleção + texto digitado + rolagem sobrevivem ao refresh manual
  const caixa = d.querySelector('.selPedido[value="p2"]');
  caixa.checked = true; caixa.dispatchEvent(new w.Event("change", { bubbles: true }));
  d.getElementById("obs-p2").value = "sem cebola";
  let rolouPara = null;
  Object.defineProperty(w, "scrollY", { value: 420, configurable: true });
  w.scrollTo = (op) => { rolouPara = op?.top; };
  // Sem função de cancelar: logística não cancela (loja cancela no iFood)
  ok(!html.includes("abrirCancelamentoPedido") && !html.includes("motivos-cancelamento")
     && !d.getElementById("cancelarPedido"),
     rotulo + ": sem botão/modal/rota de cancelar pedido");
  ok(!/demonstra/i.test(html) && !html.includes("reiniciar"),
     rotulo + ": sem vestígio de demonstração");
  await w.eval("atualizarPedidos()");
  ok(chamadas.some(c => c.caminho === "/api/ifood/atualizar-pedidos")
     && /Atualizado às \d{2}:\d{2}/.test(d.getElementById("atualizadoPedidosEm").textContent)
     && d.getElementById("btnAtualizarPedidos").textContent === "Atualizar pedidos",
     rotulo + ": atualizar chama o servidor e mostra atualizado às HH:MM");
  ok(d.querySelector('.selPedido[value="p2"]').checked,
     rotulo + ": refresh preserva seleção");
  ok(d.getElementById("obs-p2").value === "sem cebola",
     rotulo + ": refresh preserva texto digitado");
  ok(html.includes("window.scrollTo({top:rolagem})")
     && (rolouPara === 420 || w.scrollY === 420),
     rotulo + ": refresh preserva rolagem");
  // Aba Despachados separada, com o motoboy identificado e retorno à fila
  const estDesp = estadoFake();
  estDesp.pedidos = [
    { ...pedido("p1", "1001"), status: "pronto" },
    { ...pedido("p7", "1007"), status: "despachado", motoboyId: "m1", valorRota: 7,
      despachadoEm: new Date().toISOString() },
    { ...pedido("p8", "1008"), status: "devolucao_pendente", motoboyId: "m2", valorRota: 9,
      despachadoEm: new Date().toISOString(),
      pagamentoRotaCancelada: { status: "pendente", valorRota: 9, motoboyId: "m2" } },
  ];
  estDesp.chatNaoLidas = 2;
  estDesp.chatNaoLidasPorMotoboy = { m1: 2 };
  w.eval(`estado = ${JSON.stringify(estDesp)}; render();`);
  ok(d.getElementById("pedidos").textContent.includes("#1001")
     && !d.getElementById("pedidos").textContent.includes("#1007"),
     rotulo + ": fila de Pedidos só mostra quem aguarda despacho");
  const despachados = d.getElementById("pedidosDespachados");
  ok(despachados.textContent.includes("#1007") && despachados.textContent.includes("Carlos")
     && despachados.textContent.includes("despachado às"),
     rotulo + ": Despachados identifica o motoboy e o horário");
  ok(despachados.textContent.includes("Cancelado — retornar à loja")
     && despachados.textContent.includes("Rafael"),
     rotulo + ": cancelado despachado permanece p/ devolução, com o motoboy");
  ok(despachados.textContent.includes("Retornar para a fila"),
     rotulo + ": botão de retornar pedido despachado");
  // Chat flutuante: bolinha vermelha, contatos ativos, conversa por contato
  ok(d.getElementById("chatFabBolinha").textContent === "2"
     && d.getElementById("chatFabBolinha").classList.contains("visivel"),
     rotulo + ": bolinha vermelha com não-lidas no botão flutuante");
  w.eval("alternarChatFlutuante()");
  ok(d.getElementById("chatContatos").textContent.includes("Carlos")
     && d.getElementById("chatContatos").textContent.includes("Rafael"),
     rotulo + ": chat abre lista de contatos (motoboys ativos)");
  w.eval("selecionarContatoChat('m1')");
  await new Promise(r => setTimeout(r, 20));
  ok(chamadas.some(c => c.caminho === "/api/chat/marcar-lido" && c.corpo.motoboyId === "m1"),
     rotulo + ": abrir conversa marca como lida");
  // Turnos configuráveis na tela de configurações
  w.eval("trocarAba('config'); render();");
  ok(d.getElementById("editorTurnos").textContent.includes("Manhã")
     && d.getElementById("editorTurnos").textContent.includes("Noite")
     && !!d.getElementById("turno-inicio-manha"),
     rotulo + ": editor de turnos (manhã/tarde/noite) presente");
  ok(d.getElementById("subTopo").textContent === "PAINEL DA LOJA",
     rotulo + ": topo é sempre o painel da loja (sem despachante)");
  w.close();
}

// Nenhum perfil cancela pelo RotaCerta (web e APK): só no painel do iFood.
for (const [rotulo, caminho] of comApk([
  ["web", join(raiz, "web", "motoboy.html")],
  ["apk", join(apkWww, "motoboy.html")],
])) {
  const html = readFileSync(caminho, "utf8");
  ok(!html.includes("motivos-cancelamento") && !html.includes("/cancelar"),
     rotulo + " motoboy: sem botão nem chamada de cancelamento");
}

// Estrutura HTML íntegra (refatoração etapas 1-2): CSS externo
// (tela + comum + ajustes, nesta ordem) e </head> antes do <body>.
for (const arq of ["painel.html", "motoboy.html", "plataforma.html"]) {
  const tela = arq.replace(".html", "");
  const bruto = readFileSyncBruto(join(raiz, "web", arq), "utf8");
  const ordem = [`href="${tela}/${tela}.css"`, 'href="comum/tokens.css"',
    'href="comum/base.css"', 'href="comum/componentes.css"', `href="${tela}/ajustes.css"`]
    .map((trecho) => bruto.indexOf(trecho));
  ok(!bruto.includes("<style>") && ordem.every((i) => i > -1)
     && ordem.every((v, i) => i === 0 || ordem[i - 1] < v)
     && bruto.indexOf("</head>") > -1 && bruto.indexOf("</head>") < bruto.indexOf("<body"),
     arq + " com estrutura head/CSS externo íntegra");
}

// XSS em data-args com nome/login: esc() sozinho não basta (o navegador
// decodifica &#39; antes do JS). Todas as telas usam escJs (JSON+esc).
for (const [rotulo, caminho] of comApk([
  ["web painel", join(raiz, "web", "painel.html")],
  ["web plataforma", join(raiz, "web", "plataforma.html")],
  ["apk painel", join(apkWww, "painel.html")],
])) {
  const html = readFileSync(caminho, "utf8");
  ok(html.includes("const escJs") && html.includes("escJs(")
     && !/esc\([^)]*\)\.replace/.test(html),
     rotulo + ": data-args com texto usa escJs, sem o padrão vulnerável");
  // Nome malicioso com aspas vira string JS inofensiva.
  const esc = s2 => String(s2 ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const escJs = s2 => esc(JSON.stringify(String(s2 ?? '')));
  const gerado = escJs("x');alert(1);//");
  ok(!gerado.includes("');") && gerado.includes("&quot;"),
     rotulo + ": escJs neutraliza aspas em nome malicioso");
}

// Lançamento manual: código do cliente opcional cadastrado pela loja
for (const [rotulo, caminho] of comApk([
  ["web painel", join(raiz, "web", "painel.html")],
  ["apk painel", join(apkWww, "painel.html")],
])) {
  const html = readFileSync(caminho, "utf8");
  ok(html.includes('id="npCodigoCliente"') && html.includes("codigoClienteEsperado"),
     rotulo + ": lançamento manual aceita código do cliente opcional");
}

// ===== Auditoria de frontend (só web; APK é cópia antiga, fora do escopo) =====
{
  console.log("Auditoria frontend (web):");
  const htmlPainel = readFileSync(join(raiz, "web", "painel.html"), "utf8");
  const htmlMoto = readFileSync(join(raiz, "web", "motoboy.html"), "utf8");
  const htmlPlat2 = readFileSync(join(raiz, "web", "plataforma.html"), "utf8");

  // D2: chat de acerto lê d.mensagens (topo), não d.extrato.mensagens
  ok(htmlMoto.includes("(d.mensagens||[])") && !htmlMoto.includes("extrato.mensagens"),
     "motoboy: chat de acerto usa d.mensagens do topo");
  // D3/D4: ficha e dados sensíveis no shape real do servidor
  ok(htmlPlat2.includes("const c = d.motoboy") && htmlPlat2.includes("v.ehLojaAtiva")
     && htmlPlat2.includes("f.historico.sessoesAtivas") && htmlPlat2.includes("f.historico.ultimoUsoEm")
     && !htmlPlat2.includes("d.ficha") && !htmlPlat2.includes("d.identificacao")
     && htmlPlat2.includes("const i = d.motoboy"),
     "plataforma: ficha {motoboy,vinculos,historico} e dados sensíveis {motoboy}");
  // Step-up senhaConfirmacao nas ações sensíveis
  ok((htmlPlat2.match(/senhaConfirmacao/g) || []).length >= 9
     && htmlPlat2.includes("para criar a loja") && htmlPlat2.includes("para criar o administrador")
     && htmlPlat2.includes("para redefinir a senha dele") && htmlPlat2.includes("para desativar o administrador")
     && htmlPlat2.includes("para resetar a senha dele") && htmlPlat2.includes("para trocar o telefone dele"),
     "plataforma: prompt de senha em criar loja/admin, redefinir/desativar admin, reset e telefone");
  ok(htmlPainel.includes("para desconectar o iFood") && htmlPainel.includes("para criar o usuário")
     && htmlPainel.includes("para resetar a senha") && htmlPainel.includes("/api/admin/expurgo")
     && htmlPainel.includes("senhaConfirmacao:senha"),
     "painel: prompt de senha em desconectar iFood, criar/resetar usuário e expurgo");
  // PDF extrato: filename do Content-Disposition + toast de erro
  ok(htmlPainel.includes("Content-Disposition") && htmlPainel.includes("nomeArquivo")
     && htmlPainel.includes("toast(e.message,true)"),
     "painel: PDF usa filename do Content-Disposition e erro em toast de erro");
  // v1.18: PDF/JSON no APK salvam em Downloads pela ponte nativa
  // (blob + a[download] é ignorado pelo WebView); web mantém download.
  ok(htmlPainel.includes("async function baixarArquivo")
     && htmlPainel.includes("window.RotaCertaNativo")
     && htmlPainel.includes("await baixarArquivo(blob, nome)")
     && htmlPainel.includes("PDF do extrato salvo em ")
     && htmlMoto.includes("async function baixarArquivo")
     && htmlMoto.includes("baixarArquivo(blob, 'rotacerta-meus-dados.json')")
     && htmlPainel.includes("baixarArquivo(blob, 'rotacerta-dados-da-loja.json')"),
     "v1.18: baixarArquivo comum (PDF + JSON) usa RotaCertaNativo quando presente");
  {
    const dom = new JSDOM(htmlPainel, {
      url: "http://localhost/painel.html", runScripts: "dangerously", pretendToBeVisual: true,
      beforeParse(window) {
        window.scrollTo = () => {};
        window.fetch = async () => ({ ok: false, status: 401,
          headers: { get: () => null }, json: async () => ({ erro: "sem sessão" }) });
      },
    });
    const w = dom.window;
    const chamadasNativas = [];
    w.RotaCertaNativo = {
      salvarArquivo: async (nome, base64, mime) => {
        chamadasNativas.push(["salvar", nome, base64, mime]);
        return { salvo: true, destino: "Downloads", nome };
      },
      compartilhar: async (nome, base64, mime) => {
        chamadasNativas.push(["compartilhar", nome, mime]);
        return { compartilhado: true };
      },
    };
    const promessaSalvar = w.eval(
      "baixarArquivo(new Blob(['%PDF-fake'], {type:'application/pdf'}), 'extrato-geral.pdf')");
    for (let i = 0; i < 50 && !w.document.getElementById("modalDialogo").hasAttribute("open"); i++)
      await new Promise(r => setTimeout(r, 10));
    w.document.getElementById("modalConfirmar").click(); // aceita compartilhar
    const salvo = await promessaSalvar;
    ok(salvo.destino === "Downloads"
       && chamadasNativas[0][0] === "salvar"
       && chamadasNativas[0][1] === "extrato-geral.pdf"
       && chamadasNativas[0][2] === Buffer.from("%PDF-fake").toString("base64")
       && chamadasNativas[0][3] === "application/pdf"
       && chamadasNativas[1][0] === "compartilhar",
       "v1.18 funcional: baixarArquivo salva base64 em Downloads e compartilha");
    // Falha nativa vira erro claro (não toast de sucesso mentiroso).
    w.RotaCertaNativo.salvarArquivo = async () => { throw new Error("sem espaço"); };
    let erro = "";
    try {
      await w.eval("baixarArquivo(new Blob(['x'], {type:'application/pdf'}), 'e.pdf')");
    } catch (e) { erro = e.message; }
    ok(erro.includes("Não consegui salvar o arquivo no celular") && erro.includes("sem espaço"),
       "v1.18 funcional: falha ao salvar vira erro claro");
    w.close();
  }
  // Login cruzado, chat, tema manual, notificações, endpoints novos
  ok(htmlPainel.includes("Este login é de motoboy") && htmlPainel.includes("aplicativo do motoboy"),
     "painel: motoboy logando no painel é orientado ao app do motoboy");
  ok(htmlMoto.includes("Sem loja ativa não dá para enviar") && htmlMoto.includes("chatVinculoId=''")
     && htmlMoto.includes("atualizarChatAcerto") && htmlPainel.includes("comPendencia(m)"),
     "chat: FAB sem loja orienta, vínculo limpa ao sair/recusar, acerto aberto atualiza, loja esconde desligado sem pendência");
  for (const [rotulo, html] of [["painel", htmlPainel], ["motoboy", htmlMoto], ["plataforma", htmlPlat2]]) {
    ok(html.includes('html[data-tema="escuro"]') && html.includes('html[data-tema="automatico"]')
       && !/@media \(prefers-color-scheme:dark\)\{\.[a-z]/.test(html),
       rotulo + ": cores do escuro em [data-tema=escuro] e automático via media (tema manual não quebra)");
  }
  ok(htmlPlat2.includes('data-tema-opcao="escuro"') && htmlPlat2.includes("function definirTema"),
     "plataforma: seletor de tema igual aos outros");
  ok(htmlMoto.includes("/api/motoboy/conta/editar") && htmlMoto.includes("/api/motoboy/conta/exportar")
     && htmlMoto.includes("exportarMeusDados") && htmlMoto.includes("editarConta"),
     "motoboy: editar placa/e-mail/endereço e exportar meus dados em Configurações");
  ok(htmlMoto.includes("Notification.requestPermission")
     && htmlPainel.includes("Notification.requestPermission")
     && htmlMoto.includes("Ativar notificações neste aparelho")
     && htmlPainel.includes("Ativar notificações neste aparelho"),
     "notificação web: permissão pedida em gesto do usuário (botão em Configurações)");
  ok(htmlMoto.includes('id="chatTexto" placeholder="mensagem para a loja" maxlength="500"')
     && htmlPainel.includes('maxlength="500"') && !htmlPainel.includes("logista"),
     "maxlength do chat (500) e 'lojista' corrigido");
  ok(htmlMoto.includes("{checked:el.checked}") && htmlMoto.includes("'checked' in v"),
     "motoboy: capturarCampos guarda checked (checkbox não desmarca no refresh)");

  // parseNumero funcional nos três arquivos
  for (const [rotulo, html] of [["painel", htmlPainel], ["motoboy", htmlMoto], ["plataforma", htmlPlat2]]) {
    const dom = new JSDOM(html, {
      url: "http://localhost/", runScripts: "dangerously", pretendToBeVisual: true,
      beforeParse(window) {
        window.scrollTo = () => {};
        window.fetch = async () => ({ ok: false, status: 401,
          headers: { get: () => null }, json: async () => ({ erro: "sem sessão" }) });
      },
    });
    const w = dom.window;
    const casos = w.eval(`[parseNumero('1.234,56'), parseNumero('80,50'),
      parseNumero('-15.819'), parseNumero('-15,819'), parseNumero('1.234.567'),
      parseNumero('abc'), parseNumero(''), parseNumero('1,2,3'), parseNumero('80.50')]`);
    ok(casos[0] === 1234.56 && casos[1] === 80.5 && casos[2] === -15.819
       && casos[3] === -15.819 && casos[4] === 1234567
       && Number.isNaN(casos[5]) && Number.isNaN(casos[6]) && Number.isNaN(casos[7])
       && casos[8] === 80.5,
       rotulo + ": parseNumero entende 1.234,56 / 80,50 / coordenada e rejeita inválido");
    w.close();
  }
}

  // v1.19: assinatura no admin, exportação de motoboys, loja pausada
  const htmlPlatV119 = readFileSync(join(raiz, "web", "plataforma.html"), "utf8");
  const htmlPainelV119 = readFileSync(join(raiz, "web", "painel.html"), "utf8");
  const htmlMotoV119 = readFileSync(join(raiz, "web", "motoboy.html"), "utf8");
  ok(htmlPlatV119.includes("Confirmar pagamento e renovar mês")
     && htmlPlatV119.includes("blocoAssinatura")
     && htmlPlatV119.includes("/assinatura/confirmar-pagamento")
     && htmlPlatV119.includes("Pausar serviço")
     && htmlPlatV119.includes("Pausar automaticamente se não renovar em 5 dias"),
     "v1.19 plataforma: confirmar pagamento e renovar mês é a ação principal, com pausa manual/automática");
  ok(htmlPlatV119.includes('data-acao="exportarMotoboys" data-args="\'pdf\'"')
     && htmlPlatV119.includes('data-acao="exportarMotoboys" data-args="\'xlsx\'"')
     && htmlPlatV119.includes("exportarCpfCompleto")
     && htmlPlatV119.includes("/api/plataforma/motoboys/exportar")
     && htmlPlatV119.includes("baixarArquivo"),
     "v1.19 plataforma: exportar motoboys PDF/Excel com CPF mascarado por padrão e download nativo");
  ok(htmlPainelV119.includes("avisoAssinatura")
     && htmlPainelV119.includes("Serviço pausado")
     && htmlPainelV119.includes("entrar em contato com o administrador"),
     "v1.19 painel: tela de serviço pausado e aviso de assinatura");
  ok(htmlMotoV119.includes("lojaPausada") && htmlMotoV119.includes("Serviço pausado"),
     "v1.19 motoboy: selo de loja pausada sem esconder extrato");

  // v1.20: card pausado legível, extrato de pagamentos, rotas por loja
  ok(!htmlPainelV119.includes("var(--superficie") && !htmlPainelV119.includes("var(--fundo)")
     && /class="u17" id="avisoAssinatura"/.test(htmlPainelV119) && htmlPainelV119.includes("background:var(--cartao);color:var(--texto)")
     && htmlPainelV119.split("Favor entrar em contato com o administrador do RotaCerta para reativar").length - 1 === 1,
     "v1.20 painel: card pausado com fundo do tema, texto legível e sem duplicar");
  ok(htmlPlatV119.includes("Extrato de pagamentos")
     && htmlPlatV119.includes('data-acao="exportarExtratoPagamentos" data-args="\'pdf\'"')
     && htmlPlatV119.includes('data-acao="exportarExtratoPagamentos" data-args="\'xlsx\'"')
     && htmlPlatV119.includes("/api/plataforma/pagamentos"),
     "v1.20 plataforma: extrato de pagamentos com filtro, total e PDF/Excel");
  ok(htmlPlatV119.includes("Lojas e rotas realizadas")
     && htmlPlatV119.includes("Rota realizada = entrega concluída")
     && htmlPlatV119.includes("/api/plataforma/rotas-por-loja")
     && htmlPlatV119.includes('value="30" selected'),
     "v1.20 plataforma: rotas por loja 30 dias com definição visível e total geral");
  ok(htmlMotoV119.includes("dados.lojaPausada")
     && htmlMotoV119.includes("concluir a rota já despachada"),
     "v1.20 motoboy: aviso de loja pausada sem esconder rota em andamento/extrato");

  // v1.21: refinamento visual consistente nas três superfícies
  for (const [rotuloV121, htmlV121] of [["painel", htmlPainelV119], ["motoboy", htmlMotoV119], ["plataforma", htmlPlatV119]]) {
    ok(htmlV121.includes("refinamento visual") && htmlV121.includes("--toque:44px")
       && htmlV121.includes("min-height:var(--toque)") && htmlV121.includes(".esqueleto")
       && htmlV121.includes("prefers-reduced-motion") && !htmlV121.includes("var(--superficie"),
       `v1.21 ${rotuloV121}: toque ≥44px, esqueleto de carregamento, movimento reduzido respeitado`);
  }

  // v1.22: cartão de rota (padrões de app de entregas, sem marca de terceiros)
  for (const [rotuloV122, htmlV122] of [["painel", htmlPainelV119], ["motoboy", htmlMotoV119], ["plataforma", htmlPlatV119]]) {
    ok(htmlV122.includes("cartão de rota") && htmlV122.includes("--acao:"),
       `v1.22 ${rotuloV122}: camada cartão de rota presente`);
  }
  ok(htmlMotoV119.includes('class="valor-rota"') && htmlMotoV119.includes("Valor da rota</small><b>${brl(p.valorRota)}")
     && htmlMotoV119.includes('class="etapas"') && htmlMotoV119.includes("Código do cliente</span>")
     && htmlMotoV119.includes(".detalhes-pedido .confirmar{position:sticky")
     && htmlMotoV119.includes("button.cheguei{min-height:66px"),
     "v1.22 motoboy: valor em destaque, etapas, barra de ação fixa e CHEGUEI grande");
  ok(!/ifood/i.test(htmlMotoV119.split("cartão de rota")[1].split("</style>")[0]),
     "v1.22 motoboy: nenhuma marca de terceiros na camada visual");


  // v1.23: sem botão manual de localização, sem quadradinho no Iniciar
  // rota, conta bloqueada + suporte, bloquear/desbloquear no admin.
  for (const [rotuloV123, caminhoV123] of comApk([
    ["web motoboy", join(raiz, "web", "motoboy.html")],
    ["apk motoboy", join(apkWww, "motoboy.html")],
  ])) {
    const htmlV123 = readFileSync(caminhoV123, "utf8");
    ok(!htmlV123.includes("Enviar minha localização")
       && !htmlV123.includes("enviarGps") && !htmlV123.includes("gpsAviso")
       && !htmlV123.includes("/api/meu/localizacao"),
       `v1.23 ${rotuloV123}: sem botão manual de enviar localização`);
    ok(htmlV123.includes("gpsAtual()") && htmlV123.includes("/cheguei"),
       `v1.23 ${rotuloV123}: GPS automático do CHEGUEI preservado`);
    ok(!htmlV123.includes('fill="currentColor"') && !htmlV123.includes("ICO.navegar"),
       `v1.23 ${rotuloV123}: Iniciar rota sem o quadradinho branco (ícone sólido removido)`);
    ok(htmlV123.includes('id="contaBloqueada"')
       && htmlV123.includes("Conta bloqueada")
       && htmlV123.includes("Enviar mensagem para o suporte")
       && htmlV123.includes("/api/suporte/mensagem")
       && htmlV123.includes("e.dados.contaBloqueada"),
       `v1.23 ${rotuloV123}: tela de conta bloqueada com mensagem ao suporte`);
  }
  {
    const htmlPlatV123 = readFileSync(join(raiz, "web", "plataforma.html"), "utf8");
    const htmlPainelV123 = readFileSync(join(raiz, "web", "painel.html"), "utf8");
    ok(!htmlPlatV123.includes('fill="currentColor"')
       && !htmlPainelV123.includes('fill="currentColor"'),
       "v1.23 painel/plataforma: nenhum ícone sólido tipo quadradinho");
    ok(htmlPlatV123.includes("Bloquear motoboy")
       && htmlPlatV123.includes("Desbloquear motoboy")
       && htmlPlatV123.includes("alternarBloqueioMotoboy")
       && htmlPlatV123.includes("Mensagens ao suporte")
       && htmlPlatV123.includes("/api/plataforma/suporte/mensagens"),
       "v1.23 plataforma: bloquear/desbloquear motoboy + mensagens ao suporte");
    // Comportamento: tela bloqueada aparece e envia a mensagem.
    const htmlMotoV123 = readFileSync(join(raiz, "web", "motoboy.html"), "utf8");
    const domV123 = new JSDOM(htmlMotoV123, {
      url: "http://localhost/motoboy.html", runScripts: "dangerously",
      pretendToBeVisual: true,
      beforeParse(window) {
        window.scrollTo = () => {};
        window.fetch = async () => ({ ok: false, status: 401,
          headers: { get: () => null },
          json: async () => ({ erro: "Faça login" }) });
      },
    });
    const w123 = domV123.window, d123 = w123.document;
    await new Promise(r => setTimeout(r, 30));
    w123.eval(`window.__suporte = [];
      api = async (caminho, metodo, corpo) => {
        window.__suporte.push({ caminho, corpo });
        return { mensagem: "Mensagem enviada ao suporte." };
      };
      mostrarContaBloqueada("Conta bloqueada. Teste.", "token-suporte-1");`);
    ok(d123.getElementById("contaBloqueada").style.display === "block"
       && d123.getElementById("login").style.display === "none"
       && d123.getElementById("contaBloqueadaTexto").textContent.includes("Conta bloqueada"),
       "v1.23 motoboy: tela de conta bloqueada substitui o login");
    d123.getElementById("suporteTexto").value = "Revisem meu bloqueio, por favor.";
    d123.getElementById("btnSuporte").click();
    await new Promise(r => setTimeout(r, 30));
    ok(w123.eval("window.__suporte.length") === 1
       && w123.eval("window.__suporte[0].caminho") === "/api/suporte/mensagem"
       && w123.eval("window.__suporte[0].corpo.suporteToken") === "token-suporte-1"
       && d123.getElementById("suporteRetorno").textContent.includes("Mensagem enviada"),
       "v1.23 motoboy: mensagem ao suporte enviada com o token do bloqueio");
  }

// ===== v1.24 Fase 1: selo 0 some (3 temas) + pedido manual D4 =====
{
  console.log("v1.24 (selo [hidden], pedido manual sem coordenada):");
  const dormir124 = ms => new Promise(r => setTimeout(r, ms));
  for (const [rotulo, arq, seloId] of [
    ["painel", join(raiz, "web", "painel.html"), "badgePedidos"],
    ["motoboy", join(raiz, "web", "motoboy.html"), "badgeEntregas"],
    ["plataforma", join(raiz, "web", "plataforma.html"), null],
  ]) {
    const html124 = readFileSync(arq, "utf8");
    ok(html124.includes("[hidden]{display:none!important}"),
       `v1.24 ${rotulo}: regra [hidden] presente`);
    const dom124 = new JSDOM(html124, {
      url: "http://localhost/", runScripts: "dangerously", pretendToBeVisual: true,
      beforeParse(window) {
        window.scrollTo = () => {};
        window.fetch = async () => ({ ok: false, status: 401,
          headers: { get: () => null }, json: async () => ({ erro: "Faça login" }) });
      },
    });
    const w124 = dom124.window, d124 = w124.document;
    await dormir124(30);
    let selo = seloId ? d124.getElementById(seloId) : null;
    if (!selo) { // plataforma não tem selo hoje: cria um igual p/ provar a regra
      selo = d124.createElement("span");
      selo.className = "badge"; selo.textContent = "0"; selo.hidden = true;
      d124.body.appendChild(selo);
    }
    for (const tema of ["claro", "escuro", "automatico"]) {
      d124.documentElement.dataset.tema = tema;
      selo.hidden = true; selo.textContent = "0";
      const escondido = w124.getComputedStyle(selo).display === "none";
      selo.hidden = false; selo.textContent = "3";
      const visivel = w124.getComputedStyle(selo).display !== "none";
      ok(escondido && visivel,
         `v1.24 ${rotulo} tema ${tema}: selo 0 some, selo >0 aparece`);
    }
    w124.close();
  }
  // Pedido manual: sem coordenada recusa com aviso e não chama a API;
  // com coordenada digitada lança a marcada e limpa p/ o próximo.
  const chamadas124 = [];
  const wManual = abrirPainel(readFileSync(join(raiz, "web", "painel.html"), "utf8"), chamadas124);
  const dManual = wManual.document;
  await dormir124(30);
  dManual.getElementById("npCodigo").value = "2401";
  dManual.getElementById("npCliente").value = "Cliente Teste";
  ok(dManual.getElementById("npLat").value === ""
     && dManual.getElementById("npLng").value === "",
     "v1.24 manual: latitude/longitude nascem vazias (placeholder é exemplo)");
  await wManual.eval("lancarManual()");
  ok(!chamadas124.some(c => c.caminho === "/api/pedidos")
     && dManual.getElementById("toast").textContent.includes("sem coordenada marcada"),
     "v1.24 manual: sem coordenada marcada recusa com aviso, sem chamar a API");
  dManual.getElementById("npLat").value = "-15,830";
  dManual.getElementById("npLng").value = "-48,120";
  await wManual.eval("lancarManual()");
  await dormir124(30);
  const lancamento = chamadas124.find(c => c.caminho === "/api/pedidos");
  ok(lancamento && Math.abs(lancamento.corpo.lat - -15.83) < 0.001
     && Math.abs(lancamento.corpo.lng - -48.12) < 0.001
     && dManual.getElementById("npLat").value === ""
     && dManual.getElementById("npLng").value === "",
     "v1.24 manual: marcando salva a coordenada marcada e limpa p/ o próximo");
  wManual.close();
}

// ===== v1.26 Fase 5: abas curtas 390px, cabeçalho compacto, contraste =====
{
  console.log("v1.26 (Fase 5 layout):");
  const painel126 = readFileSync(join(raiz, "web", "painel.html"), "utf8");
  const abas126 = [...painel126.matchAll(/data-aba-btn="[^"]+"/g)];
  ok(abas126.length === 7, "v1.26 painel: 7 abas");
  ok(painel126.includes("Ajustes</button>") && painel126.includes("Em rota")
     && painel126.includes("Valores") && painel126.includes("Extrato"),
     "v1.26 painel: rótulos curtos nas abas (Ajustes/Em rota/Valores/Extrato)");
  ok(painel126.includes("nav.abas button{flex:1 1 0;min-width:0"),
     "v1.26 painel: 7 abas dividem 390px sem cortar (flex 1 1 0)");
  const topo126 = painel126.slice(painel126.indexOf('<header class="topo"'),
    painel126.indexOf("</header>"));
  ok(!topo126.includes("sair()") && painel126.includes("<h3>Sessão</h3>"),
     "v1.26 painel: Sair fora do topo, em Ajustes");
  ok(painel126.includes("#lojaInfo,#euInfo{white-space:nowrap"),
     "v1.26 painel: status do topo em 1 linha");
  ok(painel126.includes("padding:14px 92px 14px 16px"),
     "v1.29 painel: reserva do chat na cascata (shorthand não anula)");
  // Contraste numérico (WCAG) texto/papel nos temas claro e escuro,
  // a partir das variáveis reais do CSS.
  const luminancia = (hex) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const contraste = (a, b) => {
    const [l1, l2] = [luminancia(a), luminancia(b)].sort((x, y) => y - x);
    return (l1 + 0.05) / (l2 + 0.05);
  };
  for (const [arq, rotulo] of [["painel.html", "painel"], ["motoboy.html", "motoboy"],
                               ["plataforma.html", "plataforma"]]) {
    const html126 = readFileSync(join(raiz, "web", arq), "utf8");
    const claro = html126.match(/html\[data-tema="claro"\]\{--papel:(#[0-9a-f]{6});--cartao:(#[0-9a-f]{6});--linha:#[0-9a-f]{6};--texto:(#[0-9a-f]{6})/i);
    const escuro = html126.match(/html\[data-tema="escuro"\]\{--papel:(#[0-9a-f]{6});--cartao:(#[0-9a-f]{6});--linha:#[0-9a-f]{6};--texto:(#[0-9a-f]{6})/i);
    ok(Boolean(claro && escuro), `v1.26 ${rotulo}: variáveis claro/escuro presentes`);
    if (claro && escuro) {
      const cClaro = contraste(claro[3], claro[2]);
      const cEscuro = contraste(escuro[3], escuro[2]);
      ok(cClaro >= 4.5 && cEscuro >= 4.5,
         `v1.26 ${rotulo}: contraste texto/cartão claro ${cClaro.toFixed(2)}:1 escuro ${cEscuro.toFixed(2)}:1 (>= 4.5)`);
    }
    ok(html126.includes("button.mini{min-height:44px")
       && !html126.includes("min-height:38px"),
       `v1.26 ${rotulo}: botões mini >= 44px`);
  }
  const plat126 = readFileSync(join(raiz, "web", "plataforma.html"), "utf8");
  ok(plat126.indexOf("<h2>Aparência</h2>") > plat126.indexOf("<h2>Motoboys"),
     "v1.26 plataforma: Aparência no fim");
  ok(plat126.includes('placeholder="Buscar…"')
     && !plat126.includes('placeholder="Buscar por nome'),
     "v1.26 plataforma: placeholder de busca curto");
  const moto126 = readFileSync(join(raiz, "web", "motoboy.html"), "utf8");
  ok(moto126.includes("Ajustes</button>") && moto126.includes("limite=50"),
     "v1.26 motoboy: aba Ajustes + extrato paginado");
}


// ===== v1.28: modal próprio (UI-01), abas da plataforma (UI-02), trava de label (UI-04) =====
{
  console.log("v1.28 (modal <dialog>, abas plataforma, label/aria):");
  const dormir128 = ms => new Promise(r => setTimeout(r, ms));
  const plat128 = readFileSync(join(raiz, "web", "plataforma.html"), "utf8");
  const moto128 = readFileSync(join(raiz, "web", "motoboy.html"), "utf8");
  // UI-01 plataforma: os 14 prompts de senha viraram modal mascarado
  ok((plat128.match(/await pedirSenhaModal\(/g) || []).length === 14
     && !plat128.includes("const senha = prompt(")
     && plat128.includes('<dialog id="modalDialogo"')
     && plat128.includes('id="modalCampo" type="password" autocomplete="current-password"'),
     "v1.28 plataforma: 14 senhas no modal <dialog> mascarado, nenhum prompt de senha");
  // UI-01 motoboy: os 4 diálogos nativos migrados, zero nativo restante
  ok((moto128.match(/await confirmarModal\(/g) || []).length === 3
     && (moto128.match(/await pedirSenhaModal\(/g) || []).length === 1
     && !/prompt\('|confirm\('|alert\(/.test(moto128),
     "v1.28 motoboy: 4 diálogos no modal próprio, nenhum prompt/confirm/alert nativo");
  // UI-02: 6 abas, 8 seções, selo de suporte, grade sem corte no celular
  ok((plat128.match(/data-aba-btn="/g) || []).length === 6
     && (plat128.match(/<section class="bloco[^"]*"[^>]*data-aba="/g) || []).length === 8
     && plat128.includes('id="badgeSuporte"')
     && plat128.includes("nav.abas.abas-plataforma{grid-template-columns:repeat(3,minmax(0,1fr))")
     && plat128.includes("nav.abas.abas-plataforma button{min-width:0;min-height:50px"),
     "v1.28 plataforma: 6 abas/8 seções, selo Suporte, grade 3 colunas >=50px sem aba cortada");
  // UI-04 trava: todo controle estático (input/select/textarea/button)
  // com label associado/envolvente, aria-label/labelledby ou texto (botão).
  for (const arq of ["painel.html", "motoboy.html", "plataforma.html"]) {
    const dom128 = new JSDOM(readFileSync(join(raiz, "web", arq), "utf8"));
    const d128 = dom128.window.document;
    const controles = [...d128.querySelectorAll("input,select,textarea,button")]
      .filter(el => el.type !== "hidden");
    const orfaos = controles.filter(el => !(
      (el.id && d128.querySelector(`label[for="${el.id}"]`))
      || el.closest("label") || el.getAttribute("aria-label")
      || el.getAttribute("aria-labelledby")
      || (el.tagName === "BUTTON" && el.textContent.trim())));
    ok(orfaos.length === 0,
       `v1.28 ${arq}: ${controles.length} controles estáticos, 0 sem label/aria`
       + (orfaos.length ? " (órfãos: " + orfaos.map(e => e.tagName + "#" + e.id).join(",") + ")" : ""));
    dom128.window.close();
  }
  // Funcional plataforma: senha mascarada, Enter confirma, campo limpa;
  // Cancelar e Esc resolvem null sem efeito; abas trocam; selo atualiza.
  const domPlat128 = new JSDOM(plat128, {
    url: "http://localhost/plataforma", runScripts: "dangerously", pretendToBeVisual: true,
    beforeParse(window) {
      window.scrollTo = () => {};
      window.fetch = async (caminho) => {
        let corpo = { erro: "Faça login" }, status = 401;
        if (String(caminho).includes("/api/plataforma/suporte/mensagens")) {
          status = 200;
          corpo = { naoLidas: 2, mensagens: [
            { id: "s1", contaMotoboyId: "c1", nome: "Motoboy Teste", telefone: "61999990000",
              texto: "revisem minha conta", criadaEm: "2026-12-24T12:00:00.000Z",
              contaBloqueada: true, lidaEm: null },
            { id: "s2", contaMotoboyId: "c1", nome: "Motoboy Teste", telefone: "61999990000",
              texto: "segunda mensagem", criadaEm: "2026-12-24T12:05:00.000Z",
              contaBloqueada: true, lidaEm: null },
          ] };
        }
        return { ok: status === 200, status, headers: { get: () => null },
                 json: async () => corpo };
      };
    },
  });
  const wP = domPlat128.window, dP = wP.document;
  await dormir128(40);
  const promessaSenha = wP.eval("pedirSenhaModal('Confirme sua senha da plataforma:')");
  await dormir128(10);
  const campoSenha = dP.getElementById("modalCampo");
  ok(dP.getElementById("modalDialogo").hasAttribute("open")
     && campoSenha.type === "password"
     && campoSenha.autocomplete === "current-password"
     && dP.activeElement === campoSenha,
     "v1.28 modal plataforma: abre mascarado, autocomplete certo, foco no campo");
  campoSenha.value = "segredo-de-teste";
  campoSenha.dispatchEvent(new wP.KeyboardEvent("keydown",
    { key: "Enter", bubbles: true, cancelable: true }));
  ok((await promessaSenha) === "segredo-de-teste" && campoSenha.value === ""
     && !dP.getElementById("modalDialogo").hasAttribute("open"),
     "v1.28 modal plataforma: Enter confirma, campo apagado ao fechar");
  const promessaCancelar = wP.eval("pedirSenhaModal('Confirme:')");
  await dormir128(10);
  dP.getElementById("modalCampo").value = "nao-vai";
  dP.getElementById("modalCancelar").click();
  ok((await promessaCancelar) === null && dP.getElementById("modalCampo").value === "",
     "v1.28 modal plataforma: Cancelar resolve null e apaga a senha");
  const promessaEsc = wP.eval("pedirSenhaModal('Confirme:')");
  await dormir128(10);
  dP.getElementById("modalDialogo").dispatchEvent(new wP.KeyboardEvent("keydown",
    { key: "Escape", bubbles: true, cancelable: true }));
  ok((await promessaEsc) === null, "v1.28 modal plataforma: Esc cancela sem efeito");
  wP.eval("trocarAba('suporte')");
  const secoesAtivas = [...dP.querySelectorAll("section.bloco[data-aba].ativa")];
  ok(secoesAtivas.length === 1 && secoesAtivas[0].dataset.aba === "suporte"
     && dP.querySelector('[data-aba-btn="suporte"]').getAttribute("aria-selected") === "true"
     && dP.querySelector('[data-aba-btn="lojas"]').getAttribute("aria-selected") === "false",
     "v1.28 abas plataforma: Suporte a um toque, só a seção ativa aparece");
  wP.eval("trocarAba('ajustes')");
  ok([...dP.querySelectorAll("section.bloco[data-aba].ativa")].length === 3,
     "v1.28 abas plataforma: Ajustes reúne Minha senha + Aparência + Sessão");
  await wP.eval("carregarMensagensSuporte()");
  const selo128 = dP.getElementById("badgeSuporte");
  ok(selo128.hidden === false && selo128.textContent === "2",
     "v1.28 abas plataforma: selo de não lidas do Suporte = 2");
  for (const tema of ["claro", "escuro", "automatico"]) {
    dP.documentElement.dataset.tema = tema;
    ok(plat128.includes(`html[data-tema="${tema}"]`) || tema === "automatico",
       `v1.28 plataforma tema ${tema}: variáveis do tema presentes p/ modal/abas`);
  }
  wP.close();
  // Funcional motoboy: destrutiva foca Cancelar; cancelar não sai da loja.
  const domMoto128 = new JSDOM(moto128, {
    url: "http://localhost/motoboy.html", runScripts: "dangerously", pretendToBeVisual: true,
    beforeParse(window) {
      window.scrollTo = () => {};
      window.fetch = async () => ({ ok: false, status: 401,
        headers: { get: () => null }, json: async () => ({ erro: "Faça login" }) });
    },
  });
  const wM = domMoto128.window, dM = wM.document;
  await dormir128(40);
  const promessaMoto = wM.eval(
    "confirmarModal('Sair da loja?', {perigo:true, focoCancelar:true, textoConfirmar:'Sair'})");
  await dormir128(10);
  ok(dM.activeElement === dM.getElementById("modalCancelar"),
     "v1.28 modal motoboy: destrutiva com foco inicial em Cancelar");
  dM.getElementById("modalCancelar").click();
  ok((await promessaMoto) === false, "v1.28 modal motoboy: Cancelar resolve false");
  wM.close();
}


// ===== v1.28 LGPD/Termos: banner de aceite painel+motoboy =====
{
  console.log("v1.28 LGPD (aceite Termos/Privacidade):");
  const dormirL = ms => new Promise(r => setTimeout(r, ms));
  const painelL = readFileSync(join(raiz, "web", "painel.html"), "utf8");
  const motoL = readFileSync(join(raiz, "web", "motoboy.html"), "utf8");
  for (const [nome, html] of [["painel", painelL], ["motoboy", motoL]]) {
    ok(html.includes('id="aceiteDocumentos"')
       && html.includes('id="aceiteDocsCheck"')
       && !/id="aceiteDocsCheck"[^>]*\schecked[\s>]/.test(html)
       && html.includes('id="btnAceitarDocs" disabled')
       && html.includes('href="/termos"') && html.includes('href="/privacidade"')
       && html.includes("renderAceiteDocumentos()")
       && html.includes("'/api/aceite-documentos'"),
       `v1.28 LGPD ${nome}: banner com links, checkbox não pré-marcado, botão travado até marcar`);
  }
  ok(painelL.includes('id="cadAceiteDocs"')
     && painelL.includes("aceiteDocumentos:true, versaoDocumentos: await versaoDocumentosAtual()"),
     "v1.28 LGPD painel: cadastro de loja exige aceite e envia a versão vigente");
  ok((motoL.match(/versaoDocumentos: await versaoDocumentosAtual\(\)/g) || []).length === 2,
     "v1.28 LGPD motoboy: cadastro e completar identificação enviam a versão vigente");
  // Funcional motoboy: banner aparece sem aceite, marcar destrava, adiar esconde.
  const domL = new JSDOM(motoL, {
    url: "http://localhost/motoboy.html", runScripts: "dangerously", pretendToBeVisual: true,
    beforeParse(window) {
      window.scrollTo = () => {};
      window.fetch = async () => ({ ok: false, status: 401,
        headers: { get: () => null }, json: async () => ({ erro: "Faça login" }) });
    },
  });
  const wL = domL.window, dL = wL.document;
  await dormirL(40);
  wL.eval("dados = { documentosLegais: { aceito: false, versao: '2026-12-29-v4' } }; renderAceiteDocumentos();");
  ok(dL.getElementById("aceiteDocumentos").style.display === "block"
     && dL.getElementById("aceiteVersao").textContent.includes("2026-12-29-v4")
     && dL.getElementById("btnAceitarDocs").disabled === true,
     "v1.28 LGPD motoboy: banner visível sem aceite, botão desabilitado");
  const checkL = dL.getElementById("aceiteDocsCheck");
  checkL.checked = true;
  checkL.dispatchEvent(new wL.Event("change", { bubbles: true }));
  ok(dL.getElementById("btnAceitarDocs").disabled === false,
     "v1.28 LGPD motoboy: marcar o checkbox destrava o aceite");
  wL.eval("adiarAceiteDocumentos()");
  ok(dL.getElementById("aceiteDocumentos").style.display === "none",
     "v1.28 LGPD motoboy: 'Agora não' esconde sem apagar extrato/saldo");
  for (const tema of ["claro", "escuro", "automatico"]) {
    dL.documentElement.dataset.tema = tema;
    ok(motoL.includes(`html[data-tema="${tema}"]`) || tema === "automatico",
       `v1.28 LGPD motoboy tema ${tema}: variáveis do tema p/ banner`);
  }
  wL.close();
}


// ===== v1.29 auditorias Claude: checkbox, cabeçalho, turnos, legal =====
{
  console.log("v1.29 (checkbox/cabeçalho/turnos/legal/divergência):");
  const painel29 = readFileSync(join(raiz, "web", "painel.html"), "utf8");
  const moto29 = readFileSync(join(raiz, "web", "motoboy.html"), "utf8");
  const plat29 = readFileSync(join(raiz, "web", "plataforma.html"), "utf8");
  for (const [nome, html] of [["painel", painel29], ["motoboy", moto29], ["plataforma", plat29]]) {
    ok(html.includes(".manter-conectado input{width:22px")
       && html.includes("#login .manter-conectado input{width:22px"),
       `U1 ${nome}: checkbox 22px também dentro do #login (especificidade)`);
    ok(html.includes(".btn-topo{white-space:nowrap")
       && html.includes("#quem{white-space:nowrap;overflow:hidden;text-overflow:ellipsis"),
       `v1.29 G ${nome}: cabeçalho sem sobreposição (nowrap/ellipsis)`);
  }
  ok(painel29.includes('id="avisoLacunaTurnos"') && painel29.includes("avisoLacunaTurnos()")
     && painel29.includes("sem diária"),
     "v1.29 N13 painel: aviso de lacuna de turnos (23:59-06:00)");
  ok(plat29.includes('id="avisoIdentificacaoLegal"')
     && plat29.includes("identificacaoPendente"),
     "v1.29 E plataforma: aviso de identificação legal pendente");
  ok(painel29.includes("x.divergencia") && painel29.includes("valorDeclarado")
     && moto29.includes("x.divergencia") && moto29.includes("valorEsperado"),
     "v1.29 D/N2: divergência esperado x declarado visível loja e motoboy");
}


// ===== v1.30 auditoria externa: modal painel, U1/U2/U3/U4 =====
{
  console.log("v1.30 (modal painel/U1/U2/U3/U4):");
  const dormir130 = ms => new Promise(r => setTimeout(r, ms));
  const painel130 = readFileSync(join(raiz, "web", "painel.html"), "utf8");
  const moto130 = readFileSync(join(raiz, "web", "motoboy.html"), "utf8");
  const plat130 = readFileSync(join(raiz, "web", "plataforma.html"), "utf8");
  for (const [nome, html] of [["painel", painel130], ["motoboy", moto130], ["plataforma", plat130]]) {
    ok(!/(?<![\w.])prompt\(/.test(html) && !/(?<![\w.])confirm\(/.test(html)
       && !/(?<![\w.])alert\(/.test(html),
       `S2 ${nome}: zero diálogo nativo`);
    ok(html.includes("#login .manter-conectado input{width:22px;height:22px"),
       `U1 ${nome}: checkbox do login em 22px`);
  }
  ok(painel130.includes("header.topo{flex-wrap:wrap}")
     && painel130.includes("#lojaInfo{order:5;flex-basis:100%;max-width:100%}")
     && !painel130.includes("header.topo{flex-wrap:wrap!important}"),
     "U2 painel: cabeçalho celular em 2 linhas sem !important novo");
  ok(!painel130.includes("Render") && !painel130.includes("IFOOD_")
     && painel130.includes("Conectar loja ao iFood")
     && painel130.includes("Diagnóstico da integração"),
     "U4 painel: sem infra p/ lojista, conectar/diagnóstico ficam");

  // Funcional painel: senha mascarada + cancelar apaga; escolha por
  // opções (confirmar travado até escolher); motivo em campo texto;
  // destrutiva foca Cancelar; barra de despacho só com seleção.
  const chamadas130 = [];
  const w130 = abrirPainel(painel130, chamadas130);
  const d130 = w130.document;
  await dormir130(40);
  const promSenha130 = w130.eval("pedirSenhaModal('Confirme sua senha:')");
  await dormir130(10);
  ok(d130.getElementById("modalCampo").type === "password"
     && d130.activeElement === d130.getElementById("modalCampo"),
     "S2 painel modal: senha mascarada com foco no campo");
  d130.getElementById("modalCampo").value = "nao-vai";
  d130.getElementById("modalCancelar").click();
  ok((await promSenha130) === null && d130.getElementById("modalCampo").value === "",
     "S2 painel modal: Cancelar resolve null e apaga a senha");
  const promEscolha130 = w130.eval(`escolherModal('Pedido não devolvido. Escolha o desconto:',
    [{valor:'1',rotulo:'1 = não descontar do motoboy'},
     {valor:'2',rotulo:'2 = descontar metade'},
     {valor:'3',rotulo:'3 = descontar o valor total'}],
    {titulo:'Pedido não devolvido'})`);
  await dormir130(10);
  const radios130 = [...d130.querySelectorAll('input[name="modalEscolha"]')];
  ok(radios130.length === 3 && d130.getElementById("modalConfirmar").disabled === true,
     "S2 painel escolha: 3 opções, confirmar travado até escolher");
  radios130[1].click();
  ok(d130.getElementById("modalConfirmar").disabled === false,
     "S2 painel escolha: escolher destrava o confirmar");
  d130.getElementById("modalConfirmar").click();
  ok((await promEscolha130) === "2", "S2 painel escolha: resolve a opção 2 (metade)");
  const promMotivo130 = w130.eval(
    "pedirTextoModal('Motivo (fica registrado):', {rotuloCampo:'Motivo'})");
  await dormir130(10);
  ok(d130.getElementById("modalCampo").type === "text",
     "S2 painel motivo: campo de texto próprio");
  d130.getElementById("modalCampo").value = "conferência de cadastro";
  d130.getElementById("modalConfirmar").click();
  ok((await promMotivo130) === "conferência de cadastro",
     "S2 painel motivo: resolve o texto digitado");
  const promDestrutiva130 = w130.eval(
    "confirmarModal('Desligar vínculo?', {perigo:true, focoCancelar:true, textoConfirmar:'Desligar'})");
  await dormir130(10);
  ok(d130.activeElement === d130.getElementById("modalCancelar"),
     "S2 painel destrutiva: foco inicial em Cancelar");
  d130.getElementById("modalDialogo").dispatchEvent(new w130.KeyboardEvent("keydown",
    { key: "Escape", bubbles: true, cancelable: true }));
  ok((await promDestrutiva130) === false, "S2 painel destrutiva: Esc cancela sem efeito");
  // U3 funcional: barra escondida sem seleção, aparece ao selecionar.
  w130.eval(`estado = ${JSON.stringify(estadoFake())}; render();`);
  await dormir130(20);
  ok(d130.getElementById("barraDespacho").hidden === true,
     "U3 painel: barra de despacho escondida sem seleção (fila inteira visível)");
  w130.eval("alternarSelecao('p1', true)");
  ok(d130.getElementById("barraDespacho").hidden === false
     && d130.getElementById("contagemSelecao").textContent.includes("1 selecionado"),
     "U3 painel: selecionar mostra a barra com a contagem");
  w130.eval("alternarSelecao('p1', false)");
  ok(d130.getElementById("barraDespacho").hidden === true,
     "U3 painel: desselecionar tudo esconde a barra de novo");
  w130.close();
}

// ---- v1.31 refatoração etapa 0: travas estruturais (o jsdom não mede
// layout; estas regras são o que dá para travar sem navegador real) ----
{
  const telas131 = ["painel.html", "motoboy.html", "plataforma.html"].map(
    (t) => [t, readFileSync(join(raiz, "web", t), "utf8")]);
  for (const [nome, html] of telas131) {
    // Checkbox do login pequeno (U1 não pode regredir na limpeza de CSS).
    ok(/#login \.manter-conectado input\{width:(\d+)px/.test(html)
       && Number(html.match(/#login \.manter-conectado input\{width:(\d+)px/)[1]) <= 30,
       `v1.31 ${nome}: checkbox do login <= 30px por regra CSS`);
    // Nenhum !important novo além do teto da v1.30 (só desce).
    const tetoImp = { "painel.html": 8, "motoboy.html": 6, "plataforma.html": 7 }[nome];
    ok((html.match(/!important/g) || []).length <= tetoImp,
       `v1.31 ${nome}: !important não subiu`);
    // Tema sem flash continua antes do CSS (ordem de pintura).
    ok(html.indexOf("tema sem flash") < html.indexOf("<style>"),
       `v1.31 ${nome}: tema aplicado antes do CSS pintar`);
  }
  const painel131 = telas131[0][1];
  ok(/header\.topo\{[^}]*flex-wrap:wrap/.test(painel131)
     || /@media\(max-width:760px\)\{\s*header\.topo\{flex-wrap:wrap\}/.test(painel131),
     "v1.31 painel: cabeçalho com flex-wrap (U2 não regride)");
}

// ---- v1.45 revisao Marina/Livia: regressoes da refatoracao ----
{
  const bruto = (t) => readFileSync(join(raiz, "web", t), "utf8");
  for (const nome of ["painel.html", "motoboy.html", "plataforma.html"]) {
    const html = bruto(nome);
    // Atributo duplicado numa tag e descartado pelo HTML (dialog).
    const duplicado = [...html.matchAll(/<([a-z]+)([^>]*)>/g)].some((m) => {
      const attrs = [...m[2].matchAll(/\s([a-z-]+)=/g)].map((a) => a[1]);
      return new Set(attrs).size !== attrs.length;
    });
    ok(!duplicado, `v1.45 ${nome}: nenhum atributo duplicado em tag`);
  }
  const painelJs = bruto("painel/painel.js");
  ok(painelJs.includes("btnDesconectar.style.display =")
     && painelJs.includes("? 'inline-block' : 'none'"),
     "v1.45 painel: Desconectar iFood mostra com display explicito (u4)");
  ok(painelJs.includes("$('chatVoltar').style.display = 'inline-block'"),
     "v1.45 painel: voltar do chat mostra com display explicito (u4)");
  const modalJs = bruto("comum/modal.js");
  ok(modalJs.includes("addEventListener('cancel'") && modalJs.includes("addEventListener('click', modalCliqueFundo)"),
     "v1.45 modal: cancel e clique no fundo com listeners proprios");
}

console.log(`\nUI: ${passou} passaram, ${falhou} falharam` + (puladosApk ? `, ${puladosApk} seções do APK puladas (repo irmão ausente)` : ""));
process.exit(falhou ? 1 : 0);

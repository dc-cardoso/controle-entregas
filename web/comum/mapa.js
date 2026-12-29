/* ===== Mapa moderno gratuito (v1.46): MapLibre GL local + OpenFreeMap =====
   Substitui Leaflet + tiles raster do OpenStreetMap, que respondiam
   403 "access blocked" porque o servidor manda Referrer-Policy:
   no-referrer e o tile.openstreetmap.org recusa requisição sem
   referrer. O OpenFreeMap serve tiles vetoriais sem chave, sem custo
   e sem exigir referrer — a política de privacidade fica intacta.
   Estilo claro "liberty" e escuro "fiord", acompanhando o tema do
   app. Biblioteca servida localmente (web/vendor, build CSP com
   worker próprio: nenhum blob:, nenhum CDN de script).
   Atribuição obrigatória das licenças fica visível no mapa. */
const ESTILOS_MAPA = {
  claro: 'https://tiles.openfreemap.org/styles/liberty',
  escuro: 'https://tiles.openfreemap.org/styles/fiord',
};
const ATRIBUICAO_MAPA = '© <a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a>'
  + ' © <a href="https://www.openmaptiles.org" target="_blank" rel="noopener">OpenMapTiles</a>'
  + ' © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';
if (typeof maplibregl !== 'undefined' && maplibregl.setWorkerUrl) {
  // Worker local (build CSP): sem isto o MapLibre criaria worker via
  // blob:, que o CSP fechado recusa. Caminho relativo à tela: vale na
  // web e no www do APK.
  try { maplibregl.setWorkerUrl(new URL('vendor/maplibre-gl-worker-4.7.1.js', document.baseURI).href); }
  catch (e) { /* sem worker o mapa cai no fallback manual */ }
}
function mapaTemaEscuro() {
  const t = document.documentElement.dataset.tema;
  if (t === 'escuro') return true;
  if (t === 'claro') return false;
  return !!(window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
}
function estiloMapaAtual() { return mapaTemaEscuro() ? ESTILOS_MAPA.escuro : ESTILOS_MAPA.claro; }

/* Cria um mapa MapLibre no elemento, já com atribuição e troca de
   estilo quando o tema muda. aoTrocarEstilo roda após cada style.load
   (camadas próprias precisam ser readicionadas: setStyle as apaga).
   Devolve null se a biblioteca/WebGL não estiver disponível. */
function criarMapaBase(el, opcoes) {
  if (typeof maplibregl === 'undefined') return null;
  let mapa;
  try {
    mapa = new maplibregl.Map({
      container: el,
      style: estiloMapaAtual(),
      center: [opcoes.centro.lng, opcoes.centro.lat],
      zoom: opcoes.zoom || 15,
      maxZoom: 19,
      attributionControl: { compact: true, customAttribution: ATRIBUICAO_MAPA },
      // Sem rotação/inclinação: mapa de loja é plano e previsível no toque.
      dragRotate: false, pitchWithRotate: false, touchPitch: false,
    });
  } catch (e) { return null; }
  mapa.touchZoomRotate.disableRotation();
  mapa.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  let estiloAtual = estiloMapaAtual();
  const aplicarTema = () => {
    const novo = estiloMapaAtual();
    if (novo !== estiloAtual) { estiloAtual = novo; mapa.setStyle(novo); }
  };
  new MutationObserver(aplicarTema)
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-tema'] });
  if (window.matchMedia) {
    const mq = matchMedia('(prefers-color-scheme: dark)');
    if (mq.addEventListener) mq.addEventListener('change', aplicarTema);
  }
  if (opcoes.aoCarregarEstilo) mapa.on('style.load', opcoes.aoCarregarEstilo);
  if (opcoes.aoErro) mapa.on('error', opcoes.aoErro);
  return mapa;
}

/* Polígono GeoJSON aproximando um círculo de raioKm em volta do ponto
   (64 lados: visualmente redondo em qualquer zoom de loja). */
function poligonoCirculo(lat, lng, raioKm) {
  const pontos = [];
  const dLat = raioKm / 110.574;
  const dLng = raioKm / (111.320 * Math.cos(lat * Math.PI / 180));
  for (let i = 0; i <= 64; i++) {
    const a = (i / 64) * 2 * Math.PI;
    pontos.push([lng + dLng * Math.cos(a), lat + dLat * Math.sin(a)]);
  }
  return { type: 'Polygon', coordinates: [pontos] };
}
function limitesCirculo(lat, lng, raioKm) {
  const dLat = raioKm / 110.574;
  const dLng = raioKm / (111.320 * Math.cos(lat * Math.PI / 180));
  return [[lng - dLng, lat - dLat], [lng + dLng, lat + dLat]];
}

/* ===== Seletor de localização da loja (painel e plataforma) =====
   Pin central — arrastar o mapa move o ponto, tocar no mapa
   posiciona, o pin também pode ser arrastado. Latitude/longitude
   atualizam ao vivo e continuam editáveis (ajuste fino move o pin).
   Sem internet/biblioteca, os campos manuais continuam funcionando. */
const CENTRO_PADRAO_LOJA = { lat: -15.819, lng: -48.108 }; // Ceilândia/DF
const formatarCoordenada = v => Number(v).toFixed(6);
function validarCoordenadas(latTexto, lngTexto) {
  const lat = parseNumero(latTexto), lng = parseNumero(lngTexto);
  if (String(latTexto ?? '').trim() === '' || !Number.isFinite(lat) || lat < -90 || lat > 90)
    return { ok: false, campo: 'lat', erro: 'Latitude inválida: use um número entre -90 e 90 (ex.: -15.826700).' };
  if (String(lngTexto ?? '').trim() === '' || !Number.isFinite(lng) || lng < -180 || lng > 180)
    return { ok: false, campo: 'lng', erro: 'Longitude inválida: use um número entre -180 e 180 (ex.: -48.113900).' };
  return { ok: true, lat, lng };
}
const PIN_LOJA_SVG = '<svg class="pin-loja" width="38" height="46" viewBox="0 0 38 46" aria-hidden="true">'
  + '<path d="M19 1c8.8 0 16 7 16 15.6C35 27.4 19 45 19 45S3 27.4 3 16.6C3 8 10.2 1 19 1Z" fill="#c93a2a" stroke="#fff" stroke-width="2.4"/>'
  + '<circle cx="19" cy="16.5" r="6.4" fill="#fff"/></svg>';
function elementoPinLoja(titulo) {
  const el = document.createElement('div');
  el.className = 'pin-loja-wrap';
  el.innerHTML = PIN_LOJA_SVG;
  el.title = titulo || 'Localização da loja';
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', titulo || 'Pin da localização da loja');
  return el;
}
function criarSeletorLocalizacao(opcoes) {
  const elMapa = $(opcoes.mapaId), elLat = $(opcoes.latId), elLng = $(opcoes.lngId);
  const elErro = opcoes.erroId ? $(opcoes.erroId) : null;
  const centroInicial = opcoes.centroInicial || CENTRO_PADRAO_LOJA;
  let mapa = null, pin = null, sujo = false, fallbackMostrado = false;
  // (D4): loja NOVA exige coordenada MARCADA (arrastar/tocar no
  // mapa, arrastar o pin, usar GPS ou digitar). O centro inicial do
  // mapa é só onde ele abre — não é valor e não salva sozinho.
  // Edição de loja existente não exige: a coordenada salva já é a marca.
  const exigirMarcacao = opcoes.exigirMarcacao === true;
  let marcada = !exigirMarcacao;
  let programatico = false, arrastandoPin = false;
  function mostrarErro(msg) {
    if (elErro) elErro.textContent = msg || '';
    elLat.classList.toggle('invalido', !!msg);
    elLng.classList.toggle('invalido', !!msg);
    elLat.setAttribute('aria-invalid', msg ? 'true' : 'false');
    elLng.setAttribute('aria-invalid', msg ? 'true' : 'false');
  }
  function escreverCampos(lat, lng) {
    elLat.value = formatarCoordenada(lat);
    elLng.value = formatarCoordenada(lng);
  }
  function definir(lat, lng, opts = {}) {
    escreverCampos(lat, lng);
    mostrarErro('');
    if (mapa) {
      programatico = true;
      mapa.jumpTo({ center: [lng, lat], zoom: opts.zoom || mapa.getZoom() });
      if (pin) pin.setLngLat([lng, lat]);
      programatico = false;
    }
    if (opts.limpo) { sujo = false; marcada = true; }
    else if (opts.marcarSujo) { sujo = true; marcada = true; }
  }
  function aoDigitar() {
    const v = validarCoordenadas(elLat.value, elLng.value);
    if (!v.ok) { marcada = false; mostrarErro(v.erro); return; }
    mostrarErro('');
    sujo = true; marcada = true; // digitou coordenada válida = marcou
    if (mapa) {
      programatico = true;
      mapa.jumpTo({ center: [v.lng, v.lat] });
      if (pin) pin.setLngLat([v.lng, v.lat]);
      programatico = false;
    }
  }
  elLat.addEventListener('input', aoDigitar);
  elLng.addEventListener('input', aoDigitar);
  [elLat, elLng].forEach(el => el.addEventListener('change', () => {
    const v = validarCoordenadas(elLat.value, elLng.value);
    if (v.ok) escreverCampos(v.lat, v.lng);
  }));
  function mostrarFallback() {
    if (fallbackMostrado) return false; // não desfaz coordenadas já digitadas
    fallbackMostrado = true;
    elMapa.innerHTML = '<p class="mapa-indisponivel">Mapa indisponível agora '
      + '(sem conexão com o serviço de mapas). Você ainda pode digitar a latitude '
      + 'e a longitude nos campos abaixo.</p>';
    if (!exigirMarcacao && !validarCoordenadas(elLat.value, elLng.value).ok)
      escreverCampos(centroInicial.lat, centroInicial.lng);
    return false;
  }
  function iniciar() {
    if (mapa) { setTimeout(() => mapa.resize(), 30); return true; }
    elMapa.innerHTML = '';
    let carregou = false;
    mapa = criarMapaBase(elMapa, {
      centro: centroInicial, zoom: opcoes.zoom || 16,
      aoCarregarEstilo: () => { carregou = true; },
      aoErro: () => { if (!carregou) { mapa = null; pin = null; mostrarFallback(); } },
    });
    if (!mapa) return mostrarFallback();
    pin = new maplibregl.Marker({
      element: elementoPinLoja(), draggable: true, anchor: 'bottom',
    }).setLngLat([centroInicial.lng, centroInicial.lat]).addTo(mapa);
    // Pin central: arrastar o mapa move o ponto e os campos acompanham.
    mapa.on('move', () => {
      if (arrastandoPin) return;
      const c = mapa.getCenter();
      pin.setLngLat(c);
      escreverCampos(c.lat, c.lng);
      mostrarErro('');
      if (!programatico) { sujo = true; marcada = true; }
    });
    mapa.on('click', e => { sujo = true; marcada = true; mapa.easeTo({ center: e.lngLat }); });
    pin.on('dragstart', () => { arrastandoPin = true; });
    pin.on('drag', () => {
      const c = pin.getLngLat();
      escreverCampos(c.lat, c.lng);
      mostrarErro('');
      sujo = true; marcada = true;
    });
    pin.on('dragend', () => {
      arrastandoPin = false;
      mapa.easeTo({ center: pin.getLngLat() }); // recentra: o pin volta a ser o centro
    });
    if (exigirMarcacao) {
      // Campos nascem vazios (placeholder é exemplo, não valor). Se a
      // pessoa já digitou uma coordenada válida, ela é a marca: centra
      // o mapa nela em vez de apagar.
      const digitada = validarCoordenadas(elLat.value, elLng.value);
      if (marcada && digitada.ok) {
        programatico = true;
        mapa.jumpTo({ center: [digitada.lng, digitada.lat], zoom: opcoes.zoom || 16 });
        pin.setLngLat([digitada.lng, digitada.lat]);
        programatico = false;
        escreverCampos(digitada.lat, digitada.lng);
      } else {
        marcada = false;
        elLat.value = ''; elLng.value = '';
      }
    } else {
      escreverCampos(centroInicial.lat, centroInicial.lng);
      marcada = true;
    }
    sujo = false;
    setTimeout(() => mapa && mapa.resize(), 50);
    return true;
  }
  return {
    iniciar, definir, mostrarErro,
    obter: () => {
      if (exigirMarcacao && !marcada)
        return { ok: false, campo: 'lat', erro: 'Marque a localização da loja no mapa (arraste até o pin ficar sobre a loja) ou digite a latitude e a longitude — sem coordenada marcada, a loja não é salva.' };
      return validarCoordenadas(elLat.value, elLng.value);
    },
    estaMarcada: () => marcada,
    estaSujo: () => sujo,
    limpar: () => { sujo = false; },
  };
}

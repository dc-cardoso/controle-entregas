// RotaCerta · JS da tela painel — refatoração etapa 5
// (antes inline em painel.html; comum em web/comum/).
// Sessão em cookie httpOnly (o JS não vê o token — proteção contra XSS).
let token = ''; // só marca 'logado' nesta aba
let restaurandoSessao = true; // 1ª carga: 401 só mostra o login, sem piscar

// ---- entrada sem piscar nem erro falso ----
// Ao abrir/recarregar, só o "carregando" neutro aparece até a restauração
// resolver. O formulário de login só surge sem sessão, limpo, sem erro.
// "Senha incorreta" só após o envio manual recusado pelo servidor.
let entrando = false;
function mostrarCarregandoSessao(){
  $('carregandoSessao').style.display='block';
  $('login').style.display='none'; $('app').style.display='none';
  const topo = $('topo'); if(topo) topo.style.display='none';
}
function mostrarLoginLimpo(){
  $('loginErro').textContent='';
  $('carregandoSessao').style.display='none';
  $('login').style.display='block'; $('app').style.display='none';
  const topo = $('topo'); if(topo) topo.style.display='none';
}
function mostrarApp(){
  $('loginErro').textContent='';
  $('carregandoSessao').style.display='none';
  $('login').style.display='none'; $('app').style.display='block';
  const topo = $('topo'); if(topo) topo.style.display='flex';
}

let estado = null, toastTimer = null;
// Seleção de despacho vive FORA do DOM: o refresh automático (polling de 8s)
// reconstrói a lista, mas não pode apagar o que o administrador marcou.
const selecionados = new Set();
// Motoboy escolhido para o despacho também vive fora do DOM (o refresh
// reconstruía o <select> e trocava a escolha do administrador).
let motoboyDespachoSel = '';
// Opção marcada na decisão do pagamento da rota cancelada, por pedido:
// também fora do DOM para o refresh não trocar a escolha da loja.
const decisaoCancelamentoSel = {};
let abaAtual = 'pedidos';
let rascunho = null, rascunhoVersao = 0, rascunhoSujo = false, regiaoSel = -1;
function trocarAba(nome){
  abaAtual = nome;
  document.querySelectorAll('[data-aba]').forEach(el=>el.classList.toggle('ativa', el.dataset.aba===nome));
  document.querySelectorAll('[data-aba-btn]').forEach(el=>{
    el.classList.toggle('ativa', el.dataset.abaBtn===nome);
    el.setAttribute('aria-selected', el.dataset.abaBtn===nome ? 'true' : 'false');
  });
  window.scrollTo({top:0});
  if(nome==='config') setTimeout(sincronizarEdicaoLocalizacao, 30);
  if(nome==='mapa') setTimeout(()=>{ if(estado) desenharMapaRaios(); }, 30);
}
function alternarSelecao(id, marcado){
  if(marcado) selecionados.add(id); else selecionados.delete(id);
  const aviso = $('avisoDespacho'); if(aviso) aviso.textContent = '';
  const card = document.querySelector(`[data-pedido-card="${id}"]`);
  if(card) card.classList.toggle('selecionado', marcado);
  atualizarContagemSelecao();
}
// Toque em qualquer área livre do card (fora de botões/campos) seleciona.
function cliqueCardPedido(evento, id){
  if(evento.target.closest('button,input,select,textarea,a,label,.rodape')) return;
  const check = document.querySelector(`.selPedido[value="${id}"]`);
  if(check) check.click();
}
function atualizarContagemSelecao(){
  const n = selecionados.size;
  const el = $('contagemSelecao');
  if(el) el.textContent = n===0 ? 'Nenhum selecionado'
    : n===1 ? '1 selecionado' : n+' selecionados';
  // U3: sem seleção a barra some e a fila fica inteira visível; com o
  // aviso pós-despacho ela fica até a próxima seleção mexer nela.
  const barra = $('barraDespacho');
  const aviso = $('avisoDespacho');
  if(barra) barra.hidden = n===0 && !(aviso && aviso.textContent.trim());
}
// Refresh automático não fecha teclado nem rouba foco: o polling pausa
// enquanto um campo está em edição e qualquer re-render restaura foco+cursor.
let refreshPendente = false;
function campoEmEdicao(){
  const el = document.activeElement;
  if(!el || !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return null;
  if(el.type==='checkbox' || el.type==='range' || el.type==='button') return null;
  return el;
}
function capturarFoco(){
  const el = campoEmEdicao();
  if(!el || !el.id) return null;
  let inicio=null, fim=null;
  try{ inicio=el.selectionStart; fim=el.selectionEnd; }catch(e){}
  return {id:el.id, inicio, fim};
}
function restaurarFoco(foco){
  if(!foco) return;
  const el = document.getElementById(foco.id);
  if(!el) return;
  el.focus({preventScroll:true});
  try{
    if(foco.inicio!==null && foco.inicio!==undefined && 'value' in el)
      el.setSelectionRange(Math.min(foco.inicio, el.value.length),
                           Math.min(foco.fim ?? foco.inicio, el.value.length));
  }catch(e){}
}
document.addEventListener('focusout', ()=>{
  setTimeout(()=>{
    if(refreshPendente && !campoEmEdicao() && token && estado){
      refreshPendente = false;
      recarregar().catch(()=>{});
    }
  }, 60);
});
// Número digitado em pt-BR: '1.234,56' e '80,50' valem; ponto sozinho é
// decimal (coordenada -15.819). Inválido vira NaN — quem chama rejeita com
// foco no campo, nunca manda null/NaN ao servidor (JSON viraria null).

// Lê número de um campo com rejeição visível: toast de erro + foco + destaque.
// Retorna {ok:true, valor} (valor undefined se opcional e vazio) ou {ok:false}.

const STATUS_MOTOBOY = {na_loja:'Na loja', em_rota:'Em rota',
  retornando:'Retornando à loja', pausado:'Pausado', offline:'Offline'};
const rotuloStatusMotoboy = s => STATUS_MOTOBOY[s] || s || '';
// Permissão de notificação só em gesto do usuário (botão em Configurações).
async function ativarNotificacoes(){
  if(!('Notification' in window)){
    toast('Este navegador não suporta notificações. Use o aplicativo.', true); return;
  }
  try{
    const p = await Notification.requestPermission();
    toast(p==='granted' ? 'Notificações ativadas neste aparelho.'
      : p==='denied' ? 'Notificações bloqueadas no navegador. Libere nas configurações do site para receber avisos.'
      : 'Permissão não concedida. Toque de novo quando quiser ativar.', p!=='granted');
  }catch(e){ toast('Não consegui pedir a permissão de notificações neste aparelho.', true); }
}
/* ===== Seletor de localização da loja (Leaflet + OpenStreetMap) =====
   Mesmo componente no cadastro da primeira loja e na edição em
   "Configurações": pin central — arrastar o mapa move o ponto, tocar no
   mapa posiciona, o pin também pode ser arrastado. Latitude/longitude
   atualizam ao vivo e continuam editáveis (ajuste fino move o pin).
   Sem internet/CDN, os campos manuais continuam funcionando. */
const CENTRO_PADRAO_LOJA = {lat:-15.819, lng:-48.108}; // Ceilândia/DF
const formatarCoordenada = v => Number(v).toFixed(6);
function validarCoordenadas(latTexto, lngTexto){
  const lat = parseNumero(latTexto), lng = parseNumero(lngTexto);
  if(String(latTexto ?? '').trim()==='' || !Number.isFinite(lat) || lat < -90 || lat > 90)
    return {ok:false, campo:'lat', erro:'Latitude inválida: use um número entre -90 e 90 (ex.: -15.826700).'};
  if(String(lngTexto ?? '').trim()==='' || !Number.isFinite(lng) || lng < -180 || lng > 180)
    return {ok:false, campo:'lng', erro:'Longitude inválida: use um número entre -180 e 180 (ex.: -48.113900).'};
  return {ok:true, lat, lng};
}
const PIN_LOJA_SVG = '<svg class="pin-loja" width="38" height="46" viewBox="0 0 38 46" aria-hidden="true">'
  + '<path d="M19 1c8.8 0 16 7 16 15.6C35 27.4 19 45 19 45S3 27.4 3 16.6C3 8 10.2 1 19 1Z" fill="#c93a2a" stroke="#fff" stroke-width="2.4"/>'
  + '<circle cx="19" cy="16.5" r="6.4" fill="#fff"/></svg>';
function criarSeletorLocalizacao(opcoes){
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
  function mostrarErro(msg){
    if(elErro) elErro.textContent = msg || '';
    elLat.classList.toggle('invalido', !!msg);
    elLng.classList.toggle('invalido', !!msg);
    elLat.setAttribute('aria-invalid', msg ? 'true' : 'false');
    elLng.setAttribute('aria-invalid', msg ? 'true' : 'false');
  }
  function escreverCampos(lat, lng){
    elLat.value = formatarCoordenada(lat);
    elLng.value = formatarCoordenada(lng);
  }
  function definir(lat, lng, opts = {}){
    escreverCampos(lat, lng);
    mostrarErro('');
    if(mapa){
      programatico = true;
      mapa.setView([lat, lng], opts.zoom || mapa.getZoom(), {animate: !!opts.animar});
      if(pin) pin.setLatLng([lat, lng]);
      programatico = false;
    }
    if(opts.limpo){ sujo = false; marcada = true; }
    else if(opts.marcarSujo){ sujo = true; marcada = true; }
  }
  function aoDigitar(){
    const v = validarCoordenadas(elLat.value, elLng.value);
    if(!v.ok){ marcada = false; mostrarErro(v.erro); return; }
    mostrarErro('');
    sujo = true; marcada = true; // digitou coordenada válida = marcou
    if(mapa){
      programatico = true;
      mapa.setView([v.lat, v.lng], mapa.getZoom(), {animate:false});
      if(pin) pin.setLatLng([v.lat, v.lng]);
      programatico = false;
    }
  }
  elLat.addEventListener('input', aoDigitar);
  elLng.addEventListener('input', aoDigitar);
  [elLat, elLng].forEach(el => el.addEventListener('change', () => {
    const v = validarCoordenadas(elLat.value, elLng.value);
    if(v.ok) escreverCampos(v.lat, v.lng);
  }));
  function iniciar(){
    if(mapa){ setTimeout(() => mapa.invalidateSize(), 30); return true; }
    if(typeof L === 'undefined'){
      if(fallbackMostrado) return false; // não desfaz coordenadas já digitadas
      fallbackMostrado = true;
      elMapa.innerHTML = '<p class="mapa-indisponivel">Mapa indisponível agora '
        + '(sem conexão com o OpenStreetMap). Você ainda pode digitar a latitude '
        + 'e a longitude nos campos abaixo.</p>';
      if(!exigirMarcacao && !validarCoordenadas(elLat.value, elLng.value).ok)
        escreverCampos(centroInicial.lat, centroInicial.lng);
      return false;
    }
    mapa = L.map(elMapa, {scrollWheelZoom:true})
      .setView([centroInicial.lat, centroInicial.lng], opcoes.zoom || 16);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
    }).addTo(mapa);
    pin = L.marker(mapa.getCenter(), {
      draggable: true,
      title: 'Localização da loja',
      alt: 'Pin da localização da loja',
      icon: L.divIcon({className:'pin-loja-wrap', html:PIN_LOJA_SVG,
        iconSize:[38,46], iconAnchor:[19,44]}),
    }).addTo(mapa);
    // Pin central: arrastar o mapa move o ponto e os campos acompanham.
    mapa.on('move', () => {
      if(arrastandoPin) return;
      const c = mapa.getCenter();
      pin.setLatLng(c);
      escreverCampos(c.lat, c.lng);
      mostrarErro('');
      if(!programatico){ sujo = true; marcada = true; }
    });
    mapa.on('click', e => { sujo = true; marcada = true; mapa.panTo(e.latlng); });
    pin.on('dragstart', () => { arrastandoPin = true; });
    pin.on('drag', () => {
      const c = pin.getLatLng();
      escreverCampos(c.lat, c.lng);
      mostrarErro('');
      sujo = true; marcada = true;
    });
    pin.on('dragend', () => {
      arrastandoPin = false;
      mapa.panTo(pin.getLatLng()); // recentra: o pin volta a ser o centro
    });
    if(exigirMarcacao){
      // Campos nascem vazios (placeholder é exemplo, não valor). Se a
      // pessoa já digitou uma coordenada válida, ela é a marca: centra
      // o mapa nela em vez de apagar.
      const digitada = validarCoordenadas(elLat.value, elLng.value);
      if(marcada && digitada.ok){
        programatico = true;
        mapa.setView([digitada.lat, digitada.lng], opcoes.zoom || 16, {animate:false});
        pin.setLatLng([digitada.lat, digitada.lng]);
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
    setTimeout(() => mapa.invalidateSize(), 50);
    return true;
  }
  return {
    iniciar, definir, mostrarErro,
    obter: () => {
      if(exigirMarcacao && !marcada)
        return {ok:false, campo:'lat', erro:'Marque a localização da loja no mapa (arraste até o pin ficar sobre a loja) ou digite a latitude e a longitude — sem coordenada marcada, a loja não é salva.'};
      return validarCoordenadas(elLat.value, elLng.value);
    },
    estaMarcada: () => marcada,
    estaSujo: () => sujo,
    limpar: () => { sujo = false; },
  };
}
let seletorCadastro = null, seletorEdicao = null;
function garantirSeletorCadastro(){
  if(!seletorCadastro) seletorCadastro = criarSeletorLocalizacao({
    mapaId:'mapaCadastroLoja', latId:'cadLat', lngId:'cadLng', erroId:'cadLocalErro',
    centroInicial:CENTRO_PADRAO_LOJA, zoom:15, exigirMarcacao:true});
  seletorCadastro.iniciar();
  return seletorCadastro;
}
function garantirSeletorEdicao(){
  if(!estado || !estado.loja) return null;
  if(!seletorEdicao) seletorEdicao = criarSeletorLocalizacao({
    mapaId:'mapaEditarLoja', latId:'locLat', lngId:'locLng', erroId:'locErro',
    centroInicial:{lat:estado.loja.lat, lng:estado.loja.lng}, zoom:16});
  seletorEdicao.iniciar();
  return seletorEdicao;
}
function usarMinhaLocalizacao(qual){
  const seletor = qual === 'cadastro' ? garantirSeletorCadastro() : garantirSeletorEdicao();
  if(!navigator.geolocation){
    toast('Este aparelho não oferece localização. Arraste o mapa até a loja.', true);
    return;
  }
  toast('Buscando sua localização…');
  navigator.geolocation.getCurrentPosition(
    pos => {
      if(seletor) seletor.definir(pos.coords.latitude, pos.coords.longitude,
        {zoom:17, animar:true, marcarSujo:true});
      toast('Pronto: confira se o pin está exatamente sobre a loja e ajuste arrastando o mapa.');
    },
    erro => toast(erro && erro.code === 1
      ? 'Localização não autorizada. Permita o acesso ou arraste o mapa até a loja.'
      : 'Não consegui obter sua localização agora. Arraste o mapa até a loja.', true),
    {enableHighAccuracy:true, timeout:10000, maximumAge:60000});
}
// Refresh automático não pode desfazer um pin ainda não salvo.
function sincronizarEdicaoLocalizacao(){
  const bloco = $('blocoLocalizacaoLoja');
  if(!bloco || !estado || !estado.loja) return;
  const podeEditar = !estado.eu || estado.eu.perfil === 'administrador';
  bloco.style.display = podeEditar ? '' : 'none';
  if(!podeEditar || abaAtual !== 'config') return; // Leaflet precisa do mapa visível p/ medir
  const seletor = garantirSeletorEdicao();
  if(!seletor || seletor.estaSujo()) return;
  if(document.activeElement && ['locLat','locLng'].includes(document.activeElement.id)) return;
  const atual = seletor.obter();
  if(!atual.ok || Math.abs(atual.lat - estado.loja.lat) > 1e-9
     || Math.abs(atual.lng - estado.loja.lng) > 1e-9)
    seletor.definir(estado.loja.lat, estado.loja.lng, {limpo:true});
}
async function salvarLocalizacaoLoja(){
  const seletor = garantirSeletorEdicao();
  const v = seletor ? seletor.obter() : validarCoordenadas($('locLat').value, $('locLng').value);
  if(!v.ok){ if(seletor) seletor.mostrarErro(v.erro); toast(v.erro, true);
    $(v.campo==='lng' ? 'locLng' : 'locLat').focus(); return; }
  try{
    const d = await api('/api/loja/localizacao', 'POST', {lat:v.lat, lng:v.lng});
    estado.loja.lat = d.loja.lat; estado.loja.lng = d.loja.lng;
    if(seletor) seletor.definir(d.loja.lat, d.loja.lng, {limpo:true});
    toast('Localização da loja salva. Os próximos pedidos usam o novo ponto.');
    recarregar();
  }catch(e){ toast(e.message, true); }
}

// Preserva o que está sendo digitado (chat, observações, formulários) entre refreshes.
function capturarCampos(){
  const mapa = {};
  document.querySelectorAll('#app input[id], #app select[id], #app textarea[id]').forEach(el=>{
    if(el.classList.contains('selPedido')) return;
    if(['locLat','locLng','cfgNomeLoja','cfgMerchantId','cfgAuthorizationCode'].includes(el.id)) return; // localização/configurações têm dono próprio
    mapa[el.id] = el.type==='checkbox' ? {checked:el.checked} : {value:el.value};
  });
  return mapa;
}
function restaurarCampos(mapa){
  Object.entries(mapa).forEach(([id,v])=>{
    const el = document.getElementById(id);
    if(!el) return;
    if('checked' in v) el.checked = v.checked; else if(el.value !== v.value) el.value = v.value;
  });
}
const brl = v => Number(v||0).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
// Texto dentro de data-acao="fn" data-args="'...'": esc() sozinho NÃO basta — o
// navegador decodifica &#39; de volta para ' antes de rodar o JS, e um
// nome com aspas quebrava a string (XSS). JSON.stringify + esc gera uma
// string JS completa e segura para o atributo.

// ---- modal próprio (<dialog>) ----
// Diálogos nativos do navegador foram aposentados nestas telas: senha
// mascarada (type=password), motivo/telefone/valor em campo próprio e
// escolha por opções tocáveis. Foco no campo (ou em Cancelar nas
// destrutivas), Esc e Cancelar sem efeito, Enter no campo confirma.
// A senha vive só no campo e é apagada ao fechar — nunca em log nem
// persistida. Cancelar resolve null (campo/escolha) ou false (sim/não),
// a mesma semântica dos diálogos antigos.
let modalResolver = null, modalComCampo = false, modalComEscolha = false,
    modalFocoAnterior = null;
function fecharModal(valor){
  if(!modalResolver) return;
  const resolver = modalResolver; modalResolver = null;
  const campo = $('modalCampo'); if(campo) campo.value = '';
  const opcoes = $('modalOpcoes'); if(opcoes) opcoes.innerHTML = '';
  const dlg = $('modalDialogo');
  try{ if(dlg.open && dlg.close) dlg.close(); }catch(e){}
  dlg.removeAttribute('open');
  if(modalFocoAnterior && modalFocoAnterior.focus) modalFocoAnterior.focus();
  modalFocoAnterior = null;
  resolver(valor);
}
function abrirModal(opcoes){
  return new Promise(resolve => {
    if(modalResolver){ resolve(opcoes.campo || opcoes.escolha ? null : false); return; }
    modalResolver = resolve;
    modalComCampo = !!opcoes.campo;
    modalComEscolha = !!opcoes.escolha;
    modalFocoAnterior = document.activeElement;
    $('modalTitulo').textContent = opcoes.titulo || 'Confirmar';
    $('modalTexto').textContent = opcoes.texto || '';
    const campo = $('modalCampo');
    $('modalCampoWrap').hidden = !modalComCampo;
    campo.value = '';
    campo.type = opcoes.tipoCampo || 'password';
    campo.autocomplete = opcoes.autocomplete || 'current-password';
    campo.maxLength = opcoes.maxlength || 128;
    campo.placeholder = opcoes.placeholder || '';
    if(opcoes.inputmode) campo.setAttribute('inputmode', opcoes.inputmode);
    else campo.removeAttribute('inputmode');
    $('modalCampoRotulo').textContent = opcoes.rotuloCampo || 'Sua senha';
    campo.setAttribute('aria-label', opcoes.rotuloCampo || 'Sua senha');
    const caixaOpcoes = $('modalOpcoes');
    caixaOpcoes.hidden = !modalComEscolha;
    caixaOpcoes.innerHTML = '';
    const confirmar = $('modalConfirmar');
    confirmar.textContent = opcoes.textoConfirmar || 'Confirmar';
    confirmar.className = opcoes.perigo ? 'perigo' : 'primario';
    confirmar.disabled = modalComEscolha;
    const cancelar = $('modalCancelar');
    cancelar.hidden = !!opcoes.semCancelar;
    cancelar.textContent = opcoes.textoCancelar || 'Cancelar';
    if(modalComEscolha){
      (opcoes.escolha || []).forEach((item, indice) => {
        const rotulo = document.createElement('label');
        rotulo.className = 'modal-opcao';
        const radio = document.createElement('input');
        radio.type = 'radio'; radio.name = 'modalEscolha';
        radio.value = item.valor;
        radio.addEventListener('change', ()=>{ confirmar.disabled = false; });
        const texto = document.createElement('span');
        texto.textContent = item.rotulo;
        rotulo.appendChild(radio); rotulo.appendChild(texto);
        caixaOpcoes.appendChild(rotulo);
        if(indice === 0) rotulo.dataset.primeira = '1';
      });
    }
    const dlg = $('modalDialogo');
    try{
      if(typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
      else dlg.setAttribute('open','');
    }catch(e){ dlg.setAttribute('open',''); }
    const primeiraOpcao = caixaOpcoes.querySelector('input');
    const alvo = modalComCampo ? campo
      : modalComEscolha ? primeiraOpcao
      : (opcoes.focoCancelar && !opcoes.semCancelar ? cancelar : confirmar);
    setTimeout(()=>{ if(alvo) alvo.focus(); }, 0);
  });
}
function confirmarModal(texto, opcoes){
  const o = opcoes || {};
  return abrirModal({titulo:o.titulo || 'Confirmar', texto,
    textoConfirmar:o.textoConfirmar, textoCancelar:o.textoCancelar,
    perigo:o.perigo, focoCancelar:o.focoCancelar, semCancelar:o.semCancelar});
}
function mostrarModalInfo(titulo, texto){
  return confirmarModal(texto, {titulo, textoConfirmar:'Fechar', semCancelar:true});
}

function pedirTextoModal(texto, opcoes){
  const o = opcoes || {};
  return abrirModal({titulo:o.titulo || 'Informe', texto, campo:true,
    tipoCampo:o.tipoCampo || 'text', autocomplete:o.autocomplete || 'off',
    inputmode:o.inputmode, maxlength:o.maxlength || 500,
    placeholder:o.placeholder, rotuloCampo:o.rotuloCampo || 'Texto',
    textoConfirmar:o.textoConfirmar || 'Confirmar', perigo:o.perigo});
}
function escolherModal(texto, escolha, opcoes){
  const o = opcoes || {};
  return abrirModal({titulo:o.titulo || 'Escolha uma opção', texto, escolha,
    textoConfirmar:o.textoConfirmar || 'Continuar', perigo:o.perigo});
}
function modalConfirmarClique(){
  if(modalComEscolha){
    const marcada = document.querySelector('input[name="modalEscolha"]:checked');
    if(!marcada) return;
    fecharModal(marcada.value); return;
  }
  fecharModal(modalComCampo ? $('modalCampo').value : true);
}
function modalCancelarClique(){
  fecharModal(modalComCampo || modalComEscolha ? null : false);
}

// Baixar arquivo gerado (PDF/JSON) — no APK, blob + a[download]
// é ignorado pelo WebView (nada salvava); a ponte nativa
// (window.RotaCertaNativo) salva de verdade em Downloads e oferece
// compartilhar. Na web sem ponte, download normal do navegador.
// Só resolve após salvar de verdade; falha vira erro claro na tela.
async function baixarArquivo(blob, nome){
  const ponte = window.RotaCertaNativo;
  if(ponte && ponte.salvarArquivo){
    const base64 = await new Promise((resolve, reject)=>{
      const leitor = new FileReader();
      leitor.onload = ()=> resolve(String(leitor.result).split(',')[1] || '');
      leitor.onerror = ()=> reject(new Error('não consegui ler o arquivo gerado'));
      leitor.readAsDataURL(blob);
    });
    const mime = blob.type || 'application/octet-stream';
    let salvo;
    try{ salvo = await ponte.salvarArquivo(nome, base64, mime); }
    catch(e){ throw new Error('Não consegui salvar o arquivo no celular: ' + (e.message || e)); }
    if(ponte.compartilhar && await confirmarModal('Arquivo salvo em ' + (salvo.destino || 'Downloads') +
        ': ' + (salvo.nome || nome) + '\n\nCompartilhar agora?',
        {titulo:'Arquivo salvo', textoConfirmar:'Compartilhar'})){
      try{ await ponte.compartilhar(salvo.nome || nome, base64, mime); }
      catch(e){ toast('Salvo em ' + (salvo.destino || 'Downloads') +
        ', mas não consegui abrir o compartilhamento: ' + (e.message || e), true); }
    }
    return salvo;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = nome;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(a.href), 4000);
  return { destino: 'download do navegador', nome };
}

async function api(caminho, metodo='GET', corpo){
  const r = await fetch(caminho,{method:metodo,headers:{'Content-Type':'application/json','X-RotaCerta':'1','X-RotaCerta-Estado':'2'},credentials:'same-origin',body:corpo?JSON.stringify(corpo):undefined});
  const d = await r.json().catch(()=>({}));
  if(r.status===401 && caminho!=='/api/login' && !restaurandoSessao){
    token=''; localStorage.removeItem('rotacerta_logado');
    mostrarLoginLimpo();
  }
  if(!r.ok){ const e = new Error(d.erro||('HTTP '+r.status)); e.dados = d; e.status = r.status; throw e; }
  return d;
}
async function entrar(){
  if(entrando) return; entrando = true;
  $('loginErro').textContent=''; travarBotaoEntrar(true);
  try{
    const d = await api('/api/login','POST',{login:$('loginUsuario').value,senha:$('loginSenha').value,manterConectado:$('manterConectado').checked,aparelhoId:aparelhoId(),aparelhoNome:'Painel da loja'});
    if(d.usuario && d.usuario.perfil==='motoboy'){
      // Login de motoboy aqui voltava sem mensagem: encerra a sessão criada
      // e orienta usar o aplicativo do motoboy.
      try{ await api('/api/logout','POST',{}); }catch(_){}
      throw new Error('Este login é de motoboy. Use o aplicativo do motoboy (área do motoboy) para entrar — este painel é só da loja.');
    }
    token = 'cookie'; localStorage.setItem('rotacerta_logado','1');
    if(d.trocarSenhaObrigatoria){ mostrarTrocaSenhaObrigatoria($('loginSenha').value); return; }
    mostrarCarregandoSessao(); // login certo: some o formulário, sem erro
    await carregar();
  }catch(e){ mostrarLoginLimpo(); $('loginErro').textContent = e.message; }
  finally{ entrando = false; travarBotaoEntrar(false); }
}
function alternarCadastro(){
  const d=$('cadastroLoja');
  const abrir = getComputedStyle(d).display==='none';
  d.style.display = abrir ? 'block' : 'none';
  $('login').classList.toggle('com-cadastro', abrir);
  if(abrir) setTimeout(garantirSeletorCadastro, 30); // Leaflet precisa do mapa visível p/ medir
}
async function criarLoja(){
  // D4: só salva com coordenada marcada no mapa/digitada (obter recusa
  // sem marcação, com o aviso no campo de erro da localização).
  const local = garantirSeletorCadastro().obter();
  if(!local.ok){
    $('cadLocalErro').textContent = local.erro;
    $('cadastroErro').textContent = 'Confira a localização da loja no mapa antes de criar.';
    $(local.campo==='lng' ? 'cadLng' : 'cadLat').focus();
    return;
  }
  if(!$('cadAceiteDocs').checked){
    $('cadastroErro').textContent = 'É preciso ler e aceitar os Termos de Uso e estar ciente do Aviso de Privacidade para criar a loja.';
    $('cadAceiteDocs').focus(); return;
  }
  try{
    await api('/api/lojas/cadastro','POST',{
      nomeLoja:$('cadNomeLoja').value, nomeAdmin:$('cadNomeAdmin').value,
      emailAdmin:$('cadEmail').value, senhaAdmin:$('cadSenha').value,
      lat:local.lat, lng:local.lng,
      aceiteDocumentos:true, versaoDocumentos: await versaoDocumentosAtual(),
    });
    // O cadastro já cria a sessão (cookie "manter conectado"): entra direto,
    // e recarregar a página não pede login de novo.
    token = 'cookie'; localStorage.setItem('rotacerta_logado','1'); restaurandoSessao=false;
    mostrarCarregandoSessao();
    await carregar();
  }catch(e){ $('cadastroErro').textContent = e.message; }
}
async function sair(){ try{ await api('/api/logout','POST',{}); }catch(e){} token=''; localStorage.removeItem('rotacerta_logado'); location.reload(); }
async function sairTodos(){
  if(!await confirmarModal('Sair de todos os aparelhos? Todas as suas sessões serão encerradas e será preciso entrar de novo.',
    {titulo:'Sair de todos', textoConfirmar:'Sair de todos', perigo:true, focoCancelar:true})) return;
  try{ await api('/api/logout/todos','POST',{}); }catch(e){}
  token=''; localStorage.removeItem('rotacerta_logado'); location.reload();
}

// ---- aceite dos documentos legais (v1.28) ----
let aceiteDocumentosAdiado = false;
function renderAceiteDocumentos(){
  const box = $('aceiteDocumentos'); if(!box) return;
  const info = estado && estado.documentosLegais;
  const mostrar = !!(info && info.aceito === false && !aceiteDocumentosAdiado);
  box.style.display = mostrar ? 'block' : 'none';
  if(mostrar) $('aceiteVersao').textContent = '(versão ' + info.versao + ')';
}
function adiarAceiteDocumentos(){ aceiteDocumentosAdiado = true; renderAceiteDocumentos(); }
async function aceitarDocumentos(){
  const info = estado && estado.documentosLegais;
  try{
    await api('/api/aceite-documentos','POST',{aceite:true, versao: info && info.versao});
    aceiteDocumentosAdiado = false;
    toast('Aceite registrado. Você já pode operar normalmente.');
    await carregar();
  }catch(e){ $('aceiteDocsErro').textContent = e.message; }
}
async function versaoDocumentosAtual(){
  try{ const d = await api('/api/documentos-legais'); return d.versao; }
  catch(e){ return undefined; }
}
async function carregar(){
  try{ estado = await api('/api/estado'); token='cookie';
    localStorage.setItem('rotacerta_logado','1'); restaurandoSessao=false;
    mostrarApp(); render(); }
  catch(e){ restaurandoSessao=false;
    if(e.dados && e.dados.trocarSenhaObrigatoria){ mostrarTrocaSenhaObrigatoria(''); return; }
    if(!estado){ token=''; mostrarLoginLimpo(); } }
}
function mostrarTrocaSenhaObrigatoria(senhaAtual){
  $('loginErro').textContent=''; $('carregandoSessao').style.display='none';
  $('login').style.display='none'; $('app').style.display='none';
  $('trocaSenhaObrigatoria').style.display='block';
  if(senhaAtual) $('trocaSenhaAtual').value = senhaAtual;
  setTimeout(()=>$('trocaSenhaNova').focus(), 60);
}
async function confirmarTrocaSenha(){
  try{
    await api('/api/minha-senha','POST',{senhaAtual:$('trocaSenhaAtual').value,novaSenha:$('trocaSenhaNova').value});
    $('trocaSenhaObrigatoria').style.display='none';
    toast('Senha alterada. Bem-vindo(a) ao RotaCerta!');
    carregar();
  }catch(e){ $('trocaSenhaErro').textContent = e.message; }
}
// Cadastro público pode estar fechado (lojas novas só pela plataforma):
// nesse caso o botão some da tela de login.
async function conferirCadastroPublico(){
  try{
    const c = await api('/api/config-publica');
    if(c.cadastroLojasAberto === false){
      $('btnAbrirCadastro').style.display='none';
      $('cadastroLoja').style.display='none';
    }
  }catch(e){ /* sem resposta, mantém o botão; o servidor decide */ }
}
const ICO = {
  dinheiro:'<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><rect x="2.5" y="6" width="19" height="12" rx="2"/><circle cx="12" cy="12" r="3"/></svg>',
  maquininha:'<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="M6 7h12M9.5 17.5h.01M12 17.5h.01M14.5 17.5h.01"/></svg>',
  online:'<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m4.5 12.5 5 5 10-11"/></svg>',
  bebida:'<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h12l-1.6 18h-8.8L6 3Z"/><path d="M6.7 9h10.6M13 3l2.2-1.2"/></svg>',
  alerta:'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 3 2.5 20h19L12 3Z"/><path d="M12 10v4.5M12 17.5h.01"/></svg>',
  relogio:'<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>',
  rotaVazia:'<svg width="64" height="64" viewBox="0 0 48 48" fill="none"><path d="M10 38 C10 24 38 26 38 12" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-dasharray="1 7"/><circle cx="10" cy="38" r="5" fill="none" stroke="currentColor" stroke-width="3"/><path d="M38 4c4.4 0 8 3.5 8 7.9 0 5.6-8 12.1-8 12.1S30 17.5 30 11.9C30 7.5 33.6 4 38 4Z" fill="none" stroke="currentColor" stroke-width="3"/></svg>'
};
const faixaPagamento = p => p.pagamento==='dinheiro'
  ? `<div class="faixa dinheiro">${ICO.dinheiro} DINHEIRO NA ENTREGA${p.trocoPara?` <small>· troco para ${brl(p.trocoPara)}</small>`:''}</div>`
  : p.pagamento==='maquininha' ? `<div class="faixa maquininha">${ICO.maquininha} LEVAR MAQUININHA <small>· cartão na entrega</small></div>`
  : `<div class="faixa online">${ICO.online} Já pago online</div>`;
const faixaBebida = `<div class="faixa bebida">${ICO.bebida} TEM BEBIDA <small>· cuidado no transporte</small></div>`;
const STATUS = {aguardando_confirmacao:'Aguardando confirmação no iFood',confirmado:'Confirmado',pronto:'Pronto',despachado:'Em rota',
  devolucao_pendente:'Devolução pendente',entregue:'Entregue',devolvido:'Devolvido',cancelado:'Cancelado'};
const iniciais = nome => nome.trim().split(/\s+/).slice(0,2).map(p=>p[0]).join('').toUpperCase();
const ROTULO_DECISAO = {integral:'pagamento integral', parcial:'pagamento parcial (metade)',
  nenhum:'nenhum pagamento'};
// Bloco da decisão do pagamento da rota cancelada. Pendente: a loja escolhe
// integral, parcial (metade) ou nenhum e confirma — só então o valor entra
// no faturamento do motoboy. Sugestão pré-marcada: cancelou logo após o
// despacho (motoboy nem se encaminhou) -> nenhum; senão, integral.
function blocoDecisaoCancelamento(p){
  const d = p.pagamentoRotaCancelada;
  if(!d) return '';
  if(d.status==='decidido'){
    return `<div class="decisao-feita">${ICO.online} Pagamento da rota cancelada: <b>${ROTULO_DECISAO[d.opcao]}</b>
      (${brl(d.valorPago)}) — decidido por ${esc(d.decididoPor||'loja')} em
      ${new Date(d.decididoEm).toLocaleString('pt-BR',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}.</div>`;
  }
  const minutos = p.despachadoEm ? (Date.now()-new Date(p.despachadoEm).getTime())/60000 : 999;
  const sugestao = minutos < 3 ? 'nenhum' : 'integral';
  const marcada = decisaoCancelamentoSel[p.id] || sugestao;
  const opcao = (valor, rotulo, preco) => `
    <label class="opcao-cancelamento">
      <input type="radio" name="opcao-cancel-${p.id}" id="opcao-cancel-${p.id}-${valor}" value="${valor}"
        ${marcada===valor?'checked':''} data-acao="registrarDecisaoCancelamento" data-args="'${p.id}',this" data-evento="change">
      <span>${rotulo}</span>
      ${sugestao===valor?'<span class="sugestao">sugestão</span>':''}
      <span class="valor-opcao">${brl(preco)}</span>
    </label>`;
  return `<div class="decisao-cancelamento" data-decisao="${p.id}">
    <div class="titulo">${ICO.alerta} Pagamento da rota cancelada — aguardando sua decisão</div>
    <p class="explica">O valor da rota (${brl(d.valorRota)}) ainda <b>não entrou</b> no faturamento do motoboy.
      Escolha como a loja vai pagar esta rota e confirme:</p>
    <div class="opcoes-cancelamento" role="radiogroup" aria-label="Pagamento da rota cancelada do pedido ${esc(p.codigo)}">
      ${opcao('integral','Pagamento integral da rota', d.valorRota)}
      ${opcao('parcial','Pagamento parcial (metade)', Math.round(d.valorRota/2*100)/100)}
      ${opcao('nenhum','Nenhum pagamento (nem se encaminhou)', 0)}
    </div>
    <button class="btn confirmar-decisao" data-acao="decidirPagamentoCancelamento" data-args="'${p.id}'">Confirmar decisão</button>
  </div>`;
}
function blocoCancelamentoIfood(p){
  const c = p.cancelamentoIfood;
  if(!c || c.status==='confirmado') return '';
  const rotulo = {solicitado:'Cancelamento solicitado ao iFood — aguardando confirmação',
    aguardando_cliente:'Negociação de cancelamento aberta pelo cliente no iFood',
    recusado:'Cancelamento recusado pelo iFood'}[c.status] || 'Cancelamento no iFood';
  return `<div class="aviso-cancelamento-ifood ${c.status==='recusado'?'recusado':''}" role="alert">
    ${ICO.alerta} <b>${rotulo}.</b> ${esc(c.mensagem||'')}
    ${c.motivo?`<br><span>Motivo: ${esc(c.motivo)}</span>`:''}
  </div>`;
}
function nomeMotoboy(id){
  const m = (estado?.motoboys || []).find(x=>x.id===id);
  return m ? m.nome : 'motoboy';
}
function cardPedido(p, ehAdmin){
  const naFila = ['aguardando_confirmacao','confirmado','pronto'].includes(p.status);
  const selecionavel = ['confirmado','pronto'].includes(p.status);
  const horaDespacho = p.despachadoEm
    ? new Date(p.despachadoEm).toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'}) : '';
  return `
    <article class="pedido ${['devolucao_pendente','devolvido'].includes(p.status)?'cancelado':''} ${selecionavel?'selecionavel':''} ${selecionados.has(p.id)?'selecionado':''}"
      data-pedido-card="${p.id}" ${selecionavel?`data-acao="cliqueCardPedido" data-args="event,'${p.id}'"` : ''}>
      <div class="cab">
        ${selecionavel?`<label class="seletor-pedido" title="Selecionar para despacho">
          <input type="checkbox" class="selPedido" value="${p.id}" ${selecionados.has(p.id)?'checked':''} data-acao="alternarSelecao" data-args="'${p.id}',this.checked" data-evento="change" aria-label="Selecionar pedido ${esc(p.codigo)} para despacho">
          <span class="circulo-selecao" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m4.5 12.5 5 5 10-11"/></svg></span>
        </label>`:''}
        <span class="codigo">#${esc(p.codigo)}</span>
        <span class="cliente">${esc(p.cliente)}</span>
        <span class="selo-selecionado">Selecionado</span>
        <span class="status ${['devolucao_pendente','devolvido'].includes(p.status)?'devolucao':p.status}">${p.status==='devolvido'?'Devolvido — decidir pagamento':p.status==='devolucao_pendente'?'Cancelado — retornar à loja':STATUS[p.status]||esc(p.status)}</span>
      </div>
      ${!naFila && p.motoboyId?`<div class="faixas"><span class="faixa u55">
        <span class="avatar u56">${esc(iniciais(nomeMotoboy(p.motoboyId)))}</span>
        Com <b>${esc(nomeMotoboy(p.motoboyId))}</b>${horaDespacho?` · despachado às ${horaDespacho}`:''}</span></div>`:''}
      <div class="faixas">${faixaPagamento(p)}${p.temBebida?faixaBebida:''}</div>
      <div class="detalhes">${esc(p.itensResumo)}<br>${esc(p.endereco)} · ${esc(p.bairro)}<br>
        Pedido <b>${brl(p.valorPedido)}</b>${p.valorRota?` · rota <b>${brl(p.valorRota)}</b>`:''}
        ${(p.distanciaChegadaM??0)>300?`<br>⚠ CHEGUEI a <b>${p.distanciaChegadaM} m</b> do cliente (sinal, conferir)`:''}
        ${(p.distanciaConfirmacaoM??0)>300?`<br>⚠ Entrega confirmada a <b>${p.distanciaConfirmacaoM} m</b> do cliente (sinal, conferir)`:''}
        ${p.localizadorIlegivel?`<br>⚠ Localizador do pedido <b>ilegível</b> no sistema (dado guardado preservado; fale com o suporte)`:''}</div>
      ${p.observacaoCliente?`<div class="obs"><b>Obs. do cliente:</b> ${esc(p.observacaoCliente)}</div>`:''}
      ${p.status==='devolucao_pendente'?`
        <div class="rodape"><span class="aviso-cancelado">${ICO.alerta} Cancelado já despachado — o motoboy precisa retornar com o pedido para devolver na loja.</span></div>
        <div class="rodape">${p.codigoDevolucao
          ? `<span>Código de devolução (informe ao motoboy):</span> <span class="cod-devolucao">${esc(p.codigoDevolucao)}</span>`
          : `<button class="btn" data-acao="acaoPedido" data-args="'${p.id}','gerar-codigo-devolucao'">Gerar código de devolução</button>`}</div>
        ${prazoDevolucaoTexto(p)}
        ${ehAdmin?`<div class="rodape"><button class="sec mini" data-acao="pedidoNaoDevolvido" data-args="'${p.id}',${escJs(p.codigo)},${p.valorPedido||0}">Pedido não devolvido</button></div>`:''}`:''}
      ${p.status==='devolvido'?`
        <div class="rodape"><span class="aviso-cancelado">${ICO.alerta} Cancelado e já devolvido na loja.</span></div>`:''}
      ${blocoCancelamentoIfood(p)}
      ${ehAdmin ? blocoDecisaoCancelamento(p) : ''}
      ${ehAdmin && p.localizacaoErrada?.status==='pendente'?`
        <div class="obs"><b>Localização errada relatada pelo motoboy.</b> Aprovar a correção pode gerar ajuste no faturamento.</div>
        <div class="rodape">
          <button class="btn mini" data-acao="aprovarLoc" data-args="'${p.id}',true">Aprovar correção</button>
          <button class="sec mini" data-acao="aprovarLoc" data-args="'${p.id}',false">Recusar</button>
        </div>`:''}
      ${naFila?`
        ${p.status==='aguardando_confirmacao'?`<div class="obs">Confirme este pedido do jeito que a loja já faz no iFood (Gestor/PDV). Assim que confirmar, ele libera para despacho aqui. Para cancelar, use o painel do iFood.</div>`:''}
        <div class="rodape">
          <input type="text" id="obs-${p.id}" placeholder="observação do lojista" maxlength="500" value="${esc(p.observacaoLoja||'')}" aria-label="Observação do lojista">
          <label class="check-bebida"><input type="checkbox" id="beb-${p.id}" ${p.temBebida?'checked':''}> bebida</label>
          <button class="sec mini" data-acao="editarPedido" data-args="'${p.id}'">Salvar</button>
          ${p.status==='confirmado'?`<button class="btn mini" data-acao="acaoPedido" data-args="'${p.id}','pronto'">Marcar pronto</button>`:''}
        </div>`
      : `<div class="obs"><b>Obs. da loja:</b> ${esc(p.observacaoLoja||'—')} <span class="muted">(travada após o despacho)</span></div>
        ${p.status==='despachado'?`<div class="rodape">
          <button class="sec mini" data-acao="retornarPedido" data-args="'${p.id}',${escJs(p.codigo)}">Retornar para a fila (trocar motoboy)</button>
          ${ehAdmin?`<button class="sec mini" data-acao="encerrarPedidoPreso" data-args="'${p.id}',${escJs(p.codigo)}">Remover da fila (pedido preso)</button>`:''}
        </div>`:''}`}
    </article>`;
}

// Assinatura: aviso de vencimento/carência e tela de serviço
// pausado. Pausada, o servidor recusa operar; aqui a mensagem é clara
// e o resto do painel fica escondido até reativar.
function renderAvisoAssinatura(){
  const caixa = $('avisoAssinatura');
  if(!caixa) return;
  const a = estado && estado.loja ? estado.loja.assinatura : null;
  const app = $('app');
  if(estado && estado.assinaturaIndisponivel){
    // falha transitória ao confirmar o serviço — servidor
    // recusou operar (falha fechado); verificar de novo costuma resolver.
    caixa.style.display='block';
    caixa.innerHTML = '<h2 class="u36">Não foi possível confirmar o estado do serviço</h2>' +
      '<p class="u23">Houve uma falha temporária e, por segurança, nada novo foi liberado. ' +
      'Seus dados estão preservados.</p>' +
      '<button class="sec" data-acao="recarregar">Verificar de novo</button> ' +
      '<button class="sec" data-acao="sair">Sair</button>';
    if(app) app.querySelectorAll(':scope > *:not(#avisoAssinatura)').forEach(el=>{ el.style.display='none'; });
    const fab = $('chatFab'); if(fab) fab.classList.remove('visivel');
    return;
  }
  if(!a || a.status==='sem_assinatura' || a.status==='ativa'){
    caixa.style.display='none'; caixa.innerHTML='';
    if(app) app.querySelectorAll(':scope > *:not(#avisoAssinatura)').forEach(el=>{ el.style.display=''; });
    return;
  }
  caixa.style.display='block';
  if(a.pausada){
    caixa.innerHTML = '<h2 class="u36">Serviço pausado</h2>' +
      '<p class="u23"><b>Favor entrar em contato com o administrador do RotaCerta para reativar.</b></p>' +
      '<p class="muted">Seus dados estão preservados e voltam assim que o serviço for reativado.</p>' +
      '<button class="sec" data-acao="recarregar">Já reativei, verificar</button> ' +
      '<button class="sec" data-acao="sair">Sair</button>';
    if(app) app.querySelectorAll(':scope > *:not(#avisoAssinatura)').forEach(el=>{ el.style.display='none'; });
    const fab = $('chatFab'); if(fab) fab.classList.remove('visivel');
    return;
  }
  if(app) app.querySelectorAll(':scope > *:not(#avisoAssinatura)').forEach(el=>{ el.style.display=''; });
  caixa.innerHTML = '<b>Assinatura:</b> ' + esc(a.mensagem || '');
}

function render(){
  if(!estado) return;
  const campos = capturarCampos();
  const foco = capturarFoco();
  const rolagem = window.scrollY || 0;
  // Seleção só sai se o pedido deixar a fila (despachado/cancelado por outro caminho).
  const naFila = new Set(estado.pedidos.filter(p=>['confirmado','pronto'].includes(p.status)).map(p=>p.id));
  [...selecionados].forEach(id=>{ if(!naFila.has(id)) selecionados.delete(id); });
  const ehAdmin = estado.eu && estado.eu.perfil==='administrador';
  $('subTopo').textContent = 'PAINEL DA LOJA';
  $('lojaInfo').innerHTML = `<b>${esc(estado.loja.nome)}</b> · ${estado.loja.aberta?'aberta':'fechada'} · iFood ${estado.ifoodLigado?'ligado':'desligado'}`;
  renderAvisoAssinatura();
  renderAceiteDocumentos();
  $('btnLoja').textContent = estado.loja.aberta ? 'Fechar loja' : 'Abrir loja';
  $('btnLoja').style.display = ehAdmin ? '' : 'none';
  $('kpiSaldoCaixa').style.display = ehAdmin ? '' : 'none';
  const btnAtualizar = $('btnAtualizarPedidos');
  if(btnAtualizar) btnAtualizar.parentElement.style.display = ehAdmin ? '' : 'none';
  document.querySelectorAll('[data-admin-only]').forEach(el=>{ el.style.display = ehAdmin ? '' : 'none'; });
  document.querySelectorAll('.cfg-admin').forEach(el=>{ el.style.display = ehAdmin ? '' : 'none'; });
  const cadastroAdmin = $('cadastroAdmin');
  if(cadastroAdmin) cadastroAdmin.style.display = ehAdmin ? '' : 'none';
  if(!ehAdmin && ['mapa','config','faturamento'].includes(abaAtual)) trocarAba('pedidos');
  $('chatFab').classList.add('visivel');
  if((estado.loja.assinatura && estado.loja.assinatura.pausada) || estado.assinaturaIndisponivel) $('chatFab').classList.remove('visivel');
  atualizarBolinhaChat();
  const ativos = estado.motoboys.filter(m=>m.ativoHoje && m.statusVinculo==='ativo' && m.presenca==='nesta_loja');
  const fila = estado.pedidos.filter(p=>['aguardando_confirmacao','confirmado','pronto'].includes(p.status));
  const emRota = estado.pedidos.filter(p=>p.status==='despachado');
  const saldoTotal = estado.resumo?.saldoTotal ?? (estado.lancamentos||[]).reduce((s,l)=>s+l.valor,0);
  $('kpiFila').textContent = fila.length;
  const badge = $('badgePedidos');
  badge.hidden = fila.length===0; badge.textContent = fila.length;
  $('kpiRota').textContent = emRota.length;
  const badgeDesp = $('badgeDespachados');
  const totalDespachados = estado.pedidos.filter(p=>['despachado','devolucao_pendente'].includes(p.status)).length;
  badgeDesp.hidden = totalDespachados===0; badgeDesp.textContent = totalDespachados;
  $('kpiMotoboys').textContent = ativos.length;
  const pendentesValores = (estado.saldosADevolver||[]).filter(x=>x.status==='pendente').length;
  const badgeValores = $('badgeValores');
  if(badgeValores){ badgeValores.hidden = pendentesValores===0; badgeValores.textContent = pendentesValores; }
  renderValoresReceber();
  $('kpiSaldo').textContent = brl(saldoTotal);
  $('motoboyDespacho').innerHTML = ativos.map(m=>`<option value="${m.id}">${esc(m.nome)} (${esc(rotuloStatusMotoboy(m.status))})</option>`).join('')
    || '<option value="">nenhum motoboy ativo</option>';
  if(motoboyDespachoSel && ativos.some(m=>m.id===motoboyDespachoSel))
    $('motoboyDespacho').value = motoboyDespachoSel;
  else motoboyDespachoSel = $('motoboyDespacho').value;
  // Saldo/histórico não somem por status: convite pendente/recusado de
  // quem já trabalhou continua no faturamento/acerto (bug 17/12/2026).
  const comHistoricoLoja = m => ['ativo','suspenso','desligado'].includes(m.statusVinculo)
    || (estado.lancamentos||[]).some(l=>l.motoboyId===m.id)
    || (estado.saldosADevolver||[]).some(x=>x.motoboyId===m.id)
    || (estado.resumo?.saldoPorMotoboy?.[m.id] ?? 0) !== 0;
  if($('finMotoboy')){
    const selFin = $('finMotoboy').value;
    $('finMotoboy').innerHTML = estado.motoboys.filter(comHistoricoLoja).map(m=>`<option value="${m.id}">${esc(m.nome)}${m.statusVinculo==='desligado'?' (desligado)':m.statusVinculo==='pendente'?' (convite pendente)':''}</option>`).join('');
    const selExtrato = $('extratoMotoboy');
    if(selExtrato){
      const atual = selExtrato.value;
      selExtrato.innerHTML = '<option value="">Todos os motoboys</option>' +
        estado.motoboys.filter(comHistoricoLoja)
          .map(m=>`<option value="${m.id}">${esc(m.nome)}${m.statusVinculo==='desligado'?' (desligado)':m.statusVinculo==='pendente'?' (convite pendente)':''}</option>`).join('');
      selExtrato.value = atual;
      const hoje = new Date().toLocaleDateString('en-CA');
      if(!$('extratoFim').value) $('extratoFim').value = hoje;
      if(!$('extratoInicio').value)
        $('extratoInicio').value = new Date(Date.now()-29*24*3600_000).toLocaleDateString('en-CA');
    }
    if(selFin) $('finMotoboy').value = selFin;
  }

  // Pendências de decisão do pagamento de rotas canceladas: alerta visível
  // no topo da fila até a loja decidir (o valor não entrou no faturamento).
  const decisoesPendentes = estado.pedidos.filter(p=>p.pagamentoRotaCancelada?.status==='pendente');
  $('alertasDecisao').innerHTML = decisoesPendentes.length
    ? `<div class="pendente" role="alert">${ICO.alerta} ${decisoesPendentes.length}
       ${decisoesPendentes.length===1?'rota cancelada aguarda':'rotas canceladas aguardam'} sua decisão de pagamento
       (integral, metade ou nenhum) — o valor ainda não entrou no faturamento do motoboy.</div>` : '';

  // Fila de Pedidos: só o que aguarda despacho. Despachados (em rota e
  // devolução pendente de cancelado já despachado) ficam na aba própria,
  // identificados com o motoboy. Cancelado sem despacho some das telas.
  const filaPedidos = estado.pedidos.filter(p=>
    ['aguardando_confirmacao','confirmado','pronto'].includes(p.status));
  const despachados = estado.pedidos.filter(p=>
    ['despachado','devolucao_pendente'].includes(p.status) ||
    (p.status==='devolvido' && p.pagamentoRotaCancelada?.status==='pendente'));
  $('pedidos').innerHTML = filaPedidos.map(p=>cardPedido(p, ehAdmin)).join('')
    || `<div class="vazio">${ICO.rotaVazia}<b>Nenhum pedido na fila</b>
        <p>Quando um pedido do iFood chegar, ele aparece aqui em até ~30 segundos. Pedidos em rota ficam na aba Despachados.</p></div>`;
  $('pedidosDespachados').innerHTML = despachados.map(p=>cardPedido(p, ehAdmin)).join('')
    || `<div class="vazio">${ICO.rotaVazia}<b>Nenhum pedido despachado</b>
        <p>Despache pedidos da fila e eles aparecem aqui, com o motoboy de cada um.</p></div>`;

  const rotuloPresenca = {
    nesta_loja:'Nesta loja agora', indisponivel_agora:'Indisponível agora',
    convite_pendente:'Convite pendente', suspenso:'Suspenso', desligado:'Desligado',
  };
  const cardMotoboy = (m) => {
    const saldo = estado.resumo?.saldoPorMotoboy?.[m.id] ?? (estado.lancamentos||[]).filter(l=>l.motoboyId===m.id).reduce((s,l)=>s+l.valor,0);
    const aviso15 = m.statusVinculo==='ativo' && m.diasParaDesvinculo!==undefined && m.diasParaDesvinculo<=3
      ? `<div class="pendente">Sem atividade: o vínculo será desfeito em ${m.diasParaDesvinculo} dia(s). <button class="btn mini" data-acao="acaoVinculo" data-args="'${m.id}','renovar'">Renovar vínculo</button></div>` : '';
    const botoes = m.statusVinculo==='pendente'
      ? `<button class="perigo mini" data-acao="acaoVinculo" data-args="'${m.id}','cancelar-convite'">Cancelar convite</button>`
      : m.statusVinculo==='ativo'
        ? `<button class="sec mini" data-acao="verIdentificacao" data-args="'${m.id}',${escJs(m.nome)}">Ver identificação</button>
           <button class="sec mini" data-acao="acaoVinculo" data-args="'${m.id}','suspender'">Suspender</button>
           <button class="perigo mini" data-acao="acaoVinculo" data-args="'${m.id}','desligar'">Desligar vínculo</button>`
        : m.statusVinculo==='suspenso'
          ? `<button class="sec mini" data-acao="verIdentificacao" data-args="'${m.id}',${escJs(m.nome)}">Ver identificação</button>
             <button class="btn mini" data-acao="acaoVinculo" data-args="'${m.id}','reativar'">Reativar vínculo</button>
             <button class="perigo mini" data-acao="acaoVinculo" data-args="'${m.id}','desligar'">Desligar vínculo</button>`
          : '<span class="muted">Para voltar, convide de novo pelo código dele.</span>';
    return `<div class="motoboy">
      <div class="cab">
        <span class="avatar">${esc(iniciais(m.nome))}</span>
        <span class="ponto ${m.presenca==='nesta_loja' && m.ativoHoje?'ativo':''}"></span>
        <span class="nome">${esc(m.nome)}</span>
        <span class="placa">${esc(m.placa)}</span>
        <span class="status">${esc(rotuloPresenca[m.presenca] || m.statusVinculo || '')}</span>
        ${m.statusVinculo==='ativo'?`<label class="switch"><input type="checkbox" ${m.ativoHoje?'checked':''} data-acao="ativar" data-args="'${m.id}',this.checked" data-evento="change"> na escala</label>`:''}
      </div>
      <div class="detalhes">Status <b>${esc(rotuloStatusMotoboy(m.status))}</b> · fila ${m.ordemFila} · telefone ${esc(m.telefone)} · saldo <b>${brl(saldo)}</b> · CPF ${esc(m.cpf)}</div>
      ${aviso15}
      ${['ativo','suspenso'].includes(m.statusVinculo)?`<div class="diaria-editor">
        <label for="diaria-${m.id}">Diária R$</label>
        <input id="diaria-${m.id}" type="text" inputmode="decimal"
          value="${Number(m.diaria).toFixed(2).replace('.',',')}" aria-label="Diária de ${esc(m.nome)} em reais">
        <button class="btn mini" data-acao="salvarDiaria" data-args="'${m.id}'">Salvar diária</button>
        <span class="nota">Diária deste vínculo (vale quando o turno não tem valor próprio). A mudança vale para os próximos lançamentos.</span>
      </div>`:''}
      <div class="rodape">${botoes}</div>
    </div>`;
  };
  const vinculados = estado.motoboys.filter(m=>['ativo','suspenso'].includes(m.statusVinculo));
  const convites = estado.motoboys.filter(m=>m.statusVinculo==='pendente');
  const desligados = estado.motoboys.filter(m=>m.statusVinculo==='desligado');
  $('motoboys').innerHTML =
    (vinculados.map(cardMotoboy).join('') ||
      `<div class="vazio">${ICO.rotaVazia}<b>Nenhum motoboy vinculado</b><p>Peça o código identificador ao motoboy e convide no formulário abaixo.</p></div>`) +
    (convites.length ? `<h3>Convites pendentes</h3>` + convites.map(cardMotoboy).join('') : '') +
    (desligados.length ? `<h3>Desligados (histórico e saldo preservados)</h3>` + desligados.map(cardMotoboy).join('') : '');

  $('usuariosAdmin').innerHTML = ehAdmin && estado.usuarios && estado.usuarios.length ? `
    <h3>Usuários e sessões</h3>
    <p class="desc">Quem usa o sistema nesta loja. Encerrar sessões obriga a pessoa a entrar de novo; desativar bloqueia o login e derruba as sessões na hora.</p>
    ${estado.usuarios.map(u=>`<div class="motoboy"><div class="cab">
      <span class="nome">${esc(u.nome)}</span><span class="placa">${esc(u.perfil)}</span>
      ${u.ativo===false?'<span class="status devolucao">Desativado</span>':''}
      <span class="muted">${esc(u.login)}</span></div>
      <div class="rodape">
        <button class="sec mini" data-acao="encerrarSessoesUsuario" data-args="'${u.id}'">Encerrar sessões</button>
        ${u.id===estado.eu.id ? '' : `<button class="sec mini" data-acao="abrirResetSenha" data-args="'usuario','${u.id}',${escJs(u.nome)}">Resetar senha</button>`}
        ${u.senhaTemporaria ? '<span class="muted">senha temporária pendente</span>' : ''}
        ${u.id===estado.eu.id ? '<span class="muted">você</span>' : (u.ativo===false
          ? `<button class="btn mini" data-acao="alternarUsuarioAtivo" data-args="'${u.id}',true">Reativar acesso</button>`
          : `<button class="perigo mini" data-acao="alternarUsuarioAtivo" data-args="'${u.id}',false">Desativar acesso</button>`)}
      </div></div>`).join('')}` : '';

  $('faturamento').innerHTML = estado.motoboys.filter(comHistoricoLoja).map(m=>{
    const ls = (estado.lancamentos||[]).filter(l=>l.motoboyId===m.id);
    const saldo = estado.resumo?.saldoPorMotoboy?.[m.id] ?? ls.reduce((s,l)=>s+l.valor,0);
    const rotas = estado.resumo?.rotasPorMotoboy?.[m.id] ?? ls.filter(l=>l.tipo==='taxa_entrega').length;
    const caixa = estado.resumo?.caixaPorMotoboy?.[m.id] ?? estado.pedidos.filter(p=>p.motoboyId===m.id&&p.valorRecebido).reduce((s,p)=>s+p.valorRecebido,0);
    return `<div class="fin">
      <div class="cab"><span class="nome">${esc(m.nome)}</span>
        ${m.statusVinculo==='desligado'?'<span class="selo desligado">Desligado — acerto aberto</span>':m.statusVinculo==='pendente'?'<span class="selo convite">Convite pendente — acerto aberto</span>':m.statusVinculo==='recusado'?'<span class="selo desligado">Convite recusado — acerto aberto</span>':''}
        <span class="saldo ${saldo<0?'neg':''}">${brl(saldo)}</span></div>
      <div class="meta">${rotas} entregas · caixa a devolver ${brl(caixa)}</div>
      <div class="u57"><button class="btn-pagar-motoboy" data-acao="prepararPagamento" data-args="'${m.id}',${saldo}">Pagar ${esc(m.nome.split(' ')[0])}${saldo>0?' · '+brl(saldo):''}</button></div>
      <div class="lancamentos">${ls.slice(-8).reverse().map(l=>`
        <div class="lanc"><span class="quando">${new Date(l.criadoEm).toLocaleString('pt-BR',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}</span>
        <span class="desc-l">${esc(l.descricao)}</span>
        <span class="valor ${l.valor>=0?'pos':'neg'}">${l.valor>=0?'+':'−'} ${brl(Math.abs(l.valor))}</span></div>`).join('')
        || '<span class="muted">Sem lançamentos ainda.</span>'}</div>
    </div>`;
  }).join('') + decisoesPendentes.map(p=>{
    const m = estado.motoboys.find(x=>x.id===p.pagamentoRotaCancelada.motoboyId);
    return `<div class="pendente">${ICO.alerta} Rota cancelada do pedido #${esc(p.codigo)}${m?` (${esc(m.nome)})`:''}:
      pagamento de ${brl(p.pagamentoRotaCancelada.valorRota)} aguardando sua decisão na aba Despachados — ainda não entrou no saldo.</div>`;
  }).join('') + (estado.solicitacoes||[]).filter(s=>s.status==='pendente').map(s=>{
    const m = estado.motoboys.find(x=>x.id===s.motoboyId);
    return `<div class="pendente">${ICO.relogio} ${s.tipo==='pagamento'?'Pagamento':'Vale'} de ${brl(s.valor)}${m?` para ${esc(m.nome)}`:''} aguardando confirmação no app dele.</div>`;
  }).join('');

  renderChatFlutuante();

  if(ehAdmin && estado.tabela){
    $('tabela').innerHTML = `<span class="muted">Versão atual ${estado.tabela.versao} da tabela</span>
      <div class="chips">${estado.tabela.faixas.map(f=>`<span class="chip">até ${f.ateKm} km · ${brl(f.valor)}</span>`).join('')}
      ${estado.tabela.regioes.map(r=>`<span class="chip regiao">${esc(r.nome)} · ${brl(r.valor)}</span>`).join('')}</div>`;
    $('avisoTabela').innerHTML = estado.loja.aberta
      ? '<div class="aviso-loja-aberta">Loja aberta: o mapa é só consulta. Feche a loja (botão no topo) para editar raios, regiões e valores.</div>' : '';
    garantirRascunho();
    const editando = document.activeElement && document.activeElement.closest &&
      document.activeElement.closest('#editorTabela, #mapaRaios, #editorTurnos');
    if(!editando){ desenharMapaRaios(); renderEditorTabela(); renderEditorTurnos(); }
    sincronizarEdicaoLocalizacao();
    renderConfiguracoes();
  }
  atualizarContagemSelecao();
  restaurarCampos(campos);
  restaurarFoco(foco);
  if(Math.abs((window.scrollY || 0) - rolagem) > 2)
    window.scrollTo({top:rolagem});
}

/* ===== Mapa de raios/regiões em SVG próprio (sem CDN, funciona offline) ===== */
function garantirRascunho(){
  if(!rascunho || (!rascunhoSujo && rascunhoVersao !== estado.tabela.versao)){
    rascunho = JSON.parse(JSON.stringify({faixas:estado.tabela.faixas, regioes:estado.tabela.regioes}));
    rascunhoVersao = estado.tabela.versao; rascunhoSujo = false;
  }
}
let mapaRaios = null, camadaRaios = null, centroMapaRaios = null;
function desenharMapaRaios(){
  garantirRascunho();
  const el = $('mapaRaios');
  if(!el || !estado || !estado.loja) return;
  const lat = estado.loja.lat, lng = estado.loja.lng;
  const valida = Number.isFinite(lat) && Number.isFinite(lng)
    && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
  if(!valida){
    mapaRaios = null; camadaRaios = null; centroMapaRaios = null;
    el.innerHTML = '<p class="mapa-indisponivel"><b>Localização da loja ainda não configurada.</b><br>'
      + 'Defina o ponto exato em <b>Configurações → Localização da loja</b> — '
      + 'é dele que os raios de valor partem.</p>';
    return;
  }
  if(typeof L === 'undefined'){
    el.innerHTML = '<p class="mapa-indisponivel">Mapa indisponível agora '
      + '(sem conexão com o OpenStreetMap). Os raios e valores continuam '
      + 'editáveis na lista abaixo, a partir da localização salva da loja.</p>';
    return;
  }
  if(abaAtual !== 'mapa' && !mapaRaios) return; // Leaflet precisa do mapa visível p/ medir
  const maiorRaioKm = Math.max(3, ...rascunho.faixas.map(f=>f.ateKm||0));
  if(!mapaRaios){
    el.innerHTML = '';
    mapaRaios = L.map(el, {scrollWheelZoom:true}).setView([lat,lng], 13);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
    }).addTo(mapaRaios);
    camadaRaios = L.layerGroup().addTo(mapaRaios);
    centroMapaRaios = {lat, lng};
    mapaRaios.fitBounds(L.circle([lat,lng], {radius:maiorRaioKm*1000}).getBounds().pad(0.08));
  } else if(!centroMapaRaios
      || Math.abs(centroMapaRaios.lat-lat) > 1e-9
      || Math.abs(centroMapaRaios.lng-lng) > 1e-9){
    // Localização da loja mudou nas Configurações: raios acompanham.
    centroMapaRaios = {lat, lng};
    mapaRaios.fitBounds(L.circle([lat,lng], {radius:maiorRaioKm*1000}).getBounds().pad(0.08));
  }
  camadaRaios.clearLayers();
  // Círculos de raio a partir do pin da loja (maior primeiro p/ o menor ficar clicável).
  [...rascunho.faixas].sort((a,b)=>b.ateKm-a.ateKm).forEach(f=>{
    L.circle([lat,lng], {radius:f.ateKm*1000, color:'#0b7a5c', weight:2,
      dashArray:'7 6', fillColor:'#0b7a5c', fillOpacity:0.05})
      .bindTooltip(`até ${f.ateKm} km · ${brl(f.valor)}`,
        {permanent:true, direction:'top', className:'rotulo-raio', opacity:1})
      .addTo(camadaRaios);
  });
  // Regiões nomeadas: círculo + centro arrastável (loja fechada).
  rascunho.regioes.forEach((r,i)=>{
    L.circle([r.lat,r.lng], {radius:r.raioKm*1000, color:'#f2a900',
      weight:i===regiaoSel?3:2, fillColor:'#f2a900',
      fillOpacity:i===regiaoSel?0.30:0.16})
      .bindTooltip(`${esc(r.nome)} · ${brl(r.valor)}`,
        {permanent:true, direction:'center', className:'rotulo-regiao', opacity:1})
      .on('click', ()=>{ regiaoSel = i; desenharMapaRaios(); renderEditorTabela(); })
      .addTo(camadaRaios);
    const centro = L.marker([r.lat,r.lng], {
      draggable: !estado.loja.aberta,
      title: r.nome,
      icon: L.divIcon({className:'', html:'<span class="centro-regiao u58"></span>',
        iconSize:[16,16], iconAnchor:[8,8]}),
    }).addTo(camadaRaios);
    centro.on('click', ()=>{ regiaoSel = i; desenharMapaRaios(); renderEditorTabela(); });
    centro.on('dragend', ()=>{
      if(estado.loja.aberta) return;
      const pos = centro.getLatLng();
      rascunho.regioes[i].lat = Math.round(pos.lat*1e6)/1e6;
      rascunho.regioes[i].lng = Math.round(pos.lng*1e6)/1e6;
      rascunhoSujo = true; regiaoSel = i;
      desenharMapaRaios(); renderEditorTabela();
    });
  });
  estado.pedidos
    .filter(p=>['aguardando_confirmacao','confirmado','pronto','despachado'].includes(p.status))
    .forEach(p=>{
      L.circleMarker([p.lat,p.lng], {radius:7, color:'#fff', weight:2,
        fillColor:'#c93a2a', fillOpacity:1})
        .bindTooltip(`#${esc(p.codigo)} ${esc(p.cliente)}`)
        .addTo(camadaRaios);
    });
  estado.motoboys.filter(m=>m.localizacao).forEach(m=>{
    L.circleMarker([m.localizacao.lat,m.localizacao.lng], {radius:7,
      color:'#fff', weight:2,
      fillColor: m.localizacao.suspeito ? '#f2a900' : '#0b7a5c', fillOpacity:1})
      .bindTooltip(esc(m.nome) + (m.localizacao.suspeito
        ? ' · localização suspeita (salto/velocidade) — sinal, conferir' : ''))
      .addTo(camadaRaios);
  });
  // Pin da loja por cima de tudo: é dele que os raios partem.
  L.marker([lat,lng], {
    title: estado.loja.nome, alt: 'Pin da loja',
    icon: L.divIcon({className:'pin-loja-wrap', html:PIN_LOJA_SVG,
      iconSize:[38,46], iconAnchor:[19,44]}),
  }).bindTooltip(esc(estado.loja.nome), {direction:'top', offset:[0,-42]})
    .addTo(camadaRaios);
  setTimeout(()=>{ if(mapaRaios) mapaRaios.invalidateSize(); }, 40);
}
function renderEditorTabela(){
  garantirRascunho();
  const travado = estado.loja.aberta;
  const dis = travado ? 'disabled' : '';
  const faixas = rascunho.faixas.map((f,i)=>`
    <div class="editor-linha">
      <span class="titulo" id="faixaTitulo-${i}">Faixa de raio ${i+1}: até <b>${f.ateKm} km</b></span>
      <span class="campos">
        <label class="campo-num">Raio até
          <input id="faixaRaioNum-${i}" type="text" inputmode="decimal"
            value="${f.ateKm}" ${dis} data-acao="editarFaixa" data-args="${i},'ateKm',this.value,this" data-evento="input"
            aria-label="Raio da faixa ${i+1} em km, digitável"> km</label>
        <label class="campo-num">R$
          <input id="faixaValor-${i}" type="text" inputmode="decimal"
            value="${f.valor}" ${dis} data-acao="editarFaixa" data-args="${i},'valor',this.value,this" data-evento="input"
            aria-label="Valor da faixa ${i+1}"></label>
        <button class="perigo mini" ${dis} data-acao="removerFaixa" data-args="${i}">Remover</button>
      </span>
      <input id="faixaRaioRange-${i}" type="range" min="0.5" max="30" step="0.5" value="${f.ateKm}" ${dis}
        data-acao="editarFaixa" data-args="${i},'ateKm',this.value,this" data-evento="input" aria-label="Raio da faixa ${i+1} em km">
    </div>`).join('');
  const regioes = rascunho.regioes.map((r,i)=>`
    <div class="editor-linha ${i===regiaoSel?'sel':''}">
      <span class="titulo">Região</span>
      <span class="campos">
        <input class="u59" id="regiaoNome-${i}" type="text" maxlength="80" value="${esc(r.nome)}" ${dis}
          data-acao="editarRegiao" data-args="${i},'nome',this.value,this" data-evento="input" aria-label="Nome da região">
        <label class="campo-num">Raio
          <input id="regiaoRaioNum-${i}" type="text" inputmode="decimal"
            value="${r.raioKm}" ${dis} data-acao="editarRegiao" data-args="${i},'raioKm',this.value,this" data-evento="input"
            aria-label="Raio da região em km, digitável"> km</label>
        <label class="campo-num">R$
          <input id="regiaoValor-${i}" type="text" inputmode="decimal"
            value="${r.valor}" ${dis} data-acao="editarRegiao" data-args="${i},'valor',this.value,this" data-evento="input"
            aria-label="Valor da região"></label>
        <button class="perigo mini" ${dis} data-acao="removerRegiao" data-args="${i}">Remover</button>
      </span>
      <label class="muted u60">Raio da região: <b id="regiaoRaioTexto-${i}">${r.raioKm} km</b> (digite, use o slider ou arraste o círculo no mapa para mover o centro)</label>
      <input id="regiaoRaioRange-${i}" type="range" min="0.3" max="10" step="0.1" value="${r.raioKm}" ${dis}
        data-acao="editarRegiao" data-args="${i},'raioKm',this.value,this" data-evento="input" aria-label="Raio da região em km">
    </div>`).join('');
  $('editorTabela').innerHTML =
    `<h3>Faixas de raio</h3>${faixas || '<p class="muted">Nenhuma faixa. Adicione uma abaixo.</p>'}
     <h3>Regiões nomeadas</h3>${regioes || '<p class="muted">Nenhuma região. Adicione uma abaixo.</p>'}`;
}
// Sincroniza slider <-> campo digitável e títulos SEM reconstruir o editor
// (reconstruir fecharia o teclado / interromperia o arrastar do slider).
function sincronizarEditorTabela(){
  rascunho.faixas.forEach((f,i)=>{
    const titulo = $('faixaTitulo-'+i);
    if(titulo) titulo.innerHTML = `Faixa de raio ${i+1}: até <b>${f.ateKm} km</b>`;
    [['faixaRaioNum-',f.ateKm],['faixaRaioRange-',f.ateKm],['faixaValor-',f.valor]].forEach(([pre,v])=>{
      const el = $(pre+i);
      if(el && document.activeElement!==el) el.value = v;
    });
  });
  rascunho.regioes.forEach((r,i)=>{
    const texto = $('regiaoRaioTexto-'+i);
    if(texto) texto.textContent = r.raioKm+' km';
    [['regiaoNome-',r.nome],['regiaoRaioNum-',r.raioKm],
     ['regiaoRaioRange-',r.raioKm],['regiaoValor-',r.valor]].forEach(([pre,v])=>{
      const el = $(pre+i);
      if(el && document.activeElement!==el) el.value = v;
    });
  });
}
function numeroEditorValido(campo, numero, origem){
  const valido = Number.isFinite(numero) &&
    (campo==='valor' ? numero>=0 : numero>0);
  if(origem){
    origem.classList.toggle('invalido', !valido);
    origem.setAttribute('aria-invalid', valido ? 'false' : 'true');
  }
  return valido;
}
function editarFaixa(i,campo,valor,origem){
  const numero = parseNumero(valor);
  if(!numeroEditorValido(campo, numero, origem)) return;
  rascunho.faixas[i][campo] = numero; rascunhoSujo = true;
  desenharMapaRaios(); sincronizarEditorTabela();
}
function editarRegiao(i,campo,valor,origem){
  if(campo!=='nome'){
    const numero = parseNumero(valor);
    if(!numeroEditorValido(campo, numero, origem)) return;
    rascunho.regioes[i][campo] = numero;
  } else {
    rascunho.regioes[i][campo] = valor;
  }
  rascunhoSujo = true; regiaoSel = i;
  desenharMapaRaios(); sincronizarEditorTabela();
}
function adicionarFaixa(){
  if(estado.loja.aberta) return toast('Feche a loja para editar a tabela.',true);
  garantirRascunho();
  const maior = Math.max(0,...rascunho.faixas.map(f=>f.ateKm));
  rascunho.faixas.push({ateKm:maior+3, valor:10}); rascunhoSujo = true;
  desenharMapaRaios(); renderEditorTabela();
}
async function removerFaixa(i){
  const f = rascunho.faixas[i];
  if(!await confirmarModal('Remover a faixa de raio até ' + f.ateKm + ' km (' + brl(f.valor) + ')? A remoção só vale ao salvar a nova versão.',
    {titulo:'Remover faixa', textoConfirmar:'Remover', perigo:true, focoCancelar:true})) return;
  rascunho.faixas.splice(i,1); rascunhoSujo = true;
  desenharMapaRaios(); renderEditorTabela();
}
function adicionarRegiao(){
  if(estado.loja.aberta) return toast('Feche a loja para editar a tabela.',true);
  garantirRascunho();
  rascunho.regioes.push({nome:'Nova região', lat:estado.loja.lat+0.02, lng:estado.loja.lng+0.02, raioKm:2, valor:12});
  regiaoSel = rascunho.regioes.length-1; rascunhoSujo = true;
  desenharMapaRaios(); renderEditorTabela();
}
async function removerRegiao(i){
  const r = rascunho.regioes[i];
  if(!await confirmarModal('Remover a região "' + r.nome + '" (' + brl(r.valor) + ')? A remoção só vale ao salvar a nova versão.',
    {titulo:'Remover região', textoConfirmar:'Remover', perigo:true, focoCancelar:true})) return;
  rascunho.regioes.splice(i,1); regiaoSel = -1; rascunhoSujo = true;
  desenharMapaRaios(); renderEditorTabela();
}

function renderConfiguracoes(){
  if(!estado) return;
  const ehAdmin = estado.eu && estado.eu.perfil==='administrador';
  const integ = estado.integracaoIfood || {ligado:estado.ifoodLigado, merchantId:estado.loja.ifoodMerchantId||'', webhookUrl:location.origin+'/api/ifood/webhook'};
  const nome = $('cfgNomeLoja'), merch = $('cfgMerchantId');
  if(nome && !nome.dataset.sujo && document.activeElement!==nome) nome.value = estado.loja.nome || '';
  if(merch && !merch.dataset.sujo && document.activeElement!==merch) merch.value = integ.merchantId || '';
  [nome, merch].forEach(el=>{ if(el) el.disabled = !ehAdmin; });
  document.querySelectorAll('.cfg-admin').forEach(el=>{ el.style.display = ehAdmin ? '' : 'none'; });
  const st = $('cfgStatusIfood');
  if(st) st.innerHTML = integ.ligado
    ? '<b class="u37">● iFood ligado</b>'
      + (integ.merchantId ? ' — loja identificada e pronta para receber pedidos.' : ' — falta identificar esta loja abaixo.')
    : '<b class="u15">● iFood ainda não ligado</b> — conecte a loja pelo botão abaixo. '
      + 'Se não conectar, fale com o suporte do RotaCerta.';
  const dist = integ.distribuido || {conectado:false, precisaReconectar:false};
  const stDist = $('cfgStatusDistribuido');
  if(stDist) stDist.innerHTML = dist.conectado
    ? '<b class="u37">● Esta loja está conectada ao iFood</b> (autorização da loja ativa'
      + (dist.conectadoEm ? ' desde ' + new Date(dist.conectadoEm).toLocaleString('pt-BR') : '') + ').'
    : dist.precisaReconectar
      ? '<b class="u15">● A autorização desta loja venceu ou foi revogada.</b> '
        + 'Toque em “Conectar loja ao iFood” para autorizar de novo.'
      : '<b>○ Esta loja ainda não autorizou o RotaCerta no iFood.</b> '
        + 'Toque em “Conectar loja ao iFood” para autorizar.';
  const btnDesconectar = $('btnDesconectarIfood');
  if(btnDesconectar) btnDesconectar.style.display =
    (ehAdmin && (dist.conectado || dist.precisaReconectar)) ? 'inline-block' : 'none';
  const btnConectar = $('btnConectarIfood');
  if(btnConectar) btnConectar.textContent = dist.conectado
    ? 'Reconectar loja ao iFood' : 'Conectar loja ao iFood';
  const btnTestar = $('btnTestarConexaoIfood');
  if(btnTestar) btnTestar.textContent = (dist.conectado || dist.precisaReconectar)
    ? 'Verificar sincronização' : 'Testar conexão com o iFood';
  renderDiagnosticoIfood(integ.diagnostico || [], ehAdmin);
  renderLogisticaIfood(integ.logistica || [], ehAdmin);
  const sinc = integ.sincronizacao || {};
  const stSinc = $('cfgStatusSincronizacao');
  if(stSinc){
    const quando = v => v ? new Date(v).toLocaleString('pt-BR') : 'ainda não';
    stSinc.innerHTML = '<b>Sincronização de pedidos</b> (verificação automática a cada ~30s): '
      + 'última verificação: ' + esc(quando(sinc.ultimaVerificacaoEm))
      + ' · último pedido recebido: ' + esc(quando(sinc.ultimoPedidoEm)) + '.'
      + (sinc.ultimoErro
        ? ' <b class="u15">Erro recente:</b> ' + esc(sinc.ultimoErro)
        : '');
  }
}
async function salvarConfiguracoes(){
  try{
    const d = await api('/api/loja/configuracoes','POST',{
      nome:$('cfgNomeLoja').value, ifoodMerchantId:$('cfgMerchantId').value.trim()});
    delete $('cfgNomeLoja').dataset.sujo; delete $('cfgMerchantId').dataset.sujo;
    estado.loja.nome = d.loja.nome; estado.loja.ifoodMerchantId = d.loja.ifoodMerchantId;
    if(estado.integracaoIfood) estado.integracaoIfood.merchantId = d.loja.ifoodMerchantId || '';
    toast('Configurações salvas.');
    recarregar();
  }catch(e){ toast(e.message,true); }
}
function usarMerchantId(id){
  const campo = $('cfgMerchantId');
  if(!campo) return;
  campo.value = id;
  campo.dataset.sujo = '1';
  campo.focus();
  toast('ID preenchido. Toque em Salvar para vincular esta loja.');
}
function mostrarLojasAutorizadas(lojas){
  const caixa = $('cfgLojasAutorizadas');
  if(!caixa) return;
  caixa.innerHTML = '';
  const salvo = (estado && estado.integracaoIfood && estado.integracaoIfood.merchantId)
    || (estado && estado.loja && estado.loja.ifoodMerchantId) || '';
  (lojas || []).forEach(loja => {
    const linha = document.createElement('div');
    linha.className = 'loja-autorizada';
    const dados = document.createElement('div');
    dados.className = 'dados';
    const nome = document.createElement('div');
    nome.className = 'nome';
    nome.textContent = loja.nome || 'Loja sem nome no iFood';
    if(salvo && loja.id === salvo){
      const selo = document.createElement('span');
      selo.className = 'selo-vinculado';
      selo.textContent = 'vinculado';
      nome.appendChild(document.createTextNode(' '));
      nome.appendChild(selo);
    }
    const codigo = document.createElement('code');
    codigo.textContent = loja.id;
    dados.appendChild(nome);
    dados.appendChild(codigo);
    const botao = document.createElement('button');
    botao.type = 'button';
    botao.className = 'sec cfg-admin';
    botao.textContent = 'Usar este ID';
    botao.onclick = () => usarMerchantId(loja.id);
    linha.appendChild(dados);
    linha.appendChild(botao);
    caixa.appendChild(linha);
  });
}

const ROTULO_OPERACAO_IFOOD = {
  autenticacao_centralizada:'Autenticação do aplicativo',
  conectar_iniciar:'Gerar código de vínculo',
  conectar_concluir:'Concluir autorização da loja',
  refresh_token:'Renovação do acesso da loja',
  listar_lojas:'Listar lojas autorizadas',
  polling_eventos:'Consulta de pedidos novos (polling)',
  acknowledgment:'Confirmação de leitura de eventos',
  detalhes_pedido:'Consulta dos detalhes do pedido',
  ready_to_pickup:'Aviso de pedido pronto',
  dispatch:'Aviso de despacho',
  verify_delivery_code:'Confirmação de entrega',
  webhook:'Webhook',
  processar_evento:'Processamento do evento',
};
function textoDiagnosticoIfood(erros){
  return (erros || []).map(e => [
    new Date(e.atualizadoEm).toLocaleString('pt-BR'),
    ROTULO_OPERACAO_IFOOD[e.operacao] || e.operacao,
    e.mensagemSimples,
    'Detalhe: ' + [e.metodo, e.endpoint].filter(Boolean).join(' ')
      + (e.statusHttp ? ' · HTTP ' + e.statusHttp : '')
      + (e.codigoErro ? ' · código ' + e.codigoErro : '')
      + (e.mensagemIfood ? ' · iFood: ' + e.mensagemIfood : '')
      + (e.tentativa ? ' · tentativa ' + e.tentativa : '')
      + (e.repeticoes > 1 ? ' · repetiu ' + e.repeticoes + 'x' : ''),
  ].join('\n')).join('\n\n');
}
const ROTULO_ETAPA_LOGISTICA = {
  assignDriver:'motoboy atribuído', goingToOrigin:'a caminho da loja',
  arrivedAtOrigin:'chegou na loja', dispatch:'saiu para entrega',
  arrivedAtDestination:'chegou no cliente',
};
function renderLogisticaIfood(itens, ehAdmin){
  const caixa = $('cfgLogisticaIfood');
  if(!caixa) return;
  caixa.innerHTML = '';
  if(!ehAdmin || !itens.length) return;
  const titulo = document.createElement('p');
  titulo.className = 'muted';
  titulo.textContent = 'Etapas de entrega avisadas ao iFood (Logistics), pedidos recentes:';
  caixa.appendChild(titulo);
  itens.forEach(p => {
    const linha = document.createElement('div');
    linha.className = 'erro-integracao';
    const etapas = Object.entries(p.etapas || {})
      .map(([etapa, r]) => (ROTULO_ETAPA_LOGISTICA[etapa] || etapa)
        + ' ' + new Date(r.em).toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'})
        + (r.jaEstava ? ' (já estava)' : ''))
      .join(' · ');
    linha.textContent = '#' + p.codigo + ' — ' + (etapas || 'nenhuma etapa confirmada ainda')
      + (p.codigoSolicitadoEm ? ' · código solicitado pelo iFood' : '');
    caixa.appendChild(linha);
  });
}
function renderDiagnosticoIfood(erros, ehAdmin){
  const caixa = $('cfgErrosIfood');
  const secao = $('cfgDiagnosticoIfood');
  if(secao) secao.style.display = ehAdmin ? '' : 'none';
  if(!caixa) return;
  caixa.innerHTML = '';
  if(!ehAdmin) return;
  if(!erros.length){
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'Nenhum erro registrado. A integração está saudável.';
    caixa.appendChild(p);
    return;
  }
  erros.forEach(e => {
    const cartao = document.createElement('div');
    cartao.className = 'erro-integracao';
    const quando = document.createElement('div');
    quando.className = 'quando';
    quando.textContent = new Date(e.atualizadoEm).toLocaleString('pt-BR')
      + ' · ' + (ROTULO_OPERACAO_IFOOD[e.operacao] || e.operacao)
      + (e.repeticoes > 1 ? ' · repetiu ' + e.repeticoes + 'x' : '');
    const simples = document.createElement('div');
    simples.className = 'simples';
    simples.textContent = e.mensagemSimples;
    const detalhes = document.createElement('details');
    const resumo = document.createElement('summary');
    resumo.textContent = 'Detalhe técnico (para o suporte)';
    const pre = document.createElement('pre');
    pre.textContent = textoDiagnosticoIfood([e]);
    detalhes.appendChild(resumo); detalhes.appendChild(pre);
    cartao.appendChild(quando); cartao.appendChild(simples); cartao.appendChild(detalhes);
    caixa.appendChild(cartao);
  });
}
async function copiarDiagnosticoIfood(){
  const erros = (estado && estado.integracaoIfood && estado.integracaoIfood.diagnostico) || [];
  const texto = erros.length ? textoDiagnosticoIfood(erros)
    : 'Nenhum erro registrado na integração iFood.';
  try{ await navigator.clipboard.writeText(texto); toast('Diagnóstico copiado (sem senhas nem tokens).'); }
  catch(e){ toast('Não consegui copiar automaticamente.', true); }
}
async function testarOuVerificarIfood(){
  const dist = (estado && estado.integracaoIfood && estado.integracaoIfood.distribuido) || {};
  if(dist.conectado || dist.precisaReconectar) return verificarSincronizacaoIfood();
  return testarConexaoIfood();
}
async function verificarSincronizacaoIfood(){
  const el = $('cfgTesteResultado');
  if(el) el.textContent = 'Verificando sincronização…';
  try{
    const d = await api('/api/ifood/verificar-sincronizacao','POST',{});
    if(el) el.textContent = (d.ok ? '✓ ' : '✗ ') + d.mensagem;
    toast(d.mensagem, !d.ok);
    recarregar();
  }catch(e){ if(el) el.textContent = '✗ ' + e.message; toast(e.message,true); }
}
async function testarConexaoIfood(){
  const el = $('cfgTesteResultado');
  if(el) el.textContent = 'Testando…';
  mostrarLojasAutorizadas([]);
  try{
    const d = await api('/api/ifood/testar-conexao','POST',{});
    if(el) el.textContent = (d.ok ? '✓ ' : '✗ ') + d.mensagem;
    mostrarLojasAutorizadas(d.lojasAutorizadas || []);
    toast(d.mensagem, !d.ok);
  }catch(e){ if(el) el.textContent = '✗ ' + e.message; toast(e.message,true); }
}
async function conectarIfoodIniciar(){
  const res = $('cfgConectarResultado');
  try{
    const d = await api('/api/ifood/conectar/iniciar','POST',{});
    $('cfgUserCode').textContent = d.userCode;
    const link = $('cfgVerificationUrl');
    link.href = d.verificationUrlComplete || d.verificationUrl;
    $('cfgConectarExpira').textContent = 'Código válido até ' +
      new Date(d.expiraEm).toLocaleTimeString('pt-BR') + ' (10 minutos).';
    $('fluxoConectarIfood').style.display = 'block';
    $('cfgAuthorizationCode').value = '';
    $('cfgAuthorizationCode').focus();
    if(res) res.textContent = d.mensagem;
  }catch(e){ if(res) res.textContent = '✗ ' + e.message; toast(e.message,true); }
}
function mostrarEscolhaLojasIfood(lojas){
  const caixa = $('cfgEscolhaLojaIfood');
  if(!caixa) return;
  caixa.innerHTML = '';
  (lojas || []).forEach(loja => {
    const linha = document.createElement('div');
    linha.className = 'loja-autorizada';
    const dados = document.createElement('div');
    dados.className = 'dados';
    const nome = document.createElement('div');
    nome.className = 'nome';
    nome.textContent = loja.nome || 'Loja sem nome no iFood';
    const codigo = document.createElement('code');
    codigo.textContent = loja.id;
    dados.appendChild(nome); dados.appendChild(codigo);
    const botao = document.createElement('button');
    botao.type = 'button';
    botao.className = 'btn cfg-admin';
    botao.textContent = 'Esta é a minha loja';
    botao.onclick = () => escolherLojaIfood(loja.id);
    linha.appendChild(dados); linha.appendChild(botao);
    caixa.appendChild(linha);
  });
}
async function conectarIfoodConcluir(){
  const res = $('cfgConectarResultado');
  const codigo = $('cfgAuthorizationCode').value.trim();
  if(!codigo){ toast('Cole o código de autorização que o Portal do Parceiro mostrou.',true); return; }
  try{
    const d = await api('/api/ifood/conectar/concluir','POST',{authorizationCode:codigo});
    if(res) res.textContent = '✓ ' + d.mensagem;
    toast(d.mensagem);
    $('fluxoConectarIfood').style.display = 'none';
    $('cfgAuthorizationCode').value = '';
    mostrarEscolhaLojasIfood(d.precisaEscolherLoja ? d.lojasAutorizadas : []);
    if(d.merchantId){ $('cfgMerchantId').value = d.merchantId; delete $('cfgMerchantId').dataset.sujo; }
    recarregar();
  }catch(e){ if(res) res.textContent = '✗ ' + e.message; toast(e.message,true); }
}
async function escolherLojaIfood(merchantId){
  const res = $('cfgConectarResultado');
  try{
    const d = await api('/api/ifood/conectar/escolher-loja','POST',{merchantId});
    if(res) res.textContent = '✓ ' + d.mensagem;
    toast(d.mensagem);
    mostrarEscolhaLojasIfood([]);
    if(d.merchantId){ $('cfgMerchantId').value = d.merchantId; delete $('cfgMerchantId').dataset.sujo; }
    recarregar();
  }catch(e){ if(res) res.textContent = '✗ ' + e.message; toast(e.message,true); }
}
async function desconectarIfood(){
  if(!await confirmarModal('Desconectar esta loja do iFood? Os tokens de autorização serão apagados (o merchantId fica guardado para reconectar depois).',
    {titulo:'Desconectar do iFood', textoConfirmar:'Desconectar', perigo:true, focoCancelar:true})) return;
  const senha = await pedirSenhaModal('Confirme sua senha de administrador para desconectar o iFood:');
  if(senha===null) return;
  const res = $('cfgConectarResultado');
  try{
    const d = await api('/api/ifood/desconectar','POST',{senhaConfirmacao:senha});
    if(res) res.textContent = '✓ ' + d.mensagem;
    toast(d.mensagem);
    mostrarEscolhaLojasIfood([]);
    recarregar();
  }catch(e){ if(res) res.textContent = '✗ ' + e.message; toast(e.message,true); }
}
async function exportarDadosLoja(){
  const senha = await pedirSenhaModal('Confirme sua senha de administrador para exportar os dados da loja:');
  if(senha===null) return;
  try{
    const d = await api('/api/admin/exportar','POST',{senhaConfirmacao:senha});
    const blob = new Blob([JSON.stringify(d, null, 2)], {type:'application/json'});
    const salvo = await baixarArquivo(blob, 'rotacerta-dados-da-loja.json');
    toast('Dados da loja exportados em JSON (' + salvo.destino + ').');
  }catch(e){ toast(e.message,true); }
}
async function expurgarDadosLoja(){
  if(!await confirmarModal('Expurgar dados antigos da loja? Registros fora do prazo de guarda são apagados de vez. Saldos e acertos abertos não são apagados.',
    {titulo:'Expurgar dados antigos', textoConfirmar:'Expurgar', perigo:true, focoCancelar:true})) return;
  const senha = await pedirSenhaModal('Confirme sua senha de administrador para o expurgo:');
  if(senha===null) return;
  try{
    const d = await api('/api/admin/expurgo','POST',{senhaConfirmacao:senha});
    toast('Expurgo concluído: ' + (d.pedidosAnonimizados||0) + ' pedido(s) antigo(s) anonimizado(s) e '
      + (d.mensagensApagadas||0) + ' mensagem(ns) antiga(s) apagada(s).');
    recarregar();
  }catch(e){ toast(e.message,true); }
}
async function recarregar(){ estado = await api('/api/estado'); render(); }
async function alternarLoja(){
  try{ await api('/api/loja/aberta','POST',{aberta:!estado.loja.aberta}); recarregar(); }
  catch(e){ toast(e.message,true); }
}
let atualizandoPedidos = false;
async function atualizarPedidos(){
  if(atualizandoPedidos) return;
  atualizandoPedidos = true;
  const btn = $('btnAtualizarPedidos'), quando = $('atualizadoPedidosEm');
  if(btn){ btn.disabled = true; btn.textContent = 'Atualizando…'; }
  if(quando) quando.textContent = 'Consultando o iFood…';
  try{
    const d = await api('/api/ifood/atualizar-pedidos','POST',{});
    await recarregar();
    const hora = new Date(d.atualizadoEm || Date.now())
      .toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'});
    if(quando) quando.textContent = 'Atualizado às ' + hora;
    toast(d.mensagem || 'Pedidos atualizados.', d.ok === false);
  }catch(e){
    if(quando) quando.textContent = 'Não foi possível atualizar agora';
    toast(e.message, true);
  }finally{
    atualizandoPedidos = false;
    if(btn){ btn.disabled = false; btn.textContent = 'Atualizar pedidos'; }
  }
}
async function lancarManual(){
  if(!$('npCodigo').value.trim()){ toast('Informe o código do pedido.',true); $('npCodigo').focus(); return; }
  if(!$('npCliente').value.trim()){ toast('Informe o cliente.',true); $('npCliente').focus(); return; }
  if(!$('npLat').value.trim() || !$('npLng').value.trim()){
    toast('Informe a latitude e a longitude do cliente: sem coordenada marcada o pedido manual não é lançado (é ela que define a distância e o valor da rota).', true);
    (!$('npLat').value.trim() ? $('npLat') : $('npLng')).focus(); return;
  }
  const lat = lerNumero($('npLat'), 'a latitude do cliente', {min:-90, max:90, dica:'use um número entre -90 e 90, ex.: -15,819'});
  if(!lat.ok) return;
  const lng = lerNumero($('npLng'), 'a longitude do cliente', {min:-180, max:180, dica:'use um número entre -180 e 180, ex.: -48,108'});
  if(!lng.ok) return;
  const valor = lerNumero($('npValor'), 'o valor do pedido', {opcional:true, min:0, max:1000000});
  if(!valor.ok) return;
  try{
    await api('/api/pedidos','POST',{codigo:$('npCodigo').value,cliente:$('npCliente').value,itensResumo:$('npItens').value,
      endereco:$('npEndereco').value,bairro:$('npBairro').value,lat:lat.valor,lng:lng.valor,
      pagamento:$('npPagamento').value,valorPedido:valor.valor ?? 0,temBebida:$('npBebida').checked,codigoClienteEsperado:$('npCodigoCliente').value.trim()||undefined});
    // Coordenada do cliente anterior não fica pré-preenchida p/ o próximo.
    $('npLat').value=''; $('npLng').value='';
    $('novoPedido').style.display='none'; recarregar(); toast('Pedido lançado na fila.');
  }catch(e){ toast(e.message,true); }
}
async function editarPedido(id){
  try{
    await api(`/api/pedidos/${id}/editar`,'POST',{observacaoLoja:$('obs-'+id).value,temBebida:$('beb-'+id).checked});
    recarregar(); toast('Pedido atualizado.');
  }catch(e){ toast(e.message,true); }
}
async function acaoPedido(id,acao){ try{ await api(`/api/pedidos/${id}/${acao}`,'POST',{}); recarregar(); }catch(e){ toast(e.message,true); } }
async function encerrarPedidoPreso(id,codigo){
  if(!await confirmarModal('Encerrar o pedido '+codigo+' manualmente e remover da fila?\n\nUse SOMENTE se ele já foi concluído ou cancelado fora do app (ex.: código digitado no Portal do Parceiro) e ficou preso aqui. Isso encerra só no RotaCerta, sem chamar o iFood, e fica registrado.',
    {titulo:'Encerrar pedido preso', textoConfirmar:'Encerrar pedido', perigo:true, focoCancelar:true})) return;
  try{ const d=await api(`/api/pedidos/${id}/encerrar-preso`,'POST',{confirmar:true}); toast(d.mensagem||'Pedido removido da fila.'); recarregar(); }
  catch(e){ toast(e.message,true); }
}
async function decidirPagamentoCancelamento(id){
  const marcada = document.querySelector(`input[name="opcao-cancel-${id}"]:checked`);
  const opcao = marcada ? marcada.value : decisaoCancelamentoSel[id];
  if(!opcao){ toast('Escolha integral, parcial (metade) ou nenhum pagamento.', true); return; }
  try{
    await api(`/api/pedidos/${id}/decidir-pagamento-cancelamento`,'POST',{opcao});
    delete decisaoCancelamentoSel[id];
    toast('Decisão registrada: ' + ROTULO_DECISAO[opcao] + ' da rota cancelada.');
    recarregar();
  }catch(e){ toast(e.message,true); }
}
async function aprovarLoc(id,aprovar){
  try{ await api(`/api/pedidos/${id}/aprovar-localizacao`,'POST',{aprovar}); recarregar(); }
  catch(e){ toast(e.message,true); recarregar(); }
}
let despachandoAgora = false;
async function despachar(){
  if(despachandoAgora) return; // clique repetido não duplica despacho
  const ids = [...selecionados];
  if(!ids.length){ toast('Marque pelo menos um pedido para despachar.',true); return; }
  despachandoAgora = true;
  const btn = $('btnDespachar');
  const textoOriginal = btn ? btn.textContent : '';
  if(btn){ btn.disabled = true; btn.textContent = 'Despachando…'; }
  $('avisoDespacho').textContent = 'Despachando…';
  try{
    const d = await api('/api/despachar','POST',{pedidoIds:ids,motoboyId:motoboyDespachoSel || $('motoboyDespacho').value});
    // Aplica a resposta na tela na hora (sem esperar novo refresh) e o
    // aviso ao iFood segue em segundo plano no servidor.
    if(estado && Array.isArray(d.pedidos)){
      const porId = new Map(d.pedidos.map(p=>[p.id,p]));
      estado.pedidos = estado.pedidos.map(p=>porId.get(p.id) || p);
    }
    $('avisoDespacho').textContent = d.ifoodAviso==='pendente'
      ? 'Despachado — avisando o iFood de que saiu para entrega…'
      : d.ifoodAviso==='desligado'
        ? 'Despachado no sistema (integração iFood desligada neste ambiente).'
        : 'Despachado.';
    selecionados.clear(); atualizarContagemSelecao();
    render(); motoboyDespachoSel = '';
    toast(ids.length===1?'Pedido despachado.':ids.length+' pedidos despachados.');
  }catch(e){
    $('avisoDespacho').textContent = '';
    toast(e.message,true);
  }finally{
    despachandoAgora = false;
    if(btn){ btn.disabled = false; btn.textContent = textoOriginal || 'Despachar'; }
  }
}
async function ativar(id,ativo){
  try{ await api(`/api/motoboys/${id}/ativo`,'POST',{ativo}); recarregar(); }
  catch(e){ toast(e.message,true); recarregar(); }
}
async function salvarDiaria(id){
  const lido = lerNumero($('diaria-'+id), 'a diária', {min:0, max:100000});
  if(!lido.ok) return;
  try{
    await api(`/api/motoboys/${id}/diaria`,'POST',{diaria:lido.valor});
    recarregar(); toast('Diária atualizada — vale para os próximos lançamentos.');
  }catch(e){ toast(e.message,true); }
}
async function encerrarSessoesUsuario(id){
  if(!await confirmarModal('Encerrar todas as sessões deste usuário? Ele precisará entrar de novo.',
    {titulo:'Encerrar sessões', textoConfirmar:'Encerrar sessões', perigo:true, focoCancelar:true})) return;
  try{ const d=await api(`/api/usuarios/${id}/sessoes/encerrar`,'POST',{}); toast(d.revogadas+' sessão(ões) encerrada(s).'); recarregar(); }
  catch(e){ toast(e.message,true); }
}
async function alternarUsuarioAtivo(id,ativo){
  let corpo={};
  if(!ativo){
    if(!await confirmarModal('Desativar este usuário? O login será bloqueado e as sessões derrubadas na hora.',
      {titulo:'Desativar usuário', textoConfirmar:'Desativar', perigo:true, focoCancelar:true})) return;
    const senha = await pedirSenhaModal('Confirme sua senha de administrador para desativar:');
    if(senha===null) return; corpo={senhaConfirmacao:senha};
  }
  try{ await api(`/api/usuarios/${id}/${ativo?'reativar':'desativar'}`,'POST',corpo); toast(ativo?'Acesso reativado.':'Acesso desativado e sessões encerradas.'); recarregar(); }
  catch(e){ toast(e.message,true); }
}
async function acaoVinculo(id, acao){
  let corpo = {};
  if(acao==='desligar'){
    if(!await confirmarModal('Desligar o vínculo deste motoboy com a loja? Ele sai da escala e não recebe despacho novo. Extrato, saldo e chat de acerto continuam até a pendência zerar.',
      {titulo:'Desligar vínculo', textoConfirmar:'Desligar', perigo:true, focoCancelar:true})) return;
    const senha = await pedirSenhaModal('Confirme sua senha de administrador para desligar:');
    if(senha===null) return;
    corpo = { senhaConfirmacao: senha };
  }
  if(acao==='suspender' && !await confirmarModal('Suspender o vínculo? Ele sai da escala até você reativar.',
    {titulo:'Suspender vínculo', textoConfirmar:'Suspender', perigo:true, focoCancelar:true})) return;
  if(acao==='cancelar-convite' && !await confirmarModal('Cancelar este convite?',
    {titulo:'Cancelar convite', textoConfirmar:'Cancelar convite', perigo:true, focoCancelar:true})) return;
  try{
    const d = await api(`/api/loja/motoboys/${id}/${acao}`,'POST',corpo);
    toast(d.aviso || 'Feito.'); recarregar();
  }catch(e){ toast(e.message,true); }
}
async function verIdentificacao(id, nome){
  const motivo = await pedirTextoModal(
    'Motivo para ver a identificação completa de ' + nome + ' (fica registrado):',
    {titulo:'Ver identificação completa', rotuloCampo:'Motivo', maxlength:500});
  if(!motivo) return;
  const senha = await pedirSenhaModal('Confirme sua senha de administrador:');
  if(senha===null) return;
  try{
    const d = await api(`/api/loja/motoboys/${id}/identificacao`,'POST',
      { motivo, senhaConfirmacao: senha });
    const i = d.identificacao;
    await mostrarModalInfo('Identificação completa',
      'Identificação de ' + i.nome + '\n' +
      'CPF: ' + i.cpf + '\n' +
      'Nascimento: ' + i.dataNascimento + '\n' +
      'Telefone: ' + i.telefone + '\n' +
      'Placa: ' + i.placa + '\n' +
      'Endereço: ' + [i.endereco?.logradouro, i.endereco?.numero,
        i.endereco?.complemento, i.endereco?.bairro, i.endereco?.cidade,
        i.endereco?.uf, i.endereco?.cep].filter(Boolean).join(', '));
  }catch(e){ toast(e.message,true); }
}
function alternarMostrarSenha(id, btn){
  const campo = $(id);
  const mostrar = campo.type === 'password';
  campo.type = mostrar ? 'text' : 'password';
  btn.textContent = mostrar ? 'Ocultar' : 'Mostrar';
  campo.focus();
}
// Validação na tela, apontando o campo exato, antes de enviar.
function senhaTemporariaValida(id){
  const campo = $(id);
  const valor = campo.value;
  if(valor.length < 10 || valor.length > 128){
    toast('Senha temporária: precisa ter entre 10 e 128 caracteres.', true);
    campo.focus(); return null;
  }
  if(!/[A-Za-zÀ-ÿ]/.test(valor) || !/[0-9]/.test(valor)){
    toast('Senha temporária: precisa misturar letras e números.', true);
    campo.focus(); return null;
  }
  return valor;
}
async function convidarMotoboy(){
  const codigo = $('mbCodigo').value.trim();
  if(!codigo){ toast('Digite o código identificador do motoboy.', true); $('mbCodigo').focus(); return; }
  const diaria = lerNumero($('mbDiaria'), 'a diária proposta',
    {maiorQueZero:true, max:100000, dica:'a diária precisa ser maior que zero, ex.: 80,50'});
  if(!diaria.ok) return;
  try{
    const previa = await api('/api/loja/motoboys/convidar/previa','POST',{codigo});
    const p = previa.previa || {};
    // Se a prévia um dia trouxer vínculo/identificação, avisa antes de enviar.
    const avisos = [];
    if(p.jaVinculado || p.statusVinculo==='ativo' || p.statusVinculo==='suspenso')
      avisos.push('ele já está vinculado a esta loja');
    if(p.convitePendente || p.statusVinculo==='pendente')
      avisos.push('já há um convite pendente para ele');
    if(p.identificacaoPendente)
      avisos.push('a identificação dele está pendente (ele completa no aplicativo)');
    $('mbPrevia').textContent = 'Confira: ' + p.nome +
      (p.placa ? ' · placa ' + p.placa : '') +
      (avisos.length ? ' — atenção: ' + avisos.join('; ') + '.' : '');
    if(!await confirmarModal('Enviar convite para ' + p.nome + ' com diária de ' + brl(diaria.valor) +
        '?' + (avisos.length ? '\n\nAtenção: ' + avisos.join('; ') + '.' : '') +
        '\nEle aceita no aplicativo dele.',
        {titulo:'Enviar convite', textoConfirmar:'Enviar convite'})) return;
    const d = await api('/api/loja/motoboys/convidar','POST',
      { codigo, diaria: diaria.valor });
    $('mbCodigo').value=''; $('mbPrevia').textContent='';
    recarregar(); toast(d.aviso || 'Convite enviado.');
  }catch(e){ toast(e.message,true); }
}
async function cadastrarUsuario(){
  if(!$('usNome').value.trim()){ toast('Nome do usuário: campo obrigatório.', true); $('usNome').focus(); return; }
  if(!$('usLogin').value.trim()){ toast('E-mail (login): campo obrigatório.', true); $('usLogin').focus(); return; }
  const senhaTemporaria = senhaTemporariaValida('usSenhaTemporaria');
  if(senhaTemporaria === null) return;
  const senha = await pedirSenhaModal('Confirme sua senha de administrador para criar o usuário:');
  if(senha===null) return;
  try{
    const d = await api('/api/usuarios','POST',{nome:$('usNome').value,login:$('usLogin').value,
      perfil:'administrador',senhaTemporaria,senhaConfirmacao:senha});
    $('usNome').value=''; $('usLogin').value=''; $('usSenhaTemporaria').value='';
    recarregar(); toast(d.aviso || 'Usuário cadastrado.');
  }catch(e){ toast(e.message,true); }
}
let resetSenhaAlvo = null;
function abrirResetSenha(tipo, id, nome){
  resetSenhaAlvo = { tipo, id };
  $('resetSenhaTexto').textContent =
    'Digite a nova senha temporária de ' + nome + ' e repasse para a pessoa.';
  $('resetSenhaNova').value = '';
  $('resetSenhaNova').type = 'password';
  $('resetSenhaErro').textContent = '';
  $('resetSenha').style.display = 'block';
  setTimeout(()=>$('resetSenhaNova').focus(), 60);
}
function fecharResetSenha(){
  $('resetSenha').style.display = 'none';
  $('resetSenhaNova').value = '';
  resetSenhaAlvo = null;
}
async function confirmarResetSenha(){
  if(!resetSenhaAlvo) return;
  const senhaTemporaria = senhaTemporariaValida('resetSenhaNova');
  if(senhaTemporaria === null) return;
  const rota = '/api/usuarios/' + resetSenhaAlvo.id + '/redefinir-senha';
  const senha = await pedirSenhaModal('Confirme sua senha de administrador para resetar a senha:');
  if(senha===null) return;
  try{
    const d = await api(rota,'POST',{senhaTemporaria, senhaConfirmacao:senha});
    fecharResetSenha();
    recarregar(); toast(d.aviso || 'Senha resetada.');
  }catch(e){ $('resetSenhaErro').textContent = e.message; }
}

// ---- extrato geral de entregas: consulta na tela + PDF opcional ----
function parametrosExtrato(){
  const q = new URLSearchParams();
  if($('extratoInicio').value) q.set('inicio', $('extratoInicio').value);
  if($('extratoFim').value) q.set('fim', $('extratoFim').value);
  if($('extratoMotoboy').value) q.set('motoboyId', $('extratoMotoboy').value);
  return q.toString();
}
async function consultarExtratoGeral(){
  const caixa = $('extratoGeral');
  caixa.innerHTML = '<p class="muted">Consultando…</p>';
  try{
    const d = await api('/api/loja/extrato-geral?' + parametrosExtrato());
    const forma = f => f==='dinheiro' ? 'Dinheiro' : f==='maquininha' ? 'Maquininha' : 'Pago online';
    const hora = iso => iso ? new Date(iso).toLocaleString('pt-BR',
      {day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}) : '—';
    caixa.innerHTML = (d.linhas.length
      ? `<div class="u26"><table class="extrato-tabela u61">
          <thead><tr>${['Pedido','Despacho','Entrega','Motoboy','Pagamento','Valor da rota','Recebido']
            .map(t=>`<th class="u62">${t}</th>`).join('')}</tr></thead>
          <tbody>${d.linhas.map(l=>`<tr>
            <td class="u3"><b>#${esc(l.pedidoCodigo)}</b></td>
            <td class="u3">${hora(l.despachadoEm)}</td>
            <td class="u3">${hora(l.entregueEm)}</td>
            <td class="u3">${esc(l.motoboyNome)}${l.motoboyDesligado?' <span class="selo desligado">Desligado</span>':''}</td>
            <td class="u3">${forma(l.pagamento)}</td>
            <td class="u3">${brl(l.valorRota)}</td>
            <td class="u3">${l.valorRecebido>0?brl(l.valorRecebido):'—'}</td>
          </tr>`).join('')}</tbody></table></div>`
      : '<p class="muted">Nenhuma entrega concluída no período selecionado.</p>')
      + `<p><b>Totais:</b> ${d.totais.entregas} entrega(s) · valor das rotas ${brl(d.totais.valorRotas)} · recebido dos clientes ${brl(d.totais.valorRecebido)}</p>`;
  }catch(e){ caixa.innerHTML = '<p class="muted">' + esc(e.message) + '</p>'; }
}
async function emitirExtratoPdf(){
  try{
    const r = await fetch('/api/loja/extrato-geral.pdf?' + parametrosExtrato(),
      {headers:{'X-RotaCerta':'1'}, credentials:'same-origin'});
    if(!r.ok){ const d = await r.json().catch(()=>({})); throw new Error(d.erro || ('HTTP '+r.status)); }
    const blob = await r.blob();
    const disposicao = r.headers.get('Content-Disposition') || '';
    const nomeArquivo = (disposicao.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i) || [])[1];
    const nome = nomeArquivo ? decodeURIComponent(nomeArquivo) : 'extrato-geral.pdf';
    // Toast só depois de salvar de verdade (no APK, em Downloads).
    const salvo = await baixarArquivo(blob, nome);
    toast(salvo.destino === 'download do navegador'
      ? 'PDF do extrato gerado.'
      : 'PDF do extrato salvo em ' + salvo.destino + ': ' + salvo.nome);
  }catch(e){ toast(e.message,true); }
}

function prepararPagamento(motoboyId, saldo){
  $('finMotoboy').value = motoboyId;
  if(saldo > 0){
    $('finTipo').value = 'pagamento';
    $('finValor').value = saldo.toFixed(2).replace('.',',');
  } else {
    // Sem saldo a pagar, pagamento não faz sentido: sugere vale.
    $('finTipo').value = 'vale';
    $('finValor').value = '';
    toast('Saldo ' + (saldo<0 ? 'negativo (' + brl(saldo) + ')' : 'zerado') +
      ': deixei como vale (adiantamento). Confira o valor antes de registrar.');
  }
  $('blocoPagamentoMotoboy').scrollIntoView({behavior:'smooth',block:'center'});
  setTimeout(()=>$('finValor').focus(), 350);
}
async function solicitarFinanceiro(){
  const sel = $('finMotoboy');
  if(!sel.value){ toast('Escolha o motoboy.',true); sel.focus(); return; }
  const valor = lerNumero($('finValor'), 'o valor', {maiorQueZero:true, max:1000000});
  if(!valor.ok) return;
  const nome = sel.options[sel.selectedIndex]?.textContent || 'motoboy';
  const tipo = $('finTipo').value;
  if(!await confirmarModal('Registrar ' + (tipo==='vale' ? 'vale' : 'pagamento') + ' de ' +
      brl(valor.valor) + ' para ' + nome + '?\nEle confirma o recebimento no aplicativo.',
      {titulo:'Registrar ' + (tipo==='vale' ? 'vale' : 'pagamento'), textoConfirmar:'Registrar'})) return;
  try{
    await api('/api/financeiro/solicitar','POST',{motoboyId:sel.value,tipo,valor:valor.valor});
    $('finValor').value=''; recarregar(); toast('Solicitação enviada — o motoboy confirma no app.');
  }catch(e){ toast(e.message,true); }
}
// ---- chat flutuante: contatos = motoboys ativos; bolinha = não lidas ----
let chatAberto = false, chatMotoboySel = '';
function atualizarBolinhaChat(){
  const n = estado?.chatNaoLidas || 0;
  const bolinha = $('chatFabBolinha');
  if(bolinha){ bolinha.textContent = n; bolinha.classList.toggle('visivel', n>0); }
}
function alternarChatFlutuante(){
  chatAberto = !chatAberto;
  $('chatPainel').classList.toggle('aberto', chatAberto);
  if(chatAberto) renderChatFlutuante();
}
function fecharChatFlutuante(){
  chatAberto = false;
  $('chatPainel').classList.remove('aberto');
}
function voltarContatosChat(){
  chatMotoboySel = '';
  renderChatFlutuante();
}
async function selecionarContatoChat(motoboyId){
  chatMotoboySel = motoboyId;
  renderChatFlutuante();
  try{
    await api('/api/chat/marcar-lido','POST',{motoboyId});
    if(estado){
      estado.mensagens.forEach(m=>{ if(m.motoboyId===motoboyId && m.de==='motoboy') m.lidaPelaLojaEm = new Date().toISOString(); });
      if(estado.chatNaoLidasPorMotoboy) estado.chatNaoLidasPorMotoboy[motoboyId] = 0;
      estado.chatNaoLidas = Object.values(estado.chatNaoLidasPorMotoboy||{}).reduce((a,v)=>a+v,0);
    }
    atualizarBolinhaChat(); renderChatFlutuante();
  }catch(e){ /* próxima atualização sincroniza */ }
}
function renderChatFlutuante(){
  if(!estado) return;
  atualizarBolinhaChat();
  const contatos = $('chatContatos'), conversa = $('chatConversa');
  if(!contatos || !conversa) return;
  if(!chatMotoboySel){
    $('chatTitulo').textContent = 'Chat — motoboys';
    $('chatVoltar').style.display = 'none';
    contatos.style.display = 'block';
    conversa.classList.remove('aberta');
    // Servidor recusa chat de vínculo não-ativo sem pendência de acerto:
    // a lista esconde desligado/suspenso sem pendência (mesma regra).
    const comPendencia = m =>
      (estado.resumo?.saldoPorMotoboy?.[m.id] ?? 0) !== 0
      || (estado.saldosADevolver||[]).some(x=>x.motoboyId===m.id && x.status==='pendente')
      || (estado.solicitacoes||[]).some(x=>x.motoboyId===m.id && x.status==='pendente')
      || estado.pedidos.some(p=>p.motoboyId===m.id && p.pagamentoRotaCancelada?.status==='pendente');
    const ativos = estado.motoboys.filter(m=>m.statusVinculo==='ativo' || comPendencia(m));
    contatos.innerHTML = ativos.map(m=>{
      const naoLidas = estado.chatNaoLidasPorMotoboy?.[m.id] || 0;
      return `<button class="contato-chat" data-acao="selecionarContatoChat" data-args="'${m.id}'">
        <span class="avatar">${esc(iniciais(m.nome))}</span>
        <span class="nome">${esc(m.nome)}<br><span class="muted u63">${esc(rotuloStatusMotoboy(m.status))}${m.statusVinculo==='desligado'?' · desligado (acerto aberto)':''}</span></span>
        ${naoLidas?`<span class="bolinha">${naoLidas}</span>`:''}
      </button>`;
    }).join('') || '<p class="muted u64">Nenhum motoboy vinculado.</p>';
    return;
  }
  const m = estado.motoboys.find(x=>x.id===chatMotoboySel);
  $('chatTitulo').textContent = m ? m.nome : 'Chat';
  $('chatVoltar').style.display = 'inline-block'; // u4=display:none: '' nao mostra
  contatos.style.display = 'none';
  conversa.classList.add('aberta');
  const msgs = estado.mensagens.filter(x=>x.motoboyId===chatMotoboySel);
  $('chat').innerHTML = msgs.map(x=>
    `<div class="msg ${x.de==='loja'?'loja':'moto'}">${esc(x.texto)}<span class="hora">${new Date(x.criadoEm).toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'})}</span></div>`).join('')
    || '<p class="muted u9">Nenhuma mensagem ainda. Mande a primeira abaixo.</p>';
  $('chat').scrollTop = $('chat').scrollHeight;
}
async function enviarChat(){
  const texto = $('chatTexto').value.trim();
  if(!texto) return;
  if(!chatMotoboySel){ toast('Escolha um motoboy na lista de contatos para enviar.',true); return; }
  try{
    await api('/api/chat','POST',{motoboyId:chatMotoboySel,texto});
    $('chatTexto').value=''; recarregar();
  }catch(e){ toast(e.message,true); }
}
let motoboyValoresSel = '';
function renderValoresReceber(){
  const sel = $('valoresMotoboy'), caixa = $('valoresReceber');
  if(!sel || !caixa || !estado) return;
  const saldos = estado.saldosADevolver || [];
  const comPendencia = estado.motoboys.filter(m=>saldos.some(x=>x.motoboyId===m.id && x.status==='pendente'));
  const opcoes = (comPendencia.length ? comPendencia : estado.motoboys);
  if(!opcoes.some(m=>m.id===motoboyValoresSel)) motoboyValoresSel = opcoes[0]?.id || '';
  sel.innerHTML = opcoes.map(m=>{
    const total = saldos.filter(x=>x.motoboyId===m.id && x.status==='pendente').reduce((a,x)=>a+x.valor,0);
    return `<option value="${m.id}" ${m.id===motoboyValoresSel?'selected':''}>${esc(m.nome)}${m.statusVinculo==='desligado'?' (desligado)':''}${total?` — ${brl(total)} a receber`:''}</option>`;
  }).join('');
  const doMotoboy = saldos.filter(x=>x.motoboyId===motoboyValoresSel);
  const pendentes = doMotoboy.filter(x=>x.status==='pendente');
  const devolvidos = doMotoboy.filter(x=>x.status==='devolvido').slice(-20).reverse();
  const forma = f => f==='dinheiro' ? 'Dinheiro' : 'Maquininha (notinha)';
  caixa.innerHTML =
    (pendentes.length
      ? `<p class="muted">Total a receber: <b>${brl(pendentes.reduce((a,x)=>a+x.valor,0))}</b> — toque no valor entregue:</p>`
        + pendentes.map(x=>`<button class="sec u65"
            data-acao="confirmarRecebimentoValor" data-args="'${x.id}',${escJs(x.pedidoCodigo)},${x.valor}">
            <b>Pedido #${esc(x.pedidoCodigo)}</b> · ${forma(x.forma)} · <b>${brl(x.valor)}</b>
            ${x.divergencia?`<br><small class="u66">Divergência: esperado ${brl(x.valorEsperado)} · motoboy declarou ${brl(x.valorDeclarado)} — confira antes de confirmar</small>`:''}
            <br><small class="muted">recebido na entrega em ${new Date(x.criadoEm).toLocaleString('pt-BR')} — toque para confirmar que a loja recebeu</small>
          </button>`).join('')
      : '<p class="muted">Nenhum valor pendente deste motoboy.</p>')
    + (devolvidos.length
      ? '<h3>Já recebidos</h3>' + devolvidos.map(x=>`<div class="lanc"><span class="desc-l">Pedido #${esc(x.pedidoCodigo)} · ${forma(x.forma)}</span>
          <span class="valor pos">${brl(x.valor)}</span>
          <small class="muted">confirmado por ${esc(x.confirmadoPor||'')} em ${x.confirmadoEm?new Date(x.confirmadoEm).toLocaleString('pt-BR'):''}</small></div>`).join('')
      : '');
}
async function confirmarRecebimentoValor(id, codigo, valor){
  if(!await confirmarModal(`Confirmar que a loja recebeu ${brl(valor)} do pedido #${codigo}?`,
    {titulo:'Confirmar recebimento', textoConfirmar:'Confirmar recebimento'})) return;
  try{
    await api(`/api/saldos-a-devolver/${id}/confirmar`,'POST',{});
    toast('Recebimento confirmado.');
    recarregar();
  }catch(e){ toast(e.message,true); }
}
function prazoDevolucaoTexto(p){
  const canceladoEm = p.pagamentoRotaCancelada?.canceladoEm;
  if(!canceladoEm) return '';
  const prazo = new Date(Date.parse(canceladoEm) + 24*3600_000);
  const restanteMs = prazo - Date.now();
  const restante = restanteMs <= 0 ? 'prazo vencido — encerrando sem desconto'
    : `restam ${Math.floor(restanteMs/3600_000)}h${String(Math.floor(restanteMs%3600_000/60_000)).padStart(2,'0')} para devolver`;
  return `<div class="rodape"><span class="muted">Prazo de devolução: até ${prazo.toLocaleString('pt-BR')} (${restante}). Sem devolução nem decisão, encerra automático sem descontar do motoboy.</span></div>`;
}
async function pedidoNaoDevolvido(id, codigo, valorPedido){
  const escolha = await escolherModal(
    `Pedido #${codigo} não devolvido (valor ${brl(valorPedido)}).\n` +
    'Escolha o desconto:',
    [{valor:'1', rotulo:'1 = não descontar do motoboy'},
     {valor:'2', rotulo:'2 = descontar metade'},
     {valor:'3', rotulo:'3 = descontar o valor total'}],
    {titulo:'Pedido não devolvido', textoConfirmar:'Continuar'});
  const opcao = {'1':'nenhum','2':'parcial','3':'total'}[String(escolha||'').trim()];
  if(!opcao) return;
  let valor = valorPedido;
  if(opcao !== 'nenhum' && !(valor > 0)){
    const informado = await pedirTextoModal(
      'Valor do pedido desconhecido. Informe o valor (R$) para o desconto:',
      {titulo:'Valor do pedido', rotuloCampo:'Valor (R$)', inputmode:'decimal',
       maxlength:20, placeholder:'ex.: 80,50'});
    valor = parseNumero(informado);
    if(!(valor > 0)){ toast('Informe um valor válido (ex.: 80,50) ou escolha não descontar.',true); return; }
  }
  if(!await confirmarModal(`Encerrar o pedido #${codigo} como não devolvido (${opcao==='nenhum'?'sem desconto':opcao==='parcial'?'desconto de metade':'desconto total'})? Ele sai das telas e fica no extrato.`,
    {titulo:'Encerrar como não devolvido', textoConfirmar:'Encerrar pedido', perigo:true, focoCancelar:true})) return;
  try{
    await api(`/api/pedidos/${id}/nao-devolvido`,'POST',{opcao, valorPedido: valor});
    toast('Pedido encerrado como não devolvido.');
    recarregar();
  }catch(e){ toast(e.message,true); }
}
async function retornarPedido(id, codigo){
  if(!await confirmarModal('Retornar o pedido '+codigo+' para a fila para trocar de motoboy?\n\nIsso desfaz só o despacho aqui no RotaCerta — nada é comunicado ao iFood e nenhuma taxa é gerada por esse despacho.',
    {titulo:'Retornar para a fila', textoConfirmar:'Retornar pedido', perigo:true, focoCancelar:true})) return;
  try{ const d = await api(`/api/pedidos/${id}/retornar`,'POST',{}); toast(d.mensagem||'Pedido retornado para a fila.'); recarregar(); }
  catch(e){ toast(e.message,true); }
}
// ---- turnos de trabalho (Configurações, administrador) ----
function avisoLacunaTurnos(){
  const aviso = $('avisoLacunaTurnos');
  if(!aviso) return;
  const minutos = h => { const [a,b] = String(h||'').split(':').map(Number);
    return Number.isFinite(a) && Number.isFinite(b) ? a*60+b : NaN; };
  const coberto = new Array(1440).fill(false);
  for(const id of ['manha','tarde','noite']){
    if(!$('turno-ativo-'+id)?.checked) continue;
    let ini = minutos($('turno-inicio-'+id)?.value), fim = minutos($('turno-fim-'+id)?.value);
    if(!Number.isFinite(ini) || !Number.isFinite(fim)) continue;
    if(fim <= ini) fim += 1440;
    for(let m=ini;m<fim;m++) coberto[m%1440] = true;
  }
  const lacunas = [];
  let ini = null;
  for(let m=0;m<=1440;m++){
    const livre = m<1440 && !coberto[m];
    if(livre && ini===null) ini = m;
    if(!livre && ini!==null){ lacunas.push([ini,m]); ini = null; }
  }
  const hhmm = m => String(Math.floor((m%1440)/60)).padStart(2,'0')+':'+String(m%60).padStart(2,'0');
  aviso.textContent = lacunas.length
    ? 'Atenção: sem turno ativo das ' + lacunas.map(([a,b])=>hhmm(a)+' às '+hhmm(b)).join(', ') +
      ' — rota recebida nesse horário conclui com a taxa, mas sem diária. Para cobrir a madrugada, estenda o turno da noite (ex.: 18:00 às 02:00).'
    : 'Turnos ativos cobrem o dia inteiro: toda rota recebida cai num turno.';
}
function renderEditorTurnos(){
  const el = $('editorTurnos');
  if(!el || !estado?.loja?.turnos) return;
  if(document.activeElement && el.contains(document.activeElement)) return;
  el.innerHTML = estado.loja.turnos.map(t=>`
    <div class="linha-form u67">
      <label class="check-bebida u68"><input type="checkbox" id="turno-ativo-${t.id}" ${t.ativo?'checked':''} data-acao="avisoLacunaTurnos" data-evento="change"> ${esc(t.nome)}</label>
      <label>das <input type="time" id="turno-inicio-${t.id}" value="${esc(t.inicio)}" data-acao="avisoLacunaTurnos" data-evento="input" aria-label="Início do turno ${esc(t.nome)}"></label>
      <label>às <input type="time" id="turno-fim-${t.id}" value="${esc(t.fim)}" data-acao="avisoLacunaTurnos" data-evento="input" aria-label="Fim do turno ${esc(t.nome)}"></label>
      <input id="turno-valor-${t.id}" placeholder="diária do turno R$ (opcional)" size="16" inputmode="decimal"
        value="${t.valorDiaria!=null?Number(t.valorDiaria).toFixed(2):''}" aria-label="Diária do turno ${esc(t.nome)} em reais">
    </div>`).join('');
  avisoLacunaTurnos();
}
async function salvarTurnos(){
  try{
    const nomes = {manha:'Manhã', tarde:'Tarde', noite:'Noite'};
    const turnos = [];
    for(const id of ['manha','tarde','noite']){
      const valor = lerNumero($('turno-valor-'+id), 'a diária do turno ' + nomes[id],
        {opcional:true, min:0, max:100000});
      if(!valor.ok) return;
      turnos.push({ id, ativo: $('turno-ativo-'+id).checked,
        inicio: $('turno-inicio-'+id).value, fim: $('turno-fim-'+id).value,
        valorDiaria: valor.valor });
    }
    const ativos = turnos.filter(t=>t.ativo);
    if(!ativos.length && !await confirmarModal('Nenhum turno ativo: a diária não entra para ninguém. Salvar assim mesmo?',
      {titulo:'Nenhum turno ativo', textoConfirmar:'Salvar assim mesmo', perigo:true, focoCancelar:true})) return;
    // Sobreposição de horários entre turnos ativos (noite pode virar o dia).
    const minutos = h => { const [a,b] = String(h||'').split(':').map(Number);
      return Number.isFinite(a) && Number.isFinite(b) ? a*60+b : NaN; };
    const intervalos = ativos.map(t=>{
      let ini = minutos(t.inicio), fim = minutos(t.fim);
      if(fim <= ini) fim += 24*60;
      return {nome:nomes[t.id], ini, fim};
    }).filter(t=>Number.isFinite(t.ini) && Number.isFinite(t.fim));
    const sobrepostos = [];
    for(let i=0;i<intervalos.length;i++) for(let j=i+1;j<intervalos.length;j++){
      const a = intervalos[i], b = intervalos[j];
      const cruza = (x,y) => x.ini < y.fim && y.ini < x.fim;
      if(cruza(a,b) || cruza(a,{ini:b.ini+1440,fim:b.fim+1440})
         || cruza(b,{ini:a.ini+1440,fim:a.fim+1440}))
        sobrepostos.push(a.nome + ' × ' + b.nome);
    }
    if(sobrepostos.length && !await confirmarModal('Turnos com horários sobrepostos: ' +
        sobrepostos.join(', ') + '. A diária vale uma vez por turno. Salvar assim mesmo?',
        {titulo:'Turnos sobrepostos', textoConfirmar:'Salvar assim mesmo', perigo:true, focoCancelar:true})) return;
    await api('/api/loja/turnos','POST',{turnos});
    toast('Turnos salvos. A diária passa a valer por turno a partir das próximas rotas.');
    recarregar();
  }catch(e){ toast(e.message,true); }
}
async function salvarTabela(){
  if(estado.loja.aberta){ toast('Feche a loja para alterar a tabela de valores.',true); return; }
  const campoInvalido = document.querySelector('#editorTabela input.invalido');
  if(campoInvalido){
    toast('Confira os campos destacados: raio maior que zero e valor zero ou maior (ex.: 10,50).',true);
    campoInvalido.focus(); if(campoInvalido.select) campoInvalido.select(); return;
  }
  try{
    const corpo = {faixas:[...rascunho.faixas].sort((a,b)=>a.ateKm-b.ateKm), regioes:rascunho.regioes};
    await api('/api/tabela','POST',corpo);
    rascunhoSujo = false; rascunho = null;
    recarregar(); toast('Nova versão da tabela salva.');
  }catch(e){ toast(e.message,true); }
}
// Ao abrir/recarregar, quem manda é o cookie de sessão (30 dias com
// "manter conectado"), não uma flag local: tenta restaurar sempre. Sem
// sessão válida, o servidor responde 401 e a tela de login aparece.
token = 'cookie'; carregar(); conferirCadastroPublico();

/* ===== tema claro/escuro/automático (persistido no aparelho) ===== */

marcarTema();

/* ===== eventos em tempo real (chat/despacho/pedido na hora) =====
   Long-poll: o servidor responde no instante do evento — sem esperar o
   polling de 8s. O polling continua como rede de segurança. */
let seqEventos = -1, eventosRodando = false;
async function aguardarEventosTempoReal(){
  if(eventosRodando) return; eventosRodando = true;
  while(true){
    if(!token){ await new Promise(r=>setTimeout(r,2000)); continue; }
    try{
      const d = await api('/api/eventos/aguardar?desde='+seqEventos+'&espera=20');
      if(typeof d.seq==='number') seqEventos = d.seq;
      for(const ev of (d.eventos||[])){
        if(ev.tipo==='chat' && document.querySelector('#chatPainel.aberto, #chatPainel[style*="block"]')){
          /* conversa aberta: só recarrega, sem toast duplicado */
        } else {
          toast(ev.titulo + (ev.texto ? ' — ' + ev.texto : ''));
          if(navigator.vibrate) navigator.vibrate([120,60,120]);
          if(document.hidden && 'Notification' in window && Notification.permission==='granted'){
            try{ new Notification(ev.titulo,{body:ev.texto||'',tag:'rotacerta-'+ev.seq}); }catch(e){}
          }
        }
      }
      if((d.eventos||[]).length) recarregar().catch(()=>{});
      else await new Promise(r=>setTimeout(r,1000)); // nunca girar em loop apertado
    }catch(e){
      await new Promise(r=>setTimeout(r,3000)); // rede/servidor: tenta de novo
    }
  }
}
aguardarEventosTempoReal();

setInterval(()=>{
  if(!token || !estado) return;
  if(document.hidden) return; // aba oculta não gasta rede/servidor
  if(campoEmEdicao()){ refreshPendente = true; return; }
  recarregar().catch(()=>{});
}, 8000);
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden && token && estado && !campoEmEdicao()) recarregar().catch(()=>{});
});

// Ações nomeadas (antes código inline nos handlers — etapa 6).
function selecionarMotoboyDespacho(elemento) { motoboyDespachoSel = elemento.value; }
function selecionarMotoboyValores(elemento) { motoboyValoresSel = elemento.value; renderValoresReceber(); }
function registrarDecisaoCancelamento(id, elemento) { decisaoCancelamentoSel[id] = elemento.value; }
function mostrarNovoPedido() { document.getElementById('novoPedido').style.display = 'block'; }

// RotaCerta · JS da tela motoboy — refatoração etapa 5
// (antes inline em motoboy.html; comum em web/comum/).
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
  $('contaBloqueada').style.display='none';
  const topo = $('topo'); if(topo) topo.style.display='none';
}
function mostrarLoginLimpo(){
  $('loginErro').textContent='';
  $('carregandoSessao').style.display='none';
  $('login').style.display='block'; $('app').style.display='none';
  $('contaBloqueada').style.display='none';
  const topo = $('topo'); if(topo) topo.style.display='none';
}
function mostrarApp(){
  $('loginErro').textContent='';
  $('carregandoSessao').style.display='none';
  $('login').style.display='none'; $('app').style.display='block';
  $('contaBloqueada').style.display='none';
  const topo = $('topo'); if(topo) topo.style.display='flex';
}

let dados = null, toastTimer = null, abaAtual = 'entregas';
// Um pedido aberto por vez: a lista fica compacta e os detalhes/ações só
// aparecem no pedido selecionado pelo motoboy. O estado vive fora do DOM,
// portanto sobrevive ao refresh automático e à troca de abas.
let pedidoAbertoId = null;
function alternarPedido(id){
  pedidoAbertoId = pedidoAbertoId === id ? null : id;
  render();
}
function trocarAba(nome){
  abaAtual = nome;
  document.querySelectorAll('[data-aba]').forEach(el=>el.classList.toggle('ativa', el.dataset.aba===nome));
  document.querySelectorAll('[data-aba-btn]').forEach(el=>{
    el.classList.toggle('ativa', el.dataset.abaBtn===nome);
    el.setAttribute('aria-selected', el.dataset.abaBtn===nome ? 'true' : 'false');
  });
  window.scrollTo({top:0});
}
// O refresh automático não pode apagar código/valor/chat sendo digitados
// nem fechar o teclado: o polling pausa enquanto um campo está em edição e,
// em qualquer re-render, foco + cursor são restaurados no campo equivalente.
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
    if(foco.inicio!==null && foco.inicio!==undefined)
      el.setSelectionRange(Math.min(foco.inicio, el.value.length),
                           Math.min(foco.fim ?? foco.inicio, el.value.length));
  }catch(e){}
}
document.addEventListener('focusout', ()=>{
  setTimeout(()=>{
    if(refreshPendente && !campoEmEdicao() && token && dados){
      refreshPendente = false;
      recarregar().catch(()=>{});
    }
  }, 60);
});
function capturarCampos(){
  const mapa = {};
  document.querySelectorAll('#app input[id], #app select[id], #app textarea[id]').forEach(el=>{
    mapa[el.id] = el.type==='checkbox' ? {checked:el.checked} : {value:el.value};
  });
  return mapa;
}
function restaurarCampos(mapa){
  Object.entries(mapa).forEach(([id,v])=>{
    const el = document.getElementById(id);
    if(!el) return;
    if('checked' in v) el.checked = v.checked;
    else if(el.value !== v.value) el.value = v.value;
  });
}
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
const brl = v => Number(v||0).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
// Texto dentro de data-acao="fn" data-args="'...'": esc() sozinho NÃO basta — o
// navegador decodifica &#39; de volta para ' antes de rodar o JS, e um
// nome com aspas quebrava a string (XSS). JSON.stringify + esc gera uma
// string JS completa e segura para o atributo.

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

// ---- modal próprio (<dialog>) ----
// Diálogos nativos aposentados nos fluxos migrados: senha mascarada
// (type=password), foco no campo (ou em Cancelar nas destrutivas), Esc e
// Cancelar sem efeito, Enter confirma. A senha vive só no campo e é
// apagada ao fechar — nunca em log nem persistida.
let modalResolver = null, modalComCampo = false, modalFocoAnterior = null;
function fecharModal(valor){
  if(!modalResolver) return;
  const resolver = modalResolver; modalResolver = null;
  const campo = $('modalCampo'); if(campo) campo.value = '';
  const dlg = $('modalDialogo');
  try{ if(dlg.open && dlg.close) dlg.close(); }catch(e){}
  dlg.removeAttribute('open');
  if(modalFocoAnterior && modalFocoAnterior.focus) modalFocoAnterior.focus();
  modalFocoAnterior = null;
  resolver(valor);
}
function abrirModal(opcoes){
  return new Promise(resolve => {
    if(modalResolver){ resolve(opcoes.campo ? null : false); return; }
    modalResolver = resolve;
    modalComCampo = !!opcoes.campo;
    modalFocoAnterior = document.activeElement;
    $('modalTitulo').textContent = opcoes.titulo || 'Confirmar';
    $('modalTexto').textContent = opcoes.texto || '';
    const campo = $('modalCampo');
    $('modalCampoWrap').hidden = !modalComCampo;
    campo.value = '';
    campo.type = opcoes.tipoCampo || 'password';
    campo.autocomplete = opcoes.autocomplete || 'current-password';
    $('modalCampoRotulo').textContent = opcoes.rotuloCampo || 'Sua senha';
    const confirmar = $('modalConfirmar');
    confirmar.textContent = opcoes.textoConfirmar || 'Confirmar';
    confirmar.className = opcoes.perigo ? 'perigo' : 'primario';
    const dlg = $('modalDialogo');
    try{
      if(typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
      else dlg.setAttribute('open','');
    }catch(e){ dlg.setAttribute('open',''); }
    const alvo = modalComCampo ? campo
      : (opcoes.focoCancelar ? $('modalCancelar') : confirmar);
    setTimeout(()=>alvo.focus(), 0);
  });
}
function confirmarModal(texto, opcoes){
  const o = opcoes || {};
  return abrirModal({titulo:o.titulo || 'Confirmar', texto,
    textoConfirmar:o.textoConfirmar, perigo:o.perigo, focoCancelar:o.focoCancelar});
}

function modalConfirmarClique(){ fecharModal(modalComCampo ? $('modalCampo').value : true); }
function modalCancelarClique(){ fecharModal(modalComCampo ? null : false); }

async function api(caminho, metodo='GET', corpo){
  const r = await fetch(caminho,{method:metodo,headers:{'Content-Type':'application/json','X-RotaCerta':'1','X-RotaCerta-Estado':'2'},credentials:'same-origin',body:corpo?JSON.stringify(corpo):undefined});
  const d = await r.json().catch(()=>({}));
  if(r.status===401 && caminho!=='/api/login' && caminho!=='/api/suporte/mensagem' && !restaurandoSessao){
    token=''; localStorage.removeItem('rotacerta_logado');
    mostrarLoginLimpo();
  }
  if(!r.ok){ const e = new Error(d.erro||('HTTP '+r.status)); e.dados = d; throw e; }
  return d;
}
function mostrarTrocaSenhaObrigatoria(senhaAtual){
  $('loginErro').textContent=''; $('carregandoSessao').style.display='none';
  $('login').style.display='none'; $('app').style.display='none';
  const topo = $('topo'); if(topo) topo.style.display='none';
  $('trocaSenhaObrigatoria').style.display='block';
  if(senhaAtual) $('trocaSenhaAtual').value = senhaAtual;
  setTimeout(()=>$('trocaSenhaNova').focus(), 60);
}
async function confirmarTrocaSenha(){
  const nova = $('trocaSenhaNova').value;
  if(nova.length < 10 || nova.length > 128 || !/[A-Za-zÀ-ÿ]/.test(nova) || !/[0-9]/.test(nova)){
    $('trocaSenhaErro').textContent = 'Sua nova senha precisa ter 10+ caracteres, com letras e números.';
    $('trocaSenhaNova').focus(); return;
  }
  try{
    await api('/api/minha-senha','POST',{senhaAtual:$('trocaSenhaAtual').value,novaSenha:nova});
    $('trocaSenhaObrigatoria').style.display='none';
    $('trocaSenhaAtual').value=''; $('trocaSenhaNova').value='';
    toast('Senha alterada. Bem-vindo ao RotaCerta!');
    mostrarCarregandoSessao();
    await carregar();
  }catch(e){ $('trocaSenhaErro').textContent = e.message; }
}

// ---- conta bloqueada + mensagem ao suporte ----
let suporteTokenBloqueio = '';
function mostrarContaBloqueada(mensagem, suporteToken){
  suporteTokenBloqueio = suporteToken || '';
  if(mensagem) $('contaBloqueadaTexto').textContent = mensagem;
  $('suporteRetorno').textContent = '';
  $('carregandoSessao').style.display='none';
  $('login').style.display='none'; $('app').style.display='none';
  $('contaBloqueada').style.display='block';
  const topo = $('topo'); if(topo) topo.style.display='none';
  setTimeout(()=>$('suporteTexto').focus(), 60);
}
function voltarDoBloqueio(){ suporteTokenBloqueio=''; mostrarLoginLimpo(); }
async function enviarMensagemSuporte(){
  const texto = $('suporteTexto').value.trim();
  if(!texto){ $('suporteRetorno').textContent = 'Escreva a mensagem antes de enviar.'; return; }
  const btn = $('btnSuporte'); btn.disabled = true;
  try{
    const d = await api('/api/suporte/mensagem','POST',
      { suporteToken: suporteTokenBloqueio, texto });
    $('suporteTexto').value = '';
    $('suporteRetorno').textContent = d.mensagem || 'Mensagem enviada ao suporte.';
  }catch(e){ $('suporteRetorno').textContent = e.message; }
  finally{ btn.disabled = false; }
}
async function entrar(){
  if(entrando) return; entrando = true;
  $('loginErro').textContent=''; travarBotaoEntrar(true);
  try{
    const d = await api('/api/login','POST',{login:$('loginUsuario').value,senha:$('loginSenha').value,manterConectado:$('manterConectado').checked,aparelhoId:aparelhoId(),aparelhoNome:'Visão do motoboy'});
    if(d.usuario.perfil!=='motoboy'){
      try{ await api('/api/logout','POST',{}); }catch(_){}
      throw new Error('Use o painel da loja para este login');
    }
    if(d.trocarSenhaObrigatoria){
      token = 'cookie'; localStorage.setItem('rotacerta_logado','1');
      mostrarTrocaSenhaObrigatoria($('loginSenha').value);
      return;
    }
    token = 'cookie'; localStorage.setItem('rotacerta_logado','1');
    mostrarCarregandoSessao();
    await carregar();
  }catch(e){
    if(e.dados && e.dados.contaBloqueada){
      mostrarContaBloqueada(e.message, e.dados.suporteToken);
    }else{ mostrarLoginLimpo(); $('loginErro').textContent = e.message; }
  }
  finally{ entrando = false; travarBotaoEntrar(false); }
}
async function sair(){ try{ await api('/api/logout','POST',{}); }catch(e){} token=''; localStorage.removeItem('rotacerta_logado'); location.reload(); }
async function sairTodos(){
  if(!await confirmarModal('Sair de todos os aparelhos? Todas as suas sessões serão encerradas e será preciso entrar de novo.', {titulo:'Sair de todos', textoConfirmar:'Sair de todos', perigo:true, focoCancelar:true})) return;
  try{ await api('/api/logout/todos','POST',{}); }catch(e){}
  token=''; localStorage.removeItem('rotacerta_logado'); location.reload();
}

// ---- aceite dos documentos legais (v1.28) ----
let aceiteDocumentosAdiado = false;
function renderAceiteDocumentos(){
  const box = $('aceiteDocumentos'); if(!box) return;
  const info = dados && dados.documentosLegais;
  const mostrar = !!(info && info.aceito === false && !aceiteDocumentosAdiado);
  box.style.display = mostrar ? 'block' : 'none';
  if(mostrar) $('aceiteVersao').textContent = '(versão ' + info.versao + ')';
}
function adiarAceiteDocumentos(){ aceiteDocumentosAdiado = true; renderAceiteDocumentos(); }
async function aceitarDocumentos(){
  const info = dados && dados.documentosLegais;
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
  try{ dados = await api('/api/meu'); token='cookie';
    localStorage.setItem('rotacerta_logado','1'); restaurandoSessao=false;
    mostrarApp(); render(); }
  catch(e){ restaurandoSessao=false;
    if(e.dados && e.dados.trocarSenhaObrigatoria){ mostrarTrocaSenhaObrigatoria(''); return; }
    if(!dados){ token=''; mostrarLoginLimpo(); } }
}
async function recarregar(){ dados = await api('/api/meu'); render(); }
const ICO = {
  dinheiro:'<svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><rect x="2.5" y="6" width="19" height="12" rx="2"/><circle cx="12" cy="12" r="3"/></svg>',
  maquininha:'<svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="M6 7h12M9.5 17.5h.01M12 17.5h.01M14.5 17.5h.01"/></svg>',
  online:'<svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m4.5 12.5 5 5 10-11"/></svg>',
  bebida:'<svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h12l-1.6 18h-8.8L6 3Z"/><path d="M6.7 9h10.6M13 3l2.2-1.2"/></svg>',
  alerta:'<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 3 2.5 20h19L12 3Z"/><path d="M12 10v4.5M12 17.5h.01"/></svg>',
  rotaVazia:'<svg width="64" height="64" viewBox="0 0 48 48" fill="none"><path d="M10 38 C10 24 38 26 38 12" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-dasharray="1 7"/><circle cx="10" cy="38" r="5" fill="none" stroke="currentColor" stroke-width="3"/><path d="M38 4c4.4 0 8 3.5 8 7.9 0 5.6-8 12.1-8 12.1S30 17.5 30 11.9C30 7.5 33.6 4 38 4Z" fill="none" stroke="currentColor" stroke-width="3"/></svg>'
};
const faixaPagamento = p => p.pagamento==='dinheiro'
  ? `<div class="faixa dinheiro">${ICO.dinheiro} DINHEIRO NA ENTREGA${p.trocoPara?` <small>· troco para ${brl(p.trocoPara)}</small>`:''}</div>`
  : p.pagamento==='maquininha' ? `<div class="faixa maquininha">${ICO.maquininha} LEVAR MAQUININHA</div>`
  : `<div class="faixa online">${ICO.online} Já pago online</div>`;
const faixaBebida = `<div class="faixa bebida">${ICO.bebida} TEM BEBIDA <small>· cuidado no transporte</small></div>`;
function render(){
  const campos = capturarCampos();
  const foco = capturarFoco();
  const badge = $('badgeEntregas');
  if(badge){ badge.hidden = dados.pedidos.length===0; badge.textContent = dados.pedidos.length; }
  $('quem').innerHTML = dados.loja ? `<b>${esc(dados.eu.nome)}</b><br>${esc(dados.loja.nome)} · ${esc(rotuloStatusMotoboy(dados.eu.status))}` : `<b>${esc(dados.conta?.nome||'')}</b><br>sem loja ativa`;
  renderLojas();
  renderAceiteDocumentos();
  const entregas = dados.entregasTotal ?? dados.lancamentos.filter(l=>l.tipo==='taxa_entrega').length;
  $('saldoValor').textContent = brl(dados.saldo);
  $('saldoValor').className = 'valor' + (dados.saldo<0?' neg':'');
  $('saldoMeta').textContent = dados.saldo<0
    ? 'Saldo negativo (vale) — as próximas rotas abatem esse valor.'
    : `${entregas} ${entregas===1?'entrega concluída':'entregas concluídas'} · diária + taxas`;
  renderSaldoDevolver();
  const devolucoes = dados.pedidos.filter(p=>p.status==='devolucao_pendente');
  const aguardandoDecisao = dados.pedidos.filter(p=>p.pagamentoRotaCancelada?.status==='pendente');
  $('alertas').innerHTML = (dados.lojaPausada
    ? `<div class="alerta" role="alert">${ICO.alerta}<div>${dados.assinaturaIndisponivel
        ? 'Não foi possível confirmar o estado do serviço desta loja agora.'
        : 'O serviço desta loja está pausado.'}
       <small>Você pode concluir a rota já despachada e seu extrato/acerto continuam em Minhas lojas. Nenhum despacho novo chega até a loja ser reativada.</small></div></div>` : '')
    + (devolucoes.length
    ? `<div class="alerta">${ICO.alerta}<div>${devolucoes.length} ${devolucoes.length===1?'pedido cancelado':'pedidos cancelados'}: devolver na loja.
       <small>Não impede novas rotas — devolva quando passar pela loja e peça o código de devolução.</small></div></div>` : '')
    + (aguardandoDecisao.length
    ? `<div class="aviso-aguardando" role="alert">${ICO.alerta}<div>Pagamento de ${aguardandoDecisao.length===1?'rota cancelada':'rotas canceladas'} aguardando definição da loja.
       <small>A loja ainda vai escolher integral, metade ou nenhum — esse valor ainda não entrou no seu saldo.</small></div></div>` : '');
  const despachados = dados.pedidos.filter(p=>p.status==='despachado');
  // Se o pedido aberto foi concluído/removido, fecha sem deixar tela quebrada.
  if(pedidoAbertoId && !dados.pedidos.some(p=>p.id===pedidoAbertoId)) pedidoAbertoId = null;
  const miniPagamento = p => p.pagamento==='dinheiro'
    ? `<span class="mini-faixa dinheiro">${ICO.dinheiro} DINHEIRO</span>`
    : p.pagamento==='maquininha'
      ? `<span class="mini-faixa maquininha">${ICO.maquininha} MAQUININHA</span>`
      : `<span class="mini-faixa online">${ICO.online} JÁ PAGO</span>`;
  $('pedidos').innerHTML = dados.pedidos.map(p=>{
    const i = despachados.findIndex(x=>x.id===p.id);
    const aberto = pedidoAbertoId === p.id;
    const cancelado = ['devolucao_pendente','devolvido'].includes(p.status);
    const aguardando = p.pagamentoRotaCancelada?.status==='pendente';
    return `
    <article class="pedido ${cancelado?'cancelado':''} ${aberto?'aberto':'compacto'}" data-pedido="${p.id}">
      <button type="button" class="resumo-pedido" aria-expanded="${aberto}"
        aria-label="${aberto?'Fechar':'Abrir'} detalhes do pedido ${esc(p.codigo)}"
        data-acao="alternarPedido" data-args="'${p.id}'">
        <span class="cab">
          <span class="codigo">#${esc(p.codigo)}</span>
          <span class="status ${cancelado?'devolucao':''}">${p.status==='devolvido'?'Cancelado — devolvido':cancelado?'Cancelado — retornar à loja':'Em rota'}</span>
        </span>
        <span class="valor-rota"><small>Valor da rota</small><b>${brl(p.valorRota)}</b></span>
        <span class="resumo-meta">${esc(p.bairro)}</span>
        <span class="mini-faixas">${miniPagamento(p)}${p.temBebida?`<span class="mini-faixa bebida">${ICO.bebida} TEM BEBIDA</span>`:''}${p.status==='devolucao_pendente'?`<span class="mini-faixa cancelado">${ICO.alerta} DEVOLVER NA LOJA</span>`:''}${aguardando?`<span class="mini-faixa aguardando">${ICO.alerta} PAGAMENTO AGUARDANDO A LOJA</span>`:''}</span>
        <span class="abrir-indicador">${aberto?'Fechar detalhes':'Ver detalhes e ações'}
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 9 7 7 7-7"/></svg>
        </span>
      </button>
      ${p.status==='despachado' && despachados.length>1?`<div class="ordem compacta">
          <button class="sec" data-acao="mover" data-args="'${p.id}',-1" ${i===0?'disabled':''}>↑ Entregar antes</button>
          <button class="sec" data-acao="mover" data-args="'${p.id}',1" ${i===despachados.length-1?'disabled':''}>↓ Entregar depois</button>
        </div>`:''}
      ${aberto?`<div class="detalhes-pedido">
      <div class="faixas">${faixaPagamento(p)}${p.temBebida?faixaBebida:''}</div>
      <div class="cliente">${esc(p.cliente)}</div>
      <div class="detalhes">${esc(p.itensResumo)}<br><b>${esc(p.endereco)}</b> · ${esc(p.bairro)}</div>
      ${p.status==='despachado'?`<div class="etapas" aria-label="Etapas da entrega">
        <span class="etapa feita">Despachado</span>
        <span class="etapa ${p.logistica?.chegouEm?'feita':'atual'}">A caminho</span>
        <span class="etapa ${p.logistica?.chegouEm?'atual':''}">Código do cliente</span>
      </div>`:''}
      ${p.observacaoCliente?`<div class="obs"><b>Obs. do cliente:</b> ${esc(p.observacaoCliente)}</div>`:''}
      ${p.observacaoLoja?`<div class="obs"><b>Obs. da loja:</b> ${esc(p.observacaoLoja)}</div>`:''}
      ${p.status==='despachado'?`
        <div class="rotas">
          <button class="rota" data-acao="iniciarRota" data-args="${p.lat},${p.lng}">Iniciar rota</button>
        </div>
        ${p.logistica?.chegouEm?`<div class="confirmar">
          <p class="chegou-aviso">Você chegou ao cliente. Peça o código e confirme a entrega.</p>
          <label for="cod-${p.id}">Código do cliente (ele informa na entrega)</label>
          <div class="campos">
            <input id="cod-${p.id}" class="codigo-cliente" placeholder="····" size="14" inputmode="numeric" autocomplete="one-time-code" minlength="4" maxlength="32" aria-label="Código informado pelo cliente">
            ${p.pagamento!=='online'?`<input id="rec-${p.id}" placeholder="valor recebido R$" size="13" inputmode="decimal" aria-label="Valor recebido R$">`:''}
            <button class="primario" data-acao="confirmar" data-args="'${p.id}'">Confirmar entrega</button>
          </div>
        </div>`:`<div class="confirmar">
          <button type="button" class="cheguei" id="cheguei-${p.id}"
            aria-label="Cheguei ao cliente do pedido ${esc(p.codigo)}"
            data-acao="cheguei" data-args="'${p.id}'">CHEGUEI</button>
        </div>`}
        <button class="sec loc-errada" data-acao="locErrada" data-args="'${p.id}'">A localização está errada</button>
      `:`
        ${aguardando?`<div class="aviso-aguardando">${ICO.alerta}<div>Pagamento desta rota cancelada aguardando definição da loja.
          <small>A loja vai escolher pagamento integral, parcial (metade) ou nenhum. Por enquanto esse valor não entrou no seu saldo.</small></div></div>`:''}
        ${p.pagamentoRotaCancelada?.status==='decidido'?`<div class="aviso-decidido">${ICO.online}<div>Loja definiu o pagamento desta rota cancelada:
          <b>${{integral:'integral',parcial:'parcial (metade)',nenhum:'nenhum pagamento'}[p.pagamentoRotaCancelada.opcao]}</b>
          (${brl(p.pagamentoRotaCancelada.valorPago)}) — já está no seu extrato.</div></div>`:''}
        ${p.status==='devolucao_pendente'?`<div class="confirmar">
          <p class="u12"><b>Pedido cancelado.</b> Retorne à loja com o pedido para devolver e solicite o código de devolução.</p>
          <button class="sec u69" data-acao="solicitarCodigoDevolucao" data-args="'${p.id}'">Solicitar código de devolução à loja</button>
          <label for="dev-${p.id}">Código de devolução (a loja informa na devolução)</label>
          <div class="campos">
            <input id="dev-${p.id}" class="codigo-cliente" placeholder="····" size="20" autocomplete="off" maxlength="16" aria-label="Código de devolução informado pela loja">
            <button class="primario devolver-btn" data-acao="devolver" data-args="'${p.id}'">Confirmar devolução na loja</button>
          </div>
        </div>`:''}
      `}
      </div>`:''}
    </article>`;
  }).join('')
    || `<div class="vazio">${ICO.rotaVazia}<b>Nenhuma entrega agora</b>
        <p>${dados.semLojaAtiva?'Você não está trabalhando em nenhuma loja agora. Abra Lojas, aceite um convite ou toque numa loja para trabalhar nela.':'Quando a loja despachar um pedido para você, ele aparece aqui com a rota pronta.'}</p></div>`;

  $('chatFab').classList.add('visivel');
  atualizarBolinhaChat();
  // Chat de acerto de vínculo que sumiu (saiu/recusou): limpa o destino.
  if(chatVinculoId && !(dados.vinculos||[]).concat(dados.lojasTrabalhadas||[], dados.convites||[])
      .some(v=>v.vinculoId===chatVinculoId)) chatVinculoId = '';
  const tituloChat = $('chatTitulo');
  if(tituloChat && !chatVinculoId)
    tituloChat.textContent = dados.loja ? 'Chat com ' + dados.loja.nome
      : 'Chat — escolha uma loja em Lojas';
  if(chatVinculoId && chatAberto) atualizarChatAcerto();
  if(!chatVinculoId) $('chat').innerHTML = dados.mensagens.map(m=>
    `<div class="msg ${m.de==='loja'?'loja':'eu'}">${esc(m.texto)}<span class="hora">${new Date(m.criadoEm).toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'})}</span></div>`).join('')
    || '<p class="muted u9">Nenhuma mensagem ainda.</p>';
  $('chat').scrollTop = $('chat').scrollHeight;

  $('faturamento').innerHTML =
    (dados.solicitacoesTodas || dados.solicitacoes).filter(s=>s.status==='pendente').map(s=>`
      <div class="solicitacao">
        <div class="titulo">${s.tipo==='pagamento'?'Pagamento':'Vale'} de ${brl(s.valor)}${s.lojaNome?` — ${esc(s.lojaNome)}${s.statusVinculo==='desligado'?' (desligado)':''}`:''} aguardando você</div>
        <div class="muted u70">${s.tipo==='pagamento'
          ? 'A loja informou que pagou esse valor. Confirme só se o dinheiro caiu.'
          : 'A loja ofereceu esse adiantamento. Ao aceitar, ele entra no seu saldo.'}</div>
        <div class="acoes">
          <button class="aceitar" data-acao="resolverFin" data-args="'${s.id}',true,'${s.vinculoId||''}'">${s.tipo==='pagamento'?'Confirmar recebimento':'Aceitar vale'}</button>
          <button class="recusar" data-acao="resolverFin" data-args="'${s.id}',false,'${s.vinculoId||''}'">Recusar</button>
        </div>
      </div>`).join('') +
    `<div class="lancamentos">${dados.lancamentos.slice().reverse().map(l=>`
      <div class="lanc"><span class="quando">${new Date(l.criadoEm).toLocaleString('pt-BR',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}</span>
      <span class="desc-l">${esc(l.descricao)}</span>
      <span class="valor ${l.valor>=0?'pos':'neg'}">${l.valor>=0?'+':'−'} ${brl(Math.abs(l.valor))}</span></div>`).join('')
      || '<span class="muted">Sem lançamentos ainda. Sua diária e as taxas aparecem aqui.</span>'}</div>`;

  $('tabela').innerHTML = dados.tabela ? `<span class="muted">Versão ${dados.tabela.versao} da tabela da loja</span>
    <div class="chips">${dados.tabela.faixas.map(f=>`<span class="chip">até ${f.ateKm} km · ${brl(f.valor)}</span>`).join('')}
    ${dados.tabela.regioes.map(r=>`<span class="chip regiao">${esc(r.nome)} · ${brl(r.valor)}</span>`).join('')}</div>`
    : '<span class="muted">Selecione uma loja em Lojas para ver os valores dela.</span>';
  restaurarCampos(campos);
  restaurarFoco(foco);
}
// UM botão "Iniciar rota": intenção GENÉRICA de navegação (geo:) com as
// coordenadas do cliente. Quem pergunta é o Android — popup do sistema com
// Waze, Google Maps etc. e as opções "só uma vez" / "sempre". Nada de
// seletor dentro do app nem botões separados por aplicativo.
function urlRotaGenerica(lat,lng){
  const destino = `${Number(lat)},${Number(lng)}`;
  return `geo:${destino}?q=${destino}`;
}
// UM único disparo, sem fallback por timer: o popup de escolha do Android
// NÃO tira o foco nem esconde a tela do app, então um fallback temporizado
// disparava o Google Maps sozinho enquanto o motoboy ainda escolhia (bug
// relatado na v1.4). Se nenhum app de navegação responder, nada abre —
// nunca abrir mapa web automaticamente por cima da escolha dele.
let rotaDisparadaEm = 0;
function iniciarRota(lat,lng){
  const agora = Date.now();
  if(agora - rotaDisparadaEm < 2000) return; // clique duplo não dispara 2x
  rotaDisparadaEm = agora;
  location.href = urlRotaGenerica(lat,lng);
}
async function mover(id,dir){
  const ids = dados.pedidos.filter(p=>p.status==='despachado').map(p=>p.id);
  const i = ids.indexOf(id), j = i+dir;
  if(j<0||j>=ids.length) return;
  [ids[i],ids[j]]=[ids[j],ids[i]];
  try{ await api('/api/meu/reordenar','POST',{pedidoIds:ids}); recarregar(); }
  catch(e){ toast(e.message,true); }
}
function gpsAtual(){
  return new Promise(resolve=>{
    if(!navigator.geolocation) return resolve(undefined);
    navigator.geolocation.getCurrentPosition(
      pos=>resolve({lat:pos.coords.latitude,lng:pos.coords.longitude}),
      ()=>resolve(undefined), {timeout:4000});
  });
}
async function cheguei(id){
  const btn = document.getElementById('cheguei-'+id);
  if(btn) btn.disabled = true; // clique duplo não duplica
  try{
    const gps = await Promise.race([gpsAtual(),
      new Promise(r=>setTimeout(()=>r(undefined),1200))]);
    const d = await api(`/api/pedidos/${id}/cheguei`,'POST',{gps});
    // Botão some e o campo do código aparece na mesma resposta,
    // sem esperar o refresh; o estado também vem do servidor.
    if(dados && Array.isArray(dados.pedidos)){
      const p = dados.pedidos.find(x=>x.id===id);
      if(p && d.pedido) p.logistica = d.pedido.logistica;
      render();
      const campo = document.getElementById('cod-'+id);
      if(campo) campo.focus();
    }
    toast(d.mensagem || 'Chegada registrada.');
    recarregar();
  }catch(e){
    toast(e.message,true);
    const b = document.getElementById('cheguei-'+id);
    if(b) b.disabled = false;
  }
}
async function confirmar(id){
  const campo = $('cod-'+id);
  const codigo = (campo.value||'').trim();
  // Não envia vazio/curto: o código do cliente tem no mínimo 4 caracteres.
  if(codigo.length < 4 || /\s/.test(codigo)){
    toast('Digite o código completo informado pelo cliente (mínimo de 4 caracteres).',true);
    campo.focus(); campo.select(); return;
  }
  const rec = document.getElementById('rec-'+id);
  const recebido = rec ? lerNumero(rec, 'o valor recebido', {opcional:true, min:0, max:100000}) : {ok:true};
  if(!recebido.ok) return;
  try{
    const gps = await gpsAtual();
    const d = await api(`/api/pedidos/${id}/confirmar-entrega`,'POST',{
      codigoCliente:codigo, gps,
      valorRecebido: recebido.valor});
    // Sai da tela IMEDIATAMENTE, na mesma resposta — sem esperar refresh.
    if(dados && Array.isArray(dados.pedidos)){
      dados.pedidos = dados.pedidos.filter(p=>p.id!==id);
      if(pedidoAbertoId===id) pedidoAbertoId = null;
      render();
    }
    toast(d.mensagem || 'Entrega confirmada. Boa rota!');
    recarregar();
  }catch(e){
    // Código recusado/erro: mantém o pedido aberto e o foco no campo
    // para conferir com o cliente e tentar de novo, sem perder a tela.
    toast(e.message,true);
    const c = document.getElementById('cod-'+id);
    if(c){ c.focus(); c.select(); }
  }
}
async function devolver(id){
  try{ await api(`/api/pedidos/${id}/confirmar-devolucao`,'POST',{codigo:$('dev-'+id).value});
    recarregar(); toast('Devolução confirmada.'); }
  catch(e){ toast(e.message,true); }
}
async function locErrada(id){
  try{
    const gps = await gpsAtual();
    if(!gps) return toast('Ative a localização do celular para capturar o ponto correto (ou informe o endereço certo à loja pelo chat).',true);
    await api(`/api/pedidos/${id}/localizacao-errada`,'POST',gps);
    toast('Localização correta enviada para aprovação da loja.'); recarregar();
  }catch(e){ toast(e.message,true); }
}
let chatAberto = false;
function atualizarBolinhaChat(){
  const n = dados?.chatNaoLidas || 0;
  const bolinha = $('chatFabBolinha');
  if(bolinha){ bolinha.textContent = n; bolinha.classList.toggle('visivel', n>0); }
}
async function renderSaldoDevolver(){
  const caixa = $('saldoDevolver');
  if(!caixa || !dados) return;
  const saldos = dados.saldosADevolverTodas || dados.saldosADevolver || [];
  const pendentes = saldos.filter(x=>x.status==='pendente');
  const devolvidos = saldos.filter(x=>x.status==='devolvido').slice(-20).reverse();
  const total = dados.totalADevolverTodas ?? pendentes.reduce((a,x)=>a+x.valor,0);
  const badge = $('badgeDevolver');
  if(badge){ badge.hidden = pendentes.length===0; badge.textContent = pendentes.length; }
  const forma = f => f==='dinheiro' ? 'Dinheiro' : 'Maquininha (notinha)';
  caixa.innerHTML =
    (pendentes.length
      ? `<p><b>Total a devolver: ${brl(total)}</b></p>` + pendentes.map(x=>
          `<div class="lanc"><span class="desc-l"><b>Pedido #${esc(x.pedidoCodigo)}</b> · ${forma(x.forma)}
            ${x.lojaNome?`· ${esc(x.lojaNome)}${x.statusVinculo==='desligado'?' (desligado)':''}`:''}
            <br><small class="muted">recebido em ${new Date(x.criadoEm).toLocaleString('pt-BR')} — entregue na loja para ela confirmar</small></span>
            <span class="valor neg">− ${brl(x.valor)}</span></div>`).join('')
      : '<p class="muted">Nada a devolver.</p>')
    + (devolvidos.length
      ? '<h3>Já devolvidos</h3>' + devolvidos.map(x=>
          `<div class="lanc"><span class="desc-l"><b>Pedido #${esc(x.pedidoCodigo)}</b> · ${forma(x.forma)}${x.lojaNome?` · ${esc(x.lojaNome)}`:''}
            <br><small class="muted">recebimento confirmado por ${esc(x.confirmadoPor||'')} em ${x.confirmadoEm?new Date(x.confirmadoEm).toLocaleString('pt-BR'):''}</small></span>
            <span class="valor pos">${brl(x.valor)}</span></div>`).join('')
      : '');
}
async function alternarChatFlutuante(){
  chatAberto = !chatAberto;
  $('chatPainel').classList.toggle('aberto', chatAberto);
  if(chatAberto){
    const el = $('chat'); if(el) el.scrollTop = el.scrollHeight;
    if(!chatVinculoId && dados && dados.semLojaAtiva){
      $('chat').innerHTML = '<p class="muted u71">Você não está trabalhando em nenhuma loja agora. Para falar com uma loja, abra <b>Lojas</b>, toque na loja e use <b>Chat com esta loja</b> no extrato do acerto — ou toque em <b>Trabalhar nesta loja</b>.</p>';
      return;
    }
    try{
      await api('/api/chat/marcar-lido','POST',
        chatVinculoId ? {vinculoId:chatVinculoId} : {});
      if(dados) dados.chatNaoLidas = 0;
      atualizarBolinhaChat();
    }catch(e){ /* próxima atualização sincroniza */ }
  }
}
function fecharChatFlutuante(){
  chatAberto = false;
  $('chatPainel').classList.remove('aberto');
}
async function solicitarCodigoDevolucao(id){
  try{
    const d = await api(`/api/pedidos/${id}/solicitar-codigo-devolucao`,'POST',{});
    toast(d.aviso || 'Código solicitado à loja no chat.');
    recarregar();
  }catch(e){ toast(e.message,true); }
}
let chatVinculoId = '', chatLojaNome = '', atualizandoChatAcerto = false;
async function enviarChat(){
  const texto = $('chatTexto').value.trim();
  if(!texto) return;
  if(!chatVinculoId && dados && dados.semLojaAtiva){
    toast('Sem loja ativa não dá para enviar: abra Lojas, toque na loja e use o chat do acerto no extrato dela.', true);
    return;
  }
  try{
    await api('/api/chat','POST',{texto,
      ...(chatVinculoId?{vinculoId:chatVinculoId}:{})});
    $('chatTexto').value='';
    if(chatVinculoId) abrirChatAcerto(chatVinculoId); else recarregar();
  }catch(e){ toast(e.message,true); }
}
async function abrirChatAcerto(vinculoId){
  chatVinculoId = vinculoId;
  const v = (dados?.vinculos||[]).concat(dados?.lojasTrabalhadas||[])
    .find(x=>x.vinculoId===vinculoId);
  chatLojaNome = v ? v.lojaNome : '';
  const titulo = $('chatTitulo');
  if(titulo) titulo.textContent = chatLojaNome ? 'Chat com ' + chatLojaNome : 'Chat com a loja';
  try{
    const d = await api('/api/motoboy/faturamento/'+vinculoId);
    // Servidor devolve mensagens no topo do extrato do vínculo (d.mensagens).
    $('chat').innerHTML = (d.mensagens||[]).map(m=>
      `<div class="msg ${m.de==='loja'?'loja':'eu'}">${esc(m.texto)}<span class="hora">${new Date(m.criadoEm).toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'})}</span></div>`).join('')
      || '<p class="muted u9">Nenhuma mensagem ainda.</p>';
    if(!chatAberto) alternarChatFlutuante();
    $('chat').scrollTop = $('chat').scrollHeight;
  }catch(e){ toast(e.message,true); }
}
// Refresh com o chat de acerto aberto: mensagens novas entram sem fechar.
async function atualizarChatAcerto(){
  if(atualizandoChatAcerto || !chatVinculoId) return;
  atualizandoChatAcerto = true;
  const vinculoId = chatVinculoId;
  try{
    const d = await api('/api/motoboy/faturamento/'+vinculoId);
    if(chatVinculoId !== vinculoId || !chatAberto) return;
    $('chat').innerHTML = (d.mensagens||[]).map(m=>
      `<div class="msg ${m.de==='loja'?'loja':'eu'}">${esc(m.texto)}<span class="hora">${new Date(m.criadoEm).toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'})}</span></div>`).join('')
      || '<p class="muted u9">Nenhuma mensagem ainda.</p>';
    $('chat').scrollTop = $('chat').scrollHeight;
  }catch(e){ /* próximo refresh tenta de novo, sem toast repetido */ }
  finally{ atualizandoChatAcerto = false; }
}
async function resolverFin(id, aceitar, vinculoId){
  try{
    await api(`/api/financeiro/${id}/resolver`,'POST',
      {aceitar, ...(vinculoId ? {vinculoId} : {})});
    recarregar();
    toast(aceitar?'Confirmado. Saldo atualizado.':'Solicitação recusada.');
  }catch(e){ toast(e.message,true); }
}
function mascaraCpf(el){
  const d = el.value.replace(/\D/g,'').slice(0,11);
  el.value = d.replace(/(\d{3})(\d)/,'$1.$2').replace(/(\d{3})(\d)/,'$1.$2')
              .replace(/(\d{3})(\d{1,2})$/,'$1-$2');
}
function mascaraTelefone(el){
  const d = el.value.replace(/\D/g,'').slice(0,11);
  el.value = d.length > 6 ? `(${d.slice(0,2)}) ${d.slice(2,7)}-${d.slice(7)}`
    : d.length > 2 ? `(${d.slice(0,2)}) ${d.slice(2)}` : d;
}
function mascaraCep(el){
  const d = el.value.replace(/\D/g,'').slice(0,8);
  el.value = d.length > 5 ? d.slice(0,5) + '-' + d.slice(5) : d;
}
const cepBuscado = {};
async function buscarCep(prefixo){
  const campo = $(prefixo+'Cep'); if(!campo) return;
  const cep = campo.value.replace(/\D/g,'');
  const aviso = $(prefixo+'CepAviso');
  if(cep.length !== 8 || cepBuscado[prefixo] === cep) return;
  cepBuscado[prefixo] = cep;
  if(aviso) aviso.textContent = 'Buscando endereço…';
  try{
    const r = await fetch('https://viacep.com.br/ws/' + cep + '/json/');
    const d = await r.json();
    if(d.erro) throw new Error('cep');
    if($(prefixo+'Logradouro')) $(prefixo+'Logradouro').value = d.logradouro || '';
    if($(prefixo+'Bairro')) $(prefixo+'Bairro').value = d.bairro || '';
    if($(prefixo+'Cidade')) $(prefixo+'Cidade').value = d.localidade || '';
    if($(prefixo+'Uf')) $(prefixo+'Uf').value = d.uf || '';
    if(aviso) aviso.textContent = 'Endereço preenchido — confira e coloque o número.';
    const numero = $(prefixo+'Numero'); if(numero && !numero.value) numero.focus();
  }catch(e){
    // Sem internet/CEP não encontrado: preenchimento manual continua valendo.
    if(aviso) aviso.textContent = 'Não achei esse CEP — preencha rua, bairro, cidade e UF manualmente.';
  }
}
function cpfValidoUi(cpf){
  const d = String(cpf||'').replace(/\D/g,'');
  if(d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  for(const t of [9,10]){
    let soma = 0;
    for(let i=0;i<t;i++) soma += Number(d[i]) * (t+1-i);
    if(((soma*10)%11)%10 !== Number(d[t])) return false;
  }
  return true;
}

function alternarCadastro(){
  const el = $('cadastro');
  el.style.display = getComputedStyle(el).display==='none' ? 'block' : 'none';
}
async function cadastrar(){
  const v = id => $(id).value.trim();
  const recusar = (id, msg) => {
    $(id).closest('.campo')?.classList.add('invalido');
    $('cadErro').textContent = msg; $(id).focus(); return false;
  };
  const limpar = id => $(id).closest('.campo')?.classList.remove('invalido');
  // Mesmas regras do servidor (validarIdentificacao), com foco no campo.
  if(v('cadNome').split(/\s+/).filter(p=>p.length>=2).length < 2)
    return recusar('cadNome','Informe o nome completo (nome e sobrenome), como no documento.');
  limpar('cadNome');
  const cpfOk = cpfValidoUi(v('cadCpf'));
  $('cadCpf').closest('.campo')?.classList.toggle('invalido', !cpfOk);
  if(!cpfOk) return recusar('cadCpf','Confira os 11 dígitos do CPF.');
  const telefone = v('cadTelefone').replace(/\D/g,'');
  const semPais = telefone.startsWith('55') && telefone.length > 11 ? telefone.slice(2) : telefone;
  if(semPais.length < 10 || semPais.length > 11)
    return recusar('cadTelefone','Telefone inválido: digite o telefone com DDD (é o seu login).');
  limpar('cadTelefone');
  const nasc = v('cadNascimento');
  const idade = nasc ? (Date.now() - Date.parse(nasc + 'T12:00:00Z')) / (365.25*24*3600_000) : NaN;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(nasc) || !(idade >= 18) || idade > 100)
    return recusar('cadNascimento','Data de nascimento inválida: é preciso ter 18 anos ou mais.');
  limpar('cadNascimento');
  if(v('cadEmail') && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v('cadEmail')))
    return recusar('cadEmail','E-mail inválido.');
  limpar('cadEmail');
  if(v('cadCep').replace(/\D/g,'').length !== 8)
    return recusar('cadCep','CEP inválido: 8 dígitos.');
  limpar('cadCep');
  for(const [id, rotulo] of [['cadNumero','número'],['cadLogradouro','rua/avenida'],
      ['cadBairro','bairro'],['cadCidade','cidade']]){
    if(!v(id)) return recusar(id,'Informe ' + rotulo + ' do endereço.');
    limpar(id);
  }
  if(!'AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'
      .split(' ').includes(v('cadUf').toUpperCase()))
    return recusar('cadUf','UF do endereço inválida.');
  limpar('cadUf');
  const placa = v('cadPlaca').toUpperCase().replace(/[^A-Z0-9]/g,'');
  if(!/^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$/.test(placa))
    return recusar('cadPlaca','Placa inválida: formato ABC1D23 (Mercosul) ou ABC1234.');
  limpar('cadPlaca');
  const senha = $('cadSenha').value;
  const senhaOk = senha.length >= 10 && senha.length <= 128
    && /[A-Za-zÀ-ÿ]/.test(senha) && /[0-9]/.test(senha);
  $('cadSenha').closest('.campo')?.classList.toggle('invalido', !senhaOk);
  if(!senhaOk) return recusar('cadSenha','A senha precisa ter de 10 a 128 caracteres, com letras e números.');
  if(!$('cadAceite').checked){
    $('cadErro').textContent = 'É preciso aceitar os termos para criar a conta.';
    $('cadAceite').focus(); return;
  }
  try{
    await api('/api/motoboy/cadastro','POST',{
      nome:v('cadNome'), telefone:v('cadTelefone'), cpf:v('cadCpf'),
      dataNascimento:v('cadNascimento'), email:v('cadEmail'),
      endereco:{ logradouro:v('cadLogradouro'), numero:v('cadNumero'),
        complemento:v('cadComplemento'), bairro:v('cadBairro'),
        cidade:v('cadCidade'), uf:v('cadUf'), cep:v('cadCep') },
      placa:v('cadPlaca'),
      senha, aceiteTermos:$('cadAceite').checked,
      versaoDocumentos: await versaoDocumentosAtual(),
    });
    toast('Conta criada! Seu código identificador fica em Configurações.');
    await carregar();
    trocarAba('config');
  }catch(e){ $('cadErro').textContent = e.message; }
}
function renderLojas(){
  const vinculos = dados.vinculos || [];
  const convites = dados.convites || [];
  const trabalhadas = dados.lojasTrabalhadas || [];
  const ativa = vinculos.find(v=>v.lojaAtiva || v.ehLojaAtiva);
  $('lojaAtivaBar').innerHTML = ativa
    ? `<span>Você está trabalhando em <b>${esc(ativa.lojaNome)}</b></span>
       <button class="sec" data-acao="trocarAba" data-args="'lojas'">Trocar de loja</button>`
    : `<span><b>Sem loja ativa.</b> Escolha onde trabalhar.</span>
       <button class="sec" data-acao="trocarAba" data-args="'lojas'">Lojas</button>`;
  // Código identificador só em Configurações (não na tela inicial).
  $('codigoConfig').innerHTML = dados.codigoIdentificador === 'ilegível'
    ? `<div class="codigo-config"><small>Seu código identificador está <b>ilegível</b> no sistema (dado guardado preservado). Gere um código novo abaixo ou fale com o suporte.</small></div>`
    : dados.codigoIdentificador
    ? `<div class="codigo-config"><small>Seu código identificador — informe à loja para ela te convidar</small>
       <div class="codigo-grande">${esc(dados.codigoIdentificador)}</div>
       <small>Ele não é sua senha e não dá acesso à sua conta.</small></div>` : '';
  const badge = $('badgeConvites');
  if(badge){ badge.hidden = convites.length===0; badge.textContent = convites.length; }
  const rotuloSaldo = v => (v.saldoLiquido ?? v.saldo) > 0 ? 'a receber da loja'
    : (v.saldoLiquido ?? v.saldo) < 0 ? 'você deve à loja' : 'zerado';
  const selo = v => v.lojaPausada ? '<span class="selo desligado">Serviço pausado</span>'
    : v.lojaAtiva || v.ehLojaAtiva ? '<span class="selo ativa">Trabalhando aqui</span>'
    : v.statusVinculo==='pendente' ? '<span class="selo convite">Convite pendente</span>'
    : v.statusVinculo==='recusado' ? '<span class="selo desligado">Convite recusado</span>'
    : v.statusVinculo==='desligado' ? '<span class="selo desligado">Desligado</span>'
    : v.statusVinculo==='suspenso' ? '<span class="selo desligado">Suspenso</span>'
    : '<span class="selo vinculado">Vinculado</span>';
  const linhaLoja = v => {
    const saldo = v.saldoLiquido ?? v.saldo ?? 0;
    return `<button type="button" class="loja-linha" data-acao="verExtrato" data-args="'${v.vinculoId}'"
      aria-label="Abrir ${esc(v.lojaNome)}: extrato, valores a devolver e saldo">
      <span class="avatar-loja">${esc((v.lojaNome||'?').trim().charAt(0).toUpperCase())}</span>
      <span class="info"><span class="nome-loja">${esc(v.lojaNome)}</span> ${selo(v)}
        ${v.pendenciaFinanceira?'<span class="selo pendencia">Acerto aberto</span>':''}
        <span class="meta-loja u33">${v.rotas||0} rotas · diária ${brl(v.diaria||0)}${v.statusVinculo==='desligado'&&v.desligadoEm?` · desligado em ${new Date(v.desligadoEm).toLocaleDateString('pt-BR')}`:''}
        ${v.diasParaDesvinculo!==undefined && v.diasParaDesvinculo<=3 && !v.lojaAtiva ? `<br><b>Atenção:</b> sem atividade, o vínculo será desfeito em ${v.diasParaDesvinculo} dia(s).` : ''}</span></span>
      <span class="saldo-loja"><b>${brl(Math.abs(saldo))}</b><small>${rotuloSaldo(v)}</small></span>
    </button>`;
  };
  const todas = [...vinculos, ...trabalhadas]
    .sort((a,b)=>((b.lojaAtiva||b.ehLojaAtiva)?1:0)-((a.lojaAtiva||a.ehLojaAtiva)?1:0)
      || (a.statusVinculo==='desligado')-(b.statusVinculo==='desligado')
      || a.lojaNome.localeCompare(b.lojaNome));
  $('minhasLojas').innerHTML =
    (dados.identificacaoPendente ? `<div class="alerta">${ICO.alerta}<div><b>Complete sua identificação</b>
      <small>Sua conta veio do cadastro antigo da loja. Para aceitar convites novos ou trocar de loja, complete os dados em Configurações.</small></div></div>` : '') +
    convites.map(v=>`<div class="pedido"><div class="cab"><span class="codigo">${esc(v.lojaNome)}</span>
      <span class="selo convite">Convite</span></div>
      <div class="detalhes">Diária proposta <b>${brl(v.diaria)}</b></div>
      <div class="acoes u72">
        <button class="primario u1" data-acao="responderConvite" data-args="'${v.vinculoId}','aceitar'">Aceitar</button>
        <button class="sec" data-acao="responderConvite" data-args="'${v.vinculoId}','recusar'">Recusar</button>
        <button class="sec" data-acao="responderConvite" data-args="'${v.vinculoId}','bloquear'">Recusar e bloquear loja</button>
      </div></div>`).join('') +
    (todas.map(linhaLoja).join('') ||
      `<div class="vazio">${ICO.rotaVazia}<b>Nenhuma loja ainda</b>
       <p>Informe seu código identificador (em Configurações) à loja para receber o convite.</p></div>`);
  $('minhaConta').innerHTML =
    (dados.identificacaoPendente ? `<div class="form-secao">
      <h3>Completar identificação</h3>
      <p class="ajuda">Confira seu nome completo e CPF e complete o restante. Comece pelo CEP no endereço.</p>
      <div class="campo"><label for="compNome">Nome completo</label>
        <input id="compNome" placeholder="nome e sobrenome, como no documento" autocomplete="name" maxlength="140"
          value="${esc(dados.eu?.nome || dados.conta?.nome || '')}"></div>
      <div class="campo"><label for="compCpf">CPF</label>
        <input id="compCpf" placeholder="000.000.000-00" inputmode="numeric" autocomplete="off" maxlength="14"
          data-acao="mascaraCpf" data-args="this" data-evento="input"></div>
      <div class="campo"><label for="compNascimento">Data de nascimento</label>
        <input id="compNascimento" type="date"></div>
      <div class="grade-cep">
        <div class="campo"><label for="compCep">CEP</label>
          <input id="compCep" placeholder="00000-000" inputmode="numeric" maxlength="9"
            data-acao="mascaraCepEBuscar" data-args="this,'comp'" data-evento="input"><p class="dica" id="compCepAviso"></p></div>
        <div class="campo"><label for="compNumero">Número</label>
          <input id="compNumero" placeholder="123" maxlength="20"></div>
      </div>
      <div class="campo"><label for="compLogradouro">Rua / avenida</label>
        <input id="compLogradouro" placeholder="preenchido pelo CEP" maxlength="160"></div>
      <div class="campo"><label for="compComplemento">Complemento (opcional)</label>
        <input id="compComplemento" placeholder="bloco, apto…" maxlength="80"></div>
      <div class="grade-2">
        <div class="campo"><label for="compBairro">Bairro</label><input id="compBairro" placeholder="bairro" maxlength="80"></div>
        <div class="campo"><label for="compCidade">Cidade</label><input id="compCidade" placeholder="cidade" maxlength="80"></div>
      </div>
      <div class="grade-2">
        <div class="campo"><label for="compUf">UF</label>
          <input class="u8" id="compUf" placeholder="DF" maxlength="2"></div>
        <div class="campo"><label for="compPlaca">Placa da moto</label>
          <input class="u8" id="compPlaca" placeholder="ABC1D23" maxlength="7"></div>
      </div>
      <label class="manter-conectado"><input type="checkbox" id="compAceite">
        <span><b>Li e aceito os <a href="/termos" target="_blank" rel="noopener">Termos de Uso</a> e estou ciente do <a href="/privacidade" target="_blank" rel="noopener">Aviso de Privacidade</a></b><small>Concordo com o uso dos meus dados para identificação perante as lojas vinculadas, inclusive judicialmente, e com o envio do meu nome, telefone e tipo de veículo ao iFood nas entregas de pedidos do iFood, com guarda cifrada e visualização registrada.</small></span></label>
      <button class="primario u7" data-acao="completarIdentificacao">Salvar identificação</button>
    </div>` : '') +
    `<div class="form-secao">
      <h3>Editar meus dados</h3>
      <p class="ajuda">Placa, e-mail e endereço você troca por aqui. Só os campos preenchidos são enviados; endereço, se mexer, precisa ir completo. CPF e telefone só pelo suporte.</p>
      <div class="campo"><label for="editNome">Nome completo</label>
        <input id="editNome" maxlength="140" autocomplete="name" value="${esc(dados.eu?.nome || dados.conta?.nome || '')}"></div>
      <div class="grade-2">
        <div class="campo"><label for="editPlaca">Placa da moto</label>
          <input class="u8" id="editPlaca" maxlength="7" value="${esc(dados.eu?.placa || dados.conta?.placa || '')}"></div>
        <div class="campo"><label for="editEmail">E-mail</label>
          <input id="editEmail" type="email" maxlength="160" autocomplete="email" placeholder="voce@exemplo.com" value="${esc(dados.conta?.email || '')}"></div>
      </div>
      <div class="campo"><label for="editNascimento">Data de nascimento</label>
        <input id="editNascimento" type="date"></div>
      <div class="grade-cep">
        <div class="campo"><label for="editCep">CEP</label>
          <input id="editCep" placeholder="00000-000" inputmode="numeric" maxlength="9"
            data-acao="mascaraCepEBuscar" data-args="this,'edit'" data-evento="input"><p class="dica" id="editCepAviso"></p></div>
        <div class="campo"><label for="editNumero">Número</label>
          <input id="editNumero" placeholder="123" maxlength="20"></div>
      </div>
      <div class="campo"><label for="editLogradouro">Rua / avenida</label>
        <input id="editLogradouro" placeholder="preenchido pelo CEP" maxlength="160"></div>
      <div class="campo"><label for="editComplemento">Complemento (opcional)</label>
        <input id="editComplemento" placeholder="bloco, apto…" maxlength="80"></div>
      <div class="grade-2">
        <div class="campo"><label for="editBairro">Bairro</label><input id="editBairro" placeholder="bairro" maxlength="80"></div>
        <div class="campo"><label for="editCidade">Cidade</label><input id="editCidade" placeholder="cidade" maxlength="80"></div>
      </div>
      <div class="campo"><label for="editUf">UF</label>
        <input class="u8" id="editUf" placeholder="DF" maxlength="2"></div>
      <button class="primario u7" data-acao="editarConta">Salvar meus dados</button>
    </div>
    <button class="sec" data-acao="exportarMeusDados">Exportar meus dados (JSON)</button>
    <p class="muted">Baixa um arquivo com sua conta, vínculos e extratos de todas as lojas.</p>
    <button class="sec" data-acao="regenerarCodigo">Gerar novo código identificador</button>
     <p class="muted">Gerar um novo código invalida o anterior (convites já aceitos não mudam). Para trocar CPF ou telefone, fale com o suporte.</p>`;
  $('faturamentoLojas').innerHTML = todas.length
    ? `<div class="u73">` +
      todas.map(v=>`<button class="sec" data-acao="verExtrato" data-args="'${v.vinculoId}'">${esc(v.lojaNome)}${v.statusVinculo==='desligado'?' (desligado)':''} · ${brl(v.saldoLiquido ?? v.saldo ?? 0)}</button>`).join('') +
      `</div>` : '';
}
async function responderConvite(id, resposta){
  try{
    const d = await api('/api/motoboy/convites/'+id+'/responder','POST',{resposta, aceitar:resposta==='aceitar', bloquear:resposta==='bloquear'});
    if(resposta!=='aceitar' && chatVinculoId===id){ chatVinculoId=''; fecharChatFlutuante(); }
    toast(d.aviso || 'Feito.'); recarregar();
  }catch(e){ toast(e.message,true); }
}
async function trabalharNaLoja(id){
  try{
    const d = await api('/api/motoboy/loja-ativa','POST',{vinculoId:id});
    chatVinculoId = '';
    toast(d.aviso || 'Loja ativa alterada.'); recarregar(); trocarAba('entregas');
  }catch(e){ toast(e.message,true); }
}
async function sairDaLoja(id, nome){
  if(!await confirmarModal('Sair de ' + nome + '? Seu extrato, valores a devolver e saldo continuam em Lojas até o acerto zerar.', {titulo:'Sair da loja', textoConfirmar:'Sair da loja', perigo:true, focoCancelar:true})) return;
  try{
    const d = await api('/api/motoboy/vinculos/'+id+'/sair','POST',{});
    if(chatVinculoId===id){ chatVinculoId=''; fecharChatFlutuante(); }
    toast(d.aviso || 'Você saiu da loja. Extrato e acerto continuam em Lojas.'); recarregar();
  }catch(e){ toast(e.message,true); }
}
async function verExtrato(id, deslocamento){
  try{
    const e = await api('/api/motoboy/faturamento/'+id+'?limite=50&deslocamento='+(deslocamento||0));
    const v = e.vinculo;
    const forma = f => f==='dinheiro' ? 'Dinheiro' : 'Maquininha (notinha)';
    const pendentes = (e.saldosADevolver||[]).filter(x=>x.status==='pendente');
    const devolvidos = (e.saldosADevolver||[]).filter(x=>x.status==='devolvido');
    const solicitacoes = (e.solicitacoes||[]).filter(x=>x.status==='pendente');
    const html = `<h3>${esc(v.lojaNome)} ${v.statusVinculo==='desligado'?'<span class="selo desligado">Desligado</span>':v.ehLojaAtiva?'<span class="selo ativa">Trabalhando aqui</span>':''}</h3>
      <p>Saldo do acerto <b>${brl(v.saldo)}</b> ${v.saldo>0?'(a loja te deve)':v.saldo<0?'(você deve à loja)':'(zerado)'}
      · lançamentos ${brl(v.saldoBruto)} − a devolver ${brl(v.totalADevolver)} · ${v.rotas} rotas</p>
      ${solicitacoes.map(x=>`<div class="solicitacao">
        <div class="titulo">${x.tipo==='pagamento'?'Pagamento':'Vale'} de ${brl(x.valor)} aguardando você</div>
        <div class="acoes">
          <button class="aceitar" data-acao="resolverFin" data-args="'${x.id}',true,'${v.vinculoId}'">${x.tipo==='pagamento'?'Confirmar recebimento':'Aceitar vale'}</button>
          <button class="recusar" data-acao="resolverFin" data-args="'${x.id}',false,'${v.vinculoId}'">Recusar</button>
        </div></div>`).join('')}
      <h3>Extrato</h3>
      <div class="lancamentos">${e.lancamentos.slice().reverse().map(l=>`
        <div class="lanc"><span class="quando">${new Date(l.criadoEm).toLocaleString('pt-BR',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}</span>
        <span class="desc-l">${esc(l.descricao)}</span>
        <span class="valor ${l.valor>=0?'pos':'neg'}">${l.valor>=0?'+':'−'} ${brl(Math.abs(l.valor))}</span></div>`).join('')
        || '<span class="muted">Sem lançamentos nesta loja.</span>'}</div>
      ${e.paginacao ? `<p class="muted">Mostrando ${e.lancamentos.length} de ${e.paginacao.totalLancamentosPeriodo} lançamentos · total do extrato ${brl(e.paginacao.totalPeriodo)} (saldo acima é do histórico inteiro).</p>
      ${e.paginacao.temMais ? `<button class="sec" data-acao="verExtrato" data-args="'${v.vinculoId}',${(deslocamento||0)+50}">Ver lançamentos mais antigos</button>` : ''}
      ${(deslocamento||0)>0 ? `<button class="sec" data-acao="verExtrato" data-args="'${v.vinculoId}',0">Voltar aos mais recentes</button>` : ''}` : ''}
      <h3>Valores a devolver</h3>
      ${pendentes.length ? pendentes.map(x=>`<div class="lanc">
        <span class="desc-l"><b>Pedido #${esc(x.pedidoCodigo)}</b> · ${forma(x.forma)}
        ${x.divergencia?`<br><small class="u74">Divergência: esperado ${brl(x.valorEsperado)} · você declarou ${brl(x.valorDeclarado)}</small>`:''}
        <br><small class="muted">recebido em ${new Date(x.criadoEm).toLocaleString('pt-BR')} — entregue na loja para ela confirmar</small></span>
        <span class="valor neg">− ${brl(x.valor)}</span></div>`).join('')
        : '<p class="muted">Nada a devolver nesta loja.</p>'}
      ${devolvidos.length ? '<h3>Já devolvidos</h3>' + devolvidos.slice().reverse().map(x=>`<div class="lanc">
        <span class="desc-l"><b>Pedido #${esc(x.pedidoCodigo)}</b> · ${forma(x.forma)}
        <br><small class="muted">confirmado por ${esc(x.confirmadoPor||'')} em ${x.confirmadoEm?new Date(x.confirmadoEm).toLocaleString('pt-BR'):''}</small></span>
        <span class="valor pos">${brl(x.valor)}</span></div>`).join('') : ''}
      <div class="acoes u75">
        ${v.statusVinculo==='ativo' && !v.ehLojaAtiva && !v.lojaPausada ? `<button class="primario u1" data-acao="trabalharNaLoja" data-args="'${v.vinculoId}'">Trabalhar nesta loja</button>` : ''}
        ${e.chatAberto ? `<button class="sec" data-acao="abrirChatAcerto" data-args="'${v.vinculoId}'">Chat com esta loja</button>` : ''}
        ${['ativo','suspenso'].includes(v.statusVinculo) ? `<button class="sec" data-acao="sairDaLoja" data-args="'${v.vinculoId}',${escJs(v.lojaNome)}">Sair desta loja</button>` : ''}
      </div>`;
    trocarAba('lojas');
    $('detalheLoja').innerHTML = html;
    $('extratoLoja').innerHTML = html;
    $('detalheLoja').scrollIntoView({behavior:'smooth'});
  }catch(e){ toast(e.message,true); }
}
async function completarIdentificacao(){
  const v = id => $(id).value.trim();
  try{
    const d = await api('/api/motoboy/conta/completar-identificacao','POST',{
      nome:v('compNome'), cpf:v('compCpf'),
      dataNascimento:v('compNascimento'),
      endereco:{ logradouro:v('compLogradouro'), numero:v('compNumero'),
        complemento:v('compComplemento'), bairro:v('compBairro'),
        cidade:v('compCidade'), uf:v('compUf'), cep:v('compCep') },
      placa:v('compPlaca'),
      aceiteTermos:$('compAceite').checked,
      versaoDocumentos: await versaoDocumentosAtual(),
    });
    toast(d.aviso || 'Identificação completa.'); recarregar();
  }catch(e){ toast(e.message,true); }
}
async function editarConta(){
  const v = id => ($(id)?.value || '').trim();
  // Só envia campo preenchido (vazio = manter o atual no servidor).
  const corpo = {};
  if(v('editNome')) corpo.nome = v('editNome');
  if(v('editEmail')) corpo.email = v('editEmail');
  if(v('editNascimento')) corpo.dataNascimento = v('editNascimento');
  if(v('editPlaca')) corpo.placa = v('editPlaca').toUpperCase().replace(/[^A-Z0-9]/g,'');
  if(corpo.nome && corpo.nome.split(/\s+/).filter(p=>p.length>=2).length < 2){
    toast('Informe o nome completo (nome e sobrenome).', true); $('editNome').focus(); return;
  }
  if(corpo.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(corpo.email)){
    toast('E-mail inválido.', true); $('editEmail').focus(); return;
  }
  if(corpo.placa && !/^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$/.test(corpo.placa)){
    toast('Placa inválida: formato ABC1D23 (Mercosul) ou ABC1234.', true);
    $('editPlaca').focus(); return;
  }
  const endereco = { logradouro:v('editLogradouro'), numero:v('editNumero'),
    complemento:v('editComplemento'), bairro:v('editBairro'),
    cidade:v('editCidade'), uf:v('editUf').toUpperCase(), cep:v('editCep') };
  if(Object.values(endereco).some(Boolean)){
    // Endereço parcial o servidor recusa: exige completo aqui, com foco.
    for(const [campo, rotulo] of [['editCep','CEP'],['editNumero','número'],
        ['editLogradouro','rua/avenida'],['editBairro','bairro'],
        ['editCidade','cidade'],['editUf','UF']]){
      if(!v(campo)){
        toast('Para trocar o endereço, preencha ele completo: falta ' + rotulo + '.', true);
        $(campo).focus(); return;
      }
    }
    if(endereco.cep.replace(/\D/g,'').length !== 8){
      toast('CEP inválido: 8 dígitos.', true); $('editCep').focus(); return;
    }
    corpo.endereco = endereco;
  }
  if(!Object.keys(corpo).length){ toast('Nada para salvar: preencha o campo que quer trocar.', true); return; }
  try{
    const d = await api('/api/motoboy/conta/editar','POST',corpo);
    toast(d.aviso || 'Dados atualizados.');
    recarregar();
  }catch(e){ toast(e.message,true); }
}
async function exportarMeusDados(){
  try{
    const d = await api('/api/motoboy/conta/exportar');
    const blob = new Blob([JSON.stringify(d, null, 2)], {type:'application/json'});
    const salvo = await baixarArquivo(blob, 'rotacerta-meus-dados.json');
    toast('Seus dados foram exportados em JSON (' + salvo.destino + ').');
  }catch(e){ toast(e.message,true); }
}
async function regenerarCodigo(){
  const senha = await pedirSenhaModal('Confirme sua senha para gerar um novo código (o atual deixa de valer):');
  if(senha===null) return;
  try{
    const d = await api('/api/motoboy/codigo/regenerar','POST',{senhaAtual:senha});
    toast(d.aviso || 'Novo código gerado.'); recarregar();
  }catch(e){ toast(e.message,true); }
}
// Ao abrir/recarregar, quem manda é o cookie de sessão: tenta restaurar
// sempre, sem depender de flag local. Sem sessão, aparece o login.
token = 'cookie'; carregar();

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
  if(!token || !dados) return;
  if(document.hidden) return; // aba oculta não gasta rede/servidor
  // Digitando código/valor/chat: não atualiza agora (o teclado não some);
  // a atualização pendente roda assim que o campo perde o foco.
  if(campoEmEdicao()){ refreshPendente = true; return; }
  recarregar().catch(()=>{});
}, 8000);
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden && token && dados && !campoEmEdicao()) recarregar().catch(()=>{});
});

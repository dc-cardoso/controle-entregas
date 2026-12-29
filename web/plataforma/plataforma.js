// RotaCerta · JS da tela plataforma — refatoração etapa 5
// (antes inline em plataforma.html; comum em web/comum/).
// Painel da plataforma: sessão em cookie httpOnly próprio
// (rotacerta_plataforma), separado das lojas. "Manter conectado" = 30 dias
// sem uso, mesma política do painel da loja e do APK.
let estado = null, toastTimer = null, restaurandoSessao = true;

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
  buscarMotoboys().catch(()=>{});
  carregarMensagensSuporte().catch(()=>{});
}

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

async function api(caminho, metodo='GET', corpo){
  const r = await fetch(caminho,{method:metodo,headers:{'Content-Type':'application/json','X-RotaCerta':'1'},credentials:'same-origin',body:corpo?JSON.stringify(corpo):undefined});
  const d = await r.json().catch(()=>({}));
  if(r.status===401 && caminho!=='/api/plataforma/login' && !restaurandoSessao){
    mostrarLoginLimpo();
  }
  if(!r.ok) throw new Error(d.erro||('HTTP '+r.status));
  return d;
}
async function entrar(){
  if(entrando) return; entrando = true;
  $('loginErro').textContent=''; travarBotaoEntrar(true);
  try{
    await api('/api/plataforma/login','POST',{login:$('loginUsuario').value,senha:$('loginSenha').value,manterConectado:$('manterConectado').checked,aparelhoId:aparelhoId()});
    $('loginSenha').value='';
    mostrarCarregandoSessao();
    await carregar();
  }catch(e){ mostrarLoginLimpo(); $('loginErro').textContent = e.message; }
  finally{ entrando = false; travarBotaoEntrar(false); }
}
async function sair(){ try{ await api('/api/plataforma/logout','POST',{}); }catch(e){} location.reload(); }
async function sairTodos(){
  if(!await confirmarModal('Sair de todos os aparelhos? Todas as suas sessões da plataforma serão encerradas.',
    {titulo:'Sair de todos', textoConfirmar:'Sair de todos', perigo:true, focoCancelar:true})) return;
  try{ await api('/api/plataforma/logout/todos','POST',{}); }catch(e){}
  location.reload();
}
async function carregar(){
  try{
    estado = await api('/api/plataforma/estado');
    restaurandoSessao = false;
    mostrarApp();
    const avisoLegal = $('avisoIdentificacaoLegal');
    if(avisoLegal){
      const pendente = estado.documentosLegais?.identificacaoPendente;
      avisoLegal.hidden = !pendente;
      avisoLegal.textContent = pendente
        ? 'Identificação legal pendente: os Termos e o Aviso de Privacidade ainda mostram "[a preencher pelo responsável]". Preencha as variáveis ROTACERTA_CONTROLADOR_*, ROTACERTA_ENCARREGADO_* e ROTACERTA_CONTATO_EMAIL no painel de hospedagem antes da primeira loja real — ao preencher, quem já aceitou será consultado de novo automaticamente.'
        : '';
    }
    $('euInfo').innerHTML = '<b>' + esc(estado.eu.nome) + '</b> · ' + esc(estado.eu.login);
    renderLojas();
    prepararRelatoriosAdmin();
  }catch(e){
    restaurandoSessao = false;
    if(!estado){ mostrarLoginLimpo(); }
  }
}
const dataBR = iso => iso ? new Date(iso).toLocaleDateString('pt-BR') : '—';
const brlPlat = v => Number(v||0).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
function renderLojas(){
  if(!estado) return;
  const busca = ($('buscaLoja').value || '').trim().toLowerCase();
  const lojas = estado.lojas.filter(l => !busca
    || l.nome.toLowerCase().includes(busca)
    || l.administradores.some(a => (a.nome+' '+a.login).toLowerCase().includes(busca)));
  const ativas = estado.lojas.filter(l=>l.ativa).length;
  $('resumoLojas').textContent = '· ' + estado.lojas.length + ' no total, ' + ativas + ' ativa(s)';
  $('descCadastro').textContent = estado.cadastroPublicoLojasAberto
    ? 'Cadastro público de lojas ainda aberto. Com o seu acesso de plataforma criado, ele fecha automaticamente e novas lojas nascem aqui.'
    : 'Cadastro público fechado: novas lojas só nascem aqui, no provisionamento.';
  $('listaLojas').innerHTML = lojas.length ? lojas.map(l => `
    <article class="loja-card ${l.ativa?'':'desativada'}">
      <div class="loja-cab">
        <div>
          <b>${esc(l.nome)}</b>
          <span class="selo ${l.ativa?'ativa':'inativa'}">${l.ativa?'Ativa':'Desativada'}</span>
          <div class="muted">desde ${dataBR(l.criadaEm)} · ${l.totalMotoboys} motoboy(s) ·
            iFood: ${l.ifoodMerchantId ? 'merchantId ' + esc(l.ifoodMerchantId) : 'sem merchantId vinculado'}${estado.ifoodLigado?'':' (integração desligada no servidor)'}
            ${l.ifoodErroRecente ? '<br><span class="u15"><b>Erro iFood recente</b> (' + esc(new Date(l.ifoodErroRecente.em).toLocaleString('pt-BR')) + (l.ifoodErroRecente.statusHttp ? ' · HTTP ' + l.ifoodErroRecente.statusHttp : '') + '): ' + esc(l.ifoodErroRecente.mensagemSimples) + '</span>' : ''}
            ${l.ativa?'':'<br>Desativada em ' + dataBR(l.desativadaEm) + (l.desativadaPor ? ' por ' + esc(l.desativadaPor) : '') + ' — ninguém da loja entra; dados preservados.'}
          </div>
        </div>
        <div class="loja-acoes">
          ${l.ativa
            ? `<button class="perigo mini" data-acao="desativarLoja" data-args="'${l.id}',${escJs(l.nome)}">Desativar loja</button>`
            : `<button class="btn mini" data-acao="reativarLoja" data-args="'${l.id}'">Reativar loja</button>`}
        </div>
      </div>
      ${blocoAssinatura(l)}
      <h4>Administradores</h4>
      ${l.administradores.length ? l.administradores.map(a => `
        <div class="admin-linha">
          <span><b>${esc(a.nome)}</b> · ${esc(a.login)}
            ${a.ativo?'':'<span class="selo inativa">desativado</span>'}
            ${a.senhaTemporaria?'<span class="selo temporaria">senha temporária pendente</span>':''}</span>
          <span class="admin-acoes">
            <button class="sec mini" data-acao="redefinirSenhaAdmin" data-args="'${l.id}','${a.id}',${escJs(a.login)}">Redefinir senha</button>
            ${a.ativo
              ? `<button class="perigo mini" data-acao="desativarAdmin" data-args="'${l.id}','${a.id}',${escJs(a.nome)}">Desativar</button>`
              : `<button class="sec mini" data-acao="reativarAdmin" data-args="'${l.id}','${a.id}'">Reativar</button>`}
          </span>
        </div>`).join('') : '<p class="muted">Nenhum administrador. Crie um abaixo para a loja conseguir entrar.</p>'}
      <div class="linha-form u2">
        <input class="u19" id="novoAdminNome-${l.id}" placeholder="nome do novo administrador" maxlength="120" aria-label="Nome do novo administrador">
        <input class="u76" id="novoAdminLogin-${l.id}" placeholder="e-mail (login)" maxlength="160" aria-label="E-mail (login)">
        <button class="sec" data-acao="criarAdmin" data-args="'${l.id}'">+ Administrador</button>
      </div>
    </article>`).join('')
    : '<p class="muted">Nenhuma loja encontrada.</p>';
}

// ---- assinatura mensal ----
// Fluxo principal: a loja paga, o admin confirma aqui e o sistema
// renova +1 mês automaticamente (empilha se antes de vencer).
const ROTULO_ASSINATURA = {
  sem_assinatura:'Sem assinatura', ativa:'Assinatura ativa', vencendo:'Vencendo',
  carencia:'Em carência (vencida)', vencida:'Vencida',
  pausada_manual:'Serviço pausado', pausada_automatica:'Pausado automaticamente',
};
function blocoAssinatura(l){
  const a = l.assinatura || {status:'sem_assinatura',pausada:false,pausaAutomatica:false};
  const alerta = ['vencendo','carencia','vencida'].includes(a.status) || a.pausada;
  const valor = a.valor != null ? Number(a.valor).toFixed(2).replace('.',',') : '';
  const forma = a.formaPagamento || 'pix';
  const opcao = (v,rotulo)=>`<option value="${v}"${forma===v?' selected':''}>${rotulo}</option>`;
  return `
  <div class="assinatura-bloco u77" id="assinatura-${l.id}">
    <div><b>Assinatura</b>
      <span class="selo ${a.pausada?'inativa':alerta?'temporaria':'ativa'}">${ROTULO_ASSINATURA[a.status]||a.status}</span>
      <span class="muted">${a.periodoFim ? 'vence em ' + dataBR(a.periodoFim) +
        (a.diasRestantes != null ? (a.diasRestantes >= 0
          ? ' (' + a.diasRestantes + ' dia(s) restantes)'
          : ' (' + Math.abs(a.diasRestantes) + ' dia(s) de atraso)') : '') : 'nenhum período pago registrado'}
      ${a.carenciaAte && a.status==='carencia' ? '· carência até ' + dataBR(a.carenciaAte) : ''}
      ${a.pausada && a.pausadoMotivo ? '· ' + esc(a.pausadoMotivo) : ''}</span>
    </div>
    <div class="linha-form u2">
      <label>Valor R$ <input class="u78" id="assinValor-${l.id}" inputmode="decimal" value="${valor}"
        placeholder="ex.: 149,90" aria-label="Valor do pagamento"></label>
      <label>Forma <select id="assinForma-${l.id}" aria-label="Forma de pagamento">
        ${opcao('pix','Pix')}${opcao('cartao','Cartão')}${opcao('boleto','Boleto')}
        ${opcao('dinheiro','Dinheiro')}${opcao('transferencia','Transferência')}${opcao('outro','Outro')}
      </select></label>
      <label class="muted"><input type="checkbox" id="assinPausaAuto-${l.id}" ${a.pausaAutomatica?'checked':''}
        data-acao="configurarPausaAutomatica" data-args="'${l.id}', this.checked" data-evento="change">
        Pausar automaticamente se não renovar em 5 dias após o vencimento</label>
    </div>
    <div class="linha-form u2">
      <button class="primario" data-acao="confirmarPagamentoRenovar" data-args="'${l.id}'">Confirmar pagamento e renovar mês</button>
      ${a.pausada
        ? `<button class="btn" data-acao="reativarServico" data-args="'${l.id}'">Reativar serviço</button>`
        : `<button class="perigo" data-acao="pausarServico" data-args="'${l.id}',${escJs(l.nome)}">Pausar serviço</button>`}
      <button class="sec" data-acao="historicoAssinatura" data-args="'${l.id}'">Histórico de pagamentos</button>
    </div>
    <div id="assinHistorico-${l.id}" class="muted u6"></div>
  </div>`;
}
async function confirmarPagamentoRenovar(lojaId){
  const valorTexto = $('assinValor-' + lojaId).value.trim();
  const valor = parseNumero(valorTexto);
  if(!valorTexto || !Number.isFinite(valor) || valor < 0){
    toast('Informe o valor recebido (ex.: 149,90).', true); return;
  }
  if(!await confirmarModal('Confirmar o pagamento de ' + brlPlat(valor) + ' e renovar +1 mês de uso desta loja?',
    {titulo:'Confirmar pagamento', textoConfirmar:'Confirmar e renovar'})) return;
  // Chave por confirmação: clique duplo/reenvio não renova em dobro.
  const chaveIdempotencia = (window.crypto && crypto.randomUUID)
    ? crypto.randomUUID() : 'pg-' + Date.now() + '-' + Math.random().toString(36).slice(2);
  try{
    const r = await api('/api/plataforma/lojas/' + lojaId + '/assinatura/confirmar-pagamento','POST',{
      valor, formaPagamento: $('assinForma-' + lojaId).value,
      pausaAutomatica: $('assinPausaAuto-' + lojaId).checked,
      chaveIdempotencia,
    });
    toast('Pagamento confirmado. ' + (r.assinatura ? r.assinatura.mensagem : ''));
    await carregar();
  }catch(e){ toast(e.message, true); }
}
async function pausarServico(lojaId, nome){
  const motivo = await pedirTextoModal('Pausar o serviço da loja "' + nome + '" agora?\n\nA loja verá "serviço pausado, favor entrar em contato com o administrador" e não conseguirá operar. Dados, extrato e acertos dos motoboys ficam preservados.\n\nMotivo (opcional):',
    {titulo:'Pausar serviço', rotuloCampo:'Motivo (opcional)', maxlength:500,
     textoConfirmar:'Continuar', perigo:true});
  if(motivo === null) return;
  const senha = await pedirSenhaModal('Para confirmar, digite a SUA senha da plataforma:');
  if(!senha) return;
  try{
    await api('/api/plataforma/lojas/' + lojaId + '/assinatura/pausar','POST',
      {confirmar:true, motivo, senhaConfirmacao:senha});
    toast('Serviço pausado.');
    await carregar();
  }catch(e){ toast(e.message, true); }
}
async function reativarServico(lojaId){
  try{
    await api('/api/plataforma/lojas/' + lojaId + '/assinatura/reativar','POST',{});
    toast('Serviço reativado.');
    await carregar();
  }catch(e){ toast(e.message, true); }
}
async function configurarPausaAutomatica(lojaId, ligada){
  try{
    await api('/api/plataforma/lojas/' + lojaId + '/assinatura/pausa-automatica','POST',{ligada});
    toast(ligada
      ? 'Pausa automática ligada: sem renovação em 5 dias após o vencimento, o serviço pausa.'
      : 'Pausa automática desligada.');
    await carregar();
  }catch(e){ toast(e.message, true); await carregar(); }
}
async function historicoAssinatura(lojaId){
  const caixa = $('assinHistorico-' + lojaId);
  try{
    const r = await api('/api/plataforma/lojas/' + lojaId + '/assinatura');
    caixa.innerHTML = r.pagamentos && r.pagamentos.length
      ? r.pagamentos.map(pg =>
          '• ' + dataBR(pg.registradoEm) + ' — ' + brlPlat(pg.valor) + ' (' + esc(pg.formaPagamento) + ')' +
          ' · período ' + dataBR(pg.periodoInicio) + ' a ' + dataBR(pg.periodoFim) +
          ' · confirmado por ' + esc(pg.registradoPor) +
          (pg.observacao ? ' · ' + esc(pg.observacao) : '')).join('<br>')
      : 'Nenhum pagamento registrado ainda.';
  }catch(e){ toast(e.message, true); }
}
// ---- exportação de motoboys (PDF/Excel) ----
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
      catch(e){ toast('Salvo, mas não consegui abrir o compartilhamento: ' + (e.message || e), true); }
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
async function exportarMotoboys(formato){
  const cpfCompleto = $('exportarCpfCompleto').checked;
  if(cpfCompleto && !await confirmarModal('Exportar com CPF COMPLETO de todos os motoboys?\n\nÉ dado sensível: guarde o arquivo com cuidado. A exportação fica registrada.',
    {titulo:'Exportar com CPF completo', textoConfirmar:'Exportar', perigo:true, focoCancelar:true})) return;
  const senha = await pedirSenhaModal('Confirme sua senha da plataforma para exportar a lista de motoboys:');
  if(!senha) return;
  try{
    const r = await fetch('/api/plataforma/motoboys/exportar',{
      method:'POST',
      headers:{'Content-Type':'application/json','X-RotaCerta':'1'},
      credentials:'same-origin',
      body: JSON.stringify({formato, cpfCompleto, senhaConfirmacao: senha}),
    });
    if(!r.ok){
      const d = await r.json().catch(()=>({}));
      throw new Error(d.erro || ('HTTP ' + r.status));
    }
    const blob = await r.blob();
    const disposicao = r.headers.get('Content-Disposition') || '';
    const nome = (disposicao.match(/filename="([^"]+)"/) || [])[1]
      || ('motoboys-rotacerta.' + formato);
    const salvo = await baixarArquivo(blob, nome);
    toast('Lista exportada: ' + (salvo.nome || nome) + ' (' + (salvo.destino || 'Downloads') + ').');
  }catch(e){ toast(e.message, true); }
}

// ---- extrato de pagamentos + rotas por loja ----
const rotuloFormaPg = f => ({pix:'Pix',cartao:'Cartão',boleto:'Boleto',dinheiro:'Dinheiro',transferencia:'Transferência',outro:'Outro'})[f] || f || '—';
function filtroPagamentos(){
  return { lojaId: $('pgLoja').value || undefined,
    inicio: $('pgInicio').value || undefined, fim: $('pgFim').value || undefined };
}
async function carregarExtratoPagamentos(){
  try{
    const f = filtroPagamentos();
    const qs = new URLSearchParams(Object.entries(f).filter(([,v])=>v)).toString();
    const d = await api('/api/plataforma/pagamentos' + (qs ? '?' + qs : ''));
    $('pgTotal').textContent = 'Total no período: ' + brlPlat(d.total) +
      ' · ' + d.quantidade + ' pagamento(s)' +
      (d.truncado ? ' · mostrando os ' + d.pagamentos.length + ' mais recentes' : '');
    $('listaPagamentos').innerHTML = d.pagamentos.length
      ? '<table class="tabela"><thead><tr><th>Data</th><th>Loja</th><th>Valor</th><th>Forma</th><th>Período renovado</th><th>Confirmado por</th></tr></thead><tbody>' +
        d.pagamentos.map(pg=>'<tr><td>' + esc(dataBR(pg.registradoEm)) + '</td><td>' + esc(pg.lojaNome) +
          '</td><td>' + esc(brlPlat(pg.valor)) + '</td><td>' + esc(rotuloFormaPg(pg.formaPagamento)) +
          '</td><td>' + esc(dataBR(pg.periodoInicio)) + ' a ' + esc(dataBR(pg.periodoFim)) +
          '</td><td>' + esc(pg.registradoPor) + '</td></tr>').join('') + '</tbody></table>'
      : '<p class="muted">Nenhum pagamento no período selecionado.</p>';
  }catch(e){ toast(e.message, true); }
}
function limparFiltroPagamentos(){
  $('pgLoja').value=''; $('pgInicio').value=''; $('pgFim').value='';
  carregarExtratoPagamentos();
}
async function exportarExtratoPagamentos(formato){
  const senha = await pedirSenhaModal('Confirme sua senha da plataforma para exportar o extrato de pagamentos:');
  if(!senha) return;
  try{
    const r = await fetch('/api/plataforma/pagamentos/exportar',{
      method:'POST', headers:{'Content-Type':'application/json','X-RotaCerta':'1'},
      credentials:'same-origin',
      body: JSON.stringify({formato, senhaConfirmacao: senha, ...filtroPagamentos()}),
    });
    if(!r.ok){ const d = await r.json().catch(()=>({})); throw new Error(d.erro || ('HTTP ' + r.status)); }
    const blob = await r.blob();
    const nome = ((r.headers.get('Content-Disposition')||'').match(/filename="([^"]+)"/)||[])[1]
      || ('extrato-pagamentos-rotacerta.' + formato);
    const salvo = await baixarArquivo(blob, nome);
    toast('Extrato exportado: ' + (salvo.nome || nome) + ' (' + (salvo.destino || 'Downloads') + ').');
  }catch(e){ toast(e.message, true); }
}
let rotasTimer = null;
async function carregarRotasPorLoja(){
  clearTimeout(rotasTimer);
  rotasTimer = setTimeout(async ()=>{
    try{
      const qs = new URLSearchParams({ dias: $('rotasDias').value,
        busca: $('rotasBusca').value.trim(), ordenar: $('rotasOrdenar').value }).toString();
      const d = await api('/api/plataforma/rotas-por-loja?' + qs);
      $('rotasDefinicao').textContent = d.definicao;
      $('rotasTotal').textContent = 'Total geral (últimos ' + d.dias + ' dias): ' +
        d.totalRotas + ' rota(s) realizada(s) em todas as lojas';
      $('listaRotasPorLoja').innerHTML = d.lojas.length
        ? '<table class="tabela"><thead><tr><th>Loja</th><th>Rotas realizadas</th><th>Situação</th></tr></thead><tbody>' +
          d.lojas.map(l=>'<tr><td>' + esc(l.lojaNome) + '</td><td><b>' + l.rotasRealizadas + '</b></td><td>' +
            (l.servicoPausado ? 'serviço pausado' : l.ativa ? 'ativa' : 'desativada') + '</td></tr>').join('') +
          '</tbody></table>'
        : '<p class="muted">Nenhuma loja encontrada.</p>';
    }catch(e){ toast(e.message, true); }
  }, 250);
}
function prepararRelatoriosAdmin(){
  if(estado && estado.lojas){
    const sel = $('pgLoja'); const atual = sel.value;
    sel.innerHTML = '<option value="">Todas as lojas</option>' +
      estado.lojas.map(l=>'<option value="' + esc(l.id) + '">' + esc(l.nome) + '</option>').join('');
    sel.value = atual;
  }
  carregarExtratoPagamentos().catch(()=>{});
  carregarRotasPorLoja();
}

function mostrarSenhaTemporaria(titulo, login, senha){
  trocarAba('lojas');
  $('senhaTemporariaBox').innerHTML = `
    <div class="senha-temp" role="alert">
      <b>${esc(titulo)}</b><br>
      Login: <code>${esc(login)}</code><br>
      Senha temporária: <code class="senha-temp-valor">${esc(senha)}</code>
      <button class="sec mini" data-acao="copiarSenhaTemporaria">Copiar</button>
      <div class="muted">Anote e repasse agora: ela só aparece desta vez. No primeiro login a loja é obrigada a trocar.</div>
    </div>`;
  $('senhaTemporariaBox').scrollIntoView({behavior:'smooth', block:'center'});
}
function copiarSenhaTemporaria(){
  const el = document.querySelector('.senha-temp-valor');
  if(el && navigator.clipboard) navigator.clipboard.writeText(el.textContent).then(()=>toast('Senha temporária copiada.'));
}
async function desativarLoja(id, nome){
  if(!await confirmarModal('Desativar a loja "' + nome + '"?\n\nNinguém da loja conseguirá entrar, as sessões da loja caem na hora (motoboys mantêm a conta e podem trabalhar em outra loja) e nenhum pedido será despachado. Os dados ficam preservados e você pode reativar quando quiser.',
    {titulo:'Desativar loja', textoConfirmar:'Desativar loja', perigo:true, focoCancelar:true})) return;
  const senha = await pedirSenhaModal('Para confirmar, digite a SUA senha da plataforma:');
  if(!senha) return;
  try{
    const r = await api('/api/plataforma/lojas/' + id + '/desativar','POST',{confirmar:true, senhaConfirmacao:senha});
    toast('Loja desativada. ' + (r.sessoesRevogadas||0) + ' sessão(ões) encerrada(s).');
    carregar();
  }catch(e){ toast(e.message, true); }
}
async function reativarLoja(id){
  try{ await api('/api/plataforma/lojas/' + id + '/reativar','POST',{}); toast('Loja reativada.'); carregar(); }
  catch(e){ toast(e.message, true); }
}
async function criarAdmin(lojaId){
  if(!$('novoAdminNome-' + lojaId).value.trim()){
    toast('Informe o nome do novo administrador.', true);
    $('novoAdminNome-' + lojaId).focus(); return;
  }
  if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test($('novoAdminLogin-' + lojaId).value.trim())){
    toast('E-mail (login) inválido.', true);
    $('novoAdminLogin-' + lojaId).focus(); return;
  }
  const senha = await pedirSenhaModal('Confirme sua senha da plataforma para criar o administrador:');
  if(senha===null) return;
  try{
    const r = await api('/api/plataforma/lojas/' + lojaId + '/administradores','POST',{
      nome: $('novoAdminNome-' + lojaId).value, login: $('novoAdminLogin-' + lojaId).value,
      senhaConfirmacao: senha});
    mostrarSenhaTemporaria('Administrador criado', r.administrador.login, r.senhaTemporaria);
    carregar();
  }catch(e){ toast(e.message, true); }
}
async function redefinirSenhaAdmin(lojaId, adminId, login){
  if(!await confirmarModal('Redefinir a senha de ' + login + '? As sessões dele caem e ele entra com uma senha temporária nova.',
    {titulo:'Redefinir senha', textoConfirmar:'Redefinir senha', perigo:true, focoCancelar:true})) return;
  const senha = await pedirSenhaModal('Confirme sua senha da plataforma para redefinir a senha dele:');
  if(senha===null) return;
  try{
    const r = await api('/api/plataforma/lojas/' + lojaId + '/administradores/' + adminId + '/redefinir-senha','POST',{senhaConfirmacao:senha});
    mostrarSenhaTemporaria('Senha redefinida', r.administrador.login, r.senhaTemporaria);
    carregar();
  }catch(e){ toast(e.message, true); }
}
async function desativarAdmin(lojaId, adminId, nome){
  if(!await confirmarModal('Desativar o administrador ' + nome + '? Ele não entra mais e as sessões dele caem na hora.',
    {titulo:'Desativar administrador', textoConfirmar:'Desativar', perigo:true, focoCancelar:true})) return;
  const senha = await pedirSenhaModal('Confirme sua senha da plataforma para desativar o administrador:');
  if(senha===null) return;
  try{ await api('/api/plataforma/lojas/' + lojaId + '/administradores/' + adminId + '/desativar','POST',{senhaConfirmacao:senha}); toast('Administrador desativado.'); carregar(); }
  catch(e){ toast(e.message, true); }
}
async function reativarAdmin(lojaId, adminId){
  try{ await api('/api/plataforma/lojas/' + lojaId + '/administradores/' + adminId + '/reativar','POST',{}); toast('Administrador reativado.'); carregar(); }
  catch(e){ toast(e.message, true); }
}
// ---- v1.28 UI-02: abas da plataforma (mesmo padrão data-aba das outras telas) ----
let abaAtualPlat = 'lojas';
function trocarAba(nome){
  abaAtualPlat = nome;
  document.querySelectorAll('[data-aba]').forEach(el=>el.classList.toggle('ativa', el.dataset.aba===nome));
  document.querySelectorAll('[data-aba-btn]').forEach(el=>{
    el.classList.toggle('ativa', el.dataset.abaBtn===nome);
    el.setAttribute('aria-selected', el.dataset.abaBtn===nome ? 'true' : 'false');
  });
  window.scrollTo({top:0});
}
function alternarMinhaSenha(){
  trocarAba('ajustes');
  setTimeout(()=>$('senhaAtual').focus(), 0);
}
async function trocarMinhaSenha(){
  try{
    await api('/api/plataforma/minha-senha','POST',{senhaAtual:$('senhaAtual').value, novaSenha:$('senhaNova').value});
    $('senhaAtual').value=''; $('senhaNova').value=''; $('minhaSenhaErro').textContent='';
    toast('Senha alterada. Outras sessões foram encerradas.');
  }catch(e){ $('minhaSenhaErro').textContent = e.message; }
}
let seletorNovaLoja = null;
function alternarNovaLoja(){
  const d = $('novaLoja');
  const abrir = getComputedStyle(d).display === 'none';
  d.style.display = abrir ? 'block' : 'none';
  if(abrir) setTimeout(()=>{
    if(!seletorNovaLoja) seletorNovaLoja = criarSeletorLocalizacao({
      mapaId:'mapaNovaLoja', latId:'nlLat', lngId:'nlLng', erroId:'nlLocalErro',
      centroInicial:CENTRO_PADRAO_LOJA, zoom:15, exigirMarcacao:true});
    seletorNovaLoja.iniciar();
  }, 30);
}
function usarMinhaLocalizacaoNovaLoja(){
  if(!navigator.geolocation){ toast('Este aparelho não oferece localização. Arraste o mapa até a loja.', true); return; }
  toast('Buscando sua localização…');
  navigator.geolocation.getCurrentPosition(
    pos => { if(seletorNovaLoja) seletorNovaLoja.definir(pos.coords.latitude, pos.coords.longitude, {zoom:17, animar:true, marcarSujo:true});
             toast('Pronto: confira se o pin está exatamente sobre a loja.'); },
    erro => toast(erro && erro.code === 1
      ? 'Localização não autorizada. Permita o acesso ou arraste o mapa até a loja.'
      : 'Não consegui obter sua localização agora. Arraste o mapa até a loja.', true),
    {enableHighAccuracy:true, timeout:10000, maximumAge:60000});
}
async function criarLojaPlataforma(){
  if(!$('nlNomeLoja').value.trim()){
    $('novaLojaErro').textContent = 'Informe o nome da loja.'; $('nlNomeLoja').focus(); return;
  }
  if(!$('nlNomeAdmin').value.trim()){
    $('novaLojaErro').textContent = 'Informe o nome do administrador.'; $('nlNomeAdmin').focus(); return;
  }
  if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test($('nlEmailAdmin').value.trim())){
    $('novaLojaErro').textContent = 'E-mail do administrador inválido.'; $('nlEmailAdmin').focus(); return;
  }
  const local = seletorNovaLoja ? seletorNovaLoja.obter()
    : validarCoordenadas($('nlLat').value, $('nlLng').value); // D4: sem marcação, recusa
  if(!local.ok){ $('nlLocalErro').textContent = local.erro;
    $(local.campo==='lng' ? 'nlLng' : 'nlLat').focus(); return; }
  const senha = await pedirSenhaModal('Confirme sua senha da plataforma para criar a loja:');
  if(senha===null) return;
  try{
    const r = await api('/api/plataforma/lojas','POST',{
      nomeLoja:$('nlNomeLoja').value, nomeAdmin:$('nlNomeAdmin').value,
      emailAdmin:$('nlEmailAdmin').value,
      ifoodMerchantId:$('nlMerchantId').value || undefined,
      lat:local.lat, lng:local.lng, senhaConfirmacao:senha});
    $('novaLoja').style.display='none';
    mostrarSenhaTemporaria('Loja criada — administrador inicial', r.administrador.login, r.senhaTemporaria);
    carregar();
  }catch(e){ $('novaLojaErro').textContent = e.message; }
}
// Número digitado em pt-BR: '1.234,56' e '80,50' valem; ponto sozinho é
// decimal (coordenada -15.819). Inválido vira NaN — quem chama rejeita com
// foco no campo, nunca manda null/NaN ao servidor (JSON viraria null).

// Lê número de um campo com rejeição visível: toast de erro + foco + destaque.
// Retorna {ok:true, valor} (valor undefined se opcional e vazio) ou {ok:false}.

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

// Ao abrir/recarregar, quem manda é o cookie de sessão da plataforma.
carregar();

// ---- motoboys da base única (busca + ficha, com auditoria) ----
let motoboysPlataforma = [];
async function buscarMotoboys(){
  const busca = ($('buscaMotoboy')?.value || '').trim();
  let d;
  try{
    d = await api('/api/plataforma/motoboys' +
      (busca ? '?busca=' + encodeURIComponent(busca) : ''));
  }catch(e){ toast(e.message,true); return; }
  motoboysPlataforma = d.motoboys || [];
  $('resumoMotoboys').textContent = '(' + motoboysPlataforma.length + ')';
  // DATA-01: busca por CPF sem resultado pode esconder conta com CPF
  // ilegível/sem índice — o servidor avisa em vez de afirmar inexistência.
  const avisoBusca = d.avisoBusca
    ? `<p class="muted" role="alert">⚠ ${esc(d.avisoBusca)}</p>` : '';
  $('listaMotoboys').innerHTML = avisoBusca + (motoboysPlataforma.map(m=>`
    <div class="motoboy"><div class="cab">
      <span class="nome">${esc(m.nome)}</span>
      <span class="placa">${esc(m.placa || '')}</span>
      ${m.ativo===false?'<span class="status devolucao">Conta desativada</span>':''}
      ${m.bloqueado?'<span class="status devolucao">Conta bloqueada</span>':''}
      ${m.identificacaoPendente?'<span class="status">Identificação pendente</span>':''}
      <span class="muted">${esc(m.telefone)} · CPF ${esc(m.cpf)}</span></div>
      <div class="detalhes">${m.vinculosVivos} vínculo(s)${m.lojaAtivaNome
        ? ' · trabalhando em <b>' + esc(m.lojaAtivaNome) + '</b>' : ' · sem loja ativa'}</div>
      <div class="rodape">
        <button class="sec mini" data-acao="abrirFichaMotoboy" data-args="'${m.id}'">Abrir ficha</button>
      </div></div>`).join('')
    || (avisoBusca ? '' : '<p class="muted">Nenhum motoboy encontrado.</p>'));
}
async function abrirFichaMotoboy(id){
  try{
    const d = await api('/api/plataforma/motoboys/' + id);
    // Shape do servidor: {motoboy, vinculos, historico} (fichaMotoboyPlataforma).
    const c = d.motoboy, f = d;
    $('fichaMotoboy').innerHTML = `<div class="motoboy">
      <div class="cab"><span class="nome">${esc(c.nome)}</span>
      <span class="placa">${esc(c.placa || '')}</span>
      ${c.ativo===false?'<span class="status devolucao">Conta desativada</span>':''}
      ${c.bloqueado?'<span class="status devolucao">Conta bloqueada' +
        (c.bloqueadoEm ? ' desde ' + new Date(c.bloqueadoEm).toLocaleString('pt-BR') : '') +
        (c.bloqueadoPor ? ' por ' + esc(c.bloqueadoPor) : '') +
        (c.bloqueioMotivo ? ' — ' + esc(c.bloqueioMotivo) : '') + '</span>':''}
      ${c.identificacaoPendente?'<span class="status">Identificação pendente</span>':''}</div>
      <div class="detalhes">Telefone ${esc(c.telefone)} · CPF ${esc(c.cpf)} ·
        cadastro em ${new Date(f.historico.cadastradoEm || c.criadoEm).toLocaleDateString('pt-BR')} ·
        ${f.historico.totalVinculos} vínculo(s) na história (${f.historico.vinculosAtivos} ativo(s)) · ${f.historico.totalRotas} rotas ·
        ${f.historico.sessoesAtivas} sessão(ões) ativa(s)${f.historico.ultimoUsoEm
          ? ' · último uso ' + new Date(f.historico.ultimoUsoEm).toLocaleString('pt-BR') : ''}</div>
      <div class="detalhes"><b>Lojas vinculadas:</b> ${f.vinculos.length
        ? f.vinculos.map(v=>esc(v.lojaNome) + ' (' + esc(v.statusVinculo) +
            (v.ehLojaAtiva?', ativa agora':'') + ', diária ' + brlPlat(v.diaria) +
            ', ' + v.rotas + ' rotas' +
            (v.ultimaAtividadeEm ? ', última atividade ' + new Date(v.ultimaAtividadeEm).toLocaleDateString('pt-BR') : '') +
            (v.desligadoEm ? ', desligado em ' + new Date(v.desligadoEm).toLocaleDateString('pt-BR') +
              (v.desligadoPor ? ' por ' + esc(v.desligadoPor) : '') : '') +
            (v.pendenciaFinanceira?', com pendência financeira':'') + ')').join(' · ')
        : 'nenhuma'}</div>
      <div class="rodape">
        <button class="sec mini" data-acao="verDadosSensiveis" data-args="'${c.id}',${escJs(c.nome)}">Ver identificação completa</button>
        <button class="sec mini" data-acao="resetarSenhaMotoboy" data-args="'${c.id}',${escJs(c.nome)}">Resetar senha (suporte)</button>
        <button class="sec mini" data-acao="trocarTelefoneMotoboy" data-args="'${c.id}',${escJs(c.nome)}">Trocar telefone</button>
        ${c.ativo===false
          ? `<button class="btn mini" data-acao="alternarContaMotoboy" data-args="'${c.id}',true">Reativar conta</button>`
          : `<button class="perigo mini" data-acao="alternarContaMotoboy" data-args="'${c.id}',false">Desativar conta</button>`}
        ${c.bloqueado
          ? `<button class="btn mini" data-acao="alternarBloqueioMotoboy" data-args="'${c.id}',${escJs(c.nome)},false">Desbloquear motoboy</button>`
          : `<button class="perigo mini" data-acao="alternarBloqueioMotoboy" data-args="'${c.id}',${escJs(c.nome)},true">Bloquear motoboy</button>`}
        <button class="perigo mini" data-acao="anonimizarMotoboy" data-args="'${c.id}',${escJs(c.nome)}">Anonimizar (LGPD)</button>
      </div></div>`;
    trocarAba('motoboys');
    $('fichaMotoboy').scrollIntoView({behavior:'smooth'});
  }catch(e){ toast(e.message,true); }
}
async function verDadosSensiveis(id, nome){
  const motivo = await pedirTextoModal(
    'Motivo para ver a identificação completa de ' + nome + ' (fica registrado):',
    {titulo:'Ver identificação completa', rotuloCampo:'Motivo', maxlength:500});
  if(!motivo) return;
  const senha = await pedirSenhaModal('Confirme sua senha da plataforma:');
  if(senha===null) return;
  try{
    const d = await api('/api/plataforma/motoboys/' + id + '/dados-sensiveis','POST',
      { motivo, senhaConfirmacao: senha });
    const i = d.motoboy;
    await mostrarModalInfo('Identificação completa', 'Identificação de ' + i.nome + '\nCPF: ' + i.cpf +
      '\nNascimento: ' + i.dataNascimento + '\nTelefone: ' + i.telefone +
      '\nPlaca: ' + i.placa +
      '\nEndereço: ' + [i.endereco?.logradouro, i.endereco?.numero,
        i.endereco?.complemento, i.endereco?.bairro, i.endereco?.cidade,
        i.endereco?.uf, i.endereco?.cep].filter(Boolean).join(', '));
  }catch(e){ toast(e.message,true); }
}
async function resetarSenhaMotoboy(id, nome){
  if(!await confirmarModal('Resetar a senha de ' + nome + '? As sessões dele caem e ele entra com a temporária, trocando no primeiro login.',
    {titulo:'Resetar senha', textoConfirmar:'Resetar senha', perigo:true, focoCancelar:true})) return;
  const senha = await pedirSenhaModal('Confirme sua senha da plataforma para resetar a senha dele:');
  if(senha===null) return;
  try{
    const d = await api('/api/plataforma/motoboys/' + id + '/redefinir-senha','POST',{senhaConfirmacao:senha});
    await mostrarModalInfo('Senha resetada', d.aviso + '\n\nSenha temporária (mostrada uma única vez): ' + d.senhaTemporaria);
  }catch(e){ toast(e.message,true); }
}
async function trocarTelefoneMotoboy(id, nome){
  const telefone = await pedirTextoModal('Novo telefone (login) de ' + nome + ', com DDD:',
    {titulo:'Trocar telefone', rotuloCampo:'Novo telefone (com DDD)', tipoCampo:'tel',
     autocomplete:'tel', inputmode:'tel', maxlength:20, placeholder:'ex.: (61) 99999-0001'});
  if(!telefone) return;
  const digitos = telefone.replace(/\D/g,'');
  const semPais = digitos.startsWith('55') && digitos.length > 11 ? digitos.slice(2) : digitos;
  if(semPais.length < 10 || semPais.length > 11){
    toast('Telefone inválido: digite o telefone com DDD.', true); return;
  }
  const senha = await pedirSenhaModal('Confirme sua senha da plataforma para trocar o telefone dele:');
  if(senha===null) return;
  try{
    const d = await api('/api/plataforma/motoboys/' + id + '/telefone','POST',{telefone, senhaConfirmacao:senha});
    toast(d.aviso || 'Telefone trocado.');
    buscarMotoboys(); abrirFichaMotoboy(id);
  }catch(e){ toast(e.message,true); }
}
async function alternarContaMotoboy(id, reativar){
  let corpo = {};
  if(!reativar){
    if(!await confirmarModal('Desativar esta conta? O login é bloqueado e as sessões caem. Vínculos e histórico ficam.',
      {titulo:'Desativar conta', textoConfirmar:'Desativar conta', perigo:true, focoCancelar:true})) return;
    const senha = await pedirSenhaModal('Confirme sua senha da plataforma:');
    if(senha===null) return;
    corpo = { senhaConfirmacao: senha };
  }
  try{
    const d = await api('/api/plataforma/motoboys/' + id + '/' +
      (reativar ? 'reativar' : 'desativar'),'POST',corpo);
    toast(d.aviso || 'Feito.');
    buscarMotoboys(); abrirFichaMotoboy(id);
  }catch(e){ toast(e.message,true); }
}

async function carregarMensagensSuporte(){
  const d = await api('/api/plataforma/suporte/mensagens');
  const msgs = d.mensagens || [];
  $('resumoSuporte').textContent = d.naoLidas
    ? '(' + d.naoLidas + ' não lida(s))' : (msgs.length ? '(' + msgs.length + ')' : '');
  const seloSuporte = $('badgeSuporte');
  if(seloSuporte){
    seloSuporte.textContent = String(d.naoLidas || 0);
    seloSuporte.hidden = !(d.naoLidas > 0);
  }
  $('listaSuporte').innerHTML = msgs.map(m=>`
    <div class="motoboy"><div class="cab">
      <span class="nome">${esc(m.nome)}</span>
      <span class="muted">${esc(m.telefone)} · ${new Date(m.criadaEm).toLocaleString('pt-BR')}</span>
      ${m.contaBloqueada?'<span class="status devolucao">Conta bloqueada</span>':'<span class="status">Conta desbloqueada</span>'}
      ${m.lidaEm?'':'<span class="status">Não lida</span>'}</div>
      <div class="detalhes">${esc(m.texto)}</div>
      <div class="rodape">
        <button class="sec mini" data-acao="abrirFichaMotoboy" data-args="'${m.contaMotoboyId}'">Abrir ficha</button>
        ${m.lidaEm
          ? '<span class="muted">Lida por ' + esc(m.lidaPor || '') + '</span>'
          : `<button class="sec mini" data-acao="marcarSuporteLida" data-args="'${m.id}'">Marcar como lida</button>`}
      </div></div>`).join('')
    || '<p class="muted">Nenhuma mensagem ao suporte.</p>';
}
async function marcarSuporteLida(id){
  try{
    await api('/api/plataforma/suporte/mensagens/' + id + '/lida','POST',{});
    carregarMensagensSuporte();
  }catch(e){ toast(e.message,true); }
}
async function alternarBloqueioMotoboy(id, nome, bloquear){
  let corpo = {};
  if(bloquear){
    const motivo = await pedirTextoModal('Bloquear ' + nome + '? Ele não entra, não recebe despacho novo e as sessões caem na hora. Extrato, saldo e histórico ficam preservados e ele poderá enviar mensagem ao suporte.\n\nMotivo (opcional, fica registrado):',
      {titulo:'Bloquear motoboy', rotuloCampo:'Motivo (opcional)', maxlength:500,
       textoConfirmar:'Continuar', perigo:true});
    if(motivo===null) return;
    corpo.motivo = motivo;
  }else if(!await confirmarModal('Desbloquear ' + nome + '? Ele volta a entrar com a mesma senha, histórico e saldo.',
    {titulo:'Desbloquear motoboy', textoConfirmar:'Desbloquear'})) return;
  const senha = await pedirSenhaModal('Confirme sua senha da plataforma para ' +
    (bloquear ? 'bloquear' : 'desbloquear') + ' este motoboy:');
  if(senha===null) return;
  corpo.senhaConfirmacao = senha;
  try{
    const d = await api('/api/plataforma/motoboys/' + id + '/' +
      (bloquear ? 'bloquear' : 'desbloquear'),'POST',corpo);
    toast(d.aviso || 'Feito.');
    buscarMotoboys(); abrirFichaMotoboy(id); carregarMensagensSuporte();
  }catch(e){ toast(e.message,true); }
}
async function anonimizarMotoboy(id, nome){
  if(!await confirmarModal('Anonimizar ' + nome + '? Nome, CPF, telefone e endereço são apagados para sempre. Lançamentos ficam sem identificação. Não dá para desfazer.',
    {titulo:'Anonimizar (LGPD)', textoConfirmar:'Anonimizar', perigo:true, focoCancelar:true})) return;
  const senha = await pedirSenhaModal('Confirme sua senha da plataforma:');
  if(senha===null) return;
  try{
    const d = await api('/api/plataforma/motoboys/' + id + '/anonimizar','POST',
      { confirmar:true, senhaConfirmacao: senha });
    toast(d.aviso || 'Conta anonimizada.');
    $('fichaMotoboy').innerHTML = '';
    buscarMotoboys();
  }catch(e){ toast(e.message,true); }
}

/* ===== tema claro/escuro/automático (persistido no aparelho) ===== */

marcarTema();

// Ação nomeada (antes código inline no handler — etapa 6).
function limparBuscaMotoboy() { $('buscaMotoboy').value = ''; buscarMotoboys(); }

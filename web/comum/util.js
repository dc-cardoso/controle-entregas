// RotaCerta · JS comum — refatoração etapa 4. Funções idênticas
// nas três telas, extraídas sem mudar comportamento.
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const escJs = s => esc(JSON.stringify(String(s ?? '')));

function aparelhoId(){
  let id = localStorage.getItem('rotacerta_aparelho_id');
  if(!id){
    id = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
      : 'aparelho-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    localStorage.setItem('rotacerta_aparelho_id', id);
  }
  return id;
}

function definirTema(t){
  try{localStorage.setItem('rotacerta-tema',t);}catch(e){}
  document.documentElement.dataset.tema=t; marcarTema();
  if(typeof toast==='function') toast(t==='automatico'?'Tema automático (segue o aparelho).':('Tema '+t+' ativado.'));
}

function lerNumero(campo, rotulo, opcoes){
  const o = opcoes || {};
  const texto = campo ? String(campo.value ?? '').trim() : '';
  if(!texto){
    if(o.opcional) return {ok:true, valor:undefined};
    toast('Informe ' + rotulo + '.', true);
  } else {
    const valor = parseNumero(texto);
    if(Number.isFinite(valor)
       && (o.min===undefined || valor>=o.min) && (o.max===undefined || valor<=o.max)
       && (!o.maiorQueZero || valor>0)){
      campo.classList.remove('invalido');
      return {ok:true, valor};
    }
    toast('Confira ' + rotulo + ': ' + (o.dica || 'use um número válido, ex.: 80,50') + '.', true);
  }
  if(campo){ campo.classList.add('invalido'); campo.focus(); if(campo.select) campo.select(); }
  return {ok:false};
}

function marcarTema(){
  const t=temaAtual();
  document.querySelectorAll('[data-tema-opcao]').forEach(b=>
    b.setAttribute('aria-pressed', String(b.dataset.temaOpcao===t)));
}

function parseNumero(v){
  if(typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  let s = String(v ?? '').trim().replace(/\s+/g,'').replace(/^R\$/i,'');
  if(!s) return NaN;
  let sinal = 1;
  if(s[0]==='-' || s[0]==='+'){ sinal = s[0]==='-' ? -1 : 1; s = s.slice(1); }
  if(s.includes(',')){
    const partes = s.split(',');
    if(partes.length !== 2 || !/^\d+$/.test(partes[1])) return NaN;
    if(!/^(\d{1,3}(\.\d{3})+|\d+)$/.test(partes[0])) return NaN;
    s = partes[0].replace(/\./g,'') + '.' + partes[1];
  } else if((s.match(/\./g)||[]).length > 1){
    if(!/^\d{1,3}(\.\d{3})+$/.test(s)) return NaN; // milhar sem centavos
    s = s.replace(/\./g,'');
  }
  if(!/^(\d+(\.\d+)?|\.\d+)$/.test(s)) return NaN;
  return sinal * Number(s);
}

function temaAtual(){ try{return localStorage.getItem('rotacerta-tema')||'automatico';}catch(e){return 'automatico';} }

function toast(msg, erro){
  const t = $('toast'); t.textContent = msg;
  t.className = 'mostra' + (erro ? ' erro' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(()=>{ t.className=''; }, 4200);
}

function travarBotaoEntrar(travar){
  const b = $('btnEntrar'); if(!b) return;
  b.disabled = travar; b.textContent = travar ? 'Entrando…' : 'Entrar';
}

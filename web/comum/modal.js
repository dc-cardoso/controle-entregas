// RotaCerta · modal comum — refatoração etapa 4. Funções idênticas
// nas três telas, extraídas sem mudar comportamento.
function modalCliqueFundo(event){
  const dlg = $('modalDialogo');
  if(event.target !== dlg) return;
  const r = dlg.getBoundingClientRect();
  if(event.clientX < r.left || event.clientX > r.right
     || event.clientY < r.top || event.clientY > r.bottom) modalCancelarClique();
}

function modalTecla(event){
  if(event.key === 'Escape'){ event.preventDefault(); modalCancelarClique(); }
  else if(event.key === 'Enter' && event.target === $('modalCampo')){
    event.preventDefault(); modalConfirmarClique();
  }
}

function pedirSenhaModal(texto){
  return abrirModal({titulo:'Confirmar senha', texto, campo:true,
    tipoCampo:'password', autocomplete:'current-password',
    rotuloCampo:'Sua senha', textoConfirmar:'Confirmar'});
}

// cancel (Esc nativo) e clique no fundo: listeners proprios, porque
// um elemento so carrega um data-acao (atributo duplicado e
// descartado pelo HTML — regressao achada na revisao v1.45).
document.addEventListener('DOMContentLoaded', () => {
  const dlg = $('modalDialogo');
  if(!dlg) return;
  dlg.addEventListener('cancel', (event) => {
    event.preventDefault(); modalCancelarClique();
  });
  dlg.addEventListener('click', modalCliqueFundo);
});

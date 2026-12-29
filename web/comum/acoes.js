// RotaCerta · distribuidor de ações — refatoração etapa 6.
// Substitui os handlers inline (onclick= etc.) por data-acao +
// data-args, sem eval: o nome da ação resolve para uma função global
// da tela e os argumentos são só literais, this, event ou this.<prop>.
// É o que permite o CSP sem 'unsafe-inline' (etapa 8).
function analisarArgumentos(texto, elemento, evento) {
  if (!texto || !texto.trim()) return [];
  const partes = [];
  let prof = 0, inicio = 0, aspas = null;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (aspas) { if (c === '\\') i++; else if (c === aspas) aspas = null; }
    else if (c === '"' || c === "'") aspas = c;
    else if ('([{'.includes(c)) prof++;
    else if (')]}'.includes(c)) prof--;
    else if (c === ',' && prof === 0) { partes.push(texto.slice(inicio, i)); inicio = i + 1; }
  }
  partes.push(texto.slice(inicio));
  return partes.map((bruto) => {
    const p = bruto.trim();
    if (p === 'this') return elemento;
    if (p === 'event') return evento;
    if (p.startsWith('this.')) {
      return p.slice(5).split('.').reduce((obj, chave) => obj?.[chave], elemento);
    }
    if (p === 'true') return true;
    if (p === 'false') return false;
    if (p === 'null') return null;
    if (p === 'undefined') return undefined;
    if (/^-?\d+(\.\d+)?$/.test(p)) return Number(p);
    if (p.startsWith('"')) { try { return JSON.parse(p); } catch { return p.slice(1, -1); } }
    if (p.startsWith("'")) return p.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, '\\');
    return undefined;
  });
}
function distribuirAcao(evento) {
  // Sobe até achar uma ação deste tipo de evento: um checkbox com
  // data-evento=change dentro de um card clicável não pode bloquear
  // o clique do card (e vice-versa).
  let elemento = evento.target.closest?.('[data-acao]');
  while (elemento && (elemento.dataset.evento || 'click') !== evento.type) {
    elemento = elemento.parentElement?.closest('[data-acao]');
  }
  if (!elemento) return;
  if (elemento.dataset.tecla && evento.key !== elemento.dataset.tecla) return;
  if (elemento.dataset.prevent) evento.preventDefault();
  const fn = window[elemento.dataset.acao];
  if (typeof fn !== 'function') return;
  fn.apply(elemento, analisarArgumentos(elemento.dataset.args, elemento, evento));
}
for (const tipo of ['click', 'input', 'change', 'keydown']) {
  document.addEventListener(tipo, distribuirAcao);
}
// O cancel do <dialog> não borbulha: captura no documento alcança.
document.addEventListener('cancel', distribuirAcao, true);

// Ações nomeadas que antes eram código inline solto nos handlers.
function marcarSujo(elemento) { elemento.dataset.sujo = '1'; }
function alternarBotaoAceite(elemento) {
  document.getElementById('btnAceitarDocs').disabled = !elemento.checked;
}
function placaMaiuscula(elemento) {
  elemento.value = elemento.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 7);
}
function mascaraCepEBuscar(elemento, qual) { mascaraCep(elemento); buscarCep(qual); }

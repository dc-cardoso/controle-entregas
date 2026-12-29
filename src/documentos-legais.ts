// Documentos públicos versionados do RotaCerta (v1.28): Termos de Uso e
// Aviso de Privacidade (LGPD), servidos sem login em /termos e
// /privacidade. O texto descreve o que o sistema REALMENTE faz hoje
// (inventário do código), sem prometer o que não existe.
//
// Identificação do controlador/encarregado: NÃO inventamos CNPJ,
// endereço nem e-mail. Os valores vêm de variáveis de ambiente do
// servidor (preenchidas pelo responsável no painel de hospedagem):
//   ROTACERTA_CONTROLADOR_NOME, ROTACERTA_CONTROLADOR_DOCUMENTO,
//   ROTACERTA_CONTROLADOR_ENDERECO, ROTACERTA_ENCARREGADO_NOME,
//   ROTACERTA_ENCARREGADO_EMAIL, ROTACERTA_CONTATO_EMAIL
// Sem a variável, o documento mostra o marcador honesto
// "[a preencher pelo responsável]" — nunca um dado fictício.
//
// Aceite: loja (administrador) e motoboy só operam após aceitar a
// versão vigente; o registro guarda quem, quando, versão e o hash
// SHA-256 dos textos aceitos (migração 23, aceites_documentos).
// Nova versão = novo aceite. Recusa não apaga conta, extrato nem saldo.
import { createHash } from "node:crypto";

export const DOCUMENTOS_VERSAO = "2026-12-29-v4";
export const DOCUMENTOS_DATA = "29 de dezembro de 2026";

const marcador = (valor: string | undefined, rotulo: string): string => {
  const v = (valor ?? "").trim();
  return v ? v : `[a preencher pelo responsável: ${rotulo}]`;
};

export interface IdentificacaoLegal {
  controladorNome: string;
  controladorDocumento: string;
  controladorEndereco: string;
  encarregadoNome: string;
  encarregadoEmail: string;
  contatoEmail: string;
  canalTitular: string;
}

export function identificacaoLegal(
  env: NodeJS.ProcessEnv = process.env,
): IdentificacaoLegal {
  const encarregadoEmail = marcador(env.ROTACERTA_ENCARREGADO_EMAIL, "e-mail do encarregado de dados");
  const contatoEmail = marcador(env.ROTACERTA_CONTATO_EMAIL, "e-mail de contato");
  return {
    controladorNome: marcador(env.ROTACERTA_CONTROLADOR_NOME, "nome/razão social do responsável pelo RotaCerta"),
    controladorDocumento: marcador(env.ROTACERTA_CONTROLADOR_DOCUMENTO, "CNPJ ou CPF do responsável"),
    controladorEndereco: marcador(env.ROTACERTA_CONTROLADOR_ENDERECO, "endereço do responsável"),
    encarregadoNome: marcador(env.ROTACERTA_ENCARREGADO_NOME, "nome do encarregado de dados (DPO)"),
    encarregadoEmail,
    contatoEmail,
    canalTitular: env.ROTACERTA_ENCARREGADO_EMAIL?.trim()
      ? encarregadoEmail
      : `${encarregadoEmail} — enquanto o e-mail não é publicado, use o suporte dentro do aplicativo (motoboy bloqueado fala com o suporte na tela de bloqueio; loja e motoboy também podem pedir pela loja/plataforma)`,
  };
}

const escHtml = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));

// Texto canônico (sem HTML) dos dois documentos: é dele que sai o hash
// registrado no aceite. Se o texto mudar, a versão DEVE mudar junto.
export function textoTermos(env: NodeJS.ProcessEnv = process.env): string {
  const id = identificacaoLegal(env);
  return `TERMOS DE USO DO ROTACERTA
Versão ${DOCUMENTOS_VERSAO}, vigente desde ${DOCUMENTOS_DATA}.

1. O que é o RotaCerta
O RotaCerta é uma ferramenta de logística para lojas que vendem por
aplicativos de delivery (hoje, integração com o iFood) e usam
motoboys próprios. Ele organiza a fila de pedidos, o despacho para o
motoboy, a confirmação da entrega pelo código do cliente, o cálculo
de taxas por raio/região, diárias, vales, pagamentos e o extrato de
acerto entre loja e motoboy.
O RotaCerta NÃO é o aplicativo de vendas, NÃO confirma nem cancela
pedidos no iFood (isso a loja faz no painel do iFood), NÃO faz a
entrega física, NÃO é empregador do motoboy e NÃO é parte da relação
entre loja e motoboy nem entre loja e cliente. Quem vende, prepara,
despacha e responde pela entrega é a loja; quem entrega é o motoboy
vinculado a ela.
Responsável pela plataforma: ${id.controladorNome}, documento
${id.controladorDocumento}, endereço ${id.controladorEndereco}.
Contato: ${id.contatoEmail}.

2. Quem pode usar e contas
- Loja: conta criada pelo administrador da plataforma ou, quando o
  cadastro público estiver aberto, pela própria loja. O administrador
  da loja responde pelos usuários que cria na conta da loja.
- Motoboy: conta única e pessoal, criada pelo próprio motoboy com
  identificação completa (nome, CPF, data de nascimento, endereço,
  telefone e placa). A loja convida pelo código identificador e o
  motoboy aceita ou recusa o convite. Ninguém é cadastrado por outra
  pessoa.
- A conta é pessoal e intransferível. Senha é segredo do titular:
  quem compartilha a senha responde pelo uso feito com ela. Avise
  imediatamente se perder o aparelho ou suspeitar de acesso indevido
  (existe "sair de todos os aparelhos" e troca de senha que derruba
  as outras sessões).
- Informações cadastrais devem ser verdadeiras e atualizadas.
  Cadastro com dado falso, de terceiro sem autorização, ou para
  fraudar entregas/valores pode ser bloqueado e encerrado, sem
  prejuízo das apurações cabíveis.

3. Aceite destes Termos e ciência da Privacidade
Para operar (despachar, receber rota nova, convidar/aceitar vínculo
novo e demais ações novas), loja e motoboy precisam aceitar a versão
vigente destes Termos e declarar ciência do Aviso de Privacidade,
publicados em /termos e /privacidade. O aceite fica registrado com
quem aceitou, quando, a versão e a impressão digital (hash) dos
textos.
Quem ainda não aceitou NÃO perde a conta nem o dinheiro: extrato,
saldo, valores a devolver, histórico e chat de acerto continuam
visíveis, rota já despachada pode ser concluída e o acerto pode ser
feito. Só as operações novas ficam aguardando o aceite.
Quando os documentos mudarem de forma relevante, uma nova versão é
publicada e um novo aceite é pedido antes de voltar a operar. A
recusa do novo texto não apaga conta, extrato nem saldo; a pessoa
pode encerrar a conta pelos canais de contato, preservados os
registros que a lei manda guardar.

4. Regras da loja
- A loja decide quem são seus motoboys, quanto paga (taxa por
  raio/região, diária por turno, vale e pagamento), quando despacha
  e responde pelo vínculo que mantém com cada motoboy — inclusive
  pela natureza jurídica desse vínculo e pelas obrigações
  trabalhistas, previdenciárias e fiscais que dele decorram. O
  RotaCerta registra os valores combinados; não define remuneração
  nem garante pagamento.
- A loja responde pelos dados dos seus clientes que entram no
  RotaCerta (pedidos vindos do iFood ou lançados manualmente) e por
  usá-los só para a entrega e o acerto.
- A loja não deve usar o RotaCerta para finalidade ilícita,
  discriminatória ou que viole as regras do iFood ou de qualquer
  plataforma integrada.
- Assinatura: o uso pela loja pode ser cobrado por período
  pré-pago, confirmado manualmente pela plataforma. Vencido o
  período e a carência combinada, o serviço da loja pode ser
  pausado (manual ou automaticamente, conforme configurado):
  pausada, a loja não opera nem despacha, mas extrato, saldos e
  acertos continuam visíveis e rota já despachada pode concluir.
  A pausa não apaga dados nem valores.

5. Regras do motoboy
- Trabalhar em uma loja por vez no aplicativo, aceitar só convite
  que reconheça e manter a identificação verdadeira.
- É proibido fraudar entrega, código do cliente, localização ou
  valores: GPS falso, clonagem de aplicativo/conta, confirmação sem
  entregar, uso da conta por outra pessoa e qualquer burla geram
  registro, podem bloquear a conta e ser comunicados à loja
  vinculada, sem prejuízo das medidas legais cabíveis.
- O motoboy responde pela condução, pelo veículo, pela sua
  habilitação e pela entrega física. O RotaCerta não fornece moto,
  combustível, equipamento nem seguro.
- Valores a devolver (dinheiro/maquininha recebidos do cliente)
  devem ser entregues à loja; o extrato mostra o que está pendente
  até a loja confirmar o recebimento.

6. O que o RotaCerta faz e o que não garante
- O RotaCerta se esforça para manter o serviço disponível e os
  registros íntegros, mas não garante operação ininterrupta:
  manutenção, falha de hospedagem, de internet, do iFood ou do
  aparelho podem atrasar pedidos, avisos e sincronização. A loja
  deve manter seu plano de contingência de entregas.
- Pedidos e códigos dependem das plataformas integradas: se o
  iFood recusar um código, atrasar um evento ou ficar fora do ar,
  o RotaCerta registra e mostra o erro, mas não pode concluir pelo
  iFood o que é decisão dele.
- Nada nestes Termos afasta direito que a lei não permite afastar,
  nem limita responsabilidade em caso de dolo ou culpa grave, nem
  prejudica consumidor, motoboy ou loja nos direitos que a
  legislação brasileira lhes garante.

7. Bloqueio, suspensão e encerramento
A plataforma pode bloquear conta de motoboy ou desativar loja em
caso de fraude, risco a terceiros, ordem legal ou descumprimento
destes Termos, registrando o motivo. Motoboy bloqueado não entra
nem recebe despacho novo, mas extrato, saldo e histórico ficam
preservados e ele pode enviar mensagem ao suporte pedindo revisão.
Loja desativada não opera; os dados ficam preservados e podem ser
reativados. Encerrar a conta não apaga de imediato registros de
acerto, auditoria e documentos que precisem ser guardados por
obrigação legal ou para defesa em processo — ver o Aviso de
Privacidade.

8. Propriedade e uso do sistema
O RotaCerta, sua marca, telas e código são do responsável pela
plataforma. É proibido copiar, revender, fazer engenharia reversa
para burlar regras, ou usar nome e identidade visual de terceiros
(inclusive do iFood) como se fossem próprios.

9. Alterações, lei e foro
Estes Termos podem ser atualizados; a versão vigente fica sempre em
/termos, com data e número de versão, e mudança relevante pede novo
aceite antes de operar. Vale a lei brasileira. Fica eleito o foro do
domicílio do responsável pela plataforma para disputas sobre estes
Termos, sem afastar foro que a lei garanta ao consumidor ou a quem
a legislação proteger com foro próprio.`;
}

export function textoPrivacidade(env: NodeJS.ProcessEnv = process.env): string {
  const id = identificacaoLegal(env);
  return `AVISO DE PRIVACIDADE DO ROTACERTA (LGPD)
Versão ${DOCUMENTOS_VERSAO}, vigente desde ${DOCUMENTOS_DATA}.

1. Quem trata os dados e em que papel
Responsável pela plataforma RotaCerta: ${id.controladorNome},
documento ${id.controladorDocumento}, endereço
${id.controladorEndereco}. Contato: ${id.contatoEmail}.
Encarregado de dados (DPO): ${id.encarregadoNome},
${id.encarregadoEmail}.
Papéis, sem confusão:
- O RotaCerta é CONTROLADOR dos dados da conta na plataforma
  (cadastro do motoboy, administradores da loja, sessão, segurança,
  aceite destes documentos e operação da plataforma).
- A LOJA é CONTROLADORA dos dados da sua operação: seus clientes e
  pedidos, os motoboys que vincula, valores combinados e acertos.
  Para esses dados, o RotaCerta atua como OPERADOR, tratando só
  conforme o uso que a loja faz do sistema e estes documentos.
- O motoboy e o cliente são TITULARES dos seus dados pessoais.
  O cliente compra da loja pelo iFood; o RotaCerta recebe os dados
  do pedido para a entrega acontecer.

2. Dados tratados, por perfil
Motoboy: nome completo, CPF, data de nascimento, endereço completo,
telefone (login), e-mail se informar, placa da moto, senha (só o
resumo criptográfico, nunca a senha em si), código identificador,
vínculos com lojas, localização GPS nos momentos de chegada ao
cliente (botão CHEGUEI) e de confirmação da entrega — não há
rastreamento contínuo em segundo plano —, entregas, diárias, taxas,
vales, pagamentos, saldos a devolver, mensagens de chat com a loja,
mensagens ao suporte, registros de auditoria (quem fez o quê e
quando, sem senha/CPF/código no registro), dados de sessão e do
aparelho (identificador do aparelho gerado pelo aplicativo) e o
registro de aceite dos documentos.
Loja e seus administradores: nome da loja, localização da loja,
nome e e-mail (login) dos administradores, senha (só o resumo),
identificador da loja no iFood (merchantId) e tokens de autorização
do iFood quando a loja conecta, tabela de valores, turnos, pedidos,
assinatura e pagamentos da assinatura (valor, forma e período; não
guardamos número de cartão), registros de auditoria e de aceite.
Cliente da loja: nome, endereço de entrega e coordenadas, itens do
pedido, observações, forma de pagamento e valores, código de entrega
e localizador do iFood (guardados cifrados e nunca exibidos como
senha na tela). Esses dados vêm do iFood ou são lançados pela loja.
Dados técnicos: endereço IP e registros de acesso/erro necessários à
segurança (limite de tentativas, detecção de abuso), sem conteúdo de
senha ou token nos logs.

3. Para quê e com que base legal (LGPD, art. 7º)
- Criar conta, vincular motoboy e loja, despachar, entregar,
  confirmar pelo código, calcular taxas/diárias e fazer o acerto:
  execução de contrato (art. 7º, V) — é o serviço pedido.
- Identificar o motoboy perante a loja vinculada e, se houver
  problema com uma entrega, inclusive judicialmente: execução de
  contrato e exercício regular de direitos (art. 7º, V e VI). Por
  isso a identificação completa é obrigatória no cadastro; sem ela
  não há conta de motoboy.
- Segurança da conta e da plataforma (sessão, bloqueio de tentativas,
  auditoria, sinais antifraude de localização impossível/distância
  na chegada, que apenas sinalizam e nunca bloqueiam o código):
  legítimo interesse (art. 7º, IX), limitado ao necessário.
- Guardar extrato, acertos, aceites e registros pelo prazo de
  obrigações fiscais/contábeis da loja e de defesa em processo:
  cumprimento de obrigação legal/regulatória e exercício de
  direitos (art. 7º, II e VI).
- Consentimento (art. 7º, I) só é usado para o que for opcional de
  verdade. Hoje o RotaCerta não faz marketing nem vende dados; se
  algum uso opcional surgir, ele será pedido separadamente e poderá
  ser revogado sem perder a conta.
A localização GPS do aparelho depende da permissão do sistema do
celular; sem permissão, a chegada/confirmação continua possível,
apenas sem o registro de distância.

4. Com quem os dados são compartilhados
- iFood: nas entregas de pedidos do iFood, nome, telefone e tipo de
  veículo (moto) do motoboy e as etapas da entrega são enviados ao
  iFood, para identificar quem entrega perante loja e cliente,
  conforme as regras da integração. O iFood trata esses dados pelas
  políticas dele.
- Loja vinculada: vê nome, telefone, placa e CPF mascarado do
  motoboy vinculado; a identificação completa só aparece para a loja
  vinculada e para a plataforma com senha de confirmação, motivo
  declarado e registro de quem viu e por quê.
- Hospedagem e banco de dados (hoje Render e Neon) como operadores
  de infraestrutura; mapa (OpenFreeMap, com dados © OpenStreetMap) recebe as
  coordenadas da área exibida e o endereço IP ao carregar o mapa; a
  consulta de CEP (ViaCEP) recebe o CEP digitado no cadastro do
  motoboy para preencher o endereço. Nenhum dado é vendido.
- Autoridades e terceiros quando houver obrigação legal, ordem
  judicial ou defesa de direitos, no limite do exigido.
Transferência internacional: a infraestrutura de hospedagem/banco
pode processar dados fora do Brasil, conforme o serviço contratado;
nesse caso a transferência segue as hipóteses e garantias da LGPD
(art. 33), com operadores contratados para tratar os dados só para
hospedar o sistema.

5. Por quanto tempo guardamos (retenção e eliminação)
- Pedido encerrado há mais de 90 dias: dados do cliente anonimizados
  (nome, endereço, observações, itens, códigos e coordenadas saem;
  fica o histórico financeiro sem identificar o cliente).
- Chat com mais de 180 dias: apagado, exceto conversa de vínculo com
  pendência financeira aberta, que fica até o acerto zerar.
- Sessões expiradas são apagadas; sessões revogadas ficam 30 dias
  para auditoria e detecção de reuso de token. Registros de falha de
  login seguem prazo semelhante ao do chat.
- Extrato, lançamentos, saldos, aceites de documentos e auditoria:
  mantidos enquanto a conta/vínculo existir e, depois, pelo tempo
  necessário a obrigações legais, fiscais/contábeis da loja e defesa
  em processo; encerrado esse tempo e sem pendência, são eliminados
  ou anonimizados. Saldo e histórico de acerto nunca somem por
  desvinculo, pausa ou bloqueio.
- Conta de motoboy anonimizada a pedido do titular (pela plataforma,
  após conferir pendências): nome, CPF, telefone, endereço,
  nascimento e placa são apagados e mensagens ao suporte excluídas;
  lançamentos ficam pseudonimizados, sem identificar a pessoa.

6. Direitos do titular (LGPD, art. 18) e como exercer
Você pode pedir: confirmação e acesso aos seus dados; correção de
dado incompleto, inexato ou desatualizado; anonimização, bloqueio
ou eliminação de dado desnecessário, excessivo ou tratado em
desconformidade; portabilidade nos termos da regulamentação;
informação sobre compartilhamentos; revogação de consentimento
quando ele for a base; e oposição a tratamento irregular.
Como exercer hoje, pelo que o sistema já oferece:
- Motoboy: exporta os próprios dados em JSON nas Configurações do
  aplicativo, corrige nome/e-mail/nascimento/placa/endereço no
  próprio aplicativo e pede anonimização/exclusão pelo canal abaixo
  (a plataforma executa e registra).
- Loja: exporta os dados da loja no painel (com senha de
  confirmação e registro), corrige cadastro/configurações no painel
  e pede eliminação pelo canal abaixo.
- Cliente: pede à loja onde comprou ou ao iFood, e também pode usar
  o canal abaixo; responderemos indicando quem detém o dado.
Canal do titular: ${id.canalTitular}.
Pedidos são respondidos nos prazos da LGPD; para proteger a conta,
podemos pedir confirmação de identidade antes de entregar ou apagar
dados. Nem todo pedido de eliminação pode ser atendido de imediato:
dado que a lei manda guardar, ou necessário a acerto pendente e
defesa em processo, fica retido pelo prazo aplicável, com a
explicação ao titular.

7. Segurança
Senhas guardadas só como resumo com algoritmo próprio para senha
(scrypt); CPF, nascimento, endereço, código do cliente e localizador
cifrados em repouso (AES-256-GCM), exibidos mascarados por padrão;
sessão com cookie protegido ou token do aplicativo, expiração por
inatividade, revogação imediata ao trocar a senha/sair de todos;
autorização conferida no servidor em cada rota e isolamento entre
lojas; auditoria das ações sensíveis sem registrar segredos;
limites de tentativas e de requisições. Nenhuma medida elimina todo
risco: aparelho perdido, senha compartilhada e golpe fora do sistema
continuam sendo risco do titular, que deve usar senha forte e o
"sair de todos os aparelhos" quando necessário.

8. Incidentes
Se houver incidente de segurança com risco ou dano relevante aos
titulares, o responsável comunica a Autoridade Nacional de Proteção
de Dados (ANPD) e os titulares afetados nos prazos e na forma da
LGPD e da regulamentação da ANPD, informando natureza dos dados,
medidas tomadas e como se proteger.

9. Crianças e adolescentes
O RotaCerta é ferramenta de trabalho para lojas e motoboys adultos;
não é destinado a crianças. Cadastro de motoboy exige identificação
completa de pessoa capaz de trabalhar na função.

10. Alterações deste aviso
Mudança relevante gera nova versão publicada em /privacidade, com
data e número, e novo aceite/ciência antes de voltar a operar,
preservados extrato, saldo e histórico de quem não aceitar.`;
}

export function hashDocumentos(env: NodeJS.ProcessEnv = process.env): string {
  return createHash("sha256")
    .update(textoTermos(env) + "\n\n" + textoPrivacidade(env), "utf8")
    .digest("hex");
}

// Identificação legal ainda com marcador "[a preencher...]" (v1.29 E):
// a plataforma avisa o responsável; aceite/operação NÃO são bloqueados
// por isso, mas preencher muda o hash e re-consulta quem aceitou antes.
export function identificacaoLegalPendente(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return [
    env.ROTACERTA_CONTROLADOR_NOME, env.ROTACERTA_CONTROLADOR_DOCUMENTO,
    env.ROTACERTA_CONTROLADOR_ENDERECO, env.ROTACERTA_ENCARREGADO_NOME,
    env.ROTACERTA_ENCARREGADO_EMAIL, env.ROTACERTA_CONTATO_EMAIL,
  ].some((v) => !(v ?? "").trim());
}

export function infoDocumentos(env: NodeJS.ProcessEnv = process.env) {
  return {
    versao: DOCUMENTOS_VERSAO,
    data: DOCUMENTOS_DATA,
    hash: hashDocumentos(env),
    termosUrl: "/termos",
    privacidadeUrl: "/privacidade",
    identificacaoPendente: identificacaoLegalPendente(env),
  };
}

// Renderização legível do texto canônico: títulos numerados viram
// <h2>, itens "- " viram lista e as quebras de linha de formatação do
// texto-fonte viram espaço (frase não quebra no meio). Isto é SÓ
// apresentação: textoTermos/textoPrivacidade e o hash do aceite não
// mudam — quem já aceitou não é re-consultado por esta melhoria.
function blocoLegalHtml(bloco: string, primeiro: boolean): string {
  const brutas = bloco.split("\n").filter((l) => l.trim());
  const linhas = brutas.map((l) => l.trim());
  if (!linhas.length) return "";
  if (primeiro) {
    const [titulo, ...resto] = linhas;
    return `<h1>${escHtml(titulo)}</h1>` +
      (resto.length ? `<p class="versao">${escHtml(resto.join(" "))}</p>` : "");
  }
  if (/^\d+\.\s/.test(linhas[0])) {
    const titulo = linhas[0];
    const resto = brutas.slice(1);
    return `<h2>${escHtml(titulo)}</h2>` +
      (resto.length ? blocoLegalHtml(resto.join("\n"), false) : "");
  }
  const partes: string[] = [];
  let paragrafo: string[] = [];
  let itens: string[] = [];
  const fecharParagrafo = () => {
    if (paragrafo.length) partes.push(`<p>${escHtml(paragrafo.join(" "))}</p>`);
    paragrafo = [];
  };
  const fecharLista = () => {
    if (itens.length)
      partes.push("<ul>" + itens.map((i) => `<li>${escHtml(i)}</li>`).join("") + "</ul>");
    itens = [];
  };
  for (let i = 0; i < linhas.length; i++) {
    const linha = linhas[i];
    if (linha.startsWith("- ")) {
      fecharParagrafo();
      itens.push(linha.slice(2));
    } else if (itens.length && /^\s{2,}/.test(brutas[i])) {
      // Linha indentada no texto-fonte = continuação do item anterior.
      itens[itens.length - 1] += " " + linha;
    } else {
      fecharLista();
      paragrafo.push(linha);
    }
  }
  fecharParagrafo();
  fecharLista();
  return partes.join("\n");
}

function paginaLegal(titulo: string, texto: string, outroRotulo: string, outroUrl: string): string {
  const blocos = texto.split(/\n\n+/).map((bloco, i) => blocoLegalHtml(bloco, i === 0)).join("\n");
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escHtml(titulo)} — RotaCerta</title>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;
    margin:0;background:#f2f5f1;color:#12201a;font-size:16px;line-height:1.6}
  main{max-width:68ch;margin:0 auto;padding:24px 18px 48px}
  .marca{font-weight:900;font-size:22px;letter-spacing:-.02em}
  .marca em{font-style:normal;color:#067a57}
  nav{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0 22px}
  nav a{display:inline-flex;align-items:center;min-height:44px;padding:6px 14px;
    border:1.5px solid #dde5dd;border-radius:999px;background:#fff;color:#12201a;
    text-decoration:none;font-weight:750;font-size:14.5px}
  nav a[aria-current="page"]{background:#0b1713;color:#eef6f2;border-color:#0b1713}
  h1{font-size:26px;line-height:1.25;letter-spacing:-.02em;margin:0 0 6px}
  h2{font-size:19px;line-height:1.3;letter-spacing:-.01em;margin:28px 0 8px}
  p{margin:0 0 14px;overflow-wrap:anywhere}
  p.versao{color:#5a6d63;font-weight:650;margin-bottom:20px}
  ul{margin:0 0 14px;padding-left:22px}
  li{margin:0 0 8px;overflow-wrap:anywhere}
  footer{color:#5a6d63;font-size:14px;margin-top:32px;border-top:1px solid #dde5dd;padding-top:16px}
  @media (prefers-color-scheme:dark){
    body{background:#0a120f;color:#e9f2ec}
    nav a{background:#121e19;border-color:#22332b;color:#e9f2ec}
    nav a[aria-current="page"]{background:#e9f2ec;color:#0a120f;border-color:#e9f2ec}
    p.versao,footer{color:#93a89b}
    footer{border-top-color:#22332b}
  }
</style>
</head>
<body>
<main>
  <div class="marca">Rota<em>Certa</em></div>
  <nav aria-label="Documentos legais">
    <a href="/" onclick="if(history.length>1){history.back();return false}">← Voltar</a>
    <a href="/termos"${outroUrl === "/privacidade" ? ' aria-current="page"' : ""}>Termos de Uso</a>
    <a href="/privacidade"${outroUrl === "/termos" ? ' aria-current="page"' : ""}>Aviso de Privacidade (LGPD)</a>
  </nav>
  ${blocos}
  <footer>Versão ${DOCUMENTOS_VERSAO} · ${DOCUMENTOS_DATA} ·
  Leia também: <a href="${outroUrl}">${escHtml(outroRotulo)}</a>.</footer>
</main>
</body>
</html>`;
}

export function htmlTermos(env: NodeJS.ProcessEnv = process.env): string {
  return paginaLegal("Termos de Uso", textoTermos(env), "Aviso de Privacidade (LGPD)", "/privacidade");
}

export function htmlPrivacidade(env: NodeJS.ProcessEnv = process.env): string {
  return paginaLegal("Aviso de Privacidade (LGPD)", textoPrivacidade(env), "Termos de Uso", "/termos");
}

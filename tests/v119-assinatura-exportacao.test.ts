// v1.19 — assinatura mensal por loja + exportação de motoboys.
// Fluxo de Daniel: a loja paga, o admin confirma no sistema e o mês
// renova automaticamente (empilha antes de vencer; reativa se pausada).
// Pausa automática opcional após 5 dias corridos de carência, pausa
// manual imediata, loja pausada sem operar (dados preservados) e
// exportação PDF/Excel com step-up, auditoria e CPF mascarado.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";
import { statusAssinatura, devePausarAutomaticamente } from "../src/assinatura-status.js";
import { gerarPdfMotoboys, gerarXlsxMotoboys } from "../src/exportacao-motoboys.js";

delete process.env.CADASTRO_PUBLICO_LOJAS;
delete process.env.PERMITIR_CADASTRO_LOJAS;

const memoria = newDb();
const { Pool } = memoria.adapters.createPg();
const pool = new Pool() as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool });
let base = "";
let lojaId = "", tokenLoja = "", tokenPlat = "", tokenMoto = "", codigoMoto = "", vinculoId = "";
const SENHA_PLAT = "senhaPlataforma123";

before(async () => {
  await db.migrar(pool);
  await new Promise<void>((r) => servidor.listen(0, r));
  base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
});
after(async () => {
  servidor.close();
  await pool.end?.();
});

async function chamar(caminho: string, { metodo = "GET", token, corpo }: {
  metodo?: string; token?: string; corpo?: unknown;
} = {}) {
  const r = await fetch(base + caminho, {
    method: metodo,
    headers: {
      "Content-Type": "application/json", "X-RotaCerta": "1",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  return { status: r.status, dados: await r.json().catch(() => ({})) };
}
const diaMs = 24 * 3600_000;
const isoDias = (dias: number) => new Date(Date.now() + dias * diaMs).toISOString();

test("status puro: carência de 5 dias corridos e pausa automática", () => {
  const fim = isoDias(-3);
  const emCarencia = statusAssinatura({
    assinatura_fim: fim, assinatura_pausa_automatica: true,
  });
  assert.equal(emCarencia.status, "carencia");
  assert.equal(emCarencia.pausada, false);
  assert.equal(devePausarAutomaticamente({
    assinatura_fim: fim, assinatura_pausa_automatica: true,
  }), false);
  const vencida6 = isoDias(-6);
  assert.equal(devePausarAutomaticamente({
    assinatura_fim: vencida6, assinatura_pausa_automatica: true,
  }), true);
  // Sem pausa automática ligada, vencida não pausa sozinha.
  assert.equal(devePausarAutomaticamente({
    assinatura_fim: vencida6, assinatura_pausa_automatica: false,
  }), false);
  assert.equal(statusAssinatura({}).status, "sem_assinatura");
});

test("setup: loja, plataforma e motoboy vinculado", async () => {
  const loja = await chamar("/api/lojas/cadastro", {
    metodo: "POST",
    corpo: { aceiteDocumentos: true, versaoDocumentos: "2026-12-24-v3",
      nomeLoja: "Loja Assinatura", nomeAdmin: "Ana",
      emailAdmin: "ana@assinatura.com", senhaAdmin: "senhaForte123",
      lat: -15.82, lng: -48.1,
    },
  });
  assert.equal(loja.status, 201, JSON.stringify(loja.dados));
  lojaId = loja.dados.lojaId;
  tokenLoja = loja.dados.token;
  await db.garantirAdminPlataforma(pool, {
    PLATAFORMA_ADMIN_USUARIO: "daniel@rotacerta.com",
    PLATAFORMA_ADMIN_SENHA: SENHA_PLAT,
    PLATAFORMA_ADMIN_NOME: "Daniel",
  });
  const plat = await chamar("/api/plataforma/login", {
    metodo: "POST", corpo: { login: "daniel@rotacerta.com", senha: SENHA_PLAT },
  });
  assert.equal(plat.status, 200);
  tokenPlat = plat.dados.token;
  const moto = await chamar("/api/motoboy/cadastro", {
    metodo: "POST",
    corpo: {
      nome: "Carlos Eduardo Silva", telefone: "61988887777",
      cpf: "529.982.247-25", dataNascimento: "1995-04-12",
      endereco: {
        logradouro: "QNM 05", numero: "12", bairro: "Ceilândia",
        cidade: "Brasília", uf: "DF", cep: "72215-000",
      },
      placa: "ABC1D23", senha: "senhaForte123", aceiteTermos: true, versaoDocumentos: "2026-12-24-v3",
    },
  });
  assert.equal(moto.status, 201, JSON.stringify(moto.dados));
  tokenMoto = moto.dados.token;
  codigoMoto = moto.dados.codigoIdentificador;
  const convite = await chamar("/api/loja/motoboys/convidar", {
    metodo: "POST", token: tokenLoja, corpo: { codigo: codigoMoto, diaria: 80 },
  });
  assert.equal(convite.status, 201, JSON.stringify(convite.dados));
  const meu = await chamar("/api/meu", { token: tokenMoto });
  vinculoId = meu.dados.convites[0].vinculoId;
  const aceite = await chamar(`/api/motoboy/convites/${vinculoId}/responder`, {
    metodo: "POST", token: tokenMoto, corpo: { resposta: "aceitar" },
  });
  assert.equal(aceite.status, 200, JSON.stringify(aceite.dados));
});

test("confirmar pagamento renova +1 mês; renovar antes empilha sem perder dias", async () => {
  const r1 = await chamar(
    `/api/plataforma/lojas/${lojaId}/assinatura/confirmar-pagamento`,
    { metodo: "POST", token: tokenPlat,
      corpo: { valor: 149.9, formaPagamento: "pix", pausaAutomatica: true } },
  );
  assert.equal(r1.status, 200, JSON.stringify(r1.dados));
  assert.equal(r1.dados.assinatura.status, "ativa");
  const fim1 = Date.parse(r1.dados.assinatura.periodoFim);
  assert.ok(fim1 > Date.now() + 27 * diaMs && fim1 < Date.now() + 32 * diaMs);
  const r2 = await chamar(
    `/api/plataforma/lojas/${lojaId}/assinatura/confirmar-pagamento`,
    { metodo: "POST", token: tokenPlat,
      corpo: { valor: 149.9, formaPagamento: "pix" } },
  );
  const fim2 = Date.parse(r2.dados.assinatura.periodoFim);
  assert.ok(fim2 > fim1 + 27 * diaMs, "segundo mês empilha a partir do vencimento");
  const detalhe = await chamar(`/api/plataforma/lojas/${lojaId}/assinatura`,
    { token: tokenPlat });
  assert.equal(detalhe.dados.pagamentos.length, 2);
  assert.equal(detalhe.dados.pagamentos[0].formaPagamento, "pix");
  // Loja vê a assinatura no estado.
  const estado = await chamar("/api/estado", { token: tokenLoja });
  assert.equal(estado.dados.loja.assinatura.status, "ativa");
});

test("pausa manual: exige senha, loja bloqueada com mensagem, motoboy mantém extrato", async () => {
  const semSenha = await chamar(
    `/api/plataforma/lojas/${lojaId}/assinatura/pausar`,
    { metodo: "POST", token: tokenPlat, corpo: { confirmar: true } },
  );
  assert.equal(semSenha.status, 401);
  const r = await chamar(`/api/plataforma/lojas/${lojaId}/assinatura/pausar`, {
    metodo: "POST", token: tokenPlat,
    corpo: { confirmar: true, motivo: "Teste de pausa", senhaConfirmacao: SENHA_PLAT },
  });
  assert.equal(r.status, 200, JSON.stringify(r.dados));
  assert.equal(r.dados.assinatura.status, "pausada_manual");
  // Estado continua acessível (para mostrar a tela de pausado)...
  const estado = await chamar("/api/estado", { token: tokenLoja });
  assert.equal(estado.status, 200);
  assert.equal(estado.dados.loja.assinatura.pausada, true);
  assert.match(estado.dados.loja.assinatura.mensagem, /contato com o administrador/);
  // ...mas operar não: criar pedido/despachar recusado com servicoPausado.
  const pedido = await chamar("/api/pedidos", {
    metodo: "POST", token: tokenLoja,
    corpo: { codigo: "1", cliente: "X", endereco: "Rua", bairro: "B",
      lat: -15.8, lng: -48.1, pagamento: "online", valorPedido: 10 },
  });
  assert.equal(pedido.status, 403);
  assert.equal(pedido.dados.servicoPausado, true);
  // Motoboy: extrato/lojas visíveis, selo de pausada, sem trabalhar nela.
  const meu = await chamar("/api/meu", { token: tokenMoto });
  assert.equal(meu.status, 200);
  const conta = await chamar("/api/motoboy/conta", { token: tokenMoto });
  const vinculo = (conta.dados.vinculos ?? [])
    .find((v: any) => v.lojaId === lojaId);
  assert.ok(vinculo, 'vínculo visível mesmo com loja pausada');
  assert.equal(vinculo.lojaPausada, true);
  // Confirmar pagamento reativa e conta o mês da confirmação.
  const renova = await chamar(
    `/api/plataforma/lojas/${lojaId}/assinatura/confirmar-pagamento`,
    { metodo: "POST", token: tokenPlat, corpo: { valor: 149.9, formaPagamento: "pix" } },
  );
  assert.equal(renova.dados.assinatura.pausada, false);
  assert.equal(renova.dados.assinatura.status, "ativa");
});

test("carência: vencida há 3 dias funciona com aviso; há 6 pausa automática", async () => {
  await pool.query(
    "UPDATE lojas SET assinatura_fim = $2, assinatura_pausa_automatica = true WHERE id = $1",
    [lojaId, isoDias(-3)],
  );
  let estado = await chamar("/api/estado", { token: tokenLoja });
  assert.equal(estado.dados.loja.assinatura.status, "carencia");
  assert.match(estado.dados.loja.assinatura.mensagem, /carência/);
  // Renovar na carência não pausa e reativa o período.
  const renova = await chamar(
    `/api/plataforma/lojas/${lojaId}/assinatura/confirmar-pagamento`,
    { metodo: "POST", token: tokenPlat, corpo: { valor: 149.9, formaPagamento: "pix" } },
  );
  assert.equal(renova.dados.assinatura.status, "ativa");
  // Agora vencida há 6 dias: pausa automática na próxima leitura.
  await pool.query(
    "UPDATE lojas SET assinatura_fim = $2 WHERE id = $1",
    [lojaId, isoDias(-6)],
  );
  estado = await chamar("/api/estado", { token: tokenLoja });
  assert.equal(estado.dados.loja.assinatura.status, "pausada_automatica");
  const { rows } = await pool.query(
    "SELECT acao FROM auditoria WHERE loja_id = $1 AND acao LIKE 'assinatura.%'",
    [lojaId],
  );
  const acoes = rows.map((r: any) => r.acao);
  for (const esperada of [
    "assinatura.pagamento_registrado", "assinatura.pausada_manual",
    "assinatura.pausada_automatica",
  ]) assert.ok(acoes.includes(esperada), `auditoria tem ${esperada}`);
  // Reativar manual volta a funcionar.
  const reativa = await chamar(
    `/api/plataforma/lojas/${lojaId}/assinatura/reativar`,
    { metodo: "POST", token: tokenPlat, corpo: {} },
  );
  assert.equal(reativa.dados.assinatura.pausada, false);
});

test("exportação: step-up, CPF mascarado por padrão, PDF e XLSX reais, auditoria", async () => {
  const semSenha = await fetch(base + "/api/plataforma/motoboys/exportar", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", "X-RotaCerta": "1",
      Authorization: `Bearer ${tokenPlat}`,
    },
    body: JSON.stringify({ formato: "pdf" }),
  });
  assert.equal(semSenha.status, 401);
  const exportar = async (formato: string, cpfCompleto = false) => {
    const r = await fetch(base + "/api/plataforma/motoboys/exportar", {
      method: "POST",
      headers: {
        "Content-Type": "application/json", "X-RotaCerta": "1",
        Authorization: `Bearer ${tokenPlat}`,
      },
      body: JSON.stringify({ formato, cpfCompleto, senhaConfirmacao: SENHA_PLAT }),
    });
    return { status: r.status, tipo: r.headers.get("content-type") ?? "",
      buf: Buffer.from(await r.arrayBuffer()) };
  };
  const pdf = await exportar("pdf");
  assert.equal(pdf.status, 200);
  assert.match(pdf.tipo, /application\/pdf/);
  assert.equal(pdf.buf.subarray(0, 4).toString(), "%PDF");
  assert.ok(pdf.buf.includes("Carlos Eduardo Silva"));
  assert.ok(!pdf.buf.includes("52998224725"), "CPF completo não vaza no PDF padrão");
  assert.ok(pdf.buf.includes("***.***.247-**"), "CPF mascarado no PDF");
  const xlsx = await exportar("xlsx");
  assert.equal(xlsx.status, 200);
  assert.match(xlsx.tipo, /spreadsheetml/);
  assert.equal(xlsx.buf.subarray(0, 2).toString(), "PK");
  assert.ok(xlsx.buf.includes("xl/worksheets/sheet1.xml"));
  assert.ok(xlsx.buf.includes("Carlos Eduardo Silva"));
  assert.ok(!xlsx.buf.includes("52998224725"));
  const completo = await exportar("xlsx", true);
  assert.ok(completo.buf.includes("52998224725"), "CPF completo só no pedido explícito");
  const { rows } = await pool.query(
    "SELECT detalhe FROM auditoria WHERE acao = 'plataforma.motoboys_exportados'",
  );
  assert.equal(rows.length, 3);
  // Geradores puros: nome com fórmula não vira fórmula no Excel.
  const x = gerarXlsxMotoboys([{
    nome: "=2+2", telefone: "61988887777", email: "", placa: "ABC1D23",
    cpf: "***", status: "ativo", lojasVinculadas: "", lojaAtiva: "",
    cadastradoEm: new Date().toISOString(),
  }]);
  assert.ok(x.includes('t="inlineStr"'));
  assert.ok(!x.includes("<f>"), "sem célula de fórmula");
  const p = gerarPdfMotoboys([], { emitidoEm: new Date().toISOString(), cpfCompleto: false });
  assert.equal(p.subarray(0, 4).toString(), "%PDF");
});

// Massa de dados fictícia SÓ dos testes automatizados (nada disto existe
// no código de produção). Senhas fracas de propósito, só nos testes:
//   admin@loja.demo / admin123   (administrador)
//   despacho@loja.demo / despacho123 (despachante)
//   telefone do motoboy / 1234
import type { Banco } from "../src/tipos.js";
import { agora, novoId } from "../src/util.js";
import { hashSenha } from "../src/seguranca.js";
import * as db from "../src/db.js";
import { DOCUMENTOS_VERSAO, hashDocumentos } from "../src/documentos-legais.js";

export const LOJA_DEMO_ID = "loja-demo";

export function bancoSeed(): Banco {
  const motoboy1 = novoId();
  const motoboy2 = novoId();
  const motoboy3 = novoId();
  const t = agora();
  const usuario = (
    nome: string,
    login: string,
    senha: string,
    perfil: Banco["usuarios"][number]["perfil"],
    motoboyId?: string,
  ): Banco["usuarios"][number] => ({
    id: novoId(),
    lojaId: LOJA_DEMO_ID,
    nome,
    login,
    senhaHash: hashSenha(senha),
    perfil,
    motoboyId,
    ativo: true,
  });
  return {
    loja: {
      id: LOJA_DEMO_ID,
      nome: "Sushi Demo (fictícia)",
      aberta: true,
      lat: -15.8267, // Ceilândia/DF (aprox.) — ponto fictício da loja
      lng: -48.1139,
      // Turnos cobrindo o dia todo: a diária do turno entra na primeira
      // rota concluída, a qualquer hora que o teste rode.
      turnos: [
        { id: "manha", nome: "Manhã", ativo: true, inicio: "00:00", fim: "08:00" },
        { id: "tarde", nome: "Tarde", ativo: true, inicio: "08:00", fim: "16:00" },
        { id: "noite", nome: "Noite", ativo: true, inicio: "16:00", fim: "00:00" },
      ],
    },
    usuarios: [
      usuario("Admin Demo", "admin@loja.demo", "admin123", "administrador"),
      usuario("Despacho Demo", "despacho@loja.demo", "despacho123", "despachante"),
      usuario("Carlos Motoboy", "61999990001", "1234", "motoboy", motoboy1),
      usuario("Rafael Motoboy", "61999990002", "1234", "motoboy", motoboy2),
      usuario("Diego Motoboy", "61999990003", "1234", "motoboy", motoboy3),
    ],
    motoboys: [
      { id: motoboy1, nome: "Carlos Motoboy (fictício)", telefone: "61999990001", placa: "ABC1D23", cpf: "12345678901", ativoHoje: true, status: "na_loja", ordemFila: 1, diaria: 80 },
      { id: motoboy2, nome: "Rafael Motoboy (fictício)", telefone: "61999990002", placa: "XYZ9K87", cpf: "98765432100", ativoHoje: true, status: "na_loja", ordemFila: 2, diaria: 80 },
      { id: motoboy3, nome: "Diego Motoboy (fictício)", telefone: "61999990003", placa: "QWE4R56", cpf: "11122233344", ativoHoje: false, status: "offline", ordemFila: 3, diaria: 70 },
    ],
    pedidos: [
      {
        id: novoId(), codigo: "1001", localizador: "LOC1001", cliente: "Mariana (fictícia)",
        itensResumo: "1x Combo 20 peças, 1x Coca-Cola 1L", endereco: "QNM 05, Ceilândia", bairro: "Ceilândia",
        lat: -15.819, lng: -48.108, pagamento: "online", valorPedido: 89.9,
        temBebida: true, bebidaSugerida: true, observacaoCliente: "Interfone quebrado, chamar no portão",
        observacaoLoja: "", status: "pronto", tentativasCodigo: 0, criadoEm: t,
      },
      {
        id: novoId(), codigo: "1002", localizador: "LOC1002", cliente: "João Pedro (fictício)",
        itensResumo: "2x Temaki salmão", endereco: "CNB 12, Taguatinga", bairro: "Taguatinga",
        lat: -15.833, lng: -48.056, pagamento: "dinheiro", trocoPara: 100, valorPedido: 64,
        temBebida: false, bebidaSugerida: false, observacaoCliente: "",
        observacaoLoja: "", status: "confirmado", tentativasCodigo: 0, criadoEm: t,
      },
      {
        id: novoId(), codigo: "1003", localizador: "LOC1003", cliente: "Fernanda (fictícia)",
        itensResumo: "1x Barca 40 peças, 2x suco de laranja", endereco: "Águas Claras, Rua 12", bairro: "Águas Claras",
        lat: -15.842, lng: -48.028, pagamento: "maquininha", valorPedido: 149.9,
        temBebida: true, bebidaSugerida: true, observacaoCliente: "Apartamento 802, bloco B",
        observacaoLoja: "", status: "pronto", tentativasCodigo: 0, criadoEm: t,
      },
    ],
    tabelas: [{
      ...tabelaPadrao(t),
      regioes: [{ nome: "Águas Claras", valor: 15, lat: -15.842, lng: -48.028, raioKm: 2 }],
    }],
    lancamentos: [],
    solicitacoes: [],
    saldosADevolver: [],
    mensagens: [],
    diariasLancadas: [],
  };
}

export const tabelaPadrao = db.tabelaPadrao;

// CPF fictício válido (dígitos verificadores) a partir de uma base de 9
// dígitos — cada teste usa uma base própria para não colidir unicidade.
export function cpfTeste(base9: string): string {
  const d = base9.replace(/\D/g, "").padStart(9, "0").slice(0, 9);
  const digito = (base: string, peso: number) => {
    let soma = 0;
    for (let i = 0; i < base.length; i++) soma += Number(base[i]) * (peso - i);
    const resto = (soma * 10) % 11;
    return resto === 10 ? 0 : resto;
  };
  const d1 = digito(d, 10);
  return `${d}${d1}${digito(d + d1, 11)}`;
}

type Chamar = (
  caminho: string,
  opcoes?: { metodo?: string; token?: string; corpo?: unknown },
) => Promise<{ status: number; dados: any }>;

// Fluxo novo completo: motoboy cria a conta única (identificação completa),
// a loja convida pelo código, ele aceita e seleciona a loja (entra na
// escala). Devolve vínculo + token do motoboy já operando nesta loja.
export async function vincularMotoboyTeste(
  chamar: Chamar,
  tokenLoja: string,
  dados: {
    nome: string; telefone: string; senha: string; cpfBase: string;
    placa?: string; diaria?: number;
  },
): Promise<{ id: string; token: string; codigo: string; contaId: string }> {
  const cadastro = await chamar("/api/motoboy/cadastro", {
    metodo: "POST",
    corpo: {
      nome: dados.nome.split(/\s+/).filter((x) => x.length >= 2).length >= 2 ? dados.nome : `${dados.nome} Teste`,
      telefone: dados.telefone,
      cpf: cpfTeste(dados.cpfBase),
      dataNascimento: "1995-04-12",
      endereco: {
        logradouro: "Rua de Teste", numero: "1", bairro: "Centro",
        cidade: "Brasília", uf: "DF", cep: "70000000",
      },
      placa: dados.placa ?? "ABC1D23",
          senha: dados.senha,
      aceiteTermos: true,
      versaoDocumentos: DOCUMENTOS_VERSAO,
    },
  });
  if (cadastro.status !== 201) {
    throw new Error(`cadastro motoboy teste: ${JSON.stringify(cadastro.dados)}`);
  }
  const codigo = cadastro.dados.codigoIdentificador as string;
  await aceitarDocumentosTeste(chamar, tokenLoja);
  const convite = await chamar("/api/loja/motoboys/convidar", {
    metodo: "POST", token: tokenLoja,
    corpo: { codigo, diaria: dados.diaria ?? 80 },
  });
  if (convite.status !== 201) {
    throw new Error(`convite motoboy teste: ${JSON.stringify(convite.dados)}`);
  }
  const vinculoId = convite.dados.vinculoId as string;
  const aceite = await chamar(`/api/motoboy/convites/${vinculoId}/responder`, {
    metodo: "POST", token: cadastro.dados.token, corpo: { aceitar: true },
  });
  if (aceite.status !== 200) {
    throw new Error(`aceite motoboy teste: ${JSON.stringify(aceite.dados)}`);
  }
  const ativar = await chamar("/api/motoboy/loja-ativa", {
    metodo: "POST", token: cadastro.dados.token, corpo: { vinculoId },
  });
  if (ativar.status !== 200) {
    throw new Error(`loja ativa motoboy teste: ${JSON.stringify(ativar.dados)}`);
  }
  return {
    id: vinculoId, token: cadastro.dados.token, codigo,
    contaId: cadastro.dados.conta.id,
  };
}

// Grava a loja fictícia no banco de teste (pg-mem), uma vez.
export async function semearTeste(pool: db.PoolMinimo): Promise<boolean> {
  const { rows } = await pool.query("SELECT id FROM lojas WHERE id = $1", [LOJA_DEMO_ID]);
  if (rows.length > 0) return false;
  const banco = bancoSeed();
  await db.emTransacao(pool, async (tx) => {
    await db.salvarLoja(tx, banco);
    // Massa de teste representa usuários que já aceitaram os
    // documentos vigentes (v1.28); o gate sem aceite tem teste próprio.
    for (const u of banco.usuarios) {
      await db.registrarAceiteDocumentos(tx, {
        perfil: u.perfil === "administrador" ? "loja" : "motoboy",
        usuarioId: u.id,
        lojaId: u.perfil === "administrador" ? LOJA_DEMO_ID : null,
        versao: DOCUMENTOS_VERSAO,
        hashDocumentos: hashDocumentos(),
      });
    }
    // Motoboy do seed vira conta global ao salvar: aceite também na conta.
    const contas = await tx.query(
      "SELECT conta_id FROM motoboys WHERE loja_id = $1 AND conta_id IS NOT NULL",
      [LOJA_DEMO_ID]);
    for (const r of contas.rows) {
      await db.registrarAceiteDocumentos(tx, {
        perfil: "motoboy", contaMotoboyId: r.conta_id,
        versao: DOCUMENTOS_VERSAO, hashDocumentos: hashDocumentos(),
      });
    }
  });
  return true;
}

// Aceita os documentos vigentes com o token dado (fluxo real da tela).
export async function aceitarDocumentosTeste(
  chamar: Chamar, token: string,
): Promise<void> {
  const r = await chamar("/api/aceite-documentos", {
    metodo: "POST", token,
    corpo: { aceite: true, versao: DOCUMENTOS_VERSAO },
  });
  if (r.status !== 200) {
    throw new Error(`aceite documentos teste: ${JSON.stringify(r.dados)}`);
  }
}

// Banco de dados do protótipo: um arquivo JSON em data/banco.json.
// Simples de inspecionar e apagar. Em produção, trocar por PostgreSQL/SQLite
// mantendo as funções de domínio (src/dominio.ts) iguais.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Banco } from "./tipos.js";
import { agora, hashSenha, novoId } from "./util.js";

const pastaRaiz = join(dirname(fileURLToPath(import.meta.url)), "..");
export const caminhoBanco =
  process.env.BANCO_PATH ?? join(pastaRaiz, "data", "banco.json");

// Seed de DEMONSTRAÇÃO: loja de sushi fictícia, motoboys e pedidos fictícios.
// Senhas de demonstração (trocar em uso real):
//   admin@loja.demo / admin123   (administrador)
//   despacho@loja.demo / despacho123 (despachante)
//   telefone do motoboy / 1234
export function bancoSeed(): Banco {
  const motoboy1 = novoId();
  const motoboy2 = novoId();
  const motoboy3 = novoId();
  const t = agora();
  return {
    loja: {
      nome: "Sushi Demo (fictícia)",
      aberta: true,
      lat: -15.8267, // Ceilândia/DF (aprox.) — ponto fictício da loja
      lng: -48.1139,
      percentualRotaCancelada: 100,
    },
    usuarios: [
      { id: novoId(), nome: "Admin Demo", login: "admin@loja.demo", senhaHash: hashSenha("admin123"), perfil: "administrador" },
      { id: novoId(), nome: "Despacho Demo", login: "despacho@loja.demo", senhaHash: hashSenha("despacho123"), perfil: "despachante" },
      { id: novoId(), nome: "Carlos Motoboy", login: "61999990001", senhaHash: hashSenha("1234"), perfil: "motoboy", motoboyId: motoboy1 },
      { id: novoId(), nome: "Rafael Motoboy", login: "61999990002", senhaHash: hashSenha("1234"), perfil: "motoboy", motoboyId: motoboy2 },
      { id: novoId(), nome: "Diego Motoboy", login: "61999990003", senhaHash: hashSenha("1234"), perfil: "motoboy", motoboyId: motoboy3 },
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
    tabelas: [
      {
        versao: 1,
        criadaEm: t,
        faixas: [
          { ateKm: 3, valor: 7 },
          { ateKm: 6, valor: 10 },
          { ateKm: 10, valor: 14 },
          { ateKm: 15, valor: 18 },
        ],
        regioes: [
          { nome: "Águas Claras", lat: -15.842, lng: -48.028, raioKm: 2.5, valor: 15 },
        ],
      },
    ],
    lancamentos: [],
    solicitacoes: [],
    mensagens: [],
    diariasLancadas: [],
  };
}

let banco: Banco | null = null;

export function carregarBanco(): Banco {
  if (banco) return banco;
  if (existsSync(caminhoBanco)) {
    banco = JSON.parse(readFileSync(caminhoBanco, "utf8")) as Banco;
  } else {
    banco = bancoSeed();
  }
  // Diária de quem já está ativo hoje (seed ou banco existente), 1x por dia.
  const dia = new Date().toISOString().slice(0, 10);
  for (const m of banco.motoboys) {
    const chave = `${m.id}:${dia}`;
    if (m.ativoHoje && !banco.diariasLancadas.includes(chave)) {
      banco.diariasLancadas.push(chave);
      banco.lancamentos.push({
        id: novoId(),
        motoboyId: m.id,
        tipo: "diaria",
        valor: m.diaria,
        descricao: `Diária ${dia}`,
        criadoEm: agora(),
        autor: "sistema",
      });
    }
  }
  salvarBanco();
  return banco;
}

export function salvarBanco(): void {
  if (!banco) return;
  mkdirSync(dirname(caminhoBanco), { recursive: true });
  writeFileSync(caminhoBanco, JSON.stringify(banco, null, 2));
}

// Limpar e recomeçar (volta ao seed de demonstração).
export function reiniciarBanco(): Banco {
  banco = bancoSeed();
  salvarBanco();
  return banco;
}

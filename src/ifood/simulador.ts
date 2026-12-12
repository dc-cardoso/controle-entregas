// Simulador de pedidos: gera pedidos fictícios no formato que a API do iFood
// entregaria, para testar o fluxo inteiro sem sandbox. Quando as credenciais
// do sandbox existirem, o caminho real é src/ifood/cliente.ts.
import { randomInt } from "node:crypto";
import type { NovoPedido } from "../dominio.js";

const clientes = ["Ana (fictícia)", "Bruno (fictício)", "Carla (fictícia)", "Diego (fictício)"];
const itens = [
  "1x Combo 20 peças, 1x Guaraná 1L",
  "2x Temaki salmão",
  "1x Barca 40 peças, 2x suco",
  "1x Uramaki 8 peças",
];
const locais = [
  { bairro: "Ceilândia", endereco: "QNN 10, Ceilândia", lat: -15.815, lng: -48.12 },
  { bairro: "Taguatinga", endereco: "CNC 03, Taguatinga", lat: -15.83, lng: -48.06 },
  { bairro: "Águas Claras", endereco: "Rua 25, Águas Claras", lat: -15.845, lng: -48.03 },
  { bairro: "Riacho Fundo I", endereco: "QS 06, Riacho Fundo I", lat: -15.878, lng: -48.02 },
];
const pagamentos: NovoPedido["pagamento"][] = ["online", "dinheiro", "maquininha"];

const sorteia = <T,>(lista: T[]): T => lista[randomInt(lista.length)];

export function pedidoSimulado(): NovoPedido {
  const codigo = String(randomInt(2000, 9999));
  const local = sorteia(locais);
  const pagamento = sorteia(pagamentos);
  const valor = randomInt(45, 180);
  return {
    codigo,
    localizador: `LOC${codigo}`,
    cliente: sorteia(clientes),
    itensResumo: sorteia(itens),
    endereco: local.endereco,
    bairro: local.bairro,
    lat: local.lat,
    lng: local.lng,
    pagamento,
    trocoPara: pagamento === "dinheiro" ? Math.ceil(valor / 50) * 50 : undefined,
    valorPedido: valor,
    observacaoCliente: "",
  };
}

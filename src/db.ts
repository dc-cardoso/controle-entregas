// Banco de dados do RotaCerta — barrel dos repositórios
// (refatoração etapa 11). A implementação mora em src/repos/ por
// domínio; este arquivo só reexporta, para nenhum import existente
// (servidor, iFood, testes) mudar. Nenhuma consulta SQL mudou.
export * from "./repos/nucleo.js";
export * from "./repos/estado-loja.js";
export * from "./repos/ifood.js";
export * from "./repos/sessoes.js";
export * from "./repos/login-auditoria.js";
export * from "./repos/lojas.js";
export * from "./repos/plataforma.js";

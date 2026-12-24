// Guardas da suíte de integração com PostgreSQL real (TEST-01).
//
// A suíte apaga e recria o schema public: apontar para o banco errado
// seria destrutivo. Por isso, ANTES de qualquer conexão/comando:
//  1. exige DATABASE_URL_TESTE própria — sem fallback para DATABASE_URL
//     (a variável de produção nunca serve de atalho);
//  2. exige confirmação explícita CONFIRMO_RESET_BANCO_TESTE=1;
//  3. host estritamente local (localhost ou 127.0.0.1, regex fechada —
//     "localhost.evil.com" não passa; o Neon de produção é recusado);
//  4. nome do banco com segmento test/teste isolado por "_" ou nas
//     pontas (rotacerta_teste passa; "contest"/"meuteste" não);
//  5. o destino é impresso sem usuário/senha antes do DROP.
// Sem schema isolado de propósito: as migrations assumem `public` e o
// banco descartável (container no CI) é o isolamento.
export interface DestinoBancoTeste {
  url: string;
  host: string;
  porta: string;
  banco: string;
}

const HOST_LOCAL = /^(localhost|127\.0\.0\.1)$/;
const NOME_BANCO_TESTE = /(^|_)test(e)?($|_)/;

export function validarDestinoBancoTeste(
  env: Record<string, string | undefined> = process.env,
): DestinoBancoTeste {
  const url = env.DATABASE_URL_TESTE ?? "";
  if (!url) {
    throw new Error(
      "DATABASE_URL_TESTE não definida (banco local de teste; " +
        "DATABASE_URL não serve de fallback)",
    );
  }
  if (env.CONFIRMO_RESET_BANCO_TESTE !== "1") {
    throw new Error(
      "CONFIRMO_RESET_BANCO_TESTE=1 é obrigatório: a suíte apaga e " +
        "recria o schema public do banco de teste",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("DATABASE_URL_TESTE inválida (URL não reconhecida)");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL_TESTE precisa ser postgres:// ou postgresql://");
  }
  if (!HOST_LOCAL.test(parsed.hostname)) {
    throw new Error(
      "DATABASE_URL_TESTE precisa ser local (localhost/127.0.0.1) — " +
        "a suíte recria o schema e recusa host remoto",
    );
  }
  const banco = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!NOME_BANCO_TESTE.test(banco)) {
    throw new Error(
      "DATABASE_URL_TESTE precisa nomear um banco de teste " +
        "(segmento test/teste isolado, ex.: rotacerta_teste)",
    );
  }
  return { url, host: parsed.hostname, porta: parsed.port || "5432", banco };
}

// Destino para imprimir antes do comando destrutivo: host/porta/banco,
// nunca usuário, senha ou a URL inteira.
export function descricaoDestinoBancoTeste(destino: DestinoBancoTeste): string {
  return (
    `[teste-postgres] destino do reset: ${destino.host}:${destino.porta}` +
    `/${destino.banco} (schema public será apagado e recriado)`
  );
}

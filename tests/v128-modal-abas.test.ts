// v1.28 pequena (verificação da auditoria do Gemini sobre a v1.27):
// UI-01 modal <dialog> (senha da plataforma mascarada + 4 diálogos do
// motoboy), UI-02 abas na plataforma, ARQ-04 pathToFileURL, ARQ-07
// tests-integracao no tsconfig, any baratos, trava de label (UI-04,
// exercitada em tests/ui.test.mjs). Sem migração, sem regra de negócio.
process.env.NODE_ENV = "test";
import { test } from "node:test";
import { lerTelaCompleta } from "./tela-completa.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ler = (caminho: string) =>
  readFileSync(join(process.cwd(), caminho), "utf8");

test("v1.28 ARQ-04: entrada principal via pathToFileURL (espaço/acentos ok)", () => {
  const server = ler("src/server.ts");
  assert.match(server, /import \{ fileURLToPath, pathToFileURL \} from "node:url";/);
  assert.match(server, /import\.meta\.url === pathToFileURL\(process\.argv\[1\]\)\.href;/);
  assert.doesNotMatch(server, /new URL\(`file:\/\//);
  // O comportamento que a troca garante: caminho com espaço vira URL válida.
  assert.equal(
    pathToFileURL("/tmp/pasta com espaço/server.js").href,
    "file:///tmp/pasta%20com%20espa%C3%A7o/server.js",
  );
});

test("v1.28 ARQ-07: tsconfig valida tests-integracao; build de produção só src", () => {
  const tsconfig = JSON.parse(ler("tsconfig.json")) as { include: string[] };
  assert.ok(tsconfig.include.includes("tests-integracao"),
    "typecheck do CI valida a suíte PostgreSQL");
  const build = JSON.parse(ler("tsconfig.build.json")) as { include: string[] };
  assert.deepEqual(build.include, ["src"],
    "dist de produção não inclui testes");
});

test("v1.28 any baratos: restam só Consultavel e loja/agg (dívida declarada)", () => {
  const ocorrencias = (arquivo: string) =>
    (ler(arquivo).match(/\bany\b/g) || []).length;
  assert.equal(ocorrencias("src/motoboys.ts"), 0, "somaPor/contaPor tipados");
  // repos (ex-db.ts): Consultavel.query rows + loja/agg de carregarLoja
  // (tipar cada linha de retorno é o trabalho grande adiado).
  const totalRepos = ["nucleo","estado-loja","ifood","sessoes",
    "login-auditoria","lojas","plataforma"]
    .reduce((n, f) => n + ocorrencias(`src/repos/${f}.ts`), 0);
  assert.equal(totalRepos, 3);
});

test("v1.28 UI-01/UI-02: marcadores do modal e das abas nas telas", () => {
  const plat = lerTelaCompleta("plataforma");
  assert.equal((plat.match(/await pedirSenhaModal\(/g) || []).length, 14);
  assert.doesNotMatch(plat, /const senha = prompt\(/);
  assert.match(plat, /<dialog id="modalDialogo"/);
  assert.match(plat, /id="modalCampo" type="password" autocomplete="current-password"/);
  assert.equal((plat.match(/data-aba-btn="/g) || []).length, 6);
  assert.match(plat, /id="badgeSuporte"/);
  const moto = lerTelaCompleta("motoboy");
  assert.equal((moto.match(/await confirmarModal\(/g) || []).length, 3);
  assert.equal((moto.match(/await pedirSenhaModal\(/g) || []).length, 1);
  assert.doesNotMatch(moto, /prompt\('|confirm\('|alert\(/);
});

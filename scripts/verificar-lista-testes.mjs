// Trava anti-esquecimento de teste: todo arquivo tests/*.test.ts tem
// de estar no script "test" do package.json (e todo
// tests-integracao/*.test.ts no "test:postgres"), e nenhum script pode
// apontar para arquivo que não existe. Sem isso, um teste novo fora da
// lista enumerada à mão passaria despercebido para sempre — verde
// falso. Roda no CI antes da suíte e pode rodar local:
//   npm run verificar-testes
// Aceita a raiz como argumento (usado pelo teste da própria trava).
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const raiz = process.argv[2] ?? new URL("..", import.meta.url).pathname;
const pkg = JSON.parse(readFileSync(join(raiz, "package.json"), "utf8"));

const problemas = [];
const conferir = (pasta, scriptNome) => {
  const script = pkg.scripts?.[scriptNome] ?? "";
  const noScript = [...script.matchAll(new RegExp(`${pasta}/[\\w.-]+\\.test\\.ts`, "g"))]
    .map((m) => m[0]);
  const emDisco = existsSync(join(raiz, pasta))
    ? readdirSync(join(raiz, pasta))
        .filter((f) => f.endsWith(".test.ts"))
        .map((f) => `${pasta}/${f}`)
    : [];
  for (const arquivo of emDisco)
    if (!noScript.includes(arquivo))
      problemas.push(`${arquivo} existe mas NÃO está no script "${scriptNome}"`);
  for (const arquivo of noScript)
    if (!emDisco.includes(arquivo))
      problemas.push(`script "${scriptNome}" aponta para ${arquivo}, que não existe`);
  const duplicados = noScript.filter((a, i) => noScript.indexOf(a) !== i);
  for (const arquivo of new Set(duplicados))
    problemas.push(`${arquivo} aparece mais de uma vez no script "${scriptNome}"`);
  return emDisco.length;
};

const rapidos = conferir("tests", "test");
const integracao = conferir("tests-integracao", "test:postgres");

if (problemas.length) {
  console.error("Lista de testes divergente do disco:");
  for (const p of problemas) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(
  `Lista de testes confere: ${rapidos} em tests/ (script "test"), ` +
    `${integracao} em tests-integracao/ (script "test:postgres").`,
);

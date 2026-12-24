// Build de produção do RotaCerta.
//
// Por que esbuild e não tsc: no plano free do Render (512 MB), o tsc
// consumia ~360 MB de RSS só para emitir (medido em 13/12/2026) e os
// builds falhavam de forma intermitente, mantendo a versão antiga no
// ar. O esbuild emite o mesmo servidor em ~25 MB e milissegundos.
//
// O esbuild NÃO checa tipos: a validação de tipos continua sendo
// `npm run typecheck` (tsc --noEmit), rodado localmente junto com os
// testes antes de publicar (CI em .github/workflows/ci.yml roda os
// mesmos comandos). Não publique sem typecheck + testes verdes.
import { build } from "esbuild";
import { rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });

await build({
  entryPoints: ["src/server.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  // pg continua externo: é dependência de runtime instalada no servidor.
  external: ["pg"],
  outfile: "dist/server.js",
  sourcemap: false,
  logLevel: "info",
});

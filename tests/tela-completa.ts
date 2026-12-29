// Tela completa pós-refatoração (etapas 1-8): HTML + CSS/JS externos
// na ordem de carga, para os testes estruturais antigos continuarem
// provando o mesmo conteúdo sem depender de tudo estar inline.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function lerTelaCompleta(nome: "painel" | "motoboy" | "plataforma"): string {
  const raiz = process.cwd();
  const ler = (c: string) => readFileSync(join(raiz, c), "utf8");
  const html = ler(`web/${nome}.html`);
  const partes = [html];
  for (const m of html.matchAll(/(?:href|src)="((?:comum|painel|motoboy|plataforma)\/[^"]+)"/g))
    partes.push(ler(`web/${m[1]}`));
  return partes.join("\n");
}

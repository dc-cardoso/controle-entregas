// v1.46 — mapa moderno gratuito: MapLibre local + OpenFreeMap.
// O 403 era Referrer-Policy no-referrer + tile raster do OSM; a troca
// mantém no-referrer e muda o provedor (sem chave, sem referrer).
process.env.NODE_ENV = "test";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import * as db from "../src/db.js";
import { criarServidor } from "../src/server.js";

const poolFalso = {
  query: async () => ({ rows: [] }),
  connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
  end: async () => {},
} as unknown as db.PoolMinimo;
const servidor = criarServidor({ pool: poolFalso });
let base = "";
before(async () => {
  await new Promise<void>((r) => servidor.listen(0, r));
  base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
});
after(async () => { servidor.close(); });

const raiz = join(import.meta.dirname, "..");
const ler = (p: string) => readFileSync(join(raiz, p), "utf8");

test("v1.46: Leaflet e tile raster do OSM fora das telas e do vendor", () => {
  for (const tela of ["web/painel.html", "web/plataforma.html", "web/motoboy.html",
                      "web/painel/painel.js", "web/plataforma/plataforma.js",
                      "web/comum/mapa.js", "src/http/infra.ts"]) {
    const conteudo = ler(tela);
    assert.ok(!conteudo.includes("tile.openstreetmap.org/{z}"), tela);
    assert.ok(!/vendor\/leaflet/.test(conteudo), tela);
  }
  const vendor = readdirSync(join(raiz, "web/vendor"));
  assert.ok(!vendor.some((f) => f.startsWith("leaflet")), "sem arquivo Leaflet");
  assert.ok(vendor.includes("maplibre-gl-4.7.1.js"));
  assert.ok(vendor.includes("maplibre-gl-worker-4.7.1.js"));
  assert.ok(vendor.includes("maplibre-gl-4.7.1.css"));
});

test("v1.46: hashes do MapLibre vendorizado conferem com o README", () => {
  const esperado: Record<string, string> = {
    "maplibre-gl-4.7.1.js":
      "55557346a86db282433469a8ca1ff0b4889bfc2809547c809c780171bd4553cf",
    "maplibre-gl-worker-4.7.1.js":
      "86f6a52cae3b4dfb7141480ec8ed66a8cd6b763cd16d48a2dd7342d245094f98",
    "maplibre-gl-4.7.1.css":
      "576b085fdd9487a65a19215328c1e086c07ce5bf6da09b666b3806d3d008dae9",
  };
  const readme = ler("web/vendor/README.md");
  for (const [arquivo, hash] of Object.entries(esperado)) {
    const real = createHash("sha256")
      .update(readFileSync(join(raiz, "web/vendor", arquivo))).digest("hex");
    assert.equal(real, hash, arquivo);
    assert.ok(readme.includes(hash), `README registra ${arquivo}`);
  }
});

test("v1.46: CSP fechado, no-referrer mantido, só OpenFreeMap de mapa", async () => {
  const r = await fetch(base + "/painel");
  assert.equal(r.headers.get("referrer-policy"), "no-referrer");
  const csp = r.headers.get("content-security-policy") || "";
  assert.match(csp, /script-src 'self';/);
  assert.match(csp, /style-src 'self';/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.match(csp,
    /connect-src 'self' https:\/\/viacep\.com\.br https:\/\/tiles\.openfreemap\.org;/);
  assert.match(csp, /img-src 'self' data: blob: https:\/\/tiles\.openfreemap\.org;/);
  assert.match(csp, /worker-src 'self';/);
  assert.doesNotMatch(csp, /openstreetmap\.org/);
  const html = await r.text();
  assert.ok(html.includes('src="vendor/maplibre-gl-4.7.1.js"'));
  assert.ok(html.includes('src="comum/mapa.js"'));
  // Ordem: biblioteca -> mapa comum -> util -> tela.
  assert.ok(html.indexOf("maplibre-gl-4.7.1.js") < html.indexOf("comum/mapa.js"));
  assert.ok(html.indexOf("comum/mapa.js") < html.indexOf("painel/painel.js"));
});

test("v1.46: mapa comum tem estilos claro/escuro, atribuição e fallback", () => {
  const mapa = ler("web/comum/mapa.js");
  assert.match(mapa, /tiles\.openfreemap\.org\/styles\/liberty/);
  assert.match(mapa, /tiles\.openfreemap\.org\/styles\/fiord/);
  assert.match(mapa, /OpenFreeMap/);
  assert.match(mapa, /OpenMapTiles/);
  assert.match(mapa, /openstreetmap\.org\/copyright/);
  assert.match(mapa, /mapa-indisponivel/);
  assert.match(mapa, /setWorkerUrl/);
  // Seletor compartilhado: painel e plataforma não duplicam mais.
  for (const tela of ["web/painel/painel.js", "web/plataforma/plataforma.js"]) {
    assert.ok(!ler(tela).includes("function criarSeletorLocalizacao"), tela);
  }
});

test("v1.46: documentos nomeiam o OpenFreeMap (versão nova = novo aceite)", async () => {
  const r = await fetch(base + "/privacidade");
  const html = await r.text();
  assert.match(html, /OpenFreeMap/);
  assert.match(html, /2026-12-29-v4|29 de dezembro de 2026/);
});

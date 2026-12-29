# Bibliotecas de terceiros servidas localmente

## MapLibre GL JS 4.7.1 (v1.46)

- Origem: tarball oficial npm `maplibre-gl@4.7.1`
  (https://registry.npmjs.org/maplibre-gl/-/maplibre-gl-4.7.1.tgz),
  baixado em 29/12/2026. Arquivos do `dist/` sem alteração:
  `maplibre-gl-csp.js` → `maplibre-gl-4.7.1.js`,
  `maplibre-gl-csp-worker.js` → `maplibre-gl-worker-4.7.1.js`,
  `maplibre-gl.css` → `maplibre-gl-4.7.1.css`, `LICENSE.txt` →
  `maplibre-LICENSE.txt` (BSD-3-Clause).
- Build CSP + worker como arquivo próprio: nenhum `blob:` de script,
  CSP fechado mantido. Nome versionado: cache de 7 dias não serve
  biblioteca velha com tela nova.
- SHA-256 (conferidos em teste):
  - `maplibre-gl-4.7.1.js`: 55557346a86db282433469a8ca1ff0b4889bfc2809547c809c780171bd4553cf
  - `maplibre-gl-worker-4.7.1.js`: 86f6a52cae3b4dfb7141480ec8ed66a8cd6b763cd16d48a2dd7342d245094f98
  - `maplibre-gl-4.7.1.css`: 576b085fdd9487a65a19215328c1e086c07ce5bf6da09b666b3806d3d008dae9

// v1.16 (camada de scanners, 17/12/2026): achado real do Semgrep
// (gcm-no-tag-length) — a tag de autenticação AES-GCM passa a ser
// fixada em 16 bytes ao cifrar e exigida ao decifrar. Registros
// gravados antes já têm tag de 16 bytes (padrão do Node), então o
// formato antigo continua legível; tag truncada é rejeitada.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import { cifrar, decifrar } from "../src/seguranca.js";

process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 23).toString("base64");

test("v1.16 GCM: ida e volta com tag de 16 bytes", () => {
  const guardado = cifrar("12345678901");
  const [versao, , tagB64] = guardado.split(".");
  assert.equal(versao, "v2"); // v1.26 HKDF: escrita v2, leitura v1 dual
  assert.equal(Buffer.from(tagB64, "base64").length, 16);
  assert.equal(decifrar(guardado), "12345678901");
});

test("v1.16 GCM: registro no formato antigo (tag padrão de 16) continua legível", () => {
  // Reproduz exatamente como o código pré-v1.16 gravava: sem
  // authTagLength explícito, tag padrão do Node.
  const chave = Buffer.from(process.env.DATA_ENCRYPTION_KEY!, "base64");
  const iv = Buffer.alloc(12, 7);
  const cipher = createCipheriv("aes-256-gcm", chave, iv);
  const dados = Buffer.concat([cipher.update("legado", "utf8"), cipher.final()]);
  const guardado = [
    "v1",
    iv.toString("base64"),
    cipher.getAuthTag().toString("base64"),
    dados.toString("base64"),
  ].join(".");
  assert.equal(decifrar(guardado), "legado");
});

test("v1.16 GCM: tag truncada ou adulterada é rejeitada", () => {
  const [versao, ivB64, tagB64, dadosB64] = cifrar("segredo").split(".");
  const tag = Buffer.from(tagB64, "base64");
  const truncada = [versao, ivB64, tag.subarray(0, 4).toString("base64"), dadosB64].join(".");
  assert.equal(decifrar(truncada), "");
  const adulterada = Buffer.from(tag);
  adulterada[0] ^= 0xff;
  const comTagFalsa = [versao, ivB64, adulterada.toString("base64"), dadosB64].join(".");
  assert.equal(decifrar(comTagFalsa), "");
});

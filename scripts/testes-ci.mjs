// Suíte rápida do CI com trava de cancelados: `npm test` sozinho pode
// sair 0 mesmo com testes CANCELADOS pelo runner (loop de eventos
// esvaziado por timer com unref, por exemplo) — verde falso. Aqui a
// saída TAP é conferida: qualquer cancelado ou falha derruba o CI,
// mesmo se o processo de testes sair com código 0.
//   npm run test:ci
import { spawn } from "node:child_process";

const filho = spawn("npm", ["test", "--silent"], {
  stdio: ["inherit", "pipe", "pipe"],
  shell: process.platform === "win32",
});
let saida = "";
filho.stdout.on("data", (d) => { saida += d; process.stdout.write(d); });
filho.stderr.on("data", (d) => { saida += d; process.stderr.write(d); });

const codigo = await new Promise((resolve) => filho.on("close", resolve));

const numero = (rotulo) => {
  const m = saida.match(new RegExp(`^(?:#|ℹ) ${rotulo} (\\d+)`, "m"));
  return m ? Number(m[1]) : null;
};
const testes = numero("tests");
const passaram = numero("pass");
const falharam = numero("fail");
const cancelados = numero("cancelled");

if (testes === null || passaram === null || cancelados === null) {
  console.error("Não achei o resumo TAP da suíte — tratando como falha do CI.");
  process.exit(1);
}
console.log(
  `Resumo conferido: ${passaram}/${testes} passaram, ` +
    `${falharam ?? "?"} falhas, ${cancelados} cancelados.`,
);
if (codigo !== 0) process.exit(codigo);
if (cancelados > 0) {
  console.error(`CI vermelho: ${cancelados} teste(s) cancelado(s) — verde falso não passa.`);
  process.exit(1);
}
if (passaram !== testes) {
  console.error("CI vermelho: nem todos os testes passaram.");
  process.exit(1);
}

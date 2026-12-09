import readline from "node:readline";
import { launchPersistentGameBrowser } from "../core/browser.js";
import { SessionRecorder } from "../recorder/session-recorder.js";
import { parseRecordCliArgs } from "./args.js";

function waitForStopSignal(onBrowserClosed: Promise<void>): Promise<string> {
  return new Promise((resolve) => {
    let settled = false;
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    const finish = (reason: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      rl.close();
      resolve(reason);
    };

    const onSigint = (): void => finish("SIGINT");
    const onSigterm = (): void => finish("SIGTERM");

    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);

    rl.question(
      "\nGravando RunRecording... Jogue o ciclo completo (lobby -> partida -> lobby -> reinicio) e pressione ENTER ou Ctrl+C para salvar:\n",
      () => finish("ENTER"),
    );

    void onBrowserClosed.then(() => finish("BROWSER_CLOSED"));
  });
}

async function main(): Promise<void> {
  const args = parseRecordCliArgs(process.argv.slice(2));
  const session = await launchPersistentGameBrowser();

  const recorder = new SessionRecorder(session.context, session.page, {
    workflow: args.workflow,
    character: args.character,
    startUrl: args.url,
    screenshotIntervalMs: args.screenshotIntervalMs,
  });

  await recorder.start();

  console.log(`Workflow: ${args.workflow} | Character: ${args.character}`);
  console.log(`Salvando em: ${recorder.getOutputDir()}`);
  console.log(`Abrindo ${args.url} ...`);

  await session.page.goto(args.url, { waitUntil: "domcontentloaded" });
  await recorder.captureDomSnapshot("initial");
  await recorder.captureSnapshot("initial");

  const browserClosed = new Promise<void>((resolve) => {
    session.page.once("close", () => resolve());
  });

  const stopReason = await waitForStopSignal(browserClosed);
  console.log(`\nEncerrando gravacao (${stopReason})...`);

  const metadata = await recorder.stop();
  await session.close();

  console.log("\nRunRecording salva com sucesso:");
  console.log(`- Diretorio: ${recorder.getOutputDir()}`);
  console.log(`- Duracao: ${(metadata.durationMs / 1000).toFixed(1)}s`);
  console.log(`- Eventos: ${metadata.eventCount}`);
  console.log(`- Screenshots: ${metadata.screenshotCount}`);
}

main().catch((error: unknown) => {
  console.error("Erro ao executar record:", error);
  process.exitCode = 1;
});

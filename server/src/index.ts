import { config, configErrors, configWarnings } from './config.js';

if (configErrors.length > 0) {
  console.error('[server] refusing to start, fix these settings in .env:');
  for (const error of configErrors) console.error(`  - ${error}`);
  process.exit(1);
}
for (const warning of configWarnings) console.warn(`[server] warning: ${warning}`);

const { closeDb, initDb } = await import('./db.js');
const { recoverInterruptedWork } = await import('./campaigns.js');
const { cleanTmp } = await import('./media.js');
const { startWorker, stopWorker } = await import('./worker.js');
const { createApp } = await import('./app.js');

initDb();
const recovered = recoverInterruptedWork();
if (recovered.requeued || recovered.interrupted) {
  console.log(
    `[server] after restart: ${recovered.requeued} recipient(s) back in queue, ` +
      `${recovered.interrupted} interrupted while sending (not sent again)`,
  );
}
cleanTmp();

const { app, sessionStore } = createApp();
const server = app.listen(config.port, () => {
  console.log(`[server] listening on :${config.port} (${config.nodeEnv}, v${config.version})`);
  console.log(`[server] GOWA at ${config.gowaBaseUrl}, device "${config.gowaDeviceId}"`);
});
startWorker();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${signal}: finishing the message in progress, then stopping`);
  server.close();
  await stopWorker();
  sessionStore.close();
  closeDb();
  console.log('[server] stopped');
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

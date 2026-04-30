'use strict';

const { startMainBot } = require('./bot');
const { startReportBot } = require('./reportBot');

function startAllBots() {
  const main = startMainBot();
  const report = startReportBot();
  return { main, report };
}

process.on('unhandledRejection', (error) => {
  const message = error?.message || 'Unhandled rejection';
  console.error('[System] Unhandled rejection:', message);
});

process.on('uncaughtException', (error) => {
  const message = error?.message || 'Uncaught exception';
  console.error('[System] Uncaught exception:', message);
});

startAllBots();

'use strict';

// Shared in-memory hanya untuk data sementara (ephemeral cache),
// bukan sumber utama data penting.

const messageRateLimits = new Map();
const reportSteps = new Map();
const runtimeState = {
  lastAdminNotificationAt: 0,
  broadcastInProgress: false
};

function generateReportId() {
  const rand = Math.random().toString(36).slice(2, 8).toUpperCase();
  return `R${Date.now().toString(36).toUpperCase()}${rand}`;
}

function nowIso() {
  return new Date().toISOString();
}

module.exports = {
  messageRateLimits,
  reportSteps,
  runtimeState,
  generateReportId,
  nowIso
};

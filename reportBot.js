'use strict';

const TelegramBot = require('node-telegram-bot-api');
const config = require('./config');
const store = require('./sharedStore');
const database = require('./database');

const { reportSteps, runtimeState } = store;

const {
  getReport,
  updateReportEvidence,
  updateReportDescription,
  updateReportViolationType,
  submitReport,
  listReportsByStatus,
  listReportsByReporter,
  listClaimedReportsByAdmin,
  listReportsByStatuses,
  getNextSubmittedReport,
  claimReport: dbClaimReport,
  releaseReport: dbReleaseReport,
  resolveReport: dbResolveReport,
  rejectReport: dbRejectReport,
  markReportBanned,
  countReportsByStatus,
  banUser,
  updateUserStatus,
  clearWaitingUser,
  getPartner,
  removeChatPair,
  isUserBanned,
  logAdminAction
} = database;

function startReportBot() {
  if (!config.REPORT_BOT_TOKEN || config.REPORT_BOT_TOKEN.includes('ISI_TOKEN')) {
    throw new Error('REPORT_BOT_TOKEN belum diisi di config.js');
  }

  const bot = new TelegramBot(config.REPORT_BOT_TOKEN, { polling: true });
  const adminSet = new Set([...config.ADMIN_IDS, ...config.SUPER_ADMIN_IDS].map(Number));
  const superAdminSet = new Set(config.SUPER_ADMIN_IDS.map(Number));

  function isAdmin(userId) {
    return adminSet.has(Number(userId));
  }

  function isSuperAdmin(userId) {
    return superAdminSet.has(Number(userId));
  }

  function sanitizeInput(text, maxLen) {
    return String(text || '')
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen);
  }

  function formatTs(ts) {
    if (!ts) {
      return '-';
    }
    const date = new Date(Number(ts));
    if (Number.isNaN(date.getTime())) {
      return '-';
    }
    return date.toISOString();
  }

  async function safeSendMessage(chatId, text, options = {}) {
    try {
      await bot.sendMessage(chatId, text, options);
      return true;
    } catch (error) {
      return false;
    }
  }

  function isTerminalStatus(status) {
    return status === 'resolved' || status === 'rejected' || status === 'banned';
  }

  function canStartReportFlow(userId, report) {
    if (report.reporter_id !== userId) {
      return { ok: false, reason: 'owner_mismatch' };
    }

    if (report.status !== 'pending_evidence' && !isTerminalStatus(report.status)) {
      return { ok: false, reason: 'not_editable' };
    }

    if (isTerminalStatus(report.status)) {
      return { ok: false, reason: 'already_closed' };
    }

    return { ok: true };
  }

  function getReportDetailText(report) {
    return [
      `Report ID: ${report.report_id}`,
      `Status: ${report.status}`,
      `Reporter ID: ${report.reporter_id}`,
      `Reported User ID: ${report.reported_user_id}`,
      `Violation: ${report.violation_type || '-'}`,
      `Description: ${report.description || '-'}`,
      `Created At: ${formatTs(report.created_at)}`,
      `Submitted At: ${formatTs(report.submitted_at)}`,
      `Claimed By: ${report.claimed_by_admin_id || '-'}`,
      `Claimed At: ${formatTs(report.claimed_at)}`,
      `Handled By: ${report.handled_by_admin_id || '-'}`,
      `Handled At: ${formatTs(report.handled_at)}`,
      `Admin Note: ${report.admin_note || '-'}`
    ].join('\n');
  }

  function listUnfinishedReports(limit = 30) {
    const pending = listReportsByStatus('pending_evidence', 1, limit).items;
    const active = listReportsByStatuses('submitted', 'under_review', 1, limit).items;
    return [...pending, ...active]
      .sort((a, b) => Number(a.created_at) - Number(b.created_at))
      .slice(0, limit);
  }

  function notifyAdminsNewReport() {
    const now = Date.now();
    if (now - runtimeState.lastAdminNotificationAt < config.ADMIN_NOTIFICATION_COOLDOWN_MS) {
      return;
    }

    runtimeState.lastAdminNotificationAt = now;
    for (const adminId of adminSet) {
      safeSendMessage(adminId, config.MESSAGES.adminNewReportNotification);
    }
  }

  function hasAdminAccessToFinalize(report, adminId) {
    if (!report.claimed_by_admin_id) {
      return isSuperAdmin(adminId);
    }

    if (Number(report.claimed_by_admin_id) === Number(adminId)) {
      return true;
    }

    return isSuperAdmin(adminId);
  }

  async function banUserInMainScope(userId, reason, adminId = 0) {
    const uid = Number(userId);
    const safeReason = sanitizeInput(reason, config.MAX_ADMIN_NOTE_LENGTH) || 'Pelanggaran aturan.';

    banUser(uid, adminId, safeReason);
    updateUserStatus(uid, 'banned');
    clearWaitingUser(uid);

    const partnerId = getPartner(uid);
    if (partnerId) {
      removeChatPair(uid);

      await safeSendMessage(partnerId, 'Partner dihentikan karena pelanggaran aturan.');

      if (!isUserBanned(partnerId)) {
        updateUserStatus(partnerId, 'idle');
      }
    }

    await safeSendMessage(uid, `${config.MESSAGES.banned}\nAlasan: ${safeReason}`);
  }

  function runSafely(handler) {
    return async (...args) => {
      try {
        await handler(...args);
      } catch (error) {
        const msg = args[0];
        if (msg?.chat?.id) {
          await safeSendMessage(msg.chat.id, 'Terjadi kesalahan sistem report. Coba lagi nanti.');
        }
      }
    };
  }

  bot.onText(/^\/start(?:@\w+)?(?:\s+(.+))?$/i, runSafely(async (msg, match) => {
    if (!msg.from) {
      return;
    }

    const userId = Number(msg.from.id);
    const payload = (match?.[1] || '').trim();

    if (!payload || !payload.startsWith('report_')) {
      await safeSendMessage(
        msg.chat.id,
        [
          'Bot Report Management.',
          'Masuk dari link /report di bot utama untuk melanjutkan laporan.',
          'Perintah tambahan:',
          '/mystatus - lihat status laporan Anda'
        ].join('\n')
      );
      return;
    }

    const reportId = payload.slice('report_'.length).trim();
    const report = getReport(reportId);
    if (!report) {
      await safeSendMessage(msg.chat.id, 'Report ID tidak valid atau tidak ditemukan.');
      return;
    }

    const canStart = canStartReportFlow(userId, report);
    if (!canStart.ok) {
      if (canStart.reason === 'owner_mismatch') {
        await safeSendMessage(msg.chat.id, 'Report ID ini bukan milik Anda.');
      } else if (canStart.reason === 'already_closed') {
        await safeSendMessage(msg.chat.id, `Report ${reportId} sudah selesai dengan status: ${report.status}.`);
      } else if (canStart.reason === 'not_editable') {
        await safeSendMessage(msg.chat.id, `Report ${reportId} sudah masuk proses dengan status: ${report.status}.`);
      } else {
        await safeSendMessage(msg.chat.id, 'Anda masih punya report aktif lain yang belum selesai.');
      }
      return;
    }

    let step = 'awaiting_photo';
    if (report.evidence_photo_file_id && !report.description) {
      step = 'awaiting_description';
    } else if (report.evidence_photo_file_id && report.description && !report.violation_type) {
      step = 'awaiting_violation';
    }

    reportSteps.set(userId, {
      reportId,
      step
    });

    if (step === 'awaiting_photo') {
      await safeSendMessage(msg.chat.id, `Report ${reportId} aktif. Kirim screenshot bukti (foto).`);
      return;
    }

    if (step === 'awaiting_description') {
      await safeSendMessage(msg.chat.id, `Screenshot sudah ada. Kirim penjelasan singkat pelanggaran.`);
      return;
    }

    await safeSendMessage(
      msg.chat.id,
      [
        'Pilih jenis pelanggaran dengan kirim salah satu teks berikut:',
        ...config.REPORT_VIOLATION_TYPES.map((v) => `- ${v}`)
      ].join('\n')
    );
  }));

  bot.onText(/^\/mystatus(?:@\w+)?$/i, runSafely(async (msg) => {
    if (!msg.from) {
      return;
    }

    const userId = Number(msg.from.id);
    const mine = listReportsByReporter(userId, 1, 20);

    if (!mine.items.length) {
      await safeSendMessage(msg.chat.id, 'Anda belum memiliki report.');
      return;
    }

    const lines = mine.items.map((r) => `${r.report_id} | ${r.status} | ${formatTs(r.created_at)}`);
    await safeSendMessage(msg.chat.id, ['Status report Anda:', ...lines].join('\n'));
  }));

  bot.on('photo', runSafely(async (msg) => {
    if (!msg.from || !msg.photo || !msg.photo.length) {
      return;
    }

    const userId = Number(msg.from.id);
    const draft = reportSteps.get(userId);
    if (!draft || draft.step !== 'awaiting_photo') {
      return;
    }

    const report = getReport(draft.reportId);
    if (!report || report.reporter_id !== userId || report.status !== 'pending_evidence') {
      reportSteps.delete(userId);
      await safeSendMessage(msg.chat.id, 'Report tidak valid atau sudah tidak bisa diedit.');
      return;
    }

    const photo = msg.photo[msg.photo.length - 1];
    updateReportEvidence(draft.reportId, photo.file_id);

    draft.step = 'awaiting_description';
    reportSteps.set(userId, draft);

    await safeSendMessage(msg.chat.id, 'Screenshot diterima. Sekarang kirim penjelasan singkat pelanggaran.');
  }));

  bot.on('message', runSafely(async (msg) => {
    if (!msg.from || !msg.chat || msg.chat.type !== 'private') {
      return;
    }

    if (msg.text && msg.text.startsWith('/')) {
      return;
    }

    const userId = Number(msg.from.id);
    const draft = reportSteps.get(userId);
    if (!draft) {
      return;
    }

    const report = getReport(draft.reportId);
    if (!report || report.reporter_id !== userId) {
      reportSteps.delete(userId);
      await safeSendMessage(msg.chat.id, 'Sesi report tidak valid. Ulangi dari link report.');
      return;
    }

    if (draft.step === 'awaiting_description') {
      const description = sanitizeInput(msg.text || '', config.MAX_REPORT_DESCRIPTION_LENGTH);
      if (!description || description.length < 10) {
        await safeSendMessage(msg.chat.id, 'Penjelasan terlalu singkat. Minimal 10 karakter.');
        return;
      }

      updateReportDescription(draft.reportId, description);
      draft.step = 'awaiting_violation';
      reportSteps.set(userId, draft);

      await safeSendMessage(
        msg.chat.id,
        [
          'Pilih jenis pelanggaran (ketik persis salah satu):',
          ...config.REPORT_VIOLATION_TYPES.map((v) => `- ${v}`)
        ].join('\n')
      );
      return;
    }

    if (draft.step === 'awaiting_violation') {
      const rawType = sanitizeInput(msg.text || '', 100);
      const lowerInput = rawType.toLowerCase();
      const violationType = config.REPORT_VIOLATION_TYPES.find((v) => v.toLowerCase() === lowerInput);

      if (!violationType) {
        await safeSendMessage(msg.chat.id, 'Jenis pelanggaran tidak valid. Pilih dari daftar yang diberikan.');
        return;
      }

      const latestReport = getReport(draft.reportId);
      if (!latestReport || !latestReport.evidence_photo_file_id || !latestReport.description) {
        await safeSendMessage(msg.chat.id, 'Data report belum lengkap. Pastikan screenshot dan deskripsi sudah diisi.');
        return;
      }

      updateReportViolationType(draft.reportId, violationType);
      submitReport(draft.reportId);
      reportSteps.delete(userId);

      await safeSendMessage(
        msg.chat.id,
        `Report ${draft.reportId} berhasil disubmit. Admin akan meninjau laporan Anda.`
      );

      notifyAdminsNewReport();
    }
  }));

  bot.onText(/^\/admin(?:@\w+)?$/i, runSafely(async (msg) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const text = [
      'Admin Report Commands:',
      '/reports',
      '/nextreport',
      '/claim REPORT_ID',
      '/release REPORT_ID',
      '/resolve REPORT_ID catatan_admin',
      '/reject REPORT_ID alasan',
      '/banreported REPORT_ID alasan',
      '/banreporter REPORT_ID alasan',
      '/reportdetail REPORT_ID',
      '/myreports',
      '/reportstats'
    ].join('\n');

    await safeSendMessage(msg.chat.id, text);
  }));

  bot.onText(/^\/reports(?:@\w+)?$/i, runSafely(async (msg) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const items = listUnfinishedReports(30);
    if (!items.length) {
      await safeSendMessage(msg.chat.id, 'Tidak ada laporan aktif.');
      return;
    }

    const lines = items.map((r) => {
      const locker = r.claimed_by_admin_id;
      const lockText = locker ? `| locked:${locker}` : '';
      return `${r.report_id} | ${r.status} | ${r.violation_type || '-'} ${lockText}`;
    });

    await safeSendMessage(msg.chat.id, ['Daftar laporan belum selesai:', ...lines].join('\n'));
  }));

  bot.onText(/^\/nextreport(?:@\w+)?$/i, runSafely(async (msg) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const adminId = Number(msg.from.id);

    const selected = getNextSubmittedReport();

    if (!selected) {
      await safeSendMessage(msg.chat.id, 'Tidak ada report submitted yang tersedia sekarang.');
      return;
    }

    const claimed = dbClaimReport(selected.report_id, adminId);
    if (!claimed.ok) {
      if (claimed.reason === 'locked_by_other') {
        await safeSendMessage(msg.chat.id, 'Report sedang dikunci admin lain.');
      } else if (claimed.reason === 'pending_evidence') {
        await safeSendMessage(msg.chat.id, 'Report belum lengkap (pending_evidence).');
      } else {
        await safeSendMessage(msg.chat.id, 'Gagal claim report. Coba lagi.');
      }
      return;
    }

    logAdminAction(adminId, 'claim_report', null, selected.report_id, 'nextreport');

    const report = claimed.report || getReport(selected.report_id);

    await safeSendMessage(msg.chat.id, `Report diambil: ${report.report_id}\n\n${getReportDetailText(report)}`);
    if (report.evidence_photo_file_id) {
      await bot.sendPhoto(msg.chat.id, report.evidence_photo_file_id, {
        caption: `Evidence ${report.report_id}`
      });
    }
  }));

  bot.onText(/^\/claim(?:@\w+)?\s+([A-Za-z0-9_-]+)$/i, runSafely(async (msg, match) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const adminId = Number(msg.from.id);
    const reportId = match?.[1];
    const report = getReport(reportId);

    if (!report) {
      await safeSendMessage(msg.chat.id, 'Report tidak ditemukan.');
      return;
    }

    const result = dbClaimReport(report.report_id, adminId);
    if (!result.ok) {
      if (result.reason === 'locked_by_other') {
        await safeSendMessage(msg.chat.id, 'Report sedang dikunci admin lain.');
      } else if (result.reason === 'pending_evidence') {
        await safeSendMessage(msg.chat.id, 'Report belum lengkap (pending_evidence).');
      } else {
        await safeSendMessage(msg.chat.id, 'Report tidak bisa di-claim.');
      }
      return;
    }

    logAdminAction(adminId, 'claim_report', null, reportId, null);

    await safeSendMessage(msg.chat.id, `Report ${reportId} berhasil di-claim.`);
  }));

  bot.onText(/^\/release(?:@\w+)?\s+([A-Za-z0-9_-]+)$/i, runSafely(async (msg, match) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const adminId = Number(msg.from.id);
    const reportId = match?.[1];
    const report = getReport(reportId);

    if (!report) {
      await safeSendMessage(msg.chat.id, 'Report tidak ditemukan.');
      return;
    }

    if (!report.claimed_by_admin_id) {
      await safeSendMessage(msg.chat.id, 'Report ini tidak sedang dikunci admin mana pun.');
      return;
    }

    const result = dbReleaseReport(report.report_id, adminId, isSuperAdmin(adminId));
    if (!result.ok) {
      if (result.reason === 'locked_by_other') {
        await safeSendMessage(msg.chat.id, 'Anda tidak memegang report ini.');
      } else if (result.reason === 'already_closed') {
        await safeSendMessage(msg.chat.id, 'Report sudah selesai, tidak bisa di-release.');
      } else {
        await safeSendMessage(msg.chat.id, 'Report gagal di-release.');
      }
      return;
    }

    logAdminAction(adminId, 'release_report', null, reportId, null);

    await safeSendMessage(msg.chat.id, `Report ${reportId} sudah dilepas ke antrean.`);
  }));

  bot.onText(/^\/resolve(?:@\w+)?\s+([A-Za-z0-9_-]+)\s+([\s\S]+)$/i, runSafely(async (msg, match) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const adminId = Number(msg.from.id);
    const reportId = match?.[1];
    const note = sanitizeInput(match?.[2] || '', config.MAX_ADMIN_NOTE_LENGTH);
    const report = getReport(reportId);

    if (!report) {
      await safeSendMessage(msg.chat.id, 'Report tidak ditemukan.');
      return;
    }

    if (!note) {
      await safeSendMessage(msg.chat.id, 'Catatan admin wajib diisi.');
      return;
    }

    if (isTerminalStatus(report.status)) {
      await safeSendMessage(msg.chat.id, 'Report sudah selesai.');
      return;
    }

    if (!hasAdminAccessToFinalize(report, adminId)) {
      await safeSendMessage(msg.chat.id, 'Anda harus claim report dulu atau gunakan super admin.');
      return;
    }

    const result = dbResolveReport(report.report_id, adminId, note);
    if (!result.ok) {
      await safeSendMessage(msg.chat.id, 'Report gagal di-resolve.');
      return;
    }

    await safeSendMessage(result.report.reporter_id, `Update report ${reportId}: status sekarang resolved.`);
    logAdminAction(adminId, 'resolve_report', null, reportId, note);
    await safeSendMessage(msg.chat.id, `Report ${reportId} ditandai resolved.`);
  }));

  bot.onText(/^\/reject(?:@\w+)?\s+([A-Za-z0-9_-]+)\s+([\s\S]+)$/i, runSafely(async (msg, match) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const adminId = Number(msg.from.id);
    const reportId = match?.[1];
    const reason = sanitizeInput(match?.[2] || '', config.MAX_ADMIN_NOTE_LENGTH);
    const report = getReport(reportId);

    if (!report) {
      await safeSendMessage(msg.chat.id, 'Report tidak ditemukan.');
      return;
    }

    if (!reason) {
      await safeSendMessage(msg.chat.id, 'Alasan reject wajib diisi.');
      return;
    }

    if (isTerminalStatus(report.status)) {
      await safeSendMessage(msg.chat.id, 'Report sudah selesai.');
      return;
    }

    if (!hasAdminAccessToFinalize(report, adminId)) {
      await safeSendMessage(msg.chat.id, 'Anda harus claim report dulu atau gunakan super admin.');
      return;
    }

    const result = dbRejectReport(report.report_id, adminId, reason);
    if (!result.ok) {
      await safeSendMessage(msg.chat.id, 'Report gagal di-reject.');
      return;
    }

    await safeSendMessage(result.report.reporter_id, `Update report ${reportId}: status sekarang rejected.`);
    logAdminAction(adminId, 'reject_report', null, reportId, reason);
    await safeSendMessage(msg.chat.id, `Report ${reportId} ditolak.`);
  }));

  bot.onText(/^\/banreported(?:@\w+)?\s+([A-Za-z0-9_-]+)\s+([\s\S]+)$/i, runSafely(async (msg, match) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const adminId = Number(msg.from.id);
    const reportId = match?.[1];
    const reason = sanitizeInput(match?.[2] || '', config.MAX_ADMIN_NOTE_LENGTH);
    const report = getReport(reportId);

    if (!report) {
      await safeSendMessage(msg.chat.id, 'Report tidak ditemukan.');
      return;
    }

    if (!reason) {
      await safeSendMessage(msg.chat.id, 'Alasan ban wajib diisi.');
      return;
    }

    if (isTerminalStatus(report.status)) {
      await safeSendMessage(msg.chat.id, 'Report sudah selesai.');
      return;
    }

    if (!hasAdminAccessToFinalize(report, adminId)) {
      await safeSendMessage(msg.chat.id, 'Anda harus claim report dulu atau gunakan super admin.');
      return;
    }

    await banUserInMainScope(report.reported_user_id, reason, adminId);
    const marked = markReportBanned(report.report_id, adminId, `Reported user banned: ${reason}`);
    if (marked.ok) {
      await safeSendMessage(marked.report.reporter_id, `Update report ${reportId}: status sekarang banned.`);
    }

    logAdminAction(adminId, 'ban_reported_user', report.reported_user_id, reportId, reason);

    await safeSendMessage(msg.chat.id, `User terlapor (${report.reported_user_id}) diban via report ${reportId}.`);
  }));

  bot.onText(/^\/banreporter(?:@\w+)?\s+([A-Za-z0-9_-]+)\s+([\s\S]+)$/i, runSafely(async (msg, match) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const adminId = Number(msg.from.id);
    const reportId = match?.[1];
    const reason = sanitizeInput(match?.[2] || '', config.MAX_ADMIN_NOTE_LENGTH);
    const report = getReport(reportId);

    if (!report) {
      await safeSendMessage(msg.chat.id, 'Report tidak ditemukan.');
      return;
    }

    if (!reason) {
      await safeSendMessage(msg.chat.id, 'Alasan ban wajib diisi.');
      return;
    }

    if (isTerminalStatus(report.status)) {
      await safeSendMessage(msg.chat.id, 'Report sudah selesai.');
      return;
    }

    if (!hasAdminAccessToFinalize(report, adminId)) {
      await safeSendMessage(msg.chat.id, 'Anda harus claim report dulu atau gunakan super admin.');
      return;
    }

    await banUserInMainScope(report.reporter_id, reason, adminId);
    const marked = markReportBanned(report.report_id, adminId, `Reporter banned: ${reason}`);
    if (marked.ok) {
      await safeSendMessage(marked.report.reporter_id, `Update report ${reportId}: status sekarang banned.`);
    }

    logAdminAction(adminId, 'ban_reporter_user', report.reporter_id, reportId, reason);

    await safeSendMessage(msg.chat.id, `Reporter (${report.reporter_id}) diban via report ${reportId}.`);
  }));

  bot.onText(/^\/reportdetail(?:@\w+)?\s+([A-Za-z0-9_-]+)$/i, runSafely(async (msg, match) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const reportId = match?.[1];
    const report = getReport(reportId);
    if (!report) {
      await safeSendMessage(msg.chat.id, 'Report tidak ditemukan.');
      return;
    }

    await safeSendMessage(msg.chat.id, getReportDetailText(report));

    if (report.evidence_photo_file_id) {
      await bot.sendPhoto(msg.chat.id, report.evidence_photo_file_id, {
        caption: `Evidence ${report.report_id}`
      });
    }
  }));

  bot.onText(/^\/myreports(?:@\w+)?$/i, runSafely(async (msg) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const adminId = Number(msg.from.id);
    const mine = listClaimedReportsByAdmin(adminId, 1, 20);

    if (!mine.items.length) {
      await safeSendMessage(msg.chat.id, 'Anda belum memegang report apa pun.');
      return;
    }

    const lines = mine.items.map((r) => `${r.report_id} | ${r.status} | ${r.violation_type || '-'}`);

    await safeSendMessage(msg.chat.id, ['Report yang Anda pegang:', ...lines].join('\n'));
  }));

  bot.onText(/^\/reportstats(?:@\w+)?$/i, runSafely(async (msg) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const stats = countReportsByStatus();
    const total =
      (stats.pending_evidence || 0) +
      (stats.submitted || 0) +
      (stats.under_review || 0) +
      (stats.resolved || 0) +
      (stats.rejected || 0) +
      (stats.banned || 0);

    const text = [
      'Report Stats:',
      `Total laporan: ${total}`,
      `pending_evidence: ${stats.pending_evidence}`,
      `submitted: ${stats.submitted}`,
      `under_review: ${stats.under_review}`,
      `resolved: ${stats.resolved}`,
      `rejected: ${stats.rejected}`,
      `banned: ${stats.banned}`
    ].join('\n');

    await safeSendMessage(msg.chat.id, text);
  }));

  bot.on('polling_error', (error) => {
    const message = error?.message || 'Unknown polling error';
    console.error('[ReportBot] Polling error:', message);
  });

  console.log('[ReportBot] started.');

  return {
    bot,
    isAdmin,
    isSuperAdmin
  };
}

module.exports = {
  startReportBot
};

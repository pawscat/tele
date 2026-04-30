'use strict';

const path = require('path');
const Database = require('better-sqlite3');
const config = require('./config');

const DAY_MS = 24 * 60 * 60 * 1000;

const dbFile = path.resolve(__dirname, config.DB_FILE || 'bot_data.sqlite');
const db = new Database(dbFile);

db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('temp_store = MEMORY');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  user_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'idle',
  joined_at INTEGER NOT NULL,
  last_active INTEGER NOT NULL,
  is_banned INTEGER NOT NULL DEFAULT 0,
  banned_at INTEGER,
  banned_by INTEGER,
  ban_reason TEXT
);

CREATE TABLE IF NOT EXISTS active_chats (
  user_id INTEGER PRIMARY KEY,
  partner_id INTEGER NOT NULL,
  started_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS waiting_queue (
  user_id INTEGER PRIMARY KEY,
  queued_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reports (
  report_id TEXT PRIMARY KEY,
  reporter_id INTEGER NOT NULL,
  reported_user_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  violation_type TEXT,
  evidence_photo_file_id TEXT,
  description TEXT,
  created_at INTEGER NOT NULL,
  submitted_at INTEGER,
  claimed_by_admin_id INTEGER,
  claimed_at INTEGER,
  handled_by_admin_id INTEGER,
  handled_at INTEGER,
  admin_note TEXT
);

CREATE TABLE IF NOT EXISTS report_rate_limits (
  user_id INTEGER PRIMARY KEY,
  last_report_at INTEGER,
  report_count_24h INTEGER NOT NULL DEFAULT 0,
  window_start_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id INTEGER NOT NULL,
  action_type TEXT NOT NULL,
  target_user_id INTEGER,
  report_id TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS broadcast_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id INTEGER NOT NULL,
  message TEXT NOT NULL,
  total_target INTEGER NOT NULL,
  success_count INTEGER NOT NULL,
  fail_count INTEGER NOT NULL,
  skipped_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);
CREATE INDEX IF NOT EXISTS idx_users_last_active ON users(last_active);
CREATE INDEX IF NOT EXISTS idx_users_is_banned ON users(is_banned);

CREATE INDEX IF NOT EXISTS idx_waiting_queue_queued_at ON waiting_queue(queued_at);

CREATE INDEX IF NOT EXISTS idx_active_chats_partner_id ON active_chats(partner_id);

CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status);
CREATE INDEX IF NOT EXISTS idx_reports_reporter_id ON reports(reporter_id);
CREATE INDEX IF NOT EXISTS idx_reports_reported_user_id ON reports(reported_user_id);
CREATE INDEX IF NOT EXISTS idx_reports_created_at ON reports(created_at);
CREATE INDEX IF NOT EXISTS idx_reports_claimed_by_admin_id ON reports(claimed_by_admin_id);

CREATE INDEX IF NOT EXISTS idx_admin_actions_admin_id ON admin_actions(admin_id);
CREATE INDEX IF NOT EXISTS idx_admin_actions_created_at ON admin_actions(created_at);
`);

const stmt = {
  upsertUser: db.prepare(`
    INSERT INTO users (user_id, status, joined_at, last_active)
    VALUES (?, 'idle', ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      last_active = excluded.last_active
  `),
  getUser: db.prepare('SELECT * FROM users WHERE user_id = ?'),
  updateUserStatus: db.prepare('UPDATE users SET status = ? WHERE user_id = ?'),
  updateLastActive: db.prepare('UPDATE users SET last_active = ? WHERE user_id = ?'),

  countUsers: db.prepare('SELECT COUNT(*) AS total FROM users'),
  listUsers: db.prepare(`
    SELECT user_id, status, joined_at, last_active, is_banned, banned_at, banned_by, ban_reason
    FROM users
    ORDER BY joined_at ASC
    LIMIT ? OFFSET ?
  `),
  countActiveUsers: db.prepare('SELECT COUNT(*) AS total FROM users WHERE last_active >= ?'),
  listActiveUsers: db.prepare(`
    SELECT user_id, status, joined_at, last_active, is_banned
    FROM users
    WHERE last_active >= ?
    ORDER BY last_active DESC
    LIMIT ? OFFSET ?
  `),
  countWaitingUsers: db.prepare('SELECT COUNT(*) AS total FROM waiting_queue'),
  listWaitingUsers: db.prepare(`
    SELECT w.user_id, w.queued_at, u.status, u.last_active, u.is_banned
    FROM waiting_queue w
    JOIN users u ON u.user_id = w.user_id
    ORDER BY w.queued_at ASC
    LIMIT ? OFFSET ?
  `),
  countChattingUsers: db.prepare("SELECT COUNT(*) AS total FROM users WHERE status = 'chatting'"),
  listChattingUsers: db.prepare(`
    SELECT user_id, status, last_active
    FROM users
    WHERE status = 'chatting'
    ORDER BY last_active DESC
    LIMIT ? OFFSET ?
  `),

  getStatsBase: db.prepare(`
    SELECT
      COUNT(*) AS total_users,
      SUM(CASE WHEN last_active >= ? THEN 1 ELSE 0 END) AS total_online,
      SUM(CASE WHEN status = 'idle' THEN 1 ELSE 0 END) AS total_idle,
      SUM(CASE WHEN status = 'waiting' THEN 1 ELSE 0 END) AS total_waiting,
      SUM(CASE WHEN status = 'chatting' THEN 1 ELSE 0 END) AS total_chatting,
      SUM(CASE WHEN is_banned = 1 THEN 1 ELSE 0 END) AS total_banned
    FROM users
  `),
  countActiveChatsRaw: db.prepare('SELECT COUNT(*) AS total FROM active_chats'),
  countWaitingQueue: db.prepare('SELECT COUNT(*) AS total FROM waiting_queue'),
  countActiveReportSessions: db.prepare(`
    SELECT COUNT(*) AS total
    FROM reports
    WHERE status IN ('pending_evidence', 'submitted', 'under_review')
  `),

  banUser: db.prepare(`
    UPDATE users
    SET
      status = 'banned',
      is_banned = 1,
      banned_at = ?,
      banned_by = ?,
      ban_reason = ?,
      last_active = ?
    WHERE user_id = ?
  `),
  unbanUser: db.prepare(`
    UPDATE users
    SET
      status = 'idle',
      is_banned = 0,
      banned_at = NULL,
      banned_by = NULL,
      ban_reason = NULL,
      last_active = ?
    WHERE user_id = ?
  `),
  isUserBanned: db.prepare('SELECT is_banned FROM users WHERE user_id = ?'),
  countBannedUsers: db.prepare('SELECT COUNT(*) AS total FROM users WHERE is_banned = 1'),
  listBannedUsers: db.prepare(`
    SELECT user_id, banned_at, banned_by, ban_reason
    FROM users
    WHERE is_banned = 1
    ORDER BY banned_at DESC
    LIMIT ? OFFSET ?
  `),

  userWaitingFlag: db.prepare('SELECT 1 AS yes FROM waiting_queue WHERE user_id = ? LIMIT 1'),
  userPartner: db.prepare('SELECT partner_id FROM active_chats WHERE user_id = ? LIMIT 1'),
  countReportsByUser: db.prepare('SELECT COUNT(*) AS total FROM reports WHERE reporter_id = ?'),
  countReportsAgainstUser: db.prepare('SELECT COUNT(*) AS total FROM reports WHERE reported_user_id = ?'),

  addToWaitingQueue: db.prepare('INSERT OR IGNORE INTO waiting_queue (user_id, queued_at) VALUES (?, ?)'),
  removeFromWaitingQueue: db.prepare('DELETE FROM waiting_queue WHERE user_id = ?'),
  getNextWaitingUser: db.prepare(`
    SELECT w.user_id
    FROM waiting_queue w
    JOIN users u ON u.user_id = w.user_id
    LEFT JOIN active_chats c ON c.user_id = w.user_id
    WHERE
      w.user_id != ?
      AND u.is_banned = 0
      AND u.status = 'waiting'
      AND c.user_id IS NULL
    ORDER BY w.queued_at ASC
    LIMIT 1
  `),

  upsertChatPair: db.prepare(`
    INSERT INTO active_chats (user_id, partner_id, started_at)
    VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      partner_id = excluded.partner_id,
      started_at = excluded.started_at
  `),
  getPartner: db.prepare('SELECT partner_id FROM active_chats WHERE user_id = ?'),
  removeActiveChatByUser: db.prepare('DELETE FROM active_chats WHERE user_id = ?'),
  countChatPairs: db.prepare('SELECT CAST(COUNT(*) / 2 AS INTEGER) AS total FROM active_chats'),
  countChatPairsRows: db.prepare('SELECT COUNT(*) AS total FROM active_chats WHERE user_id < partner_id'),
  listChatPairs: db.prepare(`
    SELECT user_id, partner_id, started_at
    FROM active_chats
    WHERE user_id < partner_id
    ORDER BY started_at DESC
    LIMIT ? OFFSET ?
  `),

  createReport: db.prepare(`
    INSERT INTO reports (
      report_id,
      reporter_id,
      reported_user_id,
      status,
      created_at
    ) VALUES (?, ?, ?, 'pending_evidence', ?)
  `),
  getReport: db.prepare('SELECT * FROM reports WHERE report_id = ?'),
  updateReportEvidence: db.prepare('UPDATE reports SET evidence_photo_file_id = ? WHERE report_id = ?'),
  updateReportDescription: db.prepare('UPDATE reports SET description = ? WHERE report_id = ?'),
  updateReportViolationType: db.prepare('UPDATE reports SET violation_type = ? WHERE report_id = ?'),
  submitReport: db.prepare(`
    UPDATE reports
    SET status = 'submitted', submitted_at = ?
    WHERE report_id = ?
  `),

  countReportsByStatus: db.prepare('SELECT COUNT(*) AS total FROM reports WHERE status = ?'),
  listReportsByStatus: db.prepare(`
    SELECT * FROM reports
    WHERE status = ?
    ORDER BY created_at ASC
    LIMIT ? OFFSET ?
  `),
  countReportsByReporter: db.prepare('SELECT COUNT(*) AS total FROM reports WHERE reporter_id = ?'),
  listReportsByReporter: db.prepare(`
    SELECT * FROM reports
    WHERE reporter_id = ?
    ORDER BY created_at DESC
    LIMIT ? OFFSET ?
  `),
  countReportsByClaimedAdmin: db.prepare(`
    SELECT COUNT(*) AS total
    FROM reports
    WHERE claimed_by_admin_id = ? AND status = 'under_review'
  `),
  listReportsByClaimedAdmin: db.prepare(`
    SELECT *
    FROM reports
    WHERE claimed_by_admin_id = ? AND status = 'under_review'
    ORDER BY claimed_at DESC
    LIMIT ? OFFSET ?
  `),
  countReportsByStatuses: db.prepare(`
    SELECT COUNT(*) AS total FROM reports
    WHERE status IN (${['?', '?'].join(',')})
  `),
  listReportsByStatuses: db.prepare(`
    SELECT * FROM reports
    WHERE status IN (${['?', '?'].join(',')})
    ORDER BY created_at ASC
    LIMIT ? OFFSET ?
  `),
  getNextSubmittedReport: db.prepare(`
    SELECT * FROM reports
    WHERE status = 'submitted'
    ORDER BY COALESCE(submitted_at, created_at) ASC
    LIMIT 1
  `),
  updateReportClaim: db.prepare(`
    UPDATE reports
    SET
      status = 'under_review',
      claimed_by_admin_id = ?,
      claimed_at = ?
    WHERE report_id = ?
  `),
  releaseReportClaim: db.prepare(`
    UPDATE reports
    SET
      status = 'submitted',
      claimed_by_admin_id = NULL,
      claimed_at = NULL
    WHERE report_id = ?
  `),
  resolveReport: db.prepare(`
    UPDATE reports
    SET
      status = 'resolved',
      handled_by_admin_id = ?,
      handled_at = ?,
      admin_note = ?
    WHERE report_id = ?
  `),
  rejectReport: db.prepare(`
    UPDATE reports
    SET
      status = 'rejected',
      handled_by_admin_id = ?,
      handled_at = ?,
      admin_note = ?
    WHERE report_id = ?
  `),
  markReportBanned: db.prepare(`
    UPDATE reports
    SET
      status = 'banned',
      handled_by_admin_id = ?,
      handled_at = ?,
      admin_note = ?
    WHERE report_id = ?
  `),
  groupedReportStatus: db.prepare('SELECT status, COUNT(*) AS total FROM reports GROUP BY status'),
  countOpenReportsByUser: db.prepare(`
    SELECT COUNT(*) AS total
    FROM reports
    WHERE reporter_id = ?
      AND status IN ('pending_evidence', 'submitted', 'under_review')
  `),

  getRateLimit: db.prepare('SELECT * FROM report_rate_limits WHERE user_id = ?'),
  createRateLimit: db.prepare(`
    INSERT INTO report_rate_limits (user_id, last_report_at, report_count_24h, window_start_at)
    VALUES (?, NULL, 0, ?)
    ON CONFLICT(user_id) DO NOTHING
  `),
  resetRateLimitWindow: db.prepare(`
    UPDATE report_rate_limits
    SET report_count_24h = 0, window_start_at = ?
    WHERE user_id = ?
  `),
  recordReportCreated: db.prepare(`
    UPDATE report_rate_limits
    SET
      last_report_at = ?,
      report_count_24h = report_count_24h + 1
    WHERE user_id = ?
  `),

  logAdminAction: db.prepare(`
    INSERT INTO admin_actions (
      admin_id,
      action_type,
      target_user_id,
      report_id,
      reason,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?)
  `),
  logBroadcast: db.prepare(`
    INSERT INTO broadcast_logs (
      admin_id,
      message,
      total_target,
      success_count,
      fail_count,
      skipped_count,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `),

  countNonBannedUsers: db.prepare('SELECT COUNT(*) AS total FROM users WHERE is_banned = 0'),
  listNonBannedUsers: db.prepare(`
    SELECT user_id
    FROM users
    WHERE is_banned = 0
    ORDER BY user_id ASC
    LIMIT ? OFFSET ?
  `)
};

function normalizePagination(page, limit) {
  const safeLimit = Math.max(1, Number(limit) || 20);
  const safePage = Math.max(1, Number(page) || 1);
  const offset = (safePage - 1) * safeLimit;
  return { safePage, safeLimit, offset };
}

function withPagination(rows, total, page, limit) {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  return {
    page,
    limit,
    total,
    totalPages,
    items: rows
  };
}

function upsertUser(userId) {
  const uid = Number(userId);
  const now = Date.now();
  stmt.upsertUser.run(uid, now, now);
  return getUser(uid);
}

function getUser(userId) {
  return stmt.getUser.get(Number(userId)) || null;
}

function updateUserStatus(userId, status) {
  stmt.updateUserStatus.run(String(status), Number(userId));
}

function updateLastActive(userId) {
  const uid = Number(userId);
  upsertUser(uid);
  stmt.updateLastActive.run(Date.now(), uid);
}

function listUsers(page, limit) {
  const { safePage, safeLimit, offset } = normalizePagination(page, limit);
  const total = stmt.countUsers.get().total;
  const rows = stmt.listUsers.all(safeLimit, offset);
  return withPagination(rows, total, safePage, safeLimit);
}

function listActiveUsers(activeWindowMs, page, limit) {
  const { safePage, safeLimit, offset } = normalizePagination(page, limit);
  const cutoff = Date.now() - Math.max(0, Number(activeWindowMs) || 0);
  const total = stmt.countActiveUsers.get(cutoff).total;
  const rows = stmt.listActiveUsers.all(cutoff, safeLimit, offset);
  return withPagination(rows, total, safePage, safeLimit);
}

function listWaitingUsers(page, limit) {
  const { safePage, safeLimit, offset } = normalizePagination(page, limit);
  const total = stmt.countWaitingUsers.get().total;
  const rows = stmt.listWaitingUsers.all(safeLimit, offset);
  return withPagination(rows, total, safePage, safeLimit);
}

function listChattingUsers(page, limit) {
  const { safePage, safeLimit, offset } = normalizePagination(page, limit);
  const total = stmt.countChattingUsers.get().total;
  const rows = stmt.listChattingUsers.all(safeLimit, offset);
  return withPagination(rows, total, safePage, safeLimit);
}

function getUserStats(activeWindowMs) {
  const cutoff = Date.now() - Math.max(0, Number(activeWindowMs) || 0);
  const base = stmt.getStatsBase.get(cutoff) || {};
  const activeChatsRaw = stmt.countActiveChatsRaw.get().total || 0;
  const waitingQueueCount = stmt.countWaitingQueue.get().total || 0;
  const activeReportSessions = stmt.countActiveReportSessions.get().total || 0;

  return {
    totalUsers: base.total_users || 0,
    totalOnline: base.total_online || 0,
    totalIdle: base.total_idle || 0,
    totalWaiting: base.total_waiting || 0,
    totalChatting: base.total_chatting || 0,
    totalBanned: base.total_banned || 0,
    totalActiveChats: Math.floor(activeChatsRaw / 2),
    totalWaitingQueue: waitingQueueCount,
    totalActiveReportSessions: activeReportSessions
  };
}

function banUser(userId, adminId, reason) {
  const uid = Number(userId);
  upsertUser(uid);
  const now = Date.now();
  const safeReason = reason ? String(reason) : null;
  stmt.banUser.run(now, adminId != null ? Number(adminId) : null, safeReason, now, uid);
}

function unbanUser(userId) {
  const uid = Number(userId);
  upsertUser(uid);
  stmt.unbanUser.run(Date.now(), uid);
}

function isUserBanned(userId) {
  const row = stmt.isUserBanned.get(Number(userId));
  return Boolean(row && row.is_banned === 1);
}

function getBannedUsers(page, limit) {
  const { safePage, safeLimit, offset } = normalizePagination(page, limit);
  const total = stmt.countBannedUsers.get().total;
  const rows = stmt.listBannedUsers.all(safeLimit, offset);
  return withPagination(rows, total, safePage, safeLimit);
}

function getUserInfo(userId) {
  const uid = Number(userId);
  const user = getUser(uid);
  if (!user) {
    return null;
  }

  const waiting = Boolean(stmt.userWaitingFlag.get(uid));
  const partnerRow = stmt.userPartner.get(uid);
  const reportMade = stmt.countReportsByUser.get(uid).total || 0;
  const reportAgainst = stmt.countReportsAgainstUser.get(uid).total || 0;

  return {
    ...user,
    is_waiting: waiting,
    partner_id: partnerRow ? partnerRow.partner_id : null,
    total_reports_made: reportMade,
    total_reports_against: reportAgainst
  };
}

function addToWaitingQueue(userId) {
  const uid = Number(userId);
  upsertUser(uid);
  stmt.addToWaitingQueue.run(uid, Date.now());
}

function removeFromWaitingQueue(userId) {
  stmt.removeFromWaitingQueue.run(Number(userId));
}

const getNextWaitingUserTx = db.transaction((excludeUserId) => {
  const row = stmt.getNextWaitingUser.get(Number(excludeUserId));
  if (!row) {
    return null;
  }
  stmt.removeFromWaitingQueue.run(row.user_id);
  return Number(row.user_id);
});

function getNextWaitingUser(excludeUserId) {
  return getNextWaitingUserTx(Number(excludeUserId));
}

function countWaitingQueue() {
  return stmt.countWaitingQueue.get().total || 0;
}

function clearWaitingUser(userId) {
  removeFromWaitingQueue(userId);
}

const createChatPairTx = db.transaction((userA, userB) => {
  const a = Number(userA);
  const b = Number(userB);
  const now = Date.now();

  upsertUser(a);
  upsertUser(b);

  stmt.removeFromWaitingQueue.run(a);
  stmt.removeFromWaitingQueue.run(b);

  stmt.upsertChatPair.run(a, b, now);
  stmt.upsertChatPair.run(b, a, now);

  stmt.updateUserStatus.run('chatting', a);
  stmt.updateUserStatus.run('chatting', b);
  stmt.updateLastActive.run(now, a);
  stmt.updateLastActive.run(now, b);

  return true;
});

function createChatPair(userA, userB) {
  return createChatPairTx(userA, userB);
}

function getPartner(userId) {
  const row = stmt.getPartner.get(Number(userId));
  return row ? Number(row.partner_id) : null;
}

const removeChatPairTx = db.transaction((userId) => {
  const uid = Number(userId);
  const row = stmt.getPartner.get(uid);
  stmt.removeActiveChatByUser.run(uid);

  if (row && row.partner_id != null) {
    stmt.removeActiveChatByUser.run(Number(row.partner_id));
    return Number(row.partner_id);
  }

  return null;
});

function removeChatPair(userId) {
  return removeChatPairTx(userId);
}

function countActiveChats() {
  return stmt.countChatPairs.get().total || 0;
}

function listChatPairs(page, limit) {
  const { safePage, safeLimit, offset } = normalizePagination(page, limit);
  const total = stmt.countChatPairsRows.get().total;
  const rows = stmt.listChatPairs.all(safeLimit, offset);
  return withPagination(rows, total, safePage, safeLimit);
}

function createReport(reportId, reporterId, reportedUserId) {
  const rid = String(reportId);
  const reporter = Number(reporterId);
  const reported = Number(reportedUserId);
  upsertUser(reporter);
  upsertUser(reported);
  stmt.createReport.run(rid, reporter, reported, Date.now());
  return getReport(rid);
}

function getReport(reportId) {
  return stmt.getReport.get(String(reportId)) || null;
}

function updateReportEvidence(reportId, fileId) {
  stmt.updateReportEvidence.run(String(fileId), String(reportId));
}

function updateReportDescription(reportId, description) {
  stmt.updateReportDescription.run(String(description), String(reportId));
}

function updateReportViolationType(reportId, violationType) {
  stmt.updateReportViolationType.run(String(violationType), String(reportId));
}

function submitReport(reportId) {
  stmt.submitReport.run(Date.now(), String(reportId));
}

function listReportsByStatus(status, page, limit) {
  const { safePage, safeLimit, offset } = normalizePagination(page, limit);
  const statusText = String(status);
  const total = stmt.countReportsByStatus.get(statusText).total;
  const rows = stmt.listReportsByStatus.all(statusText, safeLimit, offset);
  return withPagination(rows, total, safePage, safeLimit);
}

function listReportsByReporter(reporterId, page, limit) {
  const { safePage, safeLimit, offset } = normalizePagination(page, limit);
  const rid = Number(reporterId);
  const total = stmt.countReportsByReporter.get(rid).total;
  const rows = stmt.listReportsByReporter.all(rid, safeLimit, offset);
  return withPagination(rows, total, safePage, safeLimit);
}

function listClaimedReportsByAdmin(adminId, page, limit) {
  const { safePage, safeLimit, offset } = normalizePagination(page, limit);
  const aid = Number(adminId);
  const total = stmt.countReportsByClaimedAdmin.get(aid).total;
  const rows = stmt.listReportsByClaimedAdmin.all(aid, safeLimit, offset);
  return withPagination(rows, total, safePage, safeLimit);
}

function listReportsByStatuses(statusA, statusB, page, limit) {
  const { safePage, safeLimit, offset } = normalizePagination(page, limit);
  const first = String(statusA);
  const second = String(statusB);
  const total = stmt.countReportsByStatuses.get(first, second).total;
  const rows = stmt.listReportsByStatuses.all(first, second, safeLimit, offset);
  return withPagination(rows, total, safePage, safeLimit);
}

function getNextSubmittedReport() {
  return stmt.getNextSubmittedReport.get() || null;
}

function isTerminalReportStatus(status) {
  return status === 'resolved' || status === 'rejected' || status === 'banned';
}

const claimReportTx = db.transaction((reportId, adminId) => {
  const rid = String(reportId);
  const aid = Number(adminId);
  const report = stmt.getReport.get(rid);
  if (!report) {
    return { ok: false, reason: 'not_found' };
  }

  if (isTerminalReportStatus(report.status)) {
    return { ok: false, reason: 'already_closed' };
  }

  if (report.status === 'pending_evidence') {
    return { ok: false, reason: 'pending_evidence' };
  }

  if (report.status === 'under_review' && report.claimed_by_admin_id && report.claimed_by_admin_id !== aid) {
    return { ok: false, reason: 'locked_by_other' };
  }

  if (report.status !== 'submitted' && report.status !== 'under_review') {
    return { ok: false, reason: 'invalid_status' };
  }

  stmt.updateReportClaim.run(aid, Date.now(), rid);
  return { ok: true, report: stmt.getReport.get(rid) };
});

function claimReport(reportId, adminId) {
  return claimReportTx(reportId, adminId);
}

const releaseReportTx = db.transaction((reportId, adminId, isSuperAdmin) => {
  const rid = String(reportId);
  const aid = Number(adminId);
  const report = stmt.getReport.get(rid);

  if (!report) {
    return { ok: false, reason: 'not_found' };
  }

  if (isTerminalReportStatus(report.status)) {
    return { ok: false, reason: 'already_closed' };
  }

  if (!isSuperAdmin && report.claimed_by_admin_id && report.claimed_by_admin_id !== aid) {
    return { ok: false, reason: 'locked_by_other' };
  }

  stmt.releaseReportClaim.run(rid);
  return { ok: true, report: stmt.getReport.get(rid) };
});

function releaseReport(reportId, adminId, isSuperAdmin) {
  return releaseReportTx(reportId, adminId, Boolean(isSuperAdmin));
}

function resolveReport(reportId, adminId, note) {
  const rid = String(reportId);
  const report = getReport(rid);
  if (!report) {
    return { ok: false, reason: 'not_found' };
  }
  if (isTerminalReportStatus(report.status)) {
    return { ok: false, reason: 'already_closed' };
  }

  stmt.resolveReport.run(Number(adminId), Date.now(), String(note), rid);
  return { ok: true, report: getReport(rid) };
}

function rejectReport(reportId, adminId, reason) {
  const rid = String(reportId);
  const report = getReport(rid);
  if (!report) {
    return { ok: false, reason: 'not_found' };
  }
  if (isTerminalReportStatus(report.status)) {
    return { ok: false, reason: 'already_closed' };
  }

  stmt.rejectReport.run(Number(adminId), Date.now(), String(reason), rid);
  return { ok: true, report: getReport(rid) };
}

function markReportBanned(reportId, adminId, reason) {
  const rid = String(reportId);
  const report = getReport(rid);
  if (!report) {
    return { ok: false, reason: 'not_found' };
  }
  if (isTerminalReportStatus(report.status)) {
    return { ok: false, reason: 'already_closed' };
  }

  stmt.markReportBanned.run(Number(adminId), Date.now(), String(reason), rid);
  return { ok: true, report: getReport(rid) };
}

function countReportsByStatus() {
  const rows = stmt.groupedReportStatus.all();
  const output = {
    pending_evidence: 0,
    submitted: 0,
    under_review: 0,
    resolved: 0,
    rejected: 0,
    banned: 0
  };

  for (const row of rows) {
    if (output[row.status] !== undefined) {
      output[row.status] = row.total;
    }
  }

  return output;
}

function countReportsByUser(userId) {
  return stmt.countReportsByUser.get(Number(userId)).total || 0;
}

function countReportsAgainstUser(userId) {
  return stmt.countReportsAgainstUser.get(Number(userId)).total || 0;
}

function resetReportWindowIfNeeded(userId) {
  const uid = Number(userId);
  const now = Date.now();

  stmt.createRateLimit.run(uid, now);

  let row = stmt.getRateLimit.get(uid);
  if (!row) {
    row = {
      user_id: uid,
      last_report_at: null,
      report_count_24h: 0,
      window_start_at: now
    };
  }

  if (now - row.window_start_at >= DAY_MS) {
    stmt.resetRateLimitWindow.run(now, uid);
    row = stmt.getRateLimit.get(uid);
  }

  return row;
}

function canCreateReport(userId) {
  const uid = Number(userId);
  const now = Date.now();
  const limiter = resetReportWindowIfNeeded(uid);

  if (limiter.report_count_24h >= config.REPORT_LIMIT_PER_DAY) {
    return { ok: false, reason: 'daily_limit' };
  }

  if (limiter.last_report_at && now - limiter.last_report_at < config.REPORT_COOLDOWN_MS) {
    return { ok: false, reason: 'cooldown' };
  }

  const activeOpen = stmt.countOpenReportsByUser.get(uid).total || 0;
  if (activeOpen > 0) {
    return { ok: false, reason: 'active_report' };
  }

  return { ok: true };
}

function recordReportCreated(userId) {
  const uid = Number(userId);
  resetReportWindowIfNeeded(uid);
  stmt.recordReportCreated.run(Date.now(), uid);
}

function logAdminAction(adminId, actionType, targetUserId, reportId, reason) {
  stmt.logAdminAction.run(
    Number(adminId),
    String(actionType),
    targetUserId != null ? Number(targetUserId) : null,
    reportId != null ? String(reportId) : null,
    reason != null ? String(reason) : null,
    Date.now()
  );
}

function logBroadcast(adminId, message, totalTarget, success, fail, skipped) {
  stmt.logBroadcast.run(
    Number(adminId),
    String(message),
    Number(totalTarget),
    Number(success),
    Number(fail),
    Number(skipped),
    Date.now()
  );
}

function listBroadcastTargets(page, limit) {
  const { safePage, safeLimit, offset } = normalizePagination(page, limit);
  const total = stmt.countNonBannedUsers.get().total;
  const rows = stmt.listNonBannedUsers.all(safeLimit, offset);
  return withPagination(rows, total, safePage, safeLimit);
}

function closeDatabase() {
  db.close();
}

module.exports = {
  db,
  upsertUser,
  getUser,
  updateUserStatus,
  updateLastActive,
  listUsers,
  listActiveUsers,
  listWaitingUsers,
  listChattingUsers,
  getUserStats,
  banUser,
  unbanUser,
  isUserBanned,
  getBannedUsers,
  getUserInfo,
  addToWaitingQueue,
  removeFromWaitingQueue,
  getNextWaitingUser,
  countWaitingQueue,
  clearWaitingUser,
  createChatPair,
  getPartner,
  removeChatPair,
  countActiveChats,
  listChatPairs,
  createReport,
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
  claimReport,
  releaseReport,
  resolveReport,
  rejectReport,
  markReportBanned,
  countReportsByStatus,
  countReportsByUser,
  countReportsAgainstUser,
  canCreateReport,
  recordReportCreated,
  resetReportWindowIfNeeded,
  logAdminAction,
  logBroadcast,
  listBroadcastTargets,
  closeDatabase
};

'use strict';

const TelegramBot = require('node-telegram-bot-api');
const config = require('./config');
const store = require('./sharedStore');
const database = require('./database');

const {
  messageRateLimits,
  runtimeState,
  generateReportId
} = store;

const {
  upsertUser,
  getUser,
  updateUserStatus,
  updateLastActive,
  listUsers,
  listActiveUsers,
  listWaitingUsers,
  getUserStats,
  banUser,
  unbanUser,
  isUserBanned,
  getBannedUsers,
  getUserInfo,
  addToWaitingQueue,
  getNextWaitingUser,
  clearWaitingUser,
  createChatPair,
  getPartner,
  removeChatPair,
  listChatPairs,
  createReport,
  getReport,
  countReportsByStatus,
  countReportsByUser,
  countReportsAgainstUser,
  canCreateReport,
  recordReportCreated,
  logAdminAction,
  logBroadcast,
  listBroadcastTargets
} = database;

function startMainBot() {
  if (!config.MAIN_BOT_TOKEN || config.MAIN_BOT_TOKEN.includes('ISI_TOKEN')) {
    throw new Error('MAIN_BOT_TOKEN belum diisi di config.js');
  }

  const bot = new TelegramBot(config.MAIN_BOT_TOKEN, { polling: true });
  const rateLimits = messageRateLimits;

  const adminSet = new Set([...config.ADMIN_IDS, ...config.SUPER_ADMIN_IDS].map(Number));
  const superAdminSet = new Set(config.SUPER_ADMIN_IDS.map(Number));

  function isAdmin(userId) {
    return adminSet.has(Number(userId));
  }

  function isSuperAdmin(userId) {
    return superAdminSet.has(Number(userId));
  }

  function normalizeStatus(status) {
    if (status === 'waiting' || status === 'chatting' || status === 'banned') {
      return status;
    }
    return 'idle';
  }

  function getUserStatus(userId) {
    const user = getUser(Number(userId));
    if (!user) {
      return 'idle';
    }
    if (user.is_banned === 1) {
      return 'banned';
    }
    return normalizeStatus(user.status);
  }

  function isBanned(userId) {
    const uid = Number(userId);
    return isUserBanned(uid) || getUserStatus(uid) === 'banned';
  }

  function setUserState(userId, state) {
    const uid = Number(userId);
    const normalized = normalizeStatus(state);
    upsertUser(uid);

    if (normalized !== 'banned' && isUserBanned(uid)) {
      return;
    }

    updateUserStatus(uid, normalized);
    updateLastActive(uid);
  }

  function touchUser(userId) {
    const uid = Number(userId);
    upsertUser(uid);
    updateLastActive(uid);

    if (isUserBanned(uid) && getUserStatus(uid) !== 'banned') {
      updateUserStatus(uid, 'banned');
    }
  }

  function sanitizeInput(text, maxLen) {
    return String(text || '')
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen);
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  function formatTs(ms) {
    if (!ms) {
      return '-';
    }
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) {
      return '-';
    }
    return date.toISOString();
  }

  function parsePage(pageRaw) {
    const page = Number(pageRaw);
    if (!Number.isInteger(page) || page < 1) {
      return 1;
    }
    return page;
  }

  function paginate(items, page, pageSize) {
    if (!items.length) {
      return {
        totalItems: 0,
        totalPages: 1,
        page: 1,
        items: []
      };
    }

    const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
    const safePage = Math.min(Math.max(page, 1), totalPages);
    const start = (safePage - 1) * pageSize;

    return {
      totalItems: items.length,
      totalPages,
      page: safePage,
      items: items.slice(start, start + pageSize)
    };
  }

  function getWaitingUserIds() {
    const page = listWaitingUsers(1, 100000);
    return page.items
      .filter((row) => Number(row.is_banned) !== 1 && normalizeStatus(row.status) === 'waiting')
      .map((row) => Number(row.user_id));
  }

  function getActiveChatPairs() {
    const page = listChatPairs(1, 100000);
    return page.items.map((row) => [Number(row.user_id), Number(row.partner_id)]);
  }

  function countActiveReportSessions() {
    const byStatus = countReportsByStatus();
    return (byStatus.pending_evidence || 0) + (byStatus.submitted || 0) + (byStatus.under_review || 0);
  }

  function countReportsCreatedBy(userId) {
    return countReportsByUser(Number(userId));
  }

  function countReportsAgainst(userId) {
    return countReportsAgainstUser(Number(userId));
  }

  async function safeSendMessage(chatId, text, options = {}) {
    try {
      await bot.sendMessage(chatId, text, options);
      return true;
    } catch (error) {
      return false;
    }
  }

  async function safeCopyMessage(toChatId, fromChatId, messageId) {
    try {
      await bot.copyMessage(toChatId, fromChatId, messageId);
      return true;
    } catch (error) {
      return false;
    }
  }

  async function enforceBanState(userId, options = {}) {
    const uid = Number(userId);
    const {
      notifySelf = false,
      selfChatId = uid,
      partnerText = 'Partner dihentikan karena pelanggaran aturan.'
    } = options;

    clearWaitingUser(uid);
    setUserState(uid, 'banned');

    if (getPartner(uid)) {
      await stopChat(uid, {
        notifySelf: false,
        notifyPartner: true,
        partnerText
      });
    }

    if (notifySelf) {
      await safeSendMessage(selfChatId, config.MESSAGES.banned);
    }
  }

  async function banUserByAdmin(targetUserId, adminId, reason) {
    const uid = Number(targetUserId);
    const cleanedReason = sanitizeInput(reason, config.MAX_ADMIN_NOTE_LENGTH) || 'Pelanggaran aturan.';
    banUser(uid, adminId, cleanedReason);
    logAdminAction(adminId, 'ban_user', uid, null, cleanedReason);

    await enforceBanState(uid, {
      notifySelf: false,
      partnerText: 'Partner dihentikan karena pelanggaran aturan.'
    });

    await safeSendMessage(uid, `${config.MESSAGES.banned}\nAlasan: ${cleanedReason}`);
  }

  function checkRateLimit(userId) {
    const uid = Number(userId);
    const now = Date.now();
    const windowMs = config.USER_MESSAGE_RATE_LIMIT.windowMs;
    const maxMessages = config.USER_MESSAGE_RATE_LIMIT.maxMessages;
    const entry = rateLimits.get(uid);

    if (!entry || now - entry.windowStart > windowMs) {
      rateLimits.set(uid, { windowStart: now, count: 1 });
      return true;
    }

    if (entry.count >= maxMessages) {
      return false;
    }

    entry.count += 1;
    rateLimits.set(uid, entry);
    return true;
  }

  function hasForwardableContent(msg) {
    return Boolean(
      msg.text ||
        msg.photo ||
        msg.video ||
        msg.voice ||
        msg.sticker ||
        msg.document ||
        msg.animation ||
        msg.audio ||
        msg.video_note
    );
  }

  async function stopChat(userId, options = {}) {
    const uid = Number(userId);
    const {
      notifySelf = true,
      selfText = config.MESSAGES.chatStopped,
      notifyPartner = true,
      partnerText = config.MESSAGES.partnerStopped
    } = options;

    clearWaitingUser(uid);
    const partnerId = removeChatPair(uid);

    if (getUserStatus(uid) !== 'banned') {
      setUserState(uid, 'idle');
    }

    if (partnerId) {
      if (getUserStatus(partnerId) !== 'banned') {
        setUserState(partnerId, 'idle');
      }
      if (notifyPartner) {
        await safeSendMessage(partnerId, partnerText);
      }
    }

    if (notifySelf) {
      await safeSendMessage(uid, selfText);
    }

    return partnerId;
  }

  async function findPartner(userId) {
    const uid = Number(userId);
    clearWaitingUser(uid);

    const partnerId = getNextWaitingUser(uid);

    if (!partnerId) {
      addToWaitingQueue(uid);
      setUserState(uid, 'waiting');
      await safeSendMessage(uid, config.MESSAGES.waiting);
      return;
    }

    createChatPair(uid, partnerId);
    setUserState(uid, 'chatting');
    setUserState(partnerId, 'chatting');

    await safeSendMessage(uid, config.MESSAGES.partnerFound);
    await safeSendMessage(partnerId, config.MESSAGES.partnerFound);
  }

  function createReportSession(reporterId, reportedUserId) {
    const reporter = Number(reporterId);
    const reported = Number(reportedUserId);
    const limiter = canCreateReport(reporter);
    if (!limiter.ok) {
      return limiter;
    }

    let reportId = generateReportId();
    while (getReport(reportId)) {
      reportId = generateReportId();
    }

    createReport(reportId, reporter, reported);
    recordReportCreated(reporter);

    return { ok: true, reportId };
  }

  async function forwardAnonymousMessage(msg) {
    const fromId = Number(msg.from.id);

    if (isBanned(fromId)) {
      await enforceBanState(fromId, {
        notifySelf: true,
        selfChatId: fromId
      });
      return;
    }

    const partnerId = getPartner(fromId);
    if (!partnerId) {
      return;
    }

    if (isBanned(partnerId)) {
      await stopChat(fromId, {
        notifySelf: false,
        notifyPartner: false
      });
      await safeSendMessage(fromId, 'Partner tidak tersedia lagi. Gunakan /search untuk mencari partner baru.');
      return;
    }

    if (!checkRateLimit(fromId)) {
      await safeSendMessage(fromId, config.MESSAGES.rateLimitedMessage);
      return;
    }

    if (!hasForwardableContent(msg)) {
      await safeSendMessage(fromId, config.MESSAGES.unsupportedMessage);
      return;
    }

    const sent = await safeCopyMessage(partnerId, msg.chat.id, msg.message_id);
    if (!sent) {
      await safeSendMessage(fromId, 'Pesan gagal diteruskan. Coba kirim ulang.');
    }
  }

  function runSafely(handler) {
    return async (...args) => {
      try {
        await handler(...args);
      } catch (error) {
        const msg = args[0];
        if (msg?.chat?.id) {
          await safeSendMessage(msg.chat.id, 'Terjadi kesalahan sistem. Coba lagi beberapa saat.');
        }
      }
    };
  }

  function getAdminCommandsHelp() {
    return [
      'Perintah admin:',
      `${config.ADMIN_COMMANDS.STATS}`,
      `${config.ADMIN_COMMANDS.USERS} [PAGE]`,
      `${config.ADMIN_COMMANDS.ACTIVE_USERS} [PAGE]`,
      `${config.ADMIN_COMMANDS.WAITING_USERS} [PAGE]`,
      `${config.ADMIN_COMMANDS.CHATTING_USERS} [PAGE]`,
      `${config.ADMIN_COMMANDS.BROADCAST} isi pesan`,
      `${config.ADMIN_COMMANDS.BAN} USER_ID alasan`,
      `${config.ADMIN_COMMANDS.UNBAN} USER_ID`,
      `${config.ADMIN_COMMANDS.BANNED} [PAGE]`,
      `${config.ADMIN_COMMANDS.USER_INFO} USER_ID`
    ].join('\n');
  }

  bot.onText(/^\/start(?:@\w+)?$/i, runSafely(async (msg) => {
    if (!msg.from) {
      return;
    }

    const userId = Number(msg.from.id);
    touchUser(userId);

    if (isBanned(userId)) {
      await enforceBanState(userId, {
        notifySelf: true,
        selfChatId: msg.chat.id
      });
      return;
    }

    let helpText = config.MESSAGES.help;
    if (isAdmin(userId)) {
      helpText = `${helpText}\n\n${getAdminCommandsHelp()}`;
    }

    await safeSendMessage(msg.chat.id, `${config.MESSAGES.start}\n\n${helpText}`);
  }));

  bot.onText(/^\/help(?:@\w+)?$/i, runSafely(async (msg) => {
    if (!msg.from) {
      return;
    }

    const userId = Number(msg.from.id);
    touchUser(userId);

    if (isBanned(userId)) {
      await enforceBanState(userId, {
        notifySelf: true,
        selfChatId: msg.chat.id
      });
      return;
    }

    let helpText = config.MESSAGES.help;
    if (isAdmin(userId)) {
      helpText = `${helpText}\n\n${getAdminCommandsHelp()}`;
    }

    await safeSendMessage(msg.chat.id, helpText);
  }));

  bot.onText(/^\/search(?:@\w+)?$/i, runSafely(async (msg) => {
    if (!msg.from) {
      return;
    }

    const userId = Number(msg.from.id);
    touchUser(userId);

    if (isBanned(userId)) {
      await enforceBanState(userId, {
        notifySelf: true,
        selfChatId: msg.chat.id
      });
      return;
    }

    if (getPartner(userId) || getUserStatus(userId) === 'chatting') {
      await safeSendMessage(msg.chat.id, 'Anda sedang chatting. Gunakan /next atau /stop.');
      return;
    }

    if (getUserStatus(userId) === 'waiting') {
      await safeSendMessage(msg.chat.id, config.MESSAGES.alreadyWaiting);
      return;
    }

    setUserState(userId, 'waiting');
    await findPartner(userId);
  }));

  bot.onText(/^\/stop(?:@\w+)?$/i, runSafely(async (msg) => {
    if (!msg.from) {
      return;
    }

    const userId = Number(msg.from.id);
    touchUser(userId);

    if (isBanned(userId)) {
      await enforceBanState(userId, {
        notifySelf: true,
        selfChatId: msg.chat.id
      });
      return;
    }

    if (!getPartner(userId)) {
      clearWaitingUser(userId);
      setUserState(userId, 'idle');
      await safeSendMessage(msg.chat.id, config.MESSAGES.noActiveChat);
      return;
    }

    await stopChat(userId);
  }));

  bot.onText(/^\/next(?:@\w+)?$/i, runSafely(async (msg) => {
    if (!msg.from) {
      return;
    }

    const userId = Number(msg.from.id);
    touchUser(userId);

    if (isBanned(userId)) {
      await enforceBanState(userId, {
        notifySelf: true,
        selfChatId: msg.chat.id
      });
      return;
    }

    if (getPartner(userId)) {
      await stopChat(userId, {
        notifySelf: false,
        notifyPartner: true,
        partnerText: 'Partner berpindah ke chat lain.'
      });
    } else {
      clearWaitingUser(userId);
      setUserState(userId, 'idle');
    }

    await safeSendMessage(msg.chat.id, 'Mencari partner baru...');
    setUserState(userId, 'waiting');
    await findPartner(userId);
  }));

  bot.onText(/^\/report(?:@\w+)?$/i, runSafely(async (msg) => {
    if (!msg.from) {
      return;
    }

    const userId = Number(msg.from.id);
    touchUser(userId);

    if (isBanned(userId)) {
      await enforceBanState(userId, {
        notifySelf: true,
        selfChatId: msg.chat.id
      });
      return;
    }

    const partnerId = getPartner(userId);
    if (!partnerId) {
      await safeSendMessage(msg.chat.id, config.MESSAGES.reportOnlyInChat);
      return;
    }

    const result = createReportSession(userId, partnerId);
    if (!result.ok) {
      if (result.reason === 'daily_limit') {
        await safeSendMessage(msg.chat.id, config.MESSAGES.reportLimitExceeded);
      } else if (result.reason === 'cooldown') {
        await safeSendMessage(msg.chat.id, config.MESSAGES.reportCooldown);
      } else {
        await safeSendMessage(msg.chat.id, config.MESSAGES.reportAlreadyActive);
      }
      return;
    }

    const reportLink = `https://t.me/${config.REPORT_BOT_USERNAME}?start=report_${result.reportId}`;
    const text = `${config.MESSAGES.reportCreated}\n${reportLink}\n\nReport ID: ${result.reportId}`;
    await safeSendMessage(msg.chat.id, text);
  }));

  bot.onText(/^\/stats(?:@\w+)?$/i, runSafely(async (msg) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const stats = getUserStats(config.ACTIVE_USER_WINDOW_MS);

    const text = [
      'Statistik Main Bot:',
      `- total user yang pernah menggunakan bot: ${stats.totalUsers}`,
      `- total user aktif / online: ${stats.totalOnline}`,
      `- total user sedang idle: ${stats.totalIdle}`,
      `- total user sedang waiting: ${stats.totalWaiting}`,
      `- total user sedang chatting: ${stats.totalChatting}`,
      `- total user banned: ${stats.totalBanned}`,
      `- total chat aktif: ${stats.totalActiveChats}`,
      `- total user di waiting queue: ${stats.totalWaitingQueue}`,
      `- total report session aktif: ${stats.totalActiveReportSessions}`
    ].join('\n');

    await safeSendMessage(msg.chat.id, text);
  }));

  bot.onText(/^\/users(?:@\w+)?(?:\s+(\d+))?$/i, runSafely(async (msg, match) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const page = parsePage(match?.[1]);
    const paged = listUsers(page, config.ADMIN_LIST_PAGE_SIZE);
    if (!paged.items.length) {
      await safeSendMessage(msg.chat.id, 'Belum ada user yang memakai bot.');
      return;
    }

    const lines = paged.items.map((user, idx) => {
      const uid = Number(user.user_id);
      const status = normalizeStatus(user.status);
      const lastActive = user.last_active;
      const joinedAt = user.joined_at;
      const banned = Number(user.is_banned) === 1 ? 'ya' : 'tidak';
      const number = (paged.page - 1) * config.ADMIN_LIST_PAGE_SIZE + idx + 1;
      return `${number}. ${uid} | status:${status} | last_active:${formatTs(lastActive)} | joined_at:${formatTs(joinedAt)} | banned:${banned}`;
    });

    const text = [
      `Users page ${paged.page}/${paged.totalPages} (total ${paged.totalItems})`,
      ...lines
    ].join('\n');

    await safeSendMessage(msg.chat.id, text);
  }));

  bot.onText(/^\/activeusers(?:@\w+)?(?:\s+(\d+))?$/i, runSafely(async (msg, match) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const page = parsePage(match?.[1]);
    const paged = listActiveUsers(config.ACTIVE_USER_WINDOW_MS, page, config.ADMIN_LIST_PAGE_SIZE);
    if (!paged.items.length) {
      await safeSendMessage(msg.chat.id, 'Tidak ada user aktif dalam window yang ditentukan.');
      return;
    }

    const lines = paged.items.map((user, idx) => {
      const uid = Number(user.user_id);
      const status = normalizeStatus(user.status);
      const lastActive = user.last_active;
      const number = (paged.page - 1) * config.ADMIN_LIST_PAGE_SIZE + idx + 1;
      return `${number}. ${uid} | status:${status} | last_active:${formatTs(lastActive)}`;
    });

    const text = [
      `Active users page ${paged.page}/${paged.totalPages} (window ${config.ACTIVE_USER_WINDOW_MS}ms, total ${paged.totalItems})`,
      ...lines
    ].join('\n');

    await safeSendMessage(msg.chat.id, text);
  }));

  bot.onText(/^\/waitingusers(?:@\w+)?(?:\s+(\d+))?$/i, runSafely(async (msg, match) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const page = parsePage(match?.[1]);
    const paged = listWaitingUsers(page, config.ADMIN_LIST_PAGE_SIZE);

    if (!paged.items.length) {
      await safeSendMessage(msg.chat.id, 'Tidak ada user yang sedang waiting.');
      return;
    }

    const lines = paged.items.map((item, idx) => {
      const uid = Number(item.user_id);
      const status = normalizeStatus(item.status);
      const lastActive = item.last_active;
      const number = (paged.page - 1) * config.ADMIN_LIST_PAGE_SIZE + idx + 1;
      return `${number}. ${uid} | status:${status} | last_active:${formatTs(lastActive)}`;
    });

    const text = [
      `Waiting users page ${paged.page}/${paged.totalPages} (total ${paged.totalItems})`,
      ...lines
    ].join('\n');

    await safeSendMessage(msg.chat.id, text);
  }));

  bot.onText(/^\/chattingusers(?:@\w+)?(?:\s+(\d+))?$/i, runSafely(async (msg, match) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const page = parsePage(match?.[1]);
    const paged = listChatPairs(page, config.ADMIN_LIST_PAGE_SIZE);

    if (!paged.items.length) {
      await safeSendMessage(msg.chat.id, 'Tidak ada pasangan chat aktif.');
      return;
    }

    const lines = paged.items.map((pair, idx) => {
      const number = (paged.page - 1) * config.ADMIN_LIST_PAGE_SIZE + idx + 1;
      return `Chat #${number}: ${pair.user_id} <-> ${pair.partner_id}`;
    });

    const text = [
      `Chatting users page ${paged.page}/${paged.totalPages} (total ${paged.totalItems})`,
      ...lines
    ].join('\n');

    await safeSendMessage(msg.chat.id, text);
  }));

  bot.onText(/^\/broadcast(?:@\w+)?(?:\s+([\s\S]+))?$/i, runSafely(async (msg, match) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const rawText = match?.[1] || '';
    const message = sanitizeInput(rawText, 1000);
    if (!message) {
      await safeSendMessage(msg.chat.id, 'Format: /broadcast isi pesan');
      return;
    }

    if (runtimeState.broadcastInProgress) {
      await safeSendMessage(msg.chat.id, 'Broadcast lain masih berjalan. Coba lagi setelah selesai.');
      return;
    }

    runtimeState.broadcastInProgress = true;

    let success = 0;
    let failed = 0;
    let skippedBanned = getUserStats(0).totalBanned;

    const pageSize = Math.max(1, config.ADMIN_LIST_PAGE_SIZE);
    let page = 1;
    let totalTarget = 0;

    try {
      while (true) {
        const chunk = listBroadcastTargets(page, pageSize);
        if (page === 1) {
          totalTarget = chunk.total;
        }

        if (!chunk.items.length) {
          break;
        }

        for (const row of chunk.items) {
          const uid = Number(row.user_id);
          try {
            const ok = await safeSendMessage(uid, `[Broadcast]\n${message}`);
            if (ok) {
              success += 1;
            } else {
              failed += 1;
            }
          } catch (error) {
            failed += 1;
          }

          if (config.BROADCAST_DELAY_MS > 0) {
            await sleep(config.BROADCAST_DELAY_MS);
          }
        }

        if (chunk.page >= chunk.totalPages) {
          break;
        }
        page += 1;
      }

      logBroadcast(msg.from.id, message, totalTarget, success, failed, skippedBanned);
      logAdminAction(msg.from.id, 'broadcast', null, null, message);
    } finally {
      runtimeState.broadcastInProgress = false;
    }

    await safeSendMessage(
      msg.chat.id,
      [
        'Broadcast selesai.',
        `Total target: ${totalTarget}`,
        `Berhasil: ${success}`,
        `Gagal: ${failed}`,
        `Dilewati (banned): ${skippedBanned}`
      ].join('\n')
    );
  }));

  bot.onText(/^\/ban(?:@\w+)?\s+(\d+)(?:\s+([\s\S]+))?$/i, runSafely(async (msg, match) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const adminId = Number(msg.from.id);
    const targetId = Number(match?.[1]);
    const reason = sanitizeInput(match?.[2] || 'Pelanggaran aturan.', config.MAX_ADMIN_NOTE_LENGTH);

    if (!Number.isInteger(targetId) || targetId <= 0) {
      await safeSendMessage(msg.chat.id, 'USER_ID tidak valid.');
      return;
    }

    if (targetId === adminId) {
      await safeSendMessage(msg.chat.id, 'Anda tidak bisa ban akun sendiri.');
      return;
    }

    if (isAdmin(targetId) && !isSuperAdmin(adminId)) {
      await safeSendMessage(msg.chat.id, 'Anda tidak bisa ban admin lain kecuali super admin.');
      return;
    }

    await banUserByAdmin(targetId, adminId, reason);
    await safeSendMessage(msg.chat.id, `User ${targetId} diban.`);
  }));

  bot.onText(/^\/unban(?:@\w+)?\s+(\d+)$/i, runSafely(async (msg, match) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const targetId = Number(match?.[1]);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      await safeSendMessage(msg.chat.id, 'USER_ID tidak valid.');
      return;
    }

    unbanUser(targetId);
    clearWaitingUser(targetId);
    logAdminAction(msg.from.id, 'unban_user', targetId, null, null);

    await safeSendMessage(targetId, config.MESSAGES.unbanned);
    await safeSendMessage(msg.chat.id, `User ${targetId} di-unban.`);
  }));

  bot.onText(/^\/banned(?:@\w+)?(?:\s+(\d+))?$/i, runSafely(async (msg, match) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const page = parsePage(match?.[1]);
    const paged = getBannedUsers(page, config.ADMIN_LIST_PAGE_SIZE);

    if (!paged.items.length) {
      await safeSendMessage(msg.chat.id, 'Belum ada user yang diban.');
      return;
    }

    const lines = paged.items.map((banData, idx) => {
      const number = (paged.page - 1) * config.ADMIN_LIST_PAGE_SIZE + idx + 1;
      return `${number}. ${banData.user_id} | banned_at:${formatTs(banData.banned_at)} | banned_by:${banData.banned_by || '-'} | reason:${banData.ban_reason || '-'}`;
    });

    const text = [
      `Banned users page ${paged.page}/${paged.totalPages} (total ${paged.totalItems})`,
      ...lines
    ].join('\n');

    await safeSendMessage(msg.chat.id, text);
  }));

  bot.onText(/^\/userinfo(?:@\w+)?\s+(\d+)$/i, runSafely(async (msg, match) => {
    if (!msg.from || !isAdmin(msg.from.id)) {
      if (msg.chat?.id) {
        await safeSendMessage(msg.chat.id, config.MESSAGES.adminOnly);
      }
      return;
    }

    const targetId = Number(match?.[1]);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      await safeSendMessage(msg.chat.id, 'USER_ID tidak valid.');
      return;
    }

    const user = getUserInfo(targetId);
    if (!user) {
      await safeSendMessage(msg.chat.id, 'User tidak ditemukan di database.');
      return;
    }

    const status = Number(user.is_banned) === 1 ? 'banned' : normalizeStatus(user.status);
    const joinedAt = user.joined_at || null;
    const lastActive = user.last_active || null;
    const inWaiting = Boolean(user.is_waiting);
    const inChatting = user.partner_id != null;
    const partnerId = inChatting ? user.partner_id : null;
    const totalReportMade = user.total_reports_made;
    const totalReportAgainst = user.total_reports_against;

    const text = [
      `User ID: ${targetId}`,
      `Status: ${status}`,
      `Joined At: ${formatTs(joinedAt)}`,
      `Last Active: ${formatTs(lastActive)}`,
      `Banned: ${Number(user.is_banned) === 1 ? 'ya' : 'tidak'}`,
      `Ban Reason: ${user.ban_reason || '-'}`,
      `Waiting Queue: ${inWaiting ? 'ya' : 'tidak'}`,
      `Sedang Chatting: ${inChatting ? 'ya' : 'tidak'}`,
      `Partner ID: ${inChatting ? partnerId : '-'}`,
      `Total Report Dibuat: ${totalReportMade}`,
      `Total Report Terhadap User: ${totalReportAgainst}`
    ].join('\n');

    await safeSendMessage(msg.chat.id, text);
  }));

  bot.on('message', runSafely(async (msg) => {
    if (!msg.from || !msg.chat || msg.chat.type !== 'private') {
      return;
    }

    const userId = Number(msg.from.id);
    touchUser(userId);

    if (msg.text && msg.text.startsWith('/')) {
      return;
    }

    await forwardAnonymousMessage(msg);
  }));

  bot.on('polling_error', (error) => {
    const message = error?.message || 'Unknown polling error';
    console.error('[MainBot] Polling error:', message);
  });

  console.log('[MainBot] started.');

  return {
    bot,
    isAdmin,
    isBanned,
    setUserState,
    findPartner,
    stopChat,
    forwardAnonymousMessage,
    createReportSession,
    checkRateLimit,
    safeSendMessage,
    safeCopyMessage
  };
}

module.exports = {
  startMainBot
};

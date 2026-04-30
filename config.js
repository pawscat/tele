'use strict';

module.exports = {
  MAIN_BOT_TOKEN: 'ISI_TOKEN_BOT_UTAMA',
  REPORT_BOT_TOKEN: 'ISI_TOKEN_BOT_REPORT',
  DB_FILE: 'bot_data.sqlite',
  MAIN_BOT_USERNAME: 'username_bot_utama',
  REPORT_BOT_USERNAME: 'username_bot_report',
  ADMIN_IDS: [123456789, 987654321, 111222333],
  SUPER_ADMIN_IDS: [123456789],
  BOT_NAME: 'Anonymous Chat Bot',
  REPORT_LIMIT_PER_DAY: 3,
  REPORT_COOLDOWN_MS: 60 * 1000,
  ADMIN_NOTIFICATION_COOLDOWN_MS: 5 * 60 * 1000,
  ACTIVE_USER_WINDOW_MS: 10 * 60 * 1000,
  ADMIN_LIST_PAGE_SIZE: 20,
  BROADCAST_DELAY_MS: 50,
  ADMIN_COMMANDS: {
    STATS: '/stats',
    USERS: '/users',
    ACTIVE_USERS: '/activeusers',
    WAITING_USERS: '/waitingusers',
    CHATTING_USERS: '/chattingusers',
    BROADCAST: '/broadcast',
    BAN: '/ban',
    UNBAN: '/unban',
    BANNED: '/banned',
    USER_INFO: '/userinfo'
  },
  USER_MESSAGE_RATE_LIMIT: {
    windowMs: 3000,
    maxMessages: 5
  },
  MAX_REPORT_DESCRIPTION_LENGTH: 700,
  MAX_ADMIN_NOTE_LENGTH: 500,
  REPORT_VIOLATION_TYPES: [
    'chat tidak senonoh',
    'pelecehan',
    'spam',
    'ancaman',
    'penipuan',
    'konten ilegal',
    'lainnya'
  ],
  MESSAGES: {
    banned: 'Akun kamu diblokir dari bot ini karena melanggar aturan.',
    unbanned: 'Akun kamu sudah dibuka kembali dan bisa menggunakan bot.',
    start: 'Selamat datang di Anonymous Chat Bot. Gunakan /search untuk mencari partner anonim.',
    help: [
      'Perintah user:',
      '/start - Mulai bot',
      '/search - Cari partner anonim',
      '/stop - Hentikan chat sekarang',
      '/next - Ganti partner',
      '/report - Laporkan partner aktif',
      '/help - Bantuan'
    ].join('\n'),
    alreadyWaiting: 'Anda sudah berada di antrean. Mohon tunggu partner.',
    waiting: 'Sedang mencari partner anonim...',
    partnerFound: 'Partner ditemukan. Chat dimulai secara anonim. Gunakan /stop atau /next kapan saja.',
    noActiveChat: 'Anda belum dalam chat aktif. Gunakan /search.',
    chatStopped: 'Chat dihentikan.',
    partnerStopped: 'Partner telah mengakhiri chat.',
    rateLimitedMessage: 'Terlalu cepat mengirim pesan. Coba beberapa detik lagi.',
    unsupportedMessage: 'Jenis pesan belum didukung. Kirim text/photo/video/voice/sticker/document/animation/audio/video note.',
    reportOnlyInChat: 'Anda hanya bisa report saat sedang chatting dengan partner.',
    reportCreated: 'Laporan dibuat. Lanjutkan di bot report melalui link berikut:',
    reportLimitExceeded: 'Batas laporan harian tercapai (maksimal 3 per 24 jam).',
    reportCooldown: 'Anda terlalu cepat membuat report. Tunggu minimal 60 detik antar report.',
    reportAlreadyActive: 'Anda masih punya laporan aktif. Selesaikan dulu sebelum membuat laporan baru.',
    adminOnly: 'Perintah ini hanya untuk admin.',
    adminNewReportNotification: 'Ada laporan baru masuk. Gunakan /nextreport untuk mengambil laporan.'
  }
};

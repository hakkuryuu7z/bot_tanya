require('dotenv').config();

// --- 1. Konfigurasi Database PostgreSQL (Connection Pool) ---
const dbConfig = {
    user: process.env.DB_USER || 'postgres',
    host: process.env.DB_HOST || 'localhost',
    database: process.env.DB_NAME || 'postgres',
    password: process.env.DB_PASSWORD || '',
    port: parseInt(process.env.DB_PORT, 10) || 5432,
    max: parseInt(process.env.DB_MAX, 10) || 10,
    idleTimeoutMillis: parseInt(process.env.DB_IDLE_TIMEOUT, 10) || 30000,
    connectionTimeoutMillis: parseInt(process.env.DB_CONNECTION_TIMEOUT, 10) || 10000,
};

// --- 2. Konfigurasi Bot WhatsApp ---
const TARGET_NUMBER = process.env.TARGET_NUMBER || '';
const INTERVAL_CEK_MENIT = parseInt(process.env.INTERVAL_CEK_MENIT, 10) || 5;

// --- 3. Konfigurasi CMS Stokpoin ---
const CMS_CONFIG = {
    baseUrl: process.env.CMS_BASE_URL || 'https://cms.stokpoin.com',
    email: process.env.CMS_EMAIL || '',
    password: process.env.CMS_PASSWORD || '',
    headless: process.env.CMS_HEADLESS !== 'false',
};

// --- 4. Whitelist Nomor Admin ---
const ADMIN_WHITELIST = process.env.ADMIN_WHITELIST
    ? process.env.ADMIN_WHITELIST.split(',').map((num) => num.trim()).filter(Boolean)
    : [];

// --- 5. Konfigurasi AI Assistant (Gemini) & Whitelist AI ---
const AI_WHITELIST = process.env.AI_WHITELIST
    ? process.env.AI_WHITELIST.split(',').map((num) => num.trim()).filter(Boolean)
    : [];

const AI_CONFIG = {
    enabled: process.env.AI_ENABLED !== 'false',
    apiKey: process.env.GEMINI_API_KEY || '',
    model: process.env.AI_MODEL || 'gemini-3.5-flash-lite',
    cooldownSeconds: parseInt(process.env.AI_COOLDOWN_SECONDS, 10) || 3,
};

module.exports = {
    dbConfig,
    TARGET_NUMBER,
    INTERVAL_CEK_MENIT,
    CMS_CONFIG,
    ADMIN_WHITELIST,
    AI_WHITELIST,
    AI_CONFIG,
};

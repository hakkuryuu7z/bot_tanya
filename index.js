const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const { Pool } = require('pg');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const { stokpoinService, formatPLU, isAdminUser } = require('./stokpoinService');
const { aiService } = require('./aiService');

// --- Penanganan Error Global (Mencegah bot crash / loop restart di PM2) ---
process.on('unhandledRejection', (reason, promise) => {
    console.error('⚠️ [Unhandled Rejection]:', reason);
});

process.on('uncaughtException', (err) => {
    console.error('❌ [Uncaught Exception]:', err);
});

// --- 1. Konfigurasi Database PostgreSQL (Connection Pool) ---
const { dbConfig, TARGET_NUMBER, INTERVAL_CEK_MENIT, AI_CONFIG, OWNER_WHATSAPP_ID } = require('./config');

const db = new Pool(dbConfig);

// Tangani error koneksi idle agar tidak memutus aplikasi
db.on('error', (err) => {
    console.error('⚠️ [PostgreSQL Pool Error]:', err.message);
});

// Koneksi ke Database
db.query('SELECT 1')
    .then(() => console.log('✅ Terhubung ke PostgreSQL (Connection Pool)'))
    .catch(err => console.error('❌ Gagal konek DB:', err.stack));

// --- 2. Konfigurasi Bot WhatsApp ---
const client = new Client({
    authStrategy: new LocalAuth(), // Menyimpan sesi agar tidak perlu scan QR ulang
    puppeteer: {
        headless: true,
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--no-first-run',
            '--no-zygote',
            '--disable-gpu',
            '--disable-background-networking',
            '--disable-extensions',
            '--mute-audio',
            '--disk-cache-size=1',
            '--media-cache-size=1',
        ],
    }
});


// Variabel memori agar tidak spam
let notifiedClosedCashiers = new Set();
let notifiedPBWithOngkir = new Set();
let notifiedMarmin = new Set();
let lastCheckDate = new Date().toISOString().split('T')[0]; // Format: YYYY-MM-DD

// --- Penyimpanan & Tracking Job Otomatis ---
const AUTO_OFF_FILE = path.join(__dirname, 'auto_off_plus.json');

function loadAutoOffPlus() {
    try {
        if (fs.existsSync(AUTO_OFF_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(AUTO_OFF_FILE, 'utf8'));
            if (Array.isArray(parsed)) {
                return parsed
                    .map(item => {
                        if (typeof item === 'string') {
                            const plu = formatPLU(item);
                            return plu ? { plu, deskripsi: '' } : null;
                        }
                        if (item && typeof item === 'object') {
                            const plu = formatPLU(item.plu);
                            return plu ? { plu, deskripsi: item.deskripsi || '' } : null;
                        }
                        return null;
                    })
                    .filter(Boolean);
            }
        }
    } catch (err) {
        console.error('⚠️ Gagal membaca auto_off_plus.json:', err.message);
    }
    return [];
}

function saveAutoOffPlus(list) {
    try {
        fs.writeFileSync(AUTO_OFF_FILE, JSON.stringify(list, null, 2), 'utf8');
    } catch (err) {
        console.error('⚠️ Gagal menyimpan auto_off_plus.json:', err.message);
    }
}

async function getStokpoinInfo(rawPlu) {
    const plu = formatPLU(rawPlu);
    if (!plu) return null;

    let deskripsi = '';
    try {
        const res = await stokpoinService.checkStatus(plu);
        if (res && res.found) {
            const isAktif = res.status.toLowerCase().includes('aktif') && !res.status.toLowerCase().includes('non');
            return {
                found: true,
                plu: res.plu || plu,
                deskripsi: (res.deskripsi || '-').trim(),
                qty: res.qty || '0',
                statusIcon: isAktif ? '🟢 AKTIF' : '🔴 NON-AKTIF',
            };
        }
        return {
            found: false,
            plu,
            deskripsi: '-',
            qty: '-',
            statusIcon: '⚠️ Tidak ada di CMS',
        };
    } catch (err) {
        console.warn(`[getStokpoinInfo ${plu}] Fallback DB:`, err.message);
        try {
            const dbRes = await db.query(
                'SELECT prd_deskripsipanjang FROM tbmaster_prodmast WHERE prd_prdcd = $1 LIMIT 1',
                [plu]
            );
            deskripsi = dbRes.rows[0]?.prd_deskripsipanjang?.trim() || '-';
        } catch {
            deskripsi = '-';
        }
        return {
            found: false,
            plu,
            deskripsi,
            qty: '-',
            statusIcon: '⚠️ Gagal cek CMS',
        };
    }
}

let autoOffPlus = loadAutoOffPlus();
const jobStats = {
    botStartedAt: null,
    lastIntervalRun: null,
    lastCronRun: null,
    lastAutoOffRun: null,
};

// Fungsi Format Rupiah Global
const formatRupiah = (angka) => {
    return new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 }).format(angka || 0);
};

const formatAngka = (angka) => {
    return new Intl.NumberFormat('id-ID').format(angka || 0);
};

// Fungsi Reset Memori Harian
function handleDailyReset() {
    const today = new Date().toISOString().split('T')[0];
    if (today !== lastCheckDate) {
        console.log(`--- Ganti Hari (${lastCheckDate} -> ${today}): Reset Memori Kasir ---`);
        notifiedClosedCashiers.clear();
        notifiedMarmin.clear();
        // Catatan: notifiedPBWithOngkir TIDAK di-clear harian agar PB pending bulan ini 
        // tidak dikirim berulang-ulang setiap berganti hari.
        lastCheckDate = today;
    }
}

// Generate QR Code di terminal
client.on('qr', (qr) => {
    qrcode.generate(qr, { small: true });
    console.log('Silakan scan QR Code di atas dengan WhatsApp Anda.');
});

// Event saat Sesi Berhasil Diautentikasi
client.on('authenticated', () => {
    console.log('✅ Sesi WhatsApp berhasil diautentikasi (Authenticated)!');
});

// Event saat Autentikasi Gagal
client.on('auth_failure', (msg) => {
    console.error('❌ Autentikasi WhatsApp gagal:', msg);
});

// Event saat WhatsApp Terputus
client.on('disconnected', (reason) => {
    console.warn(`⚠️ Sesi WhatsApp terputus (Disconnected). Alasan: ${reason}`);
});

// Event saat sinkronisasi / loading screen WhatsApp
client.on('loading_screen', (percent, message) => {
    console.log(`⏳ Loading screen WhatsApp: ${percent}% - ${message}`);
});

// Event saat perubahan state
client.on('change_state', (state) => {
    console.log(`ℹ️ State WhatsApp: ${state}`);
});

// Event saat Bot Ready
client.on('ready', () => {
    console.log('✅ Bot WhatsApp siap digunakan!');
    jobStats.botStartedAt = new Date();
    
    // Jalankan sekali saat baru nyala
    jobStats.lastIntervalRun = new Date();
    checkKasirClosing();
    checkPBWithOngkir();
    checkMarginMinusAuto();

    // Set interval loop untuk pengecekan background
    setInterval(() => {
        jobStats.lastIntervalRun = new Date();
        handleDailyReset(); // Cek ganti hari dulu
        checkKasirClosing();
        checkPBWithOngkir();
        checkMarginMinusAuto();
    }, INTERVAL_CEK_MENIT * 60 * 1000);

    console.log(`✅ Auto-cek Kasir, PB Ongkir, & Margin Minus diaktifkan (Setiap ${INTERVAL_CEK_MENIT} menit).`);

    cron.schedule('0 8,16 * * *', async () => {
        try {
            jobStats.lastCronRun = new Date();
            console.log('⏰ Menjalankan Cron: Cek Pending PB (Jam 8 Pagi & 4 Sore)');
            const msgStrAdt = await getPendingPBADTSPIMessage();
            if (msgStrAdt) {
                await client.sendMessage(TARGET_NUMBER, msgStrAdt.trim());
            }

            const msgStrKirim = await getPendingKirimMessage();
            if (msgStrKirim) {
                await client.sendMessage(TARGET_NUMBER, msgStrKirim.trim());
            }
        } catch (cronErr) {
            console.error('❌ Error saat menjalankan Cron Jam 8/16:', cronErr);
        }
    });
    console.log(`✅ Cron Cek Pending PB ADT & Kirim diaktifkan (Setiap Jam 08:00 dan 16:00).`);
});

// --- FUNGSI AUTO CEK KASIR CLOSING ---
async function checkKasirClosing() {
    try {
        const queryCekKasir = `
            SELECT SLS.STAT AS STATION,
                SLS.KASIR AS KASIR,
                USR.USERNAME AS NAMA,
                SLS.CUSTOMER AS CUSTOMER,
                SLS.STRUK AS STRUK,
                SLS.PRODUK AS PRODUK,
                SLS.GROSS AS GROSS,
                SLS.NETTO AS NETTO,
                SLS.HPP AS HPP,
                SLS.MARGIN AS MARGIN,
                CASE
                    WHEN SLS.STAT || '.' || SLS.KASIR IN (
                        SELECT JS_CASHIERSTATION || '.' || JS_CASHIERID
                        FROM (
                            SELECT JS_KODEIGR, JS_RECORDID, JS_CASHIERID, JS_CASHIERSTATION, JS_TRANSACTIONDATE, JS_CASHSTARTAMT, JS_TOTSALESAMT, JS_TOTCASHSALESAMT, JS_TOTCREDITSALESAMT, JS_TOTCC1AMT, JS_TOTCC2AMT, JS_TOTDEBITAMT, JS_TOTKMMAMT, JS_TOTVOUCHERQTY, JS_TOTVOUCHERAMT, JS_TOTREFUNDAMT, JS_TOTCASHREFUNDAMT, JS_TOTCREDITREFUNDAMT, JS_TOTCCREFUNDAMT, JS_FREQCASHDRAWL, JS_FREQCANCELTRANSACTION, JS_CASHDRAWALAMT, JS_CASHDRAWEROPENCNT, JS_TOTCASHADVANCEAMT, JS_TOTCHARGEAMT, JS_TOTREMAINVOUCHERVALUE, JS_RESETAMT, JS_CASHDRAWERSTART, JS_CASHDRAWEREND, JS_TOTCCADMFEE1, JS_TOTCCADMFEE2, JS_CREATE_BY, JS_CREATE_DT, JS_MODIFY_BY, JS_MODIFY_DT
                            FROM tbtr_jualsummary
                            WHERE DATE_TRUNC('day', js_transactiondate) = CURRENT_DATE 
                            AND js_cashdrawerend IS NULL
                        ) AS subquery
                    ) AND SLS.KASIR NOT IN ('IDM', 'OMI', 'BKL', 'ONL', 'ARE','SOS' )
                    THEN 'OPEN'
                    ELSE 'CLOSING'
                END AS STATUS
            FROM (
            SELECT DTL_STAT AS STAT,
                    DTL_KASIR AS KASIR,
                    COUNT(DISTINCT DTL_CUSNO) AS CUSTOMER,
                    COUNT(DISTINCT DTL_STRUK) AS STRUK,
                    COUNT(DISTINCT DTL_PRDCD_CTN) AS PRODUK,
                    TRUNC(SUM(DTL_GROSS)) AS GROSS,
                    TRUNC(SUM(DTL_NETTO)) AS NETTO,
                    TRUNC(SUM(DTL_HPP)) AS HPP,
                    TRUNC(SUM(DTL_MARGIN)) AS MARGIN
            FROM (
                SELECT dtl_rtype, dtl_tanggal, dtl_struk, dtl_stat, dtl_kasir, dtl_no_struk, dtl_seqno, dtl_prdcd_ctn, dtl_prdcd, dtl_nama_barang, dtl_unit, dtl_frac, dtl_tag, dtl_bkp,
                    CASE WHEN dtl_rtype = 'S' THEN dtl_qty_pcs ELSE dtl_qty_pcs * -1 END AS dtl_qty_pcs,
                    CASE WHEN dtl_rtype = 'S' THEN dtl_qty ELSE dtl_qty * -1 END AS dtl_qty,
                    dtl_harga_jual, dtl_diskon,
                    CASE WHEN dtl_rtype = 'S' THEN dtl_gross ELSE dtl_gross * -1 END AS dtl_gross,
                    CASE WHEN dtl_rtype = 'S' THEN dtl_netto ELSE dtl_netto * -1 END AS dtl_netto,
                    CASE WHEN dtl_rtype = 'S' THEN dtl_hpp ELSE dtl_hpp * -1 END AS dtl_hpp,
                    CASE WHEN dtl_rtype = 'S' THEN dtl_netto - dtl_hpp ELSE (dtl_netto - dtl_hpp) * -1 END AS dtl_margin,
                    dtl_k_div, dtl_k_dept, dtl_k_katb, dtl_cusno, dtl_namamember, dtl_memberkhusus, dtl_outlet, dtl_suboutlet,
                    CASE
                        WHEN dtl_memberkhusus = 'Y' THEN 1
                        WHEN dtl_memberkhusus IS NULL AND dtl_kasir <> 'IDM' AND dtl_kasir <> 'OMI' AND dtl_kasir <> 'BKL' THEN 2
                        ELSE 3
                    END AS dtl_tipemember
                FROM (
                    SELECT sls.trjd_transactiontype AS dtl_rtype, DATE_TRUNC('day', sls.trjd_transactiondate) AS dtl_tanggal, TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') || sls.trjd_cashierstation || sls.trjd_create_by || sls.trjd_transactionno || sls.trjd_transactiontype AS dtl_struk, sls.trjd_cashierstation AS dtl_stat, sls.trjd_create_by AS dtl_kasir, sls.trjd_transactionno AS dtl_no_struk, sls.trjd_seqno AS dtl_seqno, SUBSTR(sls.trjd_prdcd, 1, 6) || '0' AS dtl_prdcd_ctn, sls.trjd_prdcd AS dtl_prdcd, prd.prd_deskripsipanjang AS dtl_nama_barang, prd.prd_unit AS dtl_unit, prd.prd_frac AS dtl_frac, prd.prd_kodetag AS dtl_tag, sls.trjd_flagtax1 AS dtl_bkp, sls.trjd_quantity * prd.prd_frac AS dtl_qty_pcs, sls.trjd_quantity AS dtl_qty, sls.trjd_unitprice AS dtl_harga_jual, sls.trjd_discount AS dtl_diskon,
                        CASE WHEN TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') > '20230430' AND sls.trjd_flagtax2 = 'Y' AND sls.trjd_create_by IN ('IDM', 'ID1', 'ID2', 'OMI', 'BKL') THEN sls.trjd_nominalamt * 1.11 WHEN TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') BETWEEN '20220331' AND '20230430' AND sls.trjd_flagtax1 = 'Y' AND sls.trjd_create_by IN ('IDM', 'ID1', 'ID2', 'OMI', 'BKL') THEN sls.trjd_nominalamt * 1.11 WHEN sls.trjd_flagtax1 = 'Y' AND sls.trjd_create_by IN ('IDM', 'ID1', 'ID2', 'OMI', 'BKL') AND TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') <= '20220331' THEN sls.trjd_nominalamt * 11 / 10 ELSE sls.trjd_nominalamt END AS dtl_gross,
                        CASE WHEN sls.trjd_flagtax1 = 'Y' AND sls.trjd_create_by NOT IN ('IDM', 'ID1', 'ID2', 'OMI', 'BKL') AND TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') <= '20220331' THEN sls.trjd_nominalamt / 11 * 10 WHEN sls.trjd_flagtax2 = 'Y' AND sls.trjd_create_by NOT IN ('IDM', 'ID1', 'ID2', 'OMI', 'BKL') AND TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') > '20230430' THEN sls.trjd_nominalamt / 11.1 * 10 WHEN sls.trjd_flagtax1 = 'Y' AND sls.trjd_create_by NOT IN ('IDM', 'ID1', 'ID2', 'OMI', 'BKL') AND TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') BETWEEN '20220331' AND '20230430' THEN sls.trjd_nominalamt / 11.1 * 10 ELSE sls.trjd_nominalamt END AS dtl_netto,
                        CASE WHEN prd.prd_unit = 'KG' THEN sls.trjd_quantity * sls.trjd_baseprice / 1000 ELSE sls.trjd_quantity * sls.trjd_baseprice END AS dtl_hpp,
                        sls.trjd_divisioncode AS dtl_k_div, SUBSTR(sls.trjd_division, 1, 2) AS dtl_k_dept, SUBSTR(sls.trjd_division, 3, 2) AS dtl_k_katb, sls.trjd_cus_kodemember AS dtl_cusno, cus.cus_namamember AS dtl_namamember, cus.cus_flagmemberkhusus AS dtl_memberkhusus, cus.cus_kodeoutlet AS dtl_outlet, cus.cus_kodesuboutlet AS dtl_suboutlet
                    FROM (
                        SELECT DISTINCT trjd_recordid, trjd_transactiontype, trjd_transactiondate, trjd_cashierstation, trjd_create_by, trjd_transactionno, trjd_seqno, trjd_prdcd, trjd_flagtax1, trjd_flagtax2, trjd_quantity, trjd_unitprice, trjd_discount, trjd_nominalamt, trjd_baseprice, trjd_divisioncode, trjd_division, trjd_cus_kodemember
                        FROM (
                            SELECT trjd_recordid, trjd_transactiontype, trjd_transactiondate, trjd_cashierstation, trjd_create_by, trjd_transactionno, trjd_seqno, trjd_prdcd, trjd_flagtax1, trjd_flagtax2, trjd_quantity, trjd_unitprice, trjd_discount, trjd_nominalamt, trjd_baseprice, trjd_divisioncode, trjd_division, trjd_cus_kodemember
                            FROM tbtr_jualdetail WHERE DATE_TRUNC('day', trjd_transactiondate) = CURRENT_DATE AND trjd_recordid IS NULL
                            UNION ALL
                            SELECT trjd_recordid, trjd_transactiontype, trjd_transactiondate, trjd_cashierstation, trjd_create_by, trjd_transactionno, trjd_seqno, trjd_prdcd, trjd_flagtax1, trjd_flagtax2, trjd_quantity, trjd_unitprice, trjd_discount, trjd_nominalamt, trjd_baseprice, trjd_divisioncode, trjd_division, trjd_cus_kodemember
                            FROM tbtr_jualdetail_interface WHERE DATE_TRUNC('day', trjd_transactiondate) = CURRENT_DATE AND trjd_recordid IS NULL
                        ) AS livesls
                    ) AS sls
                    LEFT JOIN tbmaster_prodmast prd ON sls.trjd_prdcd = prd.prd_prdcd
                    LEFT JOIN tbmaster_customer cus ON sls.trjd_cus_kodemember = cus.cus_kodemember
                    WHERE sls.trjd_recordid IS NULL AND sls.trjd_quantity <> 0
                ) AS subquery
            ) AS subquery2
            GROUP BY DTL_STAT, DTL_KASIR
            ORDER BY DTL_STAT DESC, DTL_KASIR ASC
            ) AS SLS
            LEFT JOIN TBMASTER_USER USR ON SLS.KASIR = USR.USERID 
            ORDER BY STATUS DESC, STAT ASC;
        `;

        const res = await db.query(queryCekKasir);
        let newClosed = [];

        res.rows.forEach(row => {
            const identifier = `${row.station}-${row.kasir}`;
            if (row.status === 'CLOSING' && row.kasir !== 'ONL') {
                if (!notifiedClosedCashiers.has(identifier)) {
                    newClosed.push(row);
                    notifiedClosedCashiers.add(identifier);
                }
            }
        });

        if (newClosed.length > 0) {
            let msgStr = `🚨 *NOTIFIKASI KASIR CLOSING* 🚨\n`;
            msgStr += `Pukul: ${new Date().toLocaleTimeString('id-ID')}\n\n`;

            newClosed.forEach(c => {
                const namaKasir = c.nama ? c.nama.trim() : '-';
                msgStr += `✅ *Station: ${c.station} | Kasir: ${c.kasir}*\n`;
                msgStr += `👤 Nama: ${namaKasir}\n`;
                msgStr += `💵 Netto: ${formatRupiah(c.netto)}\n`;
                msgStr += `🧾 Struk: ${formatAngka(c.struk)} | Cust: ${formatAngka(c.customer)}\n\n`;
            });

            await client.sendMessage(TARGET_NUMBER, msgStr.trim());
            console.log(`Berhasil mengirim notif closing otomatis untuk ${newClosed.length} kasir.`);

            // --- AUTO-OFF PLU STOKPOIN SAAT KASIR CLOSING (.setoff) ---
            if (autoOffPlus.length > 0) {
                const targetPlus = [...autoOffPlus];
                let autoOffReport = `🤖 *AUTO-OFF PLU (TRIGGER KASIR CLOSING)*\n`;
                autoOffReport += `⏰ Pukul: ${new Date().toLocaleTimeString('id-ID')}\n\n`;

                for (const item of targetPlus) {
                    const plu = item.plu;
                    try {
                        const toggleRes = await stokpoinService.toggleStatus(plu, 'off');
                        const namaProduk = toggleRes.product?.deskripsi || item.deskripsi || '-';
                        if (toggleRes.alreadyInState) {
                            autoOffReport += `ℹ️ *${plu}* (${namaProduk}) — Sudah non-aktif\n`;
                        } else if (toggleRes.success) {
                            autoOffReport += `🔴 *${plu}* (${namaProduk}) — Berhasil di-OFF-kan\n`;
                        } else {
                            autoOffReport += `⚠️ *${plu}* (${namaProduk}) — ${toggleRes.message}\n`;
                        }
                    } catch (offErr) {
                        console.error(`[Auto-OFF Closing Error ${plu}]:`, offErr);
                        autoOffReport += `❌ *${plu}* — Gagal: ${offErr.message}\n`;
                    }
                }

                jobStats.lastAutoOffRun = new Date();
                await client.sendMessage(TARGET_NUMBER, autoOffReport.trim());
            }
        }
    } catch (err) {
        console.error('Error saat auto-cek Kasir Closing:', err);
    }
}

// --- FUNGSI AUTO CEK PB DENGAN ONGKIR ---
async function checkPBWithOngkir() {
    try {
        const queryOngkir = `
            SELECT
                obi_notrans AS NO_PB,
                obi_nopb AS NOPB,
                obi_kdmember AS MEMBER,
                cus_namamember AS NAMA,
                cus_pic_member AS MR,
                cus_alamatmember8 AS TUJUAN_KIRIM,
                TO_CHAR(obi_tglpb, 'YYYY-MM-DD') AS TGL_PB,
                obi_ekspedisi AS ONGKIR,
                obi_ttlorder + obi_ttlppn - obi_ttldiskon AS RP_PESANAN
            FROM
                tbtr_obi_h
            LEFT JOIN
                tbmaster_customer ON obi_kdmember = cus_kodemember AND cus_kodeigr = '2P'
            WHERE 
                obi_tglpb BETWEEN DATE_TRUNC('month', CURRENT_DATE) AND CURRENT_DATE
                AND obi_kdekspedisi IN ('Indopaket Mobil (Max 2 Ton)', 'Indopaket Motor (Max 25kg) NEXTDAY')
                AND obi_recid IS NULL
                AND obi_EKSPEDISI > '1'
            ORDER BY
                obi_tglpb ASC
        `;

        const res = await db.query(queryOngkir);
        let newPBFound = [];

        res.rows.forEach(row => {
            if (!notifiedPBWithOngkir.has(row.nopb)) {
                newPBFound.push(row);
                notifiedPBWithOngkir.add(row.nopb); // Tandai ke memori (gak akan dikirim ulang)
            }
        });

        if (newPBFound.length > 0) {
            let msgStr = `🚚 *ADA PB BARU DENGAN ONGKIR* 🚚\n`;
            msgStr += `Periode: Bulan Berjalan\n\n`;

            newPBFound.forEach(pb => {
                const picMR = pb.mr && pb.mr.trim() ? pb.mr.trim() : '-';
                msgStr += `📄 *No PB:* ${pb.nopb}\n`;
                msgStr += `📅 *Tgl PB:* ${pb.tgl_pb}\n`;
                msgStr += `👤 *Member:* ${pb.member} - ${pb.nama ? pb.nama.trim() : '-'}\n`;
                msgStr += `👤 *PIC/MR:* ${picMR}\n`;
                msgStr += `📍 *Tujuan:* ${pb.tujuan_kirim || '-'}\n`;
                msgStr += `💰 *Ongkir:* ${formatRupiah(pb.ongkir)}\n`;
                msgStr += `💵 *Total Pesanan:* ${formatRupiah(pb.rp_pesanan)}\n`;
                msgStr += `---------------------------\n`;
            });

            await client.sendMessage(TARGET_NUMBER, msgStr.trim());
            console.log(`✅ Berhasil mengirim notif ongkir untuk ${newPBFound.length} PB baru.`);
        }
    } catch (err) {
        console.error('❌ Error saat cek PB Ongkir:', err);
    }
}

// --- FUNGSI AUTO CEK MARGIN MINUS ---
async function checkMarginMinusAuto() {
    try {
        const queryMargin = `
                SELECT PRD_KODEDIVISI DIV,
                  PRD_PRDCD PLU,
                  PRD_DESKRIPSIPANJANG DESKRIPSI,
                  PRD_FRAC FRAC,
                  PRD_UNIT UNIT,
                  PRD_KODETAG TAG,
                  ST_SALDOAKHIR LPP,
                  PRD_HRGJUAL HRG,
                  PRMD_HRGJUAL HRG_P,
                  LCOST LCOST_PCS,
                  ACOST ACOST_PCS,
                  ACOST_INCLUDE A_COST_INC,
                  ROUND(MARGIN_A::numeric, 2) MARGIN,
                  ROUND(MARGIN_L::numeric, 2) MARGIN_LCOST,
                  ROUND(MARGIN_A_MD::numeric, 2) MARGIN_A_MD,
                  ROUND(MARGIN_L_MD::numeric, 2) MARGIN_L_MD
                FROM
                  (SELECT PRD_KODEDIVISI,
                    PRD_PRDCD,
                    PRD_DESKRIPSIPANJANG,
                    PRD_FRAC,
                    PRD_UNIT,
                    PRD_KODETAG,
                    ST_SALDOAKHIR,
                    PRD_HRGJUAL,
                    PRMD_HRGJUAL,
                    LCOST,
                    ACOST,
                    ACOST_INCLUDE,
                    MARGIN_A,
                    MARGIN_L,
                    
                        CASE
                          WHEN PRD_UNIT='KG'
                          THEN (((PRMD_HRGJUAL-(ST_AVGCOST*PRD_FRAC/1000))/PRMD_HRGJUAL)*100)
                          WHEN COALESCE(prd_flagbkp1,'T') ='Y' and COALESCE(prd_flagbkp2,'T') ='Y'
                          THEN (((PRMD_HRGJUAL/1.11)-(ST_AVGCOST*PRD_FRAC))/(PRMD_HRGJUAL/1.11)*100)
                          ELSE (((PRMD_HRGJUAL-(ST_AVGCOST*PRD_FRAC))/PRMD_HRGJUAL)*100)
                        END AS MARGIN_A_MD,
                    
                        CASE
                          WHEN PRD_UNIT='KG'
                          THEN (((PRMD_HRGJUAL-(ST_LASTCOST*PRD_FRAC/1000))/PRMD_HRGJUAL)*100)
                          WHEN COALESCE(prd_flagbkp1,'T') ='Y' and COALESCE(prd_flagbkp2,'T') ='Y'
                          THEN (((PRMD_HRGJUAL/1.11)-(ST_LASTCOST*PRD_FRAC))/(PRMD_HRGJUAL/1.11)*100)
                          ELSE (((PRMD_HRGJUAL-(ST_LASTCOST*PRD_FRAC))/PRMD_HRGJUAL)*100)
                        END AS MARGIN_L_MD FROM(SELECT PRD_KODEDIVISI,
                  PRD_PRDCD,
                  PRD_DESKRIPSIPANJANG,
                  PRD_FRAC,
                  PRD_UNIT,
                  PRD_KODETAG,
                  ST_SALDOAKHIR,
                  PRD_HRGJUAL,
                  ST_LASTCOST,prd_flagbkp2,prd_flagbkp1,ST_AVGCOST,
                  CASE
                    WHEN PRD_UNIT='KG'
                    THEN (ST_LASTCOST*PRD_FRAC)/1000
                    ELSE ST_LASTCOST *PRD_FRAC
                  END AS LCOST,
                  CASE
                    WHEN PRD_UNIT='KG'
                    THEN (ST_AVGCOST*PRD_FRAC)/1000
                    ELSE ST_AVGCOST *PRD_FRAC
                  END AS ACOST,
                  CASE
                    WHEN PRD_UNIT='KG'
                    THEN ((ST_AVGCOST*PRD_FRAC)/1000)*1.11
                    ELSE (ST_AVGCOST *PRD_FRAC)*1.11
                  END AS ACOST_INCLUDE,
                    
                        CASE
                          WHEN PRD_UNIT='KG'
                          THEN (((PRD_HRGJUAL-(ST_AVGCOST*PRD_FRAC/1000))/PRD_HRGJUAL)*100)
                          WHEN COALESCE(prd_flagbkp1,'T') ='Y' and COALESCE(prd_flagbkp2,'T') ='Y'
                          THEN (((PRD_HRGJUAL/1.11)-(ST_AVGCOST*PRD_FRAC))/(PRD_HRGJUAL/1.11)*100)
                          ELSE (((PRD_HRGJUAL-(ST_AVGCOST*PRD_FRAC))/PRD_HRGJUAL)*100)
                        END AS MARGIN_A,
                  
                        CASE
                          WHEN PRD_UNIT='KG'
                          THEN (((PRD_HRGJUAL-(ST_LASTCOST*PRD_FRAC/1000))/PRD_HRGJUAL)*100)
                          WHEN COALESCE(prd_flagbkp1,'T') ='Y' and COALESCE(prd_flagbkp2,'T') ='Y'
                          THEN (((PRD_HRGJUAL/1.11)-(ST_LASTCOST*PRD_FRAC))/(PRD_HRGJUAL/1.11)*100)
                          ELSE (((PRD_HRGJUAL-(ST_LASTCOST*PRD_FRAC))/PRD_HRGJUAL)*100)
                        END AS MARGIN_L
                  
                FROM
                (SELECT SUBSTR(PRD_PRDCD,1,6)
                  ||0 PLU,
                  PRD_PRDCD,
                  PRD_KODEDIVISI,
                  PRD_KODEDEPARTEMENT,
                  PRD_KODEKATEGORIBARANG,
                  PRD_KODETAG,
                  PRD_DESKRIPSIPANJANG,
                  PRD_UNIT,
                  PRD_FRAC,
                  PRD_HRGJUAL,
                  prd_flagbkp1,
                  prd_flagbkp2
                FROM tbmaster_prodmast
                )prd LEFT JOIN
                (SELECT ST_PRDCD,
                  ST_SALDOAKHIR,
                  ST_LASTCOST,
                  ST_AVGCOST
                FROM tbmaster_Stock
                WHERE st_lokasi='01'
                )stk ON prd.PLU=stk.st_prdcd 
                  WHERE COALESCE (PRD_KODETAG,'0') NOT IN ('N','X','Z') AND ST_SALDOAKHIR <>0 ORDER BY PRD_PRDCD ASC)HRG_N LEFT JOIN 
                 (SELECT PRMD_PRDCD AS PLUMD,
                  PRMD_HRGJUAL
                FROM TBTR_PROMOMD
                WHERE CURRENT_DATE BETWEEN DATE(PRMD_TGLAWAL) AND DATE(PRMD_TGLAKHIR)
                )PRMD ON HRG_N.PRD_PRDCD=PRMD.PLUMD)MARGINM WHERE (MARGIN_A<0 OR MARGIN_A_MD<0)
        `;

        const res = await db.query(queryMargin);
        const data = res.rows;
        let newMinusFound = [];

        data.forEach(row => {
            if (!notifiedMarmin.has(row.plu)) {
                newMinusFound.push(row);
                notifiedMarmin.add(row.plu);
            }
        });

        if (newMinusFound.length > 0) {
            const limit = 10;
            const totalMinus = newMinusFound.length;
            
            let msgStr = `🚨 *Peringatan: ${totalMinus} Produk Margin Minus Baru Terdeteksi* 🚨\n`;
            msgStr += `_Menampilkan max ${limit} produk:_\n\n`;

            newMinusFound.slice(0, limit).forEach((row, i) => {
                let minusInfo = '';
                if (row.margin < 0 && row.margin_a_md < 0) {
                    minusInfo = `*Normal:* ${row.margin}% | *MD:* ${row.margin_a_md}%`;
                } else if (row.margin < 0) {
                    minusInfo = `*Normal:* ${row.margin}%`;
                } else if (row.margin_a_md < 0) {
                    minusInfo = `*MD:* ${row.margin_a_md}%`;
                }

                msgStr += `*${i + 1}. [${row.div}] ${row.deskripsi.trim()}*\n`;
                msgStr += `├ PLU: ${row.plu}\n`;
                msgStr += `├ Stock: ${row.lpp}\n`;
                msgStr += `└ Mgn: ${minusInfo}\n\n`;
            });

            if (totalMinus > limit) {
                msgStr += `_...dan ${totalMinus - limit} produk lainnya._\n`;
            }

            await client.sendMessage(TARGET_NUMBER, msgStr.trim());
            console.log(`✅ Berhasil mengirim notif margin minus untuk ${totalMinus} produk baru.`);

            // --- OTOMASI AUTO-OFF CMS STOKPOIN ---
            // Ambil daftar PLU unik (7 digit dengan akhiran 0) untuk dimatikan sekali saja
            const uniquePluList = [...new Set(
                newMinusFound.map(r => formatPLU(r.plu)).filter(Boolean)
            )];

            console.log(`[Auto-Off Marmin] Memproses matikan ${uniquePluList.length} PLU unik di CMS Stokpoin:`, uniquePluList);

            let autoOffSummary = [];
            for (const targetPlu of uniquePluList) {
                try {
                    const toggleRes = await stokpoinService.toggleStatus(targetPlu, 'off');
                    if (toggleRes.alreadyInState) {
                        autoOffSummary.push(`• PLU *${targetPlu}*: ℹ️ Sudah Non-Aktif`);
                    } else if (toggleRes.success) {
                        autoOffSummary.push(`• PLU *${targetPlu}*: 🔴 Berhasil di-NONAKTIFKAN`);
                    } else {
                        autoOffSummary.push(`• PLU *${targetPlu}*: ⚠️ ${toggleRes.message || 'Gagal mengubah status'}`);
                    }
                } catch (e) {
                    console.error(`[Auto-Off Marmin] Gagal mematikan PLU ${targetPlu}:`, e.message);
                    autoOffSummary.push(`• PLU *${targetPlu}*: ❌ Error (${e.message})`);
                }
            }

            if (autoOffSummary.length > 0) {
                const autoOffMsg =
                    `⚡ *LAPORAN OTOMASI AUTO-OFF CMS STOKPOIN*\n` +
                    `Produk margin minus otomatis dimatikan di admin panel:\n\n` +
                    autoOffSummary.join('\n') + `\n\n` +
                    `_Waktu Eksekusi: ${new Date().toLocaleTimeString('id-ID')}_`;

                await client.sendMessage(TARGET_NUMBER, autoOffMsg.trim());
                console.log(`✅ Laporan Auto-OFF berhasil dikirim ke grup/tujuan.`);
            }
        }
    } catch (err) {
        console.error('❌ Error saat cek Margin Minus Auto:', err);
    }
}

// --- FUNGSI AUTO CEK PENDING PB ADT SPI ---
async function getPendingPBADTSPIMessage() {
    try {
        const query = `
            SELECT 
                TO_CHAR(obi_tglpb, 'YYYY-MM-DD') as obi_tglpb_str,
                CASE 
                    WHEN obi_recid is null THEN 'siap send hh'
                    WHEN obi_recid = '1' THEN 'siap picking'
                    WHEN obi_recid = '2' THEN 'siap packing'
                    WHEN obi_recid = '3' THEN 'siap draft struk'
                    WHEN obi_recid = '4' THEN 'konfirmasi pembayaran'
                    WHEN obi_recid = '5' THEN 'siap struk'
                    WHEN obi_recid = '6' THEN 'selesai struk'
                    ELSE 'BATAL'
                END AS status,
                obi_nopb,
                obi_kdmember,
                cus.cus_namamember,
                cus.cus_pic_member,
                obi_kdekspedisi,
                CASE 
                    WHEN dsp_totaldsp IS NULL THEN SUM(total)
                    ELSE dsp_totaldsp
                END AS totalbayar,
                CURRENT_DATE - DATE(obi_tglpb) AS lama_hari
            FROM tbtr_obi_h 
            LEFT JOIN payment_klikigr AS k ON k.no_pb = obi_nopb
            LEFT JOIN tbtr_dsp_spi AS spi ON spi.dsp_nopb = obi_nopb
            LEFT JOIN tbmaster_customer AS cus ON cus.cus_kodemember = obi_kdmember AND cus.cus_kodeigr = '2P'
            WHERE 
                ((obi_recid != '6' AND obi_recid NOT LIKE 'B%') OR obi_recid IS NULL)
                AND obi_kdekspedisi = 'Ambil di Stock Point Indogrosir' 
            GROUP BY 
                obi_tglpb,
                obi_recid,
                obi_nopb,
                obi_kdmember,
                cus.cus_namamember,
                cus.cus_pic_member,
                obi_kdekspedisi,
                dsp_totaldsp
            ORDER BY 
                obi_tglpb ASC;
        `;
        const res = await db.query(query);
        const data = res.rows;

        if (data.length > 0) {
            let msgStr = `🚨 *Notifikasi Pending PB Ambil Di Toko (SPI)* 🚨\n\n`;
            let hasWarning = false;
            
            data.forEach((row, index) => {
                const isWarning = row.lama_hari > 4;
                if (isWarning) hasWarning = true;
                
                const warningIcon = isWarning ? '❗❗' : '🔸';
                const namaCus = row.cus_namamember && row.cus_namamember.trim() ? row.cus_namamember.trim() : '';
                const memberText = namaCus ? `${row.obi_kdmember} - ${namaCus}` : row.obi_kdmember;
                const picMR = row.cus_pic_member && row.cus_pic_member.trim() ? row.cus_pic_member.trim() : '-';

                msgStr += `${warningIcon} *${index + 1}. No PB:* ${row.obi_nopb}\n`;
                msgStr += `├ Tgl: ${row.obi_tglpb_str}\n`;
                msgStr += `├ Member: ${memberText}\n`;
                msgStr += `├ PIC/MR: ${picMR}\n`;
                msgStr += `├ Status: ${row.status}\n`;
                msgStr += `├ Ekspedisi: ${row.obi_kdekspedisi}\n`;
                msgStr += `├ Total: ${formatRupiah(row.totalbayar)}\n`;
                msgStr += `└ Lama: *${row.lama_hari} Hari* ${isWarning ? '(WARNING!)' : ''}\n\n`;
            });
            
            if (hasWarning) {
                msgStr += `⚠️ *PERHATIAN: Ada order yang pending lebih dari 4 hari! Segera follow up!* ⚠️\n`;
            }

            return msgStr;
        }
        return null;
    } catch (err) {
        console.error('❌ Error saat cek PB Pending SPI:', err);
        return null;
    }
}

// --- FUNGSI AUTO CEK PENDING KIRIM ---
async function getPendingKirimMessage() {
    try {
        const query = `
            SELECT 
                TO_CHAR(obi_tglpb, 'YYYY-MM-DD') as obi_tglpb_str,
                CASE 
                    WHEN obi_recid is null THEN 'siap send hh'
                    WHEN obi_recid = '1' THEN 'siap picking'
                    WHEN obi_recid = '2' THEN 'siap packing'
                    WHEN obi_recid = '3' THEN 'siap draft struk'
                    WHEN obi_recid = '4' THEN 'konfirmasi pembayaran'
                    WHEN obi_recid = '5' THEN 'siap struk'
                    WHEN obi_recid = '6' THEN 'selesai struk'
                    ELSE 'BATAL'
                END AS status,
                obi_nopb,
                obi_kdmember,
                cus.cus_namamember,
                cus.cus_pic_member,
                obi_kdekspedisi,
                CASE 
                    WHEN dsp_totaldsp IS NULL THEN SUM(total)
                    ELSE dsp_totaldsp
                END AS totalbayar,
                CURRENT_DATE - DATE(obi_tglpb) AS lama_hari
            FROM tbtr_obi_h 
            LEFT JOIN payment_klikigr AS k ON k.no_pb = obi_nopb
            LEFT JOIN tbtr_dsp_spi AS spi ON spi.dsp_nopb = obi_nopb
            LEFT JOIN tbmaster_customer AS cus ON cus.cus_kodemember = obi_kdmember AND cus.cus_kodeigr = '2P'
            WHERE 
                ((obi_recid != '6' AND obi_recid NOT LIKE 'B%') OR obi_recid IS NULL)
                AND (obi_kdekspedisi != 'Ambil di Stock Point Indogrosir' OR obi_kdekspedisi IS NULL) 
            GROUP BY 
                obi_tglpb,
                obi_recid,
                obi_nopb,
                obi_kdmember,
                cus.cus_namamember,
                cus.cus_pic_member,
                obi_kdekspedisi,
                dsp_totaldsp
            ORDER BY 
                obi_tglpb ASC;
        `;
        const res = await db.query(query);
        const data = res.rows;

        if (data.length > 0) {
            let msgStr = `🚨 *Notifikasi Pending PB Kirim (IPP)* 🚨\n\n`;
            let hasWarning = false;
            
            data.forEach((row, index) => {
                const isWarning = row.lama_hari > 7;
                if (isWarning) hasWarning = true;
                
                const warningIcon = isWarning ? '❗❗' : '🔸';
                const ekspedisiText = row.obi_kdekspedisi || '-';
                const namaCus = row.cus_namamember && row.cus_namamember.trim() ? row.cus_namamember.trim() : '';
                const memberText = namaCus ? `${row.obi_kdmember} - ${namaCus}` : row.obi_kdmember;
                const picMR = row.cus_pic_member && row.cus_pic_member.trim() ? row.cus_pic_member.trim() : '-';

                msgStr += `${warningIcon} *${index + 1}. No PB:* ${row.obi_nopb}\n`;
                msgStr += `├ Tgl: ${row.obi_tglpb_str}\n`;
                msgStr += `├ Member: ${memberText}\n`;
                msgStr += `├ PIC/MR: ${picMR}\n`;
                msgStr += `├ Status: ${row.status}\n`;
                msgStr += `├ Ekspedisi: ${ekspedisiText}\n`;
                msgStr += `├ Total: ${formatRupiah(row.totalbayar)}\n`;
                msgStr += `└ Lama: *${row.lama_hari} Hari* ${isWarning ? '(WARNING!)' : ''}\n\n`;
            });
            
            if (hasWarning) {
                msgStr += `⚠️ *PERHATIAN: Ada order yang pending lebih dari 7 hari! Segera follow up!* ⚠️\n`;
            }

            return msgStr;
        }
        return null;
    } catch (err) {
        console.error('❌ Error saat cek PB Pending Kirim:', err);
        return null;
    }
}

// --- EVENT LISTENER UNTUK PESAN (COMMAND BOT) ---
// Menggunakan message_create agar bot merespon pesan masuk maupun pesan saat testing dari nomor sendiri
client.on('message_create', async msg => {
    if (!msg.body) return;

    // Abaikan pesan keluar dari nomor bot sendiri jika BUKAN command (tidak diawali .)
    if (msg.fromMe && !msg.body.trim().startsWith('.') && !msg.body.trim().startsWith('!')) return;

    const pesan = msg.body.toLowerCase();

    // --- FITUR BANTUAN CEK ID GRUP ---
    if (pesan === '.cekid') {
        console.log('ID Chat/Grup ini:', msg.from);
        msg.reply(`ID untuk chat/grup ini adalah:\n*${msg.from}*`);
    }

    // --- FITUR CEK ID UNTUK WHITELIST AI/ADMIN ---
    else if (pesan === '.whitelist' || pesan === '!whitelist') {
        const senderRaw = msg.author || msg.from;
        const cleanSender = String(senderRaw).replace(/@.+/, '').replace(/:\d+/, '');
        const isGroup = msg.from.endsWith('@g.us');
        const isAllowedAI = aiService.isAIAllowed(msg.from, msg.author);
        const isAdmin = isAdminUser(msg.from, msg.author);

        const contact = await msg.getContact().catch(() => null);
        const namaUser = contact?.pushname || contact?.name || msg._data?.notifyName || '-';
        const nomorHp = contact?.number || cleanSender;

        let infoMsg = `🪪 *KARTU ID WHITELIST*\n`;
        infoMsg += `──────────────────────\n`;
        infoMsg += `👤 *Nama:* ${namaUser}\n`;
        infoMsg += `🆔 *ID Pengirim:* \`${cleanSender}\`\n`;
        if (nomorHp && nomorHp !== cleanSender) {
            infoMsg += `📱 *No. HP:* \`${nomorHp}\`\n`;
        }
        if (isGroup) {
            const chat = await msg.getChat().catch(() => null);
            infoMsg += `👥 *Grup:* ${chat?.name || '-'}\n`;
            infoMsg += `🏷️ *ID Grup:* \`${msg.from}\`\n`;
        }
        infoMsg += `🤖 *Akses AI:* ${isAllowedAI ? '✅ Sudah Terdaftar' : '❌ Belum Terdaftar'}\n`;
        infoMsg += `🔐 *Akses Admin:* ${isAdmin ? '✅ Ya' : '❌ Tidak'}\n`;
        infoMsg += `──────────────────────\n`;
        infoMsg += `_Kartu ID ini sudah dikirim ke Admin (Wildan) untuk dicek/didaftarkan._`;

        await msg.reply(infoMsg.trim());

        if (OWNER_WHATSAPP_ID) {
            let ownerMsg = `📩 *PERMINTAAN KARTU ID WHITELIST*\n`;
            ownerMsg += `──────────────────────\n`;
            ownerMsg += `👤 *Nama:* ${namaUser}\n`;
            ownerMsg += `🆔 *ID Pengirim:* \`${cleanSender}\`\n`;
            if (nomorHp && nomorHp !== cleanSender) {
                ownerMsg += `📱 *No. HP:* \`${nomorHp}\`\n`;
            }
            if (isGroup) {
                const chat = await msg.getChat().catch(() => null);
                ownerMsg += `👥 *Dari Grup:* ${chat?.name || '-'} (\`${msg.from}\`)\n`;
            } else {
                ownerMsg += `💬 *Via:* Private Chat (DM)\n`;
            }
            ownerMsg += `🤖 *Status AI:* ${isAllowedAI ? '✅ Sudah Terdaftar' : '❌ Belum Terdaftar'}\n`;
            ownerMsg += `──────────────────────\n`;
            ownerMsg += `📋 *Copy ke \`.env\` (AI_WHITELIST):*\n`;
            ownerMsg += isGroup
                ? `• User ini: \`${cleanSender}\`\n• Grup ini: \`${msg.from}\``
                : `• \`${cleanSender}\``;

            await client.sendMessage(OWNER_WHATSAPP_ID, ownerMsg.trim()).catch(err => {
                console.error('⚠️ Gagal kirim kartu ID whitelist ke Owner:', err.message);
            });
        }
    }

    else if (pesan === '.tanya' || pesan === '.menu') {
        let menuMsg = `
🤖 *MAIN MENU BOT*

1️⃣ *.cekpb / .pb*
    👉 Laporan PB (Siap Picking/Struk) hari ini.

2️⃣ *.sales / .ceksales*
    👉 Laporan Sales, Margin, & Member Real-time.

3️⃣ *.rekapspi / .spi*
    👉 Laporan Rekap Sales SPI HARI INI (Total, Tipe Pay, Ekspedisi).

4️⃣ *.spibulan / .rekapspibulan*
    👉 Laporan Rekap Sales SPI BULAN BERJALAN.

5️⃣ *.cekmarmin / .marmin*
    👉 Cek Produk dengan Margin Minus (Normal & MD).

6️⃣ *.cekkasir / .kasir*
    👉 Cek Status Open/Closing Kasir Hari Ini.

7️⃣ *.cekpbongkir / .pbongkir [kemarin/tgl/all]*
    👉 Cek PB Ongkir Siap Send Handheld (hari ini, kemarin, tgl spesifik, atau bulan ini).

8️⃣ *.salesmr / .mr*
    👉 Laporan Sales per MR hari ini.

9️⃣ *.pendingadt*
    👉 Laporan Pending PB Ambil di Toko (SPI).

🔟 *.pendingkirim*
    👉 Laporan Pending PB Kirim (IPP).

0️⃣ *.tanya / .menu*
    👉 Menampilkan menu ini.
⚙️ *.job*
    👉 Cek semua background job, cron, dan daftar auto-OFF aktif.

🤖 *AI ASSISTANT (GEMINI)*
💬 *Chat Langsung / .ai <pertanyaan>*
    👉 Ngobrol atau tanya data toko secara natural (khusus whitelist).
🪪 *.whitelist*
    👉 Cek nomor/ID kamu atau grup untuk didaftarkan ke whitelist.
🧹 *.resetai*
    👉 Reset riwayat obrolan AI di chat ini.`;

        // Tampilkan menu khusus jika user terdaftar di whitelist Admin
        if (isAdminUser(msg.from, msg.author)) {
            menuMsg += `

───────────────────────────
🔐 *MENU KHUSUS ADMIN (CMS STOKPOIN)*
📦 *.cek <plu>*
    👉 Cek status produk di admin panel.
🔴 *.off <plu>*
    👉 Mematikan (nonaktifkan) produk di admin panel.
🟢 *.on <plu>*
    👉 Mengaktifkan kembali produk di admin panel.
⏰ *.setoff <plu>*
    👉 Set PLU otomatis OFF tiap notif kasir closing (tanpa argumen: lihat daftar).
🗑️ *.setclear [plu]*
    👉 Hapus semua (atau 1) PLU dari jadwal auto-OFF closing.`;
        }

        menuMsg += `\n\n_Silakan ketik perintah di atas._`;
        msg.reply(menuMsg.trim());
    }

    // --- FITUR LAPORAN PB ADT SPI ---
    else if (pesan === '.pendingadt') {
        console.log(`User ${msg.from} meminta laporan PB ADT SPI.`);
        const msgStr = await getPendingPBADTSPIMessage();
        if (msgStr) {
            msg.reply(msgStr.trim());
        } else {
            msg.reply('✅ *Informasi:* Tidak ada PB Pending Ambil Di Toko (SPI) saat ini.');
        }
    }

    // --- FITUR LAPORAN PB PENDING KIRIM ---
    else if (pesan === '.pendingkirim') {
        console.log(`User ${msg.from} meminta laporan PB Pending Kirim.`);
        const msgStr = await getPendingKirimMessage();
        if (msgStr) {
            msg.reply(msgStr.trim());
        } else {
            msg.reply('✅ *Informasi:* Tidak ada PB Pending Kirim saat ini.');
        }
    }

    // --- 2. FITUR LAPORAN PB ---
    else if (pesan === '.cekpb' || pesan === '.pb') {
        console.log(`User ${msg.from} meminta laporan PB.`);
        
        try {
            const queryStatusText = `
                SELECT 
                    t.status, 
                    COUNT(*) as jumlah 
                FROM (
                    SELECT 
                        CASE 
                            WHEN h.obi_recid is null THEN 'Siap Send HH'
                            WHEN h.obi_recid = '1' THEN 'Siap Picking'
                            WHEN h.obi_recid = '2' THEN 'Siap Packing'
                            WHEN h.obi_recid = '3' THEN 'Siap Draft Struk'
                            WHEN h.obi_recid = '4' THEN 'Konfirmasi Pembayaran'
                            WHEN h.obi_recid = '5' THEN 'Siap Struk'
                            WHEN h.obi_recid = '6' THEN 'Selesai Struk'
                            ELSE 'BATAL'
                        END as status
                    FROM 
                        tbtr_obi_h as h
                        LEFT JOIN tbmaster_customer as c on h.obi_kdmember = c.cus_kodemember 
                    WHERE 
                        h.obi_tglpb::date = current_date
                ) as t
                GROUP BY t.status
                ORDER BY jumlah DESC;
            `;

            const querySalesText = `
                SELECT SUM(
                    ROUND(
                        (CASE 
                            WHEN COALESCE(d.obi_qtyrealisasi, 0) <> 0 THEN d.obi_qtyrealisasi 
                            ELSE d.obi_qtyorder 
                        END) * (d.obi_hargasatuan + COALESCE(d.obi_ppn, 0) - COALESCE(d.obi_diskon, 0))
                    )
                ) as total_sales
                FROM tbtr_obi_h h
                JOIN tbtr_obi_d d ON h.obi_notrans = d.obi_notrans AND h.obi_tgltrans = d.obi_tgltrans
                WHERE h.obi_tglorder::date = current_date
                AND (h.obi_recid IS NULL OR h.obi_recid NOT LIKE 'B%');
            `;

            const [resStatus, resSales] = await Promise.all([
                db.query(queryStatusText),
                db.query(querySalesText)
            ]);

            const rows = resStatus.rows;
            const salesRow = resSales.rows[0];

            let totalRows = 0;
            let statusList = '';

            if (rows.length > 0) {
                rows.forEach(row => {
                    const count = parseInt(row.jumlah);
                    totalRows += count;
                    statusList += `• ${row.status} : ${count}\n`;
                });
            } else {
                statusList = '• Tidak ada data PB hari ini.\n';
            }

            const totalSalesPB = salesRow.total_sales ? parseFloat(salesRow.total_sales) : 0;
            const today = new Date().toLocaleDateString('id-ID', {
                weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
            });

            const replyMsg = `
📊 *LAPORAN PB HARI INI*
📅 ${today}

*TOTAL PB (ROWS): ${totalRows}*
*TOTAL SALES PB : ${formatRupiah(totalSalesPB)}*
---------------------------
${statusList}
---------------------------
_Data diambil real-time dari server._
            `.trim();

            msg.reply(replyMsg);

        } catch (err) {
            console.error('Error Query PB:', err);
            msg.reply('❌ Terjadi kesalahan saat mengambil data laporan PB.');
        }
    }

    // --- 3. FITUR CEK SALES ---
    else if (pesan === '.ceksales' || pesan === '.sales') {
        console.log(`User ${msg.from} meminta laporan Sales.`);
        
        try {
            const queryText = `
                select
                    MEMBERS,
                    STD,
                    PRODUK_BELI,
                    ROUND(PRODUK_BELI::numeric / nullif(MEMBERS, 0), 0) as PROD_MIX,
                    SALES,
                    MARGIN
                from
                    (
                    select
                        COUNT(distinct TRJD_CUS_KODEMEMBER) as MEMBERS,
                        COUNT(TRJD_PRDCD) as PRODUK_BELI,
                        COUNT(distinct TRJD_TRANSACTIONTYPE || TRJD_CREATE_DT || TRJD_CREATE_BY || TRJD_CASHIERSTATION || TRJD_TRANSACTIONNO) as STD,
                        SUM(ROUND(
                            case
                                when coalesce(TRJD_FLAGTAX1, 'Y') = 'Y' and coalesce(TRJD_FLAGTAX2, 'T') = 'Y' and TRJD_TRANSACTIONTYPE = 'S'
                                    then TRJD_NOMINALAMT / 1.11
                                when coalesce(TRJD_FLAGTAX1, 'Y') = 'Y' and coalesce(TRJD_FLAGTAX2, 'T') <> 'Y' and TRJD_TRANSACTIONTYPE = 'S'
                                    then TRJD_NOMINALAMT
                                when coalesce(TRJD_FLAGTAX1, 'Y') = 'N' and coalesce(TRJD_FLAGTAX2, 'T') <> 'Y' and TRJD_TRANSACTIONTYPE = 'S'
                                    then TRJD_NOMINALAMT
                                when coalesce(TRJD_FLAGTAX1, 'Y') = 'Y' and coalesce(TRJD_FLAGTAX2, 'T') = 'Y' and TRJD_TRANSACTIONTYPE = 'R'
                                    then (TRJD_NOMINALAMT / 1.11) * -1
                                when coalesce(TRJD_FLAGTAX1, 'Y') = 'N' and coalesce(TRJD_FLAGTAX2, 'T') <> 'Y' and TRJD_TRANSACTIONTYPE = 'R'
                                    then TRJD_NOMINALAMT * -1
                                else TRJD_NOMINALAMT * -1
                            end, 0)) as SALES,
                        SUM(ROUND(
                            case
                                when coalesce(TRJD_FLAGTAX1, 'Y') = 'Y' and coalesce(TRJD_FLAGTAX2, 'T') = 'Y' and TRJD_TRANSACTIONTYPE = 'S' and PRD_UNIT = 'KG'
                                    then (TRJD_NOMINALAMT / 1.11) - ((TRJD_BASEPRICE * TRJD_QUANTITY) / 1000)
                                when coalesce(TRJD_FLAGTAX1, 'Y') = 'Y' and coalesce(TRJD_FLAGTAX2, 'T') <> 'Y' and TRJD_TRANSACTIONTYPE = 'S' and PRD_UNIT = 'KG'
                                    then TRJD_NOMINALAMT - ((TRJD_BASEPRICE * TRJD_QUANTITY) / 1000)
                                when coalesce(TRJD_FLAGTAX1, 'Y') = 'N' and coalesce(TRJD_FLAGTAX2, 'T') <> 'Y' and TRJD_TRANSACTIONTYPE = 'S' and PRD_UNIT = 'KG'
                                    then TRJD_NOMINALAMT - ((TRJD_BASEPRICE * TRJD_QUANTITY) / 1000)
                                when coalesce(TRJD_FLAGTAX1, 'Y') = 'Y' and coalesce(TRJD_FLAGTAX2, 'T') = 'Y' and TRJD_TRANSACTIONTYPE = 'S'
                                    then (TRJD_NOMINALAMT / 1.11) - (TRJD_BASEPRICE * TRJD_QUANTITY)
                                when coalesce(TRJD_FLAGTAX1, 'Y') = 'Y' and coalesce(TRJD_FLAGTAX2, 'T') <> 'Y' and TRJD_TRANSACTIONTYPE = 'S'
                                    then TRJD_NOMINALAMT - (TRJD_BASEPRICE * TRJD_QUANTITY)
                                when coalesce(TRJD_FLAGTAX1, 'Y') = 'N' and coalesce(TRJD_FLAGTAX2, 'T') <> 'Y' and TRJD_TRANSACTIONTYPE = 'S'
                                    then TRJD_NOMINALAMT - (TRJD_BASEPRICE * TRJD_QUANTITY)
                                when coalesce(TRJD_FLAGTAX1, 'Y') = 'Y' and coalesce(TRJD_FLAGTAX2, 'T') = 'Y' and TRJD_TRANSACTIONTYPE = 'R' and PRD_UNIT = 'KG'
                                    then (((TRJD_NOMINALAMT / 1.11) - ((TRJD_BASEPRICE * TRJD_QUANTITY) / 1000)) * -1)
                                when coalesce(TRJD_FLAGTAX1, 'Y') = 'Y' and coalesce(TRJD_FLAGTAX2, 'T') <> 'Y' and TRJD_TRANSACTIONTYPE = 'R' and PRD_UNIT = 'KG'
                                    then ((TRJD_NOMINALAMT - ((TRJD_BASEPRICE * TRJD_QUANTITY) / 1000)) * -1)
                                when coalesce(TRJD_FLAGTAX1, 'Y') = 'N' and coalesce(TRJD_FLAGTAX2, 'T') <> 'Y' and TRJD_TRANSACTIONTYPE = 'R' and PRD_UNIT = 'KG'
                                    then ((TRJD_NOMINALAMT - ((TRJD_BASEPRICE * TRJD_QUANTITY) / 1000)) * -1)
                                when coalesce(TRJD_FLAGTAX1, 'Y') = 'Y' and coalesce(TRJD_FLAGTAX2, 'T') = 'Y' and TRJD_TRANSACTIONTYPE = 'R'
                                    then ((TRJD_NOMINALAMT / 1.11) - (TRJD_BASEPRICE * TRJD_QUANTITY)) * -1
                                when coalesce(TRJD_FLAGTAX1, 'Y') = 'Y' and coalesce(TRJD_FLAGTAX2, 'T') <> 'Y' and TRJD_TRANSACTIONTYPE = 'R'
                                    then ((TRJD_NOMINALAMT - (TRJD_BASEPRICE * TRJD_QUANTITY)) * -1)
                                else (TRJD_NOMINALAMT - (TRJD_BASEPRICE * TRJD_QUANTITY)) * -1
                            end, 0)) as MARGIN
                    from
                        TBTR_JUALDETAIL
                    left join TBMASTER_CUSTOMER on
                        TRJD_CUS_KODEMEMBER = CUS_KODEMEMBER
                    left join TBMASTER_PRODMAST on
                        TRJD_PRDCD = PRD_PRDCD
                    left join TBMASTER_CUSTOMERCRM on
                        TRJD_CUS_KODEMEMBER = CRM_KODEMEMBER
                    where
                        TRJD_RECORDID is null
                        and DATE(TRJD_TRANSACTIONDATE) = CURRENT_DATE 
                ) A; 
            `;

            const res = await db.query(queryText);
            
            if (res.rows.length > 0) {
                const data = res.rows[0];

                const today = new Date().toLocaleDateString('id-ID', {
                    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
                });

                const replyMsg = `
📈 *MONITORING SALES*
📅 ${today}

💰 *Sales:* ${formatRupiah(data.sales)}
💵 *Margin:* ${formatRupiah(data.margin)}
---------------------------
🧾 *STD (Struk):* ${formatAngka(data.std)}
👥 *Member:* ${formatAngka(data.members)}
🛒 *Item Terjual:* ${formatAngka(data.produk_beli)}
📊 *Prod Mix:* ${formatAngka(data.prod_mix)}
---------------------------
_Data Real-time_
                `.trim();

                msg.reply(replyMsg);
            } else {
                msg.reply("Belum ada data transaksi hari ini.");
            }

        } catch (err) {
            console.error('Error Query Sales:', err);
            msg.reply('❌ Terjadi kesalahan saat menarik data sales.');
        }
    }

    // --- 4. FITUR REKAP SALES SPI (TOTAL, TIPE PAY, EKSPEDISI) ---
    else if (pesan === '.rekapspi' || pesan === '.spi') {
        console.log(`User ${msg.from} meminta laporan Rekap SPI.`);
        msg.reply('⏳ Sedang menarik data rekap SPI yang cukup besar. Mohon tunggu sebentar...');

        try {
            const qEkspedisi = `
                select 
                    dtl_tanggal, Ekspedisi, COUNT(DISTINCT dtl_cusno) AS member, count(obi_nopb) jumlah_pb, round(sum(gross),0) gross, round(sum(netto),0) netto, round(sum(margin),0) margin, round(((sum(margin)) / (sum(netto)))*100,2) prsnt, coalesce(sum(ongkir),0) ongkir, round((sum(margin)) - coalesce(sum(ongkir),0)) margin_afs, round((round((sum(margin)) - coalesce(sum(ongkir),0))) / (sum(netto))*100,2) prsnt_mrgnt
                    from (select to_char(dtl_tanggal,'dd-mm-yy') dtl_tanggal, obi_nopb, dtl_cusno, Ekspedisi, sum(dtl_gross) gross, sum(dtl_netto) netto, sum(dtl_margin) margin
                    from (SELECT distinct dtl_outlet, dtl_suboutlet, dtl_cusno, dtl_namamember, dtl_struk_PB, obi_nopb, dtl_tanggal, dtl_struk, dtl_prdcd_ctn, dtl_qty_pcs, dtl_gross, dtl_netto, dtl_margin, ekspedisi, TIPE_BAYAR
                    FROM (SELECT distinct * FROM (select distinct * from (select distinct * from (select distinct dtl_rtype, dtl_tanggal, dtl_jam, dtl_struk, dtl_stat, dtl_kasir, dtl_no_struk, dtl_seqno, dtl_prdcd_ctn, dtl_prdcd, dtl_nama_barang, dtl_unit, dtl_frac, dtl_tag, dtl_bkp, dtl_qty_pcs, dtl_qty, dtl_harga_jual, dtl_diskon, case when dtl_rtype='S' then dtl_gross else dtl_gross * -1 end as dtl_gross, case when dtl_rtype='R' then (dtl_netto * -1) else dtl_netto end as dtl_netto, case when dtl_rtype='R' then (dtl_hpp * -1) else dtl_hpp end as dtl_hpp, case when dtl_rtype='S' then dtl_netto - dtl_hpp else (dtl_netto - dtl_hpp) * -1 end as dtl_margin, dtl_k_div, dtl_nama_div, dtl_k_dept, dtl_nama_dept, dtl_k_katb, dtl_nama_katb, dtl_cusno, dtl_namamember, dtl_memberkhusus, dtl_outlet, dtl_suboutlet, dtl_kategori, dtl_sub_kategori, dtl_tipemember, dtl_group_member, hgb_kodesupplier as dtl_kodesupplier, sup_namasupplier as dtl_namasupplier
                    from ( select  distinct date_trunc('day', trjd_transactiondate) as dtl_tanggal, to_char(trjd_transactiondate, 'hh24:mi:ss') as dtl_jam, to_char(trjd_transactiondate, 'yyyymmdd') ||trjd_cashierstation|| trjd_create_by || trjd_transactionno || trjd_transactiontype as dtl_struk, trjd_cashierstation as dtl_stat, trjd_create_by as dtl_kasir, trjd_transactionno as dtl_no_struk, substr(trjd_prdcd, 1, 6) || '0' as dtl_prdcd_ctn, trjd_prdcd as dtl_prdcd, prd_deskripsipanjang as dtl_nama_barang, prd_unit as dtl_unit, prd_frac as dtl_frac, coalesce(prd_kodetag, ' ') as dtl_tag, trjd_flagtax1 as dtl_bkp, trjd_transactiontype as dtl_rtype, trim(trjd_divisioncode) as dtl_k_div, div_namadivisi as dtl_nama_div, substr(trjd_division, 1, 2) as dtl_k_dept, dep_namadepartement as dtl_nama_dept, substr(trjd_division, 3, 2) as dtl_k_katb, kat_namakategori as dtl_nama_katb, trjd_cus_kodemember as dtl_cusno, cus_namamember as dtl_namamember, cus_flagmemberkhusus as dtl_memberkhusus, cus_kodeoutlet as dtl_outlet, upper(cus_kodesuboutlet) as dtl_suboutlet, crm_kategori as dtl_kategori, crm_subkategori as dtl_sub_kategori, trjd_quantity as dtl_qty, trjd_unitprice as dtl_harga_jual, trjd_discount as dtl_diskon, trjd_seqno as dtl_seqno, case when cus_jenismember = 'T' then 'TMI' when cus_flagmemberkhusus = 'Y' then 'KHUSUS' when trjd_create_by in ('IDM', 'ID1', 'ID2') then 'IDM' when trjd_create_by in ('OMI', 'BKL') then 'OMI' else 'REGULER' end as dtl_tipemember, case when cus_flagmemberkhusus = 'Y' then 'GROUP_1_KHUSUS' when trjd_create_by = 'IDM' then 'GROUP_2_IDM' when trjd_create_by in ('OMI', 'BKL') then 'GROUP_3_OMI' when cus_flagmemberkhusus is null and cus_kodeoutlet = '6' then 'GROUP_4_END_USER' else 'GROUP_5_OTHERS' end as dtl_group_member, case when prd_unit = 'KG' and prd_frac = 1000 then trjd_quantity else trjd_quantity * prd_frac end as dtl_qty_pcs, case when trjd_flagtax1 = 'Y' and trjd_create_by in ('IDM', 'OMI', 'BKL') then trjd_nominalamt * 11.1 / 10 else trjd_nominalamt end as dtl_gross, case when trjd_divisioncode = '5' and substr(trjd_division, 1, 2) = '39' then case when 'Y' = 'Y' then trjd_nominalamt end else case when coalesce(tko_kodesbu, 'z') in ('O', 'I') then case when tko_tipeomi in ('HE', 'HG') then trjd_nominalamt - ( case when trjd_flagtax1 = 'Y' and coalesce(trjd_flagtax2, 'z') in ('Y', 'z') and coalesce(prd_kodetag, 'zz') <> 'Q' then (trjd_nominalamt - (trjd_nominalamt / (1 + (coalesce(prd_ppn, 10) / 100)))) else 0 end ) else trjd_nominalamt end else trjd_nominalamt - ( case when substr(trjd_create_by, 1, 2) = 'EX' then 0 else case when trjd_flagtax1 = 'Y' and coalesce(trjd_flagtax2, 'z') in ('Y', 'z') and coalesce(prd_kodetag, 'zz') <> 'Q' then (trjd_nominalamt - (trjd_nominalamt / (1 + (coalesce(prd_ppn, 10) / 100)))) else 0 end end ) end end as dtl_netto, case when trjd_divisioncode = '5' and substr(trjd_division, 1, 2) = '39' then case when 'Y' = 'Y' then trjd_nominalamt - ( case when prd_markupstandard is null then (5 * trjd_nominalamt) / 100 else (prd_markupstandard * trjd_nominalamt) / 100 end ) end else (trjd_quantity / case when prd_unit = 'KG' then 1000 else 1 end) * trjd_baseprice end as dtl_hpp
                    from  tbtr_jualdetail left join tbmaster_prodmast on trjd_prdcd = prd_prdcd left join tbmaster_tokoigr on trjd_cus_kodemember = tko_kodecustomer left join tbmaster_customer on trjd_cus_kodemember = cus_kodemember left join tbmaster_customercrm on trjd_cus_kodemember = crm_kodemember left join tbmaster_divisi on trjd_division = div_kodedivisi left join tbmaster_departement on substr(trjd_division, 1, 2) = dep_kodedepartement left join tbmaster_kategori  on trjd_division = kat_kodedepartement || kat_kodekategori)sls left join
                    (select distinct m.hgb_prdcd hgb_prdcd, m.hgb_kodesupplier, s.sup_namasupplier from tbmaster_hargabeli m left join tbmaster_supplier s on m.hgb_kodesupplier = s.sup_kodesupplier where m.hgb_tipe = '2' and m.hgb_recordid is null)gb on dtl_prdcd_ctn=hgb_prdcd) as detailstruk
                    LEFT JOIN(SELECT distinct NON_PRDCD FROM TBMASTER_PLUNONPROMO) as PLU_NON ON dtl_prdcd_ctn = NON_PRDCD)VSSQ1
                    LEFT JOIN ( SELECT distinct jh_cus_kodemember, DATE_TRUNC('day', MIN(jh_transactiondate)) AS dtl_belanja_pertama, DATE_TRUNC('day', MAX(jh_transactiondate)) AS dtl_belanja_terakhir FROM tbtr_jualheader GROUP BY jh_cus_kodemember ) AS akt ON dtl_cusno = akt.jh_cus_kodemember) as sq1
                    LEFT JOIN (SELECT distinct DTL_STRUK_PB, OBI_NOPB, Ekspedisi, TIPE_BAYAR
                    FROM (SELECT distinct To_char(obi_tglstruk, 'yyyymmdd') obi_tglstruk, obi_nostruk, obi_kdstation, CASE WHEN obi_tipebayar ='COD' THEN 'COD' ELSE 'TUNAI' END TIPE_BAYAR, CASE WHEN obi_kdekspedisi ='Ambil di Stock Point Indogrosir' then 'AT' Else 'Kirim' end Ekspedisi, obi_nopb, OBI_EKSPEDISI FROM TBTR_OBI_H) AS OBIH
                    LEFT JOIN (SELECT distinct To_char(trjd_transactiondate, 'yyyymmdd') || trjd_cashierstation ||trjd_create_by ||trjd_transactionno ||trjd_transactiontype AS dtl_struk_PB, To_char(trjd_transactiondate, 'yyyymmdd') trjd_transactiondate, trjd_cashierstation, trjd_transactionno FROM TBTR_JUALDETAIL) JDTL 
                        ON OBI_TGLSTRUK = trjd_transactiondate AND OBI_NOSTRUK = trjd_transactionno AND OBI_KDSTATION = trjd_cashierstation) AS PBH
                        ON dtl_struk = dtl_struk_PB) as vds WHERE dtl_tanggal::date = current_date) as vds1 group by dtl_tanggal,obi_nopb,dtl_cusno,Ekspedisi) as vds2 left join (select to_char(obi_tglstruk,'ddmmyyyy') tgl, obi_tglpb, obi_nopb nopb, obi_trxid trx, round(awi_cost - obi_ekspedisi)  ongkir from (SELECT obi_nopb, obi_tglpb, obi_tglstruk, obi_ekspedisi, obi_trxid FROM TBTR_OBI_H WHERE OBI_RECID='6' AND OBI_KDEKSPEDISI NOT LIKE 'Ambil%' and obi_nostruk is not null and obi_trxid is not null) as obi_h left join (select awi_nopb, awi_noorder, awi_tglorder, awi_cost from tbtr_awb_ipp ) as ipp on obi_nopb = awi_nopb and obi_trxid = awi_noorder where obi_tglstruk::date = current_date) as ipp on obi_nopb = nopb group by dtl_tanggal,Ekspedisi
            `;

            const qTipePay = `
                select 
                    dtl_tanggal, TIPE_BAYAR, COUNT(DISTINCT dtl_cusno) AS member, count(obi_nopb) jumlah_pb, round(sum(gross),0) gross, round(sum(netto),0) netto, round(sum(margin),0) margin, round(((sum(margin)) / (sum(netto)))*100,2) prsnt, coalesce(sum(ongkir),0) ongkir, round((sum(margin)) - coalesce(sum(ongkir),0)) margin_afs, round((round((sum(margin)) - coalesce(sum(ongkir),0))) / (sum(netto))*100,2) prsnt_mrgnt
                    from (select to_char(dtl_tanggal,'dd-mm-yy') dtl_tanggal, obi_nopb, dtl_cusno, TIPE_BAYAR, sum(dtl_gross) gross, sum(dtl_netto) netto, sum(dtl_margin) margin
                    from (SELECT distinct dtl_outlet, dtl_suboutlet, dtl_cusno, dtl_namamember, dtl_struk_PB, obi_nopb, dtl_tanggal, dtl_struk, dtl_prdcd_ctn, dtl_qty_pcs, dtl_gross, dtl_netto, dtl_margin, ekspedisi, TIPE_BAYAR
                    FROM (SELECT distinct * FROM (select distinct * from (select distinct * from (select distinct dtl_rtype, dtl_tanggal, dtl_jam, dtl_struk, dtl_stat, dtl_kasir, dtl_no_struk, dtl_seqno, dtl_prdcd_ctn, dtl_prdcd, dtl_nama_barang, dtl_unit, dtl_frac, dtl_tag, dtl_bkp, dtl_qty_pcs, dtl_qty, dtl_harga_jual, dtl_diskon, case when dtl_rtype='S' then dtl_gross else dtl_gross * -1 end as dtl_gross, case when dtl_rtype='R' then (dtl_netto * -1) else dtl_netto end as dtl_netto, case when dtl_rtype='R' then (dtl_hpp * -1) else dtl_hpp end as dtl_hpp, case when dtl_rtype='S' then dtl_netto - dtl_hpp else (dtl_netto - dtl_hpp) * -1 end as dtl_margin, dtl_k_div, dtl_nama_div, dtl_k_dept, dtl_nama_dept, dtl_k_katb, dtl_nama_katb, dtl_cusno, dtl_namamember, dtl_memberkhusus, dtl_outlet, dtl_suboutlet, dtl_kategori, dtl_sub_kategori, dtl_tipemember, dtl_group_member,hgb_kodesupplier as dtl_kodesupplier, sup_namasupplier as dtl_namasupplier
                    from ( select  distinct date_trunc('day', trjd_transactiondate) as dtl_tanggal, to_char(trjd_transactiondate, 'hh24:mi:ss') as dtl_jam, to_char(trjd_transactiondate, 'yyyymmdd') ||trjd_cashierstation|| trjd_create_by || trjd_transactionno || trjd_transactiontype as dtl_struk, trjd_cashierstation as dtl_stat, trjd_create_by as dtl_kasir, trjd_transactionno as dtl_no_struk, substr(trjd_prdcd, 1, 6) || '0' as dtl_prdcd_ctn, trjd_prdcd as dtl_prdcd, prd_deskripsipanjang as dtl_nama_barang, prd_unit as dtl_unit, prd_frac as dtl_frac, coalesce(prd_kodetag, ' ') as dtl_tag, trjd_flagtax1 as dtl_bkp, trjd_transactiontype as dtl_rtype, trim(trjd_divisioncode) as dtl_k_div, div_namadivisi as dtl_nama_div, substr(trjd_division, 1, 2) as dtl_k_dept, dep_namadepartement as dtl_nama_dept, substr(trjd_division, 3, 2) as dtl_k_katb, kat_namakategori as dtl_nama_katb, trjd_cus_kodemember as dtl_cusno, cus_namamember as dtl_namamember, cus_flagmemberkhusus as dtl_memberkhusus, cus_kodeoutlet as dtl_outlet, upper(cus_kodesuboutlet) as dtl_suboutlet, crm_kategori as dtl_kategori, crm_subkategori as dtl_sub_kategori, trjd_quantity as dtl_qty, trjd_unitprice as dtl_harga_jual, trjd_discount as dtl_diskon, trjd_seqno as dtl_seqno, case when cus_jenismember = 'T' then 'TMI' when cus_flagmemberkhusus = 'Y' then 'KHUSUS' when trjd_create_by in ('IDM', 'ID1', 'ID2') then 'IDM' when trjd_create_by in ('OMI', 'BKL') then 'OMI' else 'REGULER' end as dtl_tipemember, case when cus_flagmemberkhusus = 'Y' then 'GROUP_1_KHUSUS' when trjd_create_by = 'IDM' then 'GROUP_2_IDM' when trjd_create_by in ('OMI', 'BKL') then 'GROUP_3_OMI' when cus_flagmemberkhusus is null and cus_kodeoutlet = '6' then 'GROUP_4_END_USER' else 'GROUP_5_OTHERS' end as dtl_group_member, case when prd_unit = 'KG' and prd_frac = 1000 then trjd_quantity else trjd_quantity * prd_frac end as dtl_qty_pcs, case when trjd_flagtax1 = 'Y' and trjd_create_by in ('IDM', 'OMI', 'BKL') then trjd_nominalamt * 11.1 / 10 else trjd_nominalamt end as dtl_gross, case when trjd_divisioncode = '5' and substr(trjd_division, 1, 2) = '39' then case when 'Y' = 'Y' then trjd_nominalamt end else case when coalesce(tko_kodesbu, 'z') in ('O', 'I') then case when tko_tipeomi in ('HE', 'HG') then trjd_nominalamt - ( case when trjd_flagtax1 = 'Y' and coalesce(trjd_flagtax2, 'z') in ('Y', 'z') and coalesce(prd_kodetag, 'zz') <> 'Q' then (trjd_nominalamt - (trjd_nominalamt / (1 + (coalesce(prd_ppn, 10) / 100)))) else 0 end ) else trjd_nominalamt end else trjd_nominalamt - ( case when substr(trjd_create_by, 1, 2) = 'EX' then 0 else case when trjd_flagtax1 = 'Y' and coalesce(trjd_flagtax2, 'z') in ('Y', 'z') and coalesce(prd_kodetag, 'zz') <> 'Q' then (trjd_nominalamt - (trjd_nominalamt / (1 + (coalesce(prd_ppn, 10) / 100)))) else 0 end end ) end end as dtl_netto, case when trjd_divisioncode = '5' and substr(trjd_division, 1, 2) = '39' then case when 'Y' = 'Y' then trjd_nominalamt - ( case when prd_markupstandard is null then (5 * trjd_nominalamt) / 100 else (prd_markupstandard * trjd_nominalamt) / 100 end ) end else (trjd_quantity / case when prd_unit = 'KG' then 1000 else 1 end) * trjd_baseprice end as dtl_hpp
                    from  tbtr_jualdetail left join tbmaster_prodmast on trjd_prdcd = prd_prdcd left join tbmaster_tokoigr on trjd_cus_kodemember = tko_kodecustomer left join tbmaster_customer on trjd_cus_kodemember = cus_kodemember left join tbmaster_customercrm on trjd_cus_kodemember = crm_kodemember left join tbmaster_divisi on trjd_division = div_kodedivisi left join tbmaster_departement on substr(trjd_division, 1, 2) = dep_kodedepartement left join tbmaster_kategori  on trjd_division = kat_kodedepartement || kat_kodekategori)sls left join
                    (select distinct m.hgb_prdcd hgb_prdcd, m.hgb_kodesupplier, s.sup_namasupplier from tbmaster_hargabeli m left join tbmaster_supplier s on m.hgb_kodesupplier = s.sup_kodesupplier where m.hgb_tipe = '2' and m.hgb_recordid is null)gb on dtl_prdcd_ctn=hgb_prdcd) as detailstruk
                    LEFT JOIN(SELECT distinct NON_PRDCD FROM TBMASTER_PLUNONPROMO) as PLU_NON ON dtl_prdcd_ctn = NON_PRDCD)VSSQ1
                    LEFT JOIN ( SELECT distinct jh_cus_kodemember, DATE_TRUNC('day', MIN(jh_transactiondate)) AS dtl_belanja_pertama, DATE_TRUNC('day', MAX(jh_transactiondate)) AS dtl_belanja_terakhir FROM tbtr_jualheader GROUP BY jh_cus_kodemember ) AS akt ON dtl_cusno = akt.jh_cus_kodemember) as sq1
                    LEFT JOIN (SELECT distinct DTL_STRUK_PB, OBI_NOPB, Ekspedisi, TIPE_BAYAR
                    FROM (SELECT distinct To_char(obi_tglstruk, 'yyyymmdd') obi_tglstruk, obi_nostruk, obi_kdstation, CASE WHEN obi_tipebayar ='COD' THEN 'COD' ELSE 'TUNAI' END TIPE_BAYAR, CASE WHEN obi_kdekspedisi ='Ambil di Stock Point Indogrosir' then 'AT' Else 'Kirim' end Ekspedisi, obi_nopb, OBI_EKSPEDISI FROM TBTR_OBI_H) AS OBIH
                    LEFT JOIN (SELECT distinct To_char(trjd_transactiondate, 'yyyymmdd') || trjd_cashierstation ||trjd_create_by ||trjd_transactionno ||trjd_transactiontype AS dtl_struk_PB, To_char(trjd_transactiondate, 'yyyymmdd') trjd_transactiondate, trjd_cashierstation, trjd_transactionno FROM TBTR_JUALDETAIL) JDTL 
                        ON OBI_TGLSTRUK = trjd_transactiondate AND OBI_NOSTRUK = trjd_transactionno AND OBI_KDSTATION = trjd_cashierstation) AS PBH
                        ON dtl_struk = dtl_struk_PB) as vds WHERE dtl_tanggal::date = current_date) as vds1 group by dtl_tanggal,obi_nopb,dtl_cusno,TIPE_BAYAR) as vds2 left join (select to_char(obi_tglstruk,'ddmmyyyy') tgl, obi_tglpb, obi_nopb nopb, obi_trxid trx, round(awi_cost - obi_ekspedisi)  ongkir from (SELECT obi_nopb, obi_tglpb, obi_tglstruk, obi_ekspedisi, obi_trxid FROM TBTR_OBI_H WHERE OBI_RECID='6' AND OBI_KDEKSPEDISI NOT LIKE 'Ambil%' and obi_nostruk is not null and obi_trxid is not null) as obi_h left join (select awi_nopb, awi_noorder, awi_tglorder, awi_cost from tbtr_awb_ipp ) as ipp on obi_nopb = awi_nopb and obi_trxid = awi_noorder where obi_tglstruk::date = current_date) as ipp on obi_nopb = nopb group by dtl_tanggal,TIPE_BAYAR
            `;

            const qSpiTotal = `
                SELECT 
                    DTL_TANGGAL, MEMBER, JUMLAH_PB, ITEM_MIX, GROSS, NETTO, MARGIN,
                    PRSNT, ONGKIR, MARGIN_AFS, PRSNT_MRGNT
                FROM
                (
                    select 
                        dtl_tanggal, COUNT(DISTINCT dtl_cusno) AS member, count(obi_nopb) jumlah_pb, round(sum(gross),0) gross, round(sum(netto),0) netto, round(sum(margin),0) margin, round(((sum(margin)) / (sum(netto)))*100,2) prsnt, coalesce(sum(ongkir),0) ongkir, round((sum(margin)) - coalesce(sum(ongkir),0)) margin_afs, round((round((sum(margin)) - coalesce(sum(ongkir),0))) / (sum(netto))*100,2) prsnt_mrgnt
                    from
                    (
                        select 
                            to_char(dtl_tanggal,'dd-mm-yy') dtl_tanggal, obi_nopb, dtl_cusno, sum(dtl_gross) gross, sum(dtl_netto) netto, sum(dtl_margin) margin
                        from
                        (
                            SELECT distinct
                                dtl_outlet, dtl_suboutlet, dtl_cusno, dtl_namamember, dtl_struk_PB, obi_nopb, dtl_tanggal, dtl_struk, dtl_prdcd_ctn, dtl_qty_pcs, dtl_gross, dtl_netto, dtl_margin, ekspedisi
                            FROM
                            (
                                SELECT distinct * FROM
                                (
                                    select distinct * from
                                    (
                                        select distinct * from
                                        (
                                            select distinct
                                                dtl_rtype, dtl_tanggal, dtl_jam, dtl_struk, dtl_stat, dtl_kasir, dtl_no_struk, dtl_seqno, dtl_prdcd_ctn, dtl_prdcd, dtl_nama_barang, dtl_unit, dtl_frac, dtl_tag, dtl_bkp, dtl_qty_pcs, dtl_qty, dtl_harga_jual, dtl_diskon,
                                                case when dtl_rtype='S' then dtl_gross else dtl_gross * -1 end as dtl_gross,
                                                case when dtl_rtype='R' then (dtl_netto * -1) else dtl_netto end as dtl_netto,
                                                case when dtl_rtype='R' then (dtl_hpp * -1) else dtl_hpp end as dtl_hpp,
                                                case when dtl_rtype='S' then dtl_netto - dtl_hpp else (dtl_netto - dtl_hpp) * -1 end as dtl_margin,
                                                dtl_k_div, dtl_nama_div, dtl_k_dept, dtl_nama_dept, dtl_k_katb, dtl_nama_katb, dtl_cusno, dtl_namamember, dtl_memberkhusus, dtl_outlet, dtl_suboutlet, dtl_kategori, dtl_sub_kategori, dtl_tipemember, dtl_group_member, hgb_kodesupplier as dtl_kodesupplier, sup_namasupplier as dtl_namasupplier
                                            from (
                                                select  distinct
                                                    date_trunc('day', trjd_transactiondate) as dtl_tanggal, to_char(trjd_transactiondate, 'hh24:mi:ss') as dtl_jam, to_char(trjd_transactiondate, 'yyyymmdd') ||trjd_cashierstation|| trjd_create_by || trjd_transactionno || trjd_transactiontype as dtl_struk, trjd_cashierstation as dtl_stat, trjd_create_by as dtl_kasir, trjd_transactionno as dtl_no_struk, substr(trjd_prdcd, 1, 6) || '0' as dtl_prdcd_ctn, trjd_prdcd as dtl_prdcd, prd_deskripsipanjang as dtl_nama_barang, prd_unit as dtl_unit, prd_frac as dtl_frac, coalesce(prd_kodetag, ' ') as dtl_tag, trjd_flagtax1 as dtl_bkp, trjd_transactiontype as dtl_rtype, trim(trjd_divisioncode) as dtl_k_div, div_namadivisi as dtl_nama_div, substr(trjd_division, 1, 2) as dtl_k_dept, dep_namadepartement as dtl_nama_dept, substr(trjd_division, 3, 2) as dtl_k_katb, kat_namakategori as dtl_nama_katb, trjd_cus_kodemember as dtl_cusno, cus_namamember as dtl_namamember, cus_flagmemberkhusus as dtl_memberkhusus, cus_kodeoutlet as dtl_outlet, upper(cus_kodesuboutlet) as dtl_suboutlet, crm_kategori as dtl_kategori, crm_subkategori as dtl_sub_kategori, trjd_quantity as dtl_qty, trjd_unitprice as dtl_harga_jual, trjd_discount as dtl_diskon, trjd_seqno as dtl_seqno,
                                                    case when cus_jenismember = 'T' then 'TMI' when cus_flagmemberkhusus = 'Y' then 'KHUSUS' when trjd_create_by in ('IDM', 'ID1', 'ID2') then 'IDM' when trjd_create_by in ('OMI', 'BKL') then 'OMI' else 'REGULER' end as dtl_tipemember,
                                                    case when cus_flagmemberkhusus = 'Y' then 'GROUP_1_KHUSUS' when trjd_create_by = 'IDM' then 'GROUP_2_IDM' when trjd_create_by in ('OMI', 'BKL') then 'GROUP_3_OMI' when cus_flagmemberkhusus is null and cus_kodeoutlet = '6' then 'GROUP_4_END_USER' else 'GROUP_5_OTHERS' end as dtl_group_member,
                                                    case when prd_unit = 'KG' and prd_frac = 1000 then trjd_quantity else trjd_quantity * prd_frac end as dtl_qty_pcs,
                                                    case when trjd_flagtax1 = 'Y' and trjd_create_by in ('IDM', 'OMI', 'BKL') then trjd_nominalamt * 11.1 / 10 else trjd_nominalamt end as dtl_gross,
                                                    case when trjd_divisioncode = '5' and substr(trjd_division, 1, 2) = '39' then case when 'Y' = 'Y' then trjd_nominalamt end else case when coalesce(tko_kodesbu, 'z') in ('O', 'I') then case when tko_tipeomi in ('HE', 'HG') then trjd_nominalamt - ( case when trjd_flagtax1 = 'Y' and coalesce(trjd_flagtax2, 'z') in ('Y', 'z') and coalesce(prd_kodetag, 'zz') <> 'Q' then (trjd_nominalamt - (trjd_nominalamt / (1 + (coalesce(prd_ppn, 10) / 100)))) else 0 end ) else trjd_nominalamt end else trjd_nominalamt - ( case when substr(trjd_create_by, 1, 2) = 'EX' then 0 else case when trjd_flagtax1 = 'Y' and coalesce(trjd_flagtax2, 'z') in ('Y', 'z') and coalesce(prd_kodetag, 'zz') <> 'Q' then (trjd_nominalamt - (trjd_nominalamt / (1 + (coalesce(prd_ppn, 10) / 100)))) else 0 end end ) end end as dtl_netto,
                                                    case when trjd_divisioncode = '5' and substr(trjd_division, 1, 2) = '39' then case when 'Y' = 'Y' then trjd_nominalamt - ( case when prd_markupstandard is null then (5 * trjd_nominalamt) / 100 else (prd_markupstandard * trjd_nominalamt) / 100 end ) end else (trjd_quantity / case when prd_unit = 'KG' then 1000 else 1 end) * trjd_baseprice end as dtl_hpp
                                                from tbtr_jualdetail left join tbmaster_prodmast on trjd_prdcd = prd_prdcd left join tbmaster_tokoigr on trjd_cus_kodemember = tko_kodecustomer left join tbmaster_customer on trjd_cus_kodemember = cus_kodemember left join tbmaster_customercrm on trjd_cus_kodemember = crm_kodemember left join tbmaster_divisi on trjd_division = div_kodedivisi left join tbmaster_departement on substr(trjd_division, 1, 2) = dep_kodedepartement left join tbmaster_kategori  on trjd_division = kat_kodedepartement || kat_kodekategori
                                            )sls 
                                            left join ( select distinct m.hgb_prdcd hgb_prdcd, m.hgb_kodesupplier, s.sup_namasupplier from tbmaster_hargabeli m left join tbmaster_supplier s on m.hgb_kodesupplier = s.sup_kodesupplier where m.hgb_tipe = '2' and m.hgb_recordid is null )gb on dtl_prdcd_ctn=hgb_prdcd
                                        ) as detailstruk
                                        LEFT JOIN(SELECT distinct NON_PRDCD FROM TBMASTER_PLUNONPROMO) as PLU_NON ON dtl_prdcd_ctn = NON_PRDCD
                                    )VSSQ1
                                    LEFT JOIN ( SELECT distinct jh_cus_kodemember, DATE_TRUNC('day', MIN(jh_transactiondate)) AS dtl_belanja_pertama, DATE_TRUNC('day', MAX(jh_transactiondate)) AS dtl_belanja_terakhir FROM tbtr_jualheader GROUP BY jh_cus_kodemember ) AS akt ON dtl_cusno = akt.jh_cus_kodemember
                                ) as sq1
                                LEFT JOIN (
                                    SELECT distinct DTL_STRUK_PB, OBI_NOPB, Ekspedisi, TIPE_BAYAR
                                    FROM                        
                                    ( SELECT distinct To_char(obi_tglstruk, 'yyyymmdd') obi_tglstruk, obi_nostruk, obi_kdstation, CASE WHEN obi_tipebayar ='COD' THEN 'COD' ELSE 'TUNAI' END TIPE_BAYAR, CASE WHEN obi_kdekspedisi ='Ambil di Stock Point Indogrosir' then 'AT' Else 'Kirim' end Ekspedisi, obi_nopb, OBI_EKSPEDISI FROM TBTR_OBI_H ) AS OBIH
                                    LEFT JOIN ( SELECT distinct To_char(trjd_transactiondate, 'yyyymmdd') || trjd_cashierstation ||trjd_create_by ||trjd_transactionno ||trjd_transactiontype AS dtl_struk_PB, To_char(trjd_transactiondate, 'yyyymmdd') trjd_transactiondate, trjd_cashierstation, trjd_transactionno FROM TBTR_JUALDETAIL ) JDTL 
                                    ON OBI_TGLSTRUK = trjd_transactiondate AND OBI_NOSTRUK = trjd_transactionno AND OBI_KDSTATION = trjd_cashierstation
                                ) AS PBH ON dtl_struk = dtl_struk_PB
                            ) as vds
                            WHERE dtl_tanggal::date = current_date
                        ) as vds1 
                        group by dtl_tanggal,obi_nopb,dtl_cusno
                    ) as vds2
                    left join
                    (
                        select to_char(obi_tglstruk,'ddmmyyyy') tgl, obi_tglpb, obi_nopb nopb, obi_trxid trx, round(awi_cost - obi_ekspedisi)  ongkir
                        from
                        ( SELECT obi_nopb, obi_tglpb, obi_tglstruk, obi_ekspedisi, obi_trxid FROM TBTR_OBI_H WHERE OBI_RECID='6' AND OBI_KDEKSPEDISI NOT LIKE 'Ambil%' and obi_nostruk is not null and obi_trxid is not null ) as obi_h
                        left join
                        ( select awi_nopb, awi_noorder, awi_tglorder, awi_cost from tbtr_awb_ipp ) as ipp on obi_nopb = awi_nopb and obi_trxid = awi_noorder 
                        WHERE obi_tglstruk::date = current_date
                    ) as ipp on obi_nopb = nopb
                    group by dtl_tanggal
                )H1
                LEFT JOIN (
                    SELECT TANGGAL, ROUND( (SUM(JML_ITEM)::numeric / NULLIF(COUNT(MEMBER),0)), 1) AS ITEM_MIX
                    FROM (
                        SELECT TO_CHAR(trjd_transactiondate, 'DD-MM-YY') AS TANGGAL, trjd_cus_kodemember AS MEMBER, COUNT(DISTINCT TRJD_PRDCD) AS JML_ITEM
                        FROM TBTR_JUALDETAIL
                        WHERE DATE(trjd_transactiondate) = current_date
                        GROUP BY TO_CHAR(trjd_transactiondate, 'DD-MM-YY'), trjd_cus_kodemember
                    ) AS sub
                    GROUP BY TANGGAL
                ) H3 ON H1.DTL_TANGGAL = H3.TANGGAL
            `;

            const [resEks, resPay, resTotal] = await Promise.all([
                db.query(qEkspedisi),
                db.query(qTipePay),
                db.query(qSpiTotal)
            ]);

            const today = new Date().toLocaleDateString('id-ID', {
                weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
            });

            let totalStr = "Tidak ada data.";
            if (resTotal.rows.length > 0) {
                const rt = resTotal.rows[0];
                totalStr = `*Total Member:* ${formatAngka(rt.member)}\n*Total PB:* ${formatAngka(rt.jumlah_pb)}\n*Item Mix:* ${formatAngka(rt.item_mix)}\n*Gross:* ${formatRupiah(rt.gross)}\n*Netto:* ${formatRupiah(rt.netto)}\n*Margin:* ${formatRupiah(rt.margin)} (${rt.prsnt}%)\n*Ongkir:* ${formatRupiah(rt.ongkir)}\n*Margin in Ongkir:* ${formatRupiah(rt.margin_afs)} (${rt.prsnt_mrgnt}%)`;
            }

            let payStr = "";
            if (resPay.rows.length > 0) {
                resPay.rows.forEach(r => {
                    payStr += `\n🔹 *${r.tipe_bayar}*\nMember: ${r.member} | PB: ${r.jumlah_pb}\nGross: ${formatRupiah(r.gross)} | Netto: ${formatRupiah(r.netto)}\nMargin: ${formatRupiah(r.margin)} (${r.prsnt}%)\nOngkir: ${formatRupiah(r.ongkir)} | Marg. in Ongkir: ${formatRupiah(r.margin_afs)} (${r.prsnt_mrgnt}%)\n`;
                });
            } else { payStr = "Tidak ada data.\n"; }

            let eksStr = "";
            if (resEks.rows.length > 0) {
                resEks.rows.forEach(r => {
                    eksStr += `\n🚚 *${r.ekspedisi}*\nMember: ${r.member} | PB: ${r.jumlah_pb}\nGross: ${formatRupiah(r.gross)} | Netto: ${formatRupiah(r.netto)}\nMargin: ${formatRupiah(r.margin)} (${r.prsnt}%)\nOngkir: ${formatRupiah(r.ongkir)} | Marg. in Ongkir: ${formatRupiah(r.margin_afs)} (${r.prsnt_mrgnt}%)\n`;
                });
            } else { eksStr = "Tidak ada data.\n"; }

            const replyMsg = `
📊 *REKAP SALES SPI HARI INI*
📅 ${today}

*--- 1. SUMMARY TOTAL ---*
${totalStr}

*--- 2. BY TIPE PAY ---*${payStr}
*--- 3. BY EKSPEDISI ---*${eksStr}
_Data diambil real-time dari server._
            `.trim();

            msg.reply(replyMsg);

        } catch (err) {
            console.error('Error Query Rekap SPI:', err);
            msg.reply('❌ Terjadi kesalahan saat menarik data Rekap SPI. Pastikan database aktif dan query benar.');
        }
    }

    // --- 5. FITUR REKAP SALES SPI (BULAN BERJALAN) ---
    else if (pesan === '.spibulan' || pesan === '.rekapspibulan') {
        console.log(`User ${msg.from} meminta laporan Rekap SPI Bulan Berjalan.`);
        msg.reply('⏳ Sedang menarik akumulasi data rekap SPI SATU BULAN. Mohon tunggu, proses ini mungkin agak lama...');

        try {
            const qEkspedisiBln = `
                select Ekspedisi, COUNT(DISTINCT dtl_cusno) AS member, count(obi_nopb) jumlah_pb, round(sum(gross),0) gross, round(sum(netto),0) netto, round(sum(margin),0) margin, round(((sum(margin)) / nullif(sum(netto),0))*100,2) prsnt, coalesce(sum(ongkir),0) ongkir, round((sum(margin)) - coalesce(sum(ongkir),0)) margin_afs, round((round((sum(margin)) - coalesce(sum(ongkir),0))) / nullif(sum(netto),0)*100,2) prsnt_mrgnt
                from (select obi_nopb, dtl_cusno, Ekspedisi, sum(dtl_gross) gross, sum(dtl_netto) netto, sum(dtl_margin) margin
                from (SELECT distinct dtl_outlet, dtl_suboutlet, dtl_cusno, dtl_namamember, dtl_struk_PB, obi_nopb, dtl_tanggal, dtl_struk, dtl_prdcd_ctn, dtl_qty_pcs, dtl_gross, dtl_netto, dtl_margin, ekspedisi, TIPE_BAYAR
                FROM (SELECT distinct * FROM (select distinct * from (select distinct * from (select distinct dtl_rtype, dtl_tanggal, dtl_jam, dtl_struk, dtl_stat, dtl_kasir, dtl_no_struk, dtl_seqno, dtl_prdcd_ctn, dtl_prdcd, dtl_nama_barang, dtl_unit, dtl_frac, dtl_tag, dtl_bkp, dtl_qty_pcs, dtl_qty, dtl_harga_jual, dtl_diskon, case when dtl_rtype='S' then dtl_gross else dtl_gross * -1 end as dtl_gross, case when dtl_rtype='R' then (dtl_netto * -1) else dtl_netto end as dtl_netto, case when dtl_rtype='R' then (dtl_hpp * -1) else dtl_hpp end as dtl_hpp, case when dtl_rtype='S' then dtl_netto - dtl_hpp else (dtl_netto - dtl_hpp) * -1 end as dtl_margin, dtl_k_div, dtl_nama_div, dtl_k_dept, dtl_nama_dept, dtl_k_katb, dtl_nama_katb, dtl_cusno, dtl_namamember, dtl_memberkhusus, dtl_outlet, dtl_suboutlet, dtl_kategori, dtl_sub_kategori, dtl_tipemember, dtl_group_member, hgb_kodesupplier as dtl_kodesupplier, sup_namasupplier as dtl_namasupplier
                from ( select distinct date_trunc('day', trjd_transactiondate) as dtl_tanggal, to_char(trjd_transactiondate, 'hh24:mi:ss') as dtl_jam, to_char(trjd_transactiondate, 'yyyymmdd') ||trjd_cashierstation|| trjd_create_by || trjd_transactionno || trjd_transactiontype as dtl_struk, trjd_cashierstation as dtl_stat, trjd_create_by as dtl_kasir, trjd_transactionno as dtl_no_struk, substr(trjd_prdcd, 1, 6) || '0' as dtl_prdcd_ctn, trjd_prdcd as dtl_prdcd, prd_deskripsipanjang as dtl_nama_barang, prd_unit as dtl_unit, prd_frac as dtl_frac, coalesce(prd_kodetag, ' ') as dtl_tag, trjd_flagtax1 as dtl_bkp, trjd_transactiontype as dtl_rtype, trim(trjd_divisioncode) as dtl_k_div, div_namadivisi as dtl_nama_div, substr(trjd_division, 1, 2) as dtl_k_dept, dep_namadepartement as dtl_nama_dept, substr(trjd_division, 3, 2) as dtl_k_katb, kat_namakategori as dtl_nama_katb, trjd_cus_kodemember as dtl_cusno, cus_namamember as dtl_namamember, cus_flagmemberkhusus as dtl_memberkhusus, cus_kodeoutlet as dtl_outlet, upper(cus_kodesuboutlet) as dtl_suboutlet, crm_kategori as dtl_kategori, crm_subkategori as dtl_sub_kategori, trjd_quantity as dtl_qty, trjd_unitprice as dtl_harga_jual, trjd_discount as dtl_diskon, trjd_seqno as dtl_seqno, case when cus_jenismember = 'T' then 'TMI' when cus_flagmemberkhusus = 'Y' then 'KHUSUS' when trjd_create_by in ('IDM', 'ID1', 'ID2') then 'IDM' when trjd_create_by in ('OMI', 'BKL') then 'OMI' else 'REGULER' end as dtl_tipemember, case when cus_flagmemberkhusus = 'Y' then 'GROUP_1_KHUSUS' when trjd_create_by = 'IDM' then 'GROUP_2_IDM' when trjd_create_by in ('OMI', 'BKL') then 'GROUP_3_OMI' when cus_flagmemberkhusus is null and cus_kodeoutlet = '6' then 'GROUP_4_END_USER' else 'GROUP_5_OTHERS' end as dtl_group_member, case when prd_unit = 'KG' and prd_frac = 1000 then trjd_quantity else trjd_quantity * prd_frac end as dtl_qty_pcs, case when trjd_flagtax1 = 'Y' and trjd_create_by in ('IDM', 'OMI', 'BKL') then trjd_nominalamt * 11.1 / 10 else trjd_nominalamt end as dtl_gross, case when trjd_divisioncode = '5' and substr(trjd_division, 1, 2) = '39' then case when 'Y' = 'Y' then trjd_nominalamt end else case when coalesce(tko_kodesbu, 'z') in ('O', 'I') then case when tko_tipeomi in ('HE', 'HG') then trjd_nominalamt - ( case when trjd_flagtax1 = 'Y' and coalesce(trjd_flagtax2, 'z') in ('Y', 'z') and coalesce(prd_kodetag, 'zz') <> 'Q' then (trjd_nominalamt - (trjd_nominalamt / (1 + (coalesce(prd_ppn, 10) / 100)))) else 0 end ) else trjd_nominalamt end else trjd_nominalamt - ( case when substr(trjd_create_by, 1, 2) = 'EX' then 0 else case when trjd_flagtax1 = 'Y' and coalesce(trjd_flagtax2, 'z') in ('Y', 'z') and coalesce(prd_kodetag, 'zz') <> 'Q' then (trjd_nominalamt - (trjd_nominalamt / (1 + (coalesce(prd_ppn, 10) / 100)))) else 0 end end ) end end as dtl_netto, case when trjd_divisioncode = '5' and substr(trjd_division, 1, 2) = '39' then case when 'Y' = 'Y' then trjd_nominalamt - ( case when prd_markupstandard is null then (5 * trjd_nominalamt) / 100 else (prd_markupstandard * trjd_nominalamt) / 100 end ) end else (trjd_quantity / case when prd_unit = 'KG' then 1000 else 1 end) * trjd_baseprice end as dtl_hpp
                from tbtr_jualdetail left join tbmaster_prodmast on trjd_prdcd = prd_prdcd left join tbmaster_tokoigr on trjd_cus_kodemember = tko_kodecustomer left join tbmaster_customer on trjd_cus_kodemember = cus_kodemember left join tbmaster_customercrm on trjd_cus_kodemember = crm_kodemember left join tbmaster_divisi on trjd_division = div_kodedivisi left join tbmaster_departement on substr(trjd_division, 1, 2) = dep_kodedepartement left join tbmaster_kategori on trjd_division = kat_kodedepartement || kat_kodekategori)sls left join (select distinct m.hgb_prdcd hgb_prdcd, m.hgb_kodesupplier, s.sup_namasupplier from tbmaster_hargabeli m left join tbmaster_supplier s on m.hgb_kodesupplier = s.sup_kodesupplier where m.hgb_tipe = '2' and m.hgb_recordid is null)gb on dtl_prdcd_ctn=hgb_prdcd) as detailstruk LEFT JOIN(SELECT distinct NON_PRDCD FROM TBMASTER_PLUNONPROMO) as PLU_NON ON dtl_prdcd_ctn = NON_PRDCD)VSSQ1 LEFT JOIN ( SELECT distinct jh_cus_kodemember, DATE_TRUNC('day', MIN(jh_transactiondate)) AS dtl_belanja_pertama, DATE_TRUNC('day', MAX(jh_transactiondate)) AS dtl_belanja_terakhir FROM tbtr_jualheader GROUP BY jh_cus_kodemember ) AS akt ON dtl_cusno = akt.jh_cus_kodemember) as sq1 LEFT JOIN (SELECT distinct DTL_STRUK_PB, OBI_NOPB, Ekspedisi, TIPE_BAYAR FROM (SELECT distinct To_char(obi_tglstruk, 'yyyymmdd') obi_tglstruk, obi_nostruk, obi_kdstation, CASE WHEN obi_tipebayar ='COD' THEN 'COD' ELSE 'TUNAI' END TIPE_BAYAR, CASE WHEN obi_kdekspedisi ='Ambil di Stock Point Indogrosir' then 'AT' Else 'Kirim' end Ekspedisi, obi_nopb, OBI_EKSPEDISI FROM TBTR_OBI_H) AS OBIH LEFT JOIN (SELECT distinct To_char(trjd_transactiondate, 'yyyymmdd') || trjd_cashierstation ||trjd_create_by ||trjd_transactionno ||trjd_transactiontype AS dtl_struk_PB, To_char(trjd_transactiondate, 'yyyymmdd') trjd_transactiondate, trjd_cashierstation, trjd_transactionno FROM TBTR_JUALDETAIL) JDTL ON OBI_TGLSTRUK = trjd_transactiondate AND OBI_NOSTRUK = trjd_transactionno AND OBI_KDSTATION = trjd_cashierstation) AS PBH ON dtl_struk = dtl_struk_PB) as vds WHERE dtl_tanggal::date BETWEEN date_trunc('month', current_date)::date AND current_date) as vds1 group by obi_nopb,dtl_cusno,Ekspedisi) as vds2 left join (select obi_nopb nopb, obi_trxid trx, round(awi_cost - obi_ekspedisi) ongkir from (SELECT obi_nopb, obi_tglpb, obi_tglstruk, obi_ekspedisi, obi_trxid FROM TBTR_OBI_H WHERE OBI_RECID='6' AND OBI_KDEKSPEDISI NOT LIKE 'Ambil%' and obi_nostruk is not null and obi_trxid is not null) as obi_h left join (select awi_nopb, awi_noorder, awi_tglorder, awi_cost from tbtr_awb_ipp ) as ipp on obi_nopb = awi_nopb and obi_trxid = awi_noorder where obi_tglstruk::date BETWEEN date_trunc('month', current_date)::date AND current_date) as ipp on obi_nopb = nopb group by Ekspedisi
            `;

            const qTipePayBln = `
                select TIPE_BAYAR, COUNT(DISTINCT dtl_cusno) AS member, count(obi_nopb) jumlah_pb, round(sum(gross),0) gross, round(sum(netto),0) netto, round(sum(margin),0) margin, round(((sum(margin)) / nullif(sum(netto),0))*100,2) prsnt, coalesce(sum(ongkir),0) ongkir, round((sum(margin)) - coalesce(sum(ongkir),0)) margin_afs, round((round((sum(margin)) - coalesce(sum(ongkir),0))) / nullif(sum(netto),0)*100,2) prsnt_mrgnt
                from (select obi_nopb, dtl_cusno, TIPE_BAYAR, sum(dtl_gross) gross, sum(dtl_netto) netto, sum(dtl_margin) margin
                from (SELECT distinct dtl_outlet, dtl_suboutlet, dtl_cusno, dtl_namamember, dtl_struk_PB, obi_nopb, dtl_tanggal, dtl_struk, dtl_prdcd_ctn, dtl_qty_pcs, dtl_gross, dtl_netto, dtl_margin, ekspedisi, TIPE_BAYAR
                FROM (SELECT distinct * FROM (select distinct * from (select distinct * from (select distinct dtl_rtype, dtl_tanggal, dtl_jam, dtl_struk, dtl_stat, dtl_kasir, dtl_no_struk, dtl_seqno, dtl_prdcd_ctn, dtl_prdcd, dtl_nama_barang, dtl_unit, dtl_frac, dtl_tag, dtl_bkp, dtl_qty_pcs, dtl_qty, dtl_harga_jual, dtl_diskon, case when dtl_rtype='S' then dtl_gross else dtl_gross * -1 end as dtl_gross, case when dtl_rtype='R' then (dtl_netto * -1) else dtl_netto end as dtl_netto, case when dtl_rtype='R' then (dtl_hpp * -1) else dtl_hpp end as dtl_hpp, case when dtl_rtype='S' then dtl_netto - dtl_hpp else (dtl_netto - dtl_hpp) * -1 end as dtl_margin, dtl_k_div, dtl_nama_div, dtl_k_dept, dtl_nama_dept, dtl_k_katb, dtl_nama_katb, dtl_cusno, dtl_namamember, dtl_memberkhusus, dtl_outlet, dtl_suboutlet, dtl_kategori, dtl_sub_kategori, dtl_tipemember, dtl_group_member, hgb_kodesupplier as dtl_kodesupplier, sup_namasupplier as dtl_namasupplier
                from ( select distinct date_trunc('day', trjd_transactiondate) as dtl_tanggal, to_char(trjd_transactiondate, 'hh24:mi:ss') as dtl_jam, to_char(trjd_transactiondate, 'yyyymmdd') ||trjd_cashierstation|| trjd_create_by || trjd_transactionno || trjd_transactiontype as dtl_struk, trjd_cashierstation as dtl_stat, trjd_create_by as dtl_kasir, trjd_transactionno as dtl_no_struk, substr(trjd_prdcd, 1, 6) || '0' as dtl_prdcd_ctn, trjd_prdcd as dtl_prdcd, prd_deskripsipanjang as dtl_nama_barang, prd_unit as dtl_unit, prd_frac as dtl_frac, coalesce(prd_kodetag, ' ') as dtl_tag, trjd_flagtax1 as dtl_bkp, trjd_transactiontype as dtl_rtype, trim(trjd_divisioncode) as dtl_k_div, div_namadivisi as dtl_nama_div, substr(trjd_division, 1, 2) as dtl_k_dept, dep_namadepartement as dtl_nama_dept, substr(trjd_division, 3, 2) as dtl_k_katb, kat_namakategori as dtl_nama_katb, trjd_cus_kodemember as dtl_cusno, cus_namamember as dtl_namamember, cus_flagmemberkhusus as dtl_memberkhusus, cus_kodeoutlet as dtl_outlet, upper(cus_kodesuboutlet) as dtl_suboutlet, crm_kategori as dtl_kategori, crm_subkategori as dtl_sub_kategori, trjd_quantity as dtl_qty, trjd_unitprice as dtl_harga_jual, trjd_discount as dtl_diskon, trjd_seqno as dtl_seqno, case when cus_jenismember = 'T' then 'TMI' when cus_flagmemberkhusus = 'Y' then 'KHUSUS' when trjd_create_by in ('IDM', 'ID1', 'ID2') then 'IDM' when trjd_create_by in ('OMI', 'BKL') then 'OMI' else 'REGULER' end as dtl_tipemember, case when cus_flagmemberkhusus = 'Y' then 'GROUP_1_KHUSUS' when trjd_create_by = 'IDM' then 'GROUP_2_IDM' when trjd_create_by in ('OMI', 'BKL') then 'GROUP_3_OMI' when cus_flagmemberkhusus is null and cus_kodeoutlet = '6' then 'GROUP_4_END_USER' else 'GROUP_5_OTHERS' end as dtl_group_member, case when prd_unit = 'KG' and prd_frac = 1000 then trjd_quantity else trjd_quantity * prd_frac end as dtl_qty_pcs, case when trjd_flagtax1 = 'Y' and trjd_create_by in ('IDM', 'OMI', 'BKL') then trjd_nominalamt * 11.1 / 10 else trjd_nominalamt end as dtl_gross, case when trjd_divisioncode = '5' and substr(trjd_division, 1, 2) = '39' then case when 'Y' = 'Y' then trjd_nominalamt end else case when coalesce(tko_kodesbu, 'z') in ('O', 'I') then case when tko_tipeomi in ('HE', 'HG') then trjd_nominalamt - ( case when trjd_flagtax1 = 'Y' and coalesce(trjd_flagtax2, 'z') in ('Y', 'z') and coalesce(prd_kodetag, 'zz') <> 'Q' then (trjd_nominalamt - (trjd_nominalamt / (1 + (coalesce(prd_ppn, 10) / 100)))) else 0 end ) else trjd_nominalamt end else trjd_nominalamt - ( case when substr(trjd_create_by, 1, 2) = 'EX' then 0 else case when trjd_flagtax1 = 'Y' and coalesce(trjd_flagtax2, 'z') in ('Y', 'z') and coalesce(prd_kodetag, 'zz') <> 'Q' then (trjd_nominalamt - (trjd_nominalamt / (1 + (coalesce(prd_ppn, 10) / 100)))) else 0 end end ) end end as dtl_netto, case when trjd_divisioncode = '5' and substr(trjd_division, 1, 2) = '39' then case when 'Y' = 'Y' then trjd_nominalamt - ( case when prd_markupstandard is null then (5 * trjd_nominalamt) / 100 else (prd_markupstandard * trjd_nominalamt) / 100 end ) end else (trjd_quantity / case when prd_unit = 'KG' then 1000 else 1 end) * trjd_baseprice end as dtl_hpp
                from tbtr_jualdetail left join tbmaster_prodmast on trjd_prdcd = prd_prdcd left join tbmaster_tokoigr on trjd_cus_kodemember = tko_kodecustomer left join tbmaster_customer on trjd_cus_kodemember = cus_kodemember left join tbmaster_customercrm on trjd_cus_kodemember = crm_kodemember left join tbmaster_divisi on trjd_division = div_kodedivisi left join tbmaster_departement on substr(trjd_division, 1, 2) = dep_kodedepartement left join tbmaster_kategori on trjd_division = kat_kodedepartement || kat_kodekategori)sls left join (select distinct m.hgb_prdcd hgb_prdcd, m.hgb_kodesupplier, s.sup_namasupplier from tbmaster_hargabeli m left join tbmaster_supplier s on m.hgb_kodesupplier = s.sup_kodesupplier where m.hgb_tipe = '2' and m.hgb_recordid is null)gb on dtl_prdcd_ctn=hgb_prdcd) as detailstruk LEFT JOIN(SELECT distinct NON_PRDCD FROM TBMASTER_PLUNONPROMO) as PLU_NON ON dtl_prdcd_ctn = NON_PRDCD)VSSQ1 LEFT JOIN ( SELECT distinct jh_cus_kodemember, DATE_TRUNC('day', MIN(jh_transactiondate)) AS dtl_belanja_pertama, DATE_TRUNC('day', MAX(jh_transactiondate)) AS dtl_belanja_terakhir FROM tbtr_jualheader GROUP BY jh_cus_kodemember ) AS akt ON dtl_cusno = akt.jh_cus_kodemember) as sq1 LEFT JOIN (SELECT distinct DTL_STRUK_PB, OBI_NOPB, Ekspedisi, TIPE_BAYAR FROM (SELECT distinct To_char(obi_tglstruk, 'yyyymmdd') obi_tglstruk, obi_nostruk, obi_kdstation, CASE WHEN obi_tipebayar ='COD' THEN 'COD' ELSE 'TUNAI' END TIPE_BAYAR, CASE WHEN obi_kdekspedisi ='Ambil di Stock Point Indogrosir' then 'AT' Else 'Kirim' end Ekspedisi, obi_nopb, OBI_EKSPEDISI FROM TBTR_OBI_H) AS OBIH LEFT JOIN (SELECT distinct To_char(trjd_transactiondate, 'yyyymmdd') || trjd_cashierstation ||trjd_create_by ||trjd_transactionno ||trjd_transactiontype AS dtl_struk_PB, To_char(trjd_transactiondate, 'yyyymmdd') trjd_transactiondate, trjd_cashierstation, trjd_transactionno FROM TBTR_JUALDETAIL) JDTL ON OBI_TGLSTRUK = trjd_transactiondate AND OBI_NOSTRUK = trjd_transactionno AND OBI_KDSTATION = trjd_cashierstation) AS PBH ON dtl_struk = dtl_struk_PB) as vds WHERE dtl_tanggal::date BETWEEN date_trunc('month', current_date)::date AND current_date) as vds1 group by obi_nopb,dtl_cusno,TIPE_BAYAR) as vds2 left join (select obi_nopb nopb, obi_trxid trx, round(awi_cost - obi_ekspedisi) ongkir from (SELECT obi_nopb, obi_tglpb, obi_tglstruk, obi_ekspedisi, obi_trxid FROM TBTR_OBI_H WHERE OBI_RECID='6' AND OBI_KDEKSPEDISI NOT LIKE 'Ambil%' and obi_nostruk is not null and obi_trxid is not null) as obi_h left join (select awi_nopb, awi_noorder, awi_tglorder, awi_cost from tbtr_awb_ipp ) as ipp on obi_nopb = awi_nopb and obi_trxid = awi_noorder where obi_tglstruk::date BETWEEN date_trunc('month', current_date)::date AND current_date) as ipp on obi_nopb = nopb group by TIPE_BAYAR
            `;

            const qSpiTotalBln = `
                SELECT MEMBER, JUMLAH_PB, ITEM_MIX, GROSS, NETTO, MARGIN, PRSNT, ONGKIR, MARGIN_AFS, PRSNT_MRGNT
                FROM (
                    select COUNT(DISTINCT dtl_cusno) AS member, count(obi_nopb) jumlah_pb, round(sum(gross),0) gross, round(sum(netto),0) netto, round(sum(margin),0) margin, round(((sum(margin)) / nullif(sum(netto),0))*100,2) prsnt, coalesce(sum(ongkir),0) ongkir, round((sum(margin)) - coalesce(sum(ongkir),0)) margin_afs, round((round((sum(margin)) - coalesce(sum(ongkir),0))) / nullif(sum(netto),0)*100,2) prsnt_mrgnt
                    from ( select obi_nopb, dtl_cusno, sum(dtl_gross) gross, sum(dtl_netto) netto, sum(dtl_margin) margin
                    from ( SELECT distinct dtl_outlet, dtl_suboutlet, dtl_cusno, dtl_namamember, dtl_struk_PB, obi_nopb, dtl_tanggal, dtl_struk, dtl_prdcd_ctn, dtl_qty_pcs, dtl_gross, dtl_netto, dtl_margin, ekspedisi FROM ( SELECT distinct * FROM ( select distinct * from ( select distinct * from ( select distinct dtl_rtype, dtl_tanggal, dtl_jam, dtl_struk, dtl_stat, dtl_kasir, dtl_no_struk, dtl_seqno, dtl_prdcd_ctn, dtl_prdcd, dtl_nama_barang, dtl_unit, dtl_frac, dtl_tag, dtl_bkp, dtl_qty_pcs, dtl_qty, dtl_harga_jual, dtl_diskon, case when dtl_rtype='S' then dtl_gross else dtl_gross * -1 end as dtl_gross, case when dtl_rtype='R' then (dtl_netto * -1) else dtl_netto end as dtl_netto, case when dtl_rtype='R' then (dtl_hpp * -1) else dtl_hpp end as dtl_hpp, case when dtl_rtype='S' then dtl_netto - dtl_hpp else (dtl_netto - dtl_hpp) * -1 end as dtl_margin, dtl_k_div, dtl_nama_div, dtl_k_dept, dtl_nama_dept, dtl_k_katb, dtl_nama_katb, dtl_cusno, dtl_namamember, dtl_memberkhusus, dtl_outlet, dtl_suboutlet, dtl_kategori, dtl_sub_kategori, dtl_tipemember, dtl_group_member, hgb_kodesupplier as dtl_kodesupplier, sup_namasupplier as dtl_namasupplier from ( select distinct date_trunc('day', trjd_transactiondate) as dtl_tanggal, to_char(trjd_transactiondate, 'hh24:mi:ss') as dtl_jam, to_char(trjd_transactiondate, 'yyyymmdd') ||trjd_cashierstation|| trjd_create_by || trjd_transactionno || trjd_transactiontype as dtl_struk, trjd_cashierstation as dtl_stat, trjd_create_by as dtl_kasir, trjd_transactionno as dtl_no_struk, substr(trjd_prdcd, 1, 6) || '0' as dtl_prdcd_ctn, trjd_prdcd as dtl_prdcd, prd_deskripsipanjang as dtl_nama_barang, prd_unit as dtl_unit, prd_frac as dtl_frac, coalesce(prd_kodetag, ' ') as dtl_tag, trjd_flagtax1 as dtl_bkp, trjd_transactiontype as dtl_rtype, trim(trjd_divisioncode) as dtl_k_div, div_namadivisi as dtl_nama_div, substr(trjd_division, 1, 2) as dtl_k_dept, dep_namadepartement as dtl_nama_dept, substr(trjd_division, 3, 2) as dtl_k_katb, kat_namakategori as dtl_nama_katb, trjd_cus_kodemember as dtl_cusno, cus_namamember as dtl_namamember, cus_flagmemberkhusus as dtl_memberkhusus, cus_kodeoutlet as dtl_outlet, upper(cus_kodesuboutlet) as dtl_suboutlet, crm_kategori as dtl_kategori, crm_subkategori as dtl_sub_kategori, trjd_quantity as dtl_qty, trjd_unitprice as dtl_harga_jual, trjd_discount as dtl_diskon, trjd_seqno as dtl_seqno, case when cus_jenismember = 'T' then 'TMI' when cus_flagmemberkhusus = 'Y' then 'KHUSUS' when trjd_create_by in ('IDM', 'ID1', 'ID2') then 'IDM' when trjd_create_by in ('OMI', 'BKL') then 'OMI' else 'REGULER' end as dtl_tipemember, case when cus_flagmemberkhusus = 'Y' then 'GROUP_1_KHUSUS' when trjd_create_by = 'IDM' then 'GROUP_2_IDM' when trjd_create_by in ('OMI', 'BKL') then 'GROUP_3_OMI' when cus_flagmemberkhusus is null and cus_kodeoutlet = '6' then 'GROUP_4_END_USER' else 'GROUP_5_OTHERS' end as dtl_group_member, case when prd_unit = 'KG' and prd_frac = 1000 then trjd_quantity else trjd_quantity * prd_frac end as dtl_qty_pcs, case when trjd_flagtax1 = 'Y' and trjd_create_by in ('IDM', 'OMI', 'BKL') then trjd_nominalamt * 11.1 / 10 else trjd_nominalamt end as dtl_gross, case when trjd_divisioncode = '5' and substr(trjd_division, 1, 2) = '39' then case when 'Y' = 'Y' then trjd_nominalamt end else case when coalesce(tko_kodesbu, 'z') in ('O', 'I') then case when tko_tipeomi in ('HE', 'HG') then trjd_nominalamt - ( case when trjd_flagtax1 = 'Y' and coalesce(trjd_flagtax2, 'z') in ('Y', 'z') and coalesce(prd_kodetag, 'zz') <> 'Q' then (trjd_nominalamt - (trjd_nominalamt / (1 + (coalesce(prd_ppn, 10) / 100)))) else 0 end ) else trjd_nominalamt end else trjd_nominalamt - ( case when substr(trjd_create_by, 1, 2) = 'EX' then 0 else case when trjd_flagtax1 = 'Y' and coalesce(trjd_flagtax2, 'z') in ('Y', 'z') and coalesce(prd_kodetag, 'zz') <> 'Q' then (trjd_nominalamt - (trjd_nominalamt / (1 + (coalesce(prd_ppn, 10) / 100)))) else 0 end end ) end end as dtl_netto, case when trjd_divisioncode = '5' and substr(trjd_division, 1, 2) = '39' then case when 'Y' = 'Y' then trjd_nominalamt - ( case when prd_markupstandard is null then (5 * trjd_nominalamt) / 100 else (prd_markupstandard * trjd_nominalamt) / 100 end ) end else (trjd_quantity / case when prd_unit = 'KG' then 1000 else 1 end) * trjd_baseprice end as dtl_hpp from tbtr_jualdetail left join tbmaster_prodmast on trjd_prdcd = prd_prdcd left join tbmaster_tokoigr on trjd_cus_kodemember = tko_kodecustomer left join tbmaster_customer on trjd_cus_kodemember = cus_kodemember left join tbmaster_customercrm on trjd_cus_kodemember = crm_kodemember left join tbmaster_divisi on trjd_division = div_kodedivisi left join tbmaster_departement on substr(trjd_division, 1, 2) = dep_kodedepartement left join tbmaster_kategori on trjd_division = kat_kodedepartement || kat_kodekategori )sls left join ( select distinct m.hgb_prdcd hgb_prdcd, m.hgb_kodesupplier, s.sup_namasupplier from tbmaster_hargabeli m left join tbmaster_supplier s on m.hgb_kodesupplier = s.sup_kodesupplier where m.hgb_tipe = '2' and m.hgb_recordid is null )gb on dtl_prdcd_ctn=hgb_prdcd ) as detailstruk LEFT JOIN(SELECT distinct NON_PRDCD FROM TBMASTER_PLUNONPROMO) as PLU_NON ON dtl_prdcd_ctn = NON_PRDCD )VSSQ1 LEFT JOIN ( SELECT distinct jh_cus_kodemember, DATE_TRUNC('day', MIN(jh_transactiondate)) AS dtl_belanja_pertama, DATE_TRUNC('day', MAX(jh_transactiondate)) AS dtl_belanja_terakhir FROM tbtr_jualheader GROUP BY jh_cus_kodemember ) AS akt ON dtl_cusno = akt.jh_cus_kodemember ) as sq1 LEFT JOIN ( SELECT distinct DTL_STRUK_PB, OBI_NOPB, Ekspedisi, TIPE_BAYAR FROM ( SELECT distinct To_char(obi_tglstruk, 'yyyymmdd') obi_tglstruk, obi_nostruk, obi_kdstation, CASE WHEN obi_tipebayar ='COD' THEN 'COD' ELSE 'TUNAI' END TIPE_BAYAR, CASE WHEN obi_kdekspedisi ='Ambil di Stock Point Indogrosir' then 'AT' Else 'Kirim' end Ekspedisi, obi_nopb, OBI_EKSPEDISI FROM TBTR_OBI_H ) AS OBIH LEFT JOIN ( SELECT distinct To_char(trjd_transactiondate, 'yyyymmdd') || trjd_cashierstation ||trjd_create_by ||trjd_transactionno ||trjd_transactiontype AS dtl_struk_PB, To_char(trjd_transactiondate, 'yyyymmdd') trjd_transactiondate, trjd_cashierstation, trjd_transactionno FROM TBTR_JUALDETAIL ) JDTL ON OBI_TGLSTRUK = trjd_transactiondate AND OBI_NOSTRUK = trjd_transactionno AND OBI_KDSTATION = trjd_cashierstation ) AS PBH ON dtl_struk = dtl_struk_PB ) as vds WHERE dtl_tanggal::date BETWEEN date_trunc('month', current_date)::date AND current_date ) as vds1 group by obi_nopb,dtl_cusno ) as vds2 left join ( select obi_nopb nopb, obi_trxid trx, round(awi_cost - obi_ekspedisi) ongkir from ( SELECT obi_nopb, obi_tglpb, obi_tglstruk, obi_ekspedisi, obi_trxid FROM TBTR_OBI_H WHERE OBI_RECID='6' AND OBI_KDEKSPEDISI NOT LIKE 'Ambil%' and obi_nostruk is not null and obi_trxid is not null ) as obi_h left join ( select awi_nopb, awi_noorder, awi_tglorder, awi_cost from tbtr_awb_ipp ) as ipp on obi_nopb = awi_nopb and obi_trxid = awi_noorder WHERE obi_tglstruk::date BETWEEN date_trunc('month', current_date)::date AND current_date ) as ipp on obi_nopb = nopb )H1 LEFT JOIN ( SELECT ROUND( (SUM(JML_ITEM)::numeric / NULLIF(COUNT(MEMBER),0)), 1) AS ITEM_MIX FROM ( SELECT TO_CHAR(trjd_transactiondate, 'DD-MM-YY') AS TANGGAL, trjd_cus_kodemember AS MEMBER, COUNT(DISTINCT TRJD_PRDCD) AS JML_ITEM FROM TBTR_JUALDETAIL WHERE DATE(trjd_transactiondate) BETWEEN date_trunc('month', current_date)::date AND current_date GROUP BY TO_CHAR(trjd_transactiondate, 'DD-MM-YY'), trjd_cus_kodemember ) AS sub ) H3 ON 1=1
            `;

            const [resEksBln, resPayBln, resTotalBln] = await Promise.all([
                db.query(qEkspedisiBln),
                db.query(qTipePayBln),
                db.query(qSpiTotalBln)
            ]);

            const date = new Date();
            const firstDay = new Date(date.getFullYear(), date.getMonth(), 1).toLocaleDateString('id-ID', {day: 'numeric', month: 'short', year: 'numeric'});
            const currentDay = date.toLocaleDateString('id-ID', {day: 'numeric', month: 'short', year: 'numeric'});
            const periodStr = `${firstDay} - ${currentDay}`;

            let totalStr = "Tidak ada data.";
            if (resTotalBln.rows.length > 0) {
                const rt = resTotalBln.rows[0];
                totalStr = `*Total Member:* ${formatAngka(rt.member)}\n*Total PB:* ${formatAngka(rt.jumlah_pb)}\n*Item Mix:* ${formatAngka(rt.item_mix)}\n*Gross:* ${formatRupiah(rt.gross)}\n*Netto:* ${formatRupiah(rt.netto)}\n*Margin:* ${formatRupiah(rt.margin)} (${rt.prsnt}%)\n*Ongkir:* ${formatRupiah(rt.ongkir)}\n*Margin in Ongkir:* ${formatRupiah(rt.margin_afs)} (${rt.prsnt_mrgnt}%)`;
            }

            let payStr = "";
            if (resPayBln.rows.length > 0) {
                resPayBln.rows.forEach(r => {
                    payStr += `\n🔹 *${r.tipe_bayar}*\nMember: ${r.member} | PB: ${r.jumlah_pb}\nGross: ${formatRupiah(r.gross)} | Netto: ${formatRupiah(r.netto)}\nMargin: ${formatRupiah(r.margin)} (${r.prsnt}%)\nOngkir: ${formatRupiah(r.ongkir)} | Marg. in Ongkir: ${formatRupiah(r.margin_afs)} (${r.prsnt_mrgnt}%)\n`;
                });
            } else { payStr = "Tidak ada data.\n"; }

            let eksStr = "";
            if (resEksBln.rows.length > 0) {
                resEksBln.rows.forEach(r => {
                    eksStr += `\n🚚 *${r.ekspedisi}*\nMember: ${r.member} | PB: ${r.jumlah_pb}\nGross: ${formatRupiah(r.gross)} | Netto: ${formatRupiah(r.netto)}\nMargin: ${formatRupiah(r.margin)} (${r.prsnt}%)\nOngkir: ${formatRupiah(r.ongkir)} | Marg. in Ongkir: ${formatRupiah(r.margin_afs)} (${r.prsnt_mrgnt}%)\n`;
                });
            } else { eksStr = "Tidak ada data.\n"; }

            const replyMsg = `
📊 *REKAP SALES SPI BULAN BERJALAN*
📅 ${periodStr}

*--- 1. SUMMARY TOTAL ---*
${totalStr}

*--- 2. BY TIPE PAY ---*${payStr}
*--- 3. BY EKSPEDISI ---*${eksStr}
            `.trim();

            msg.reply(replyMsg);

        } catch (err) {
            console.error('Error Query Rekap SPI Bulanan:', err);
            msg.reply('❌ Terjadi kesalahan saat menarik data Rekap SPI Bulanan. Pastikan database aktif dan query benar.');
        }
    }

    // --- 6. FITUR CEK MARGIN MINUS ---
    else if (pesan === '.cekmarmin' || pesan === '.marmin') {
        console.log(`User ${msg.from} meminta laporan Margin Minus.`);
        msg.reply('⏳ Sedang mengecek data margin minus. Mohon tunggu...');

        try {
            const queryMargin = `
                SELECT PRD_KODEDIVISI DIV,
                  PRD_PRDCD PLU,
                  PRD_DESKRIPSIPANJANG DESKRIPSI,
                  PRD_FRAC FRAC,
                  PRD_UNIT UNIT,
                  PRD_KODETAG TAG,
                  ST_SALDOAKHIR LPP,
                  PRD_HRGJUAL HRG,
                  PRMD_HRGJUAL HRG_P,
                  LCOST LCOST_PCS,
                  ACOST ACOST_PCS,
                  ACOST_INCLUDE A_COST_INC,
                  ROUND(MARGIN_A::numeric, 2) MARGIN,
                  ROUND(MARGIN_L::numeric, 2) MARGIN_LCOST,
                  ROUND(MARGIN_A_MD::numeric, 2) MARGIN_A_MD,
                  ROUND(MARGIN_L_MD::numeric, 2) MARGIN_L_MD
                FROM
                  (SELECT PRD_KODEDIVISI,
                    PRD_PRDCD,
                    PRD_DESKRIPSIPANJANG,
                    PRD_FRAC,
                    PRD_UNIT,
                    PRD_KODETAG,
                    ST_SALDOAKHIR,
                    PRD_HRGJUAL,
                    PRMD_HRGJUAL,
                    LCOST,
                    ACOST,
                    ACOST_INCLUDE,
                    MARGIN_A,
                    MARGIN_L,
                    
                        CASE
                          WHEN PRD_UNIT='KG'
                          THEN (((PRMD_HRGJUAL-(ST_AVGCOST*PRD_FRAC/1000))/PRMD_HRGJUAL)*100)
                          WHEN COALESCE(prd_flagbkp1,'T') ='Y' and COALESCE(prd_flagbkp2,'T') ='Y'
                          THEN (((PRMD_HRGJUAL/1.11)-(ST_AVGCOST*PRD_FRAC))/(PRMD_HRGJUAL/1.11)*100)
                          ELSE (((PRMD_HRGJUAL-(ST_AVGCOST*PRD_FRAC))/PRMD_HRGJUAL)*100)
                        END AS MARGIN_A_MD,
                    
                        CASE
                          WHEN PRD_UNIT='KG'
                          THEN (((PRMD_HRGJUAL-(ST_LASTCOST*PRD_FRAC/1000))/PRMD_HRGJUAL)*100)
                          WHEN COALESCE(prd_flagbkp1,'T') ='Y' and COALESCE(prd_flagbkp2,'T') ='Y'
                          THEN (((PRMD_HRGJUAL/1.11)-(ST_LASTCOST*PRD_FRAC))/(PRMD_HRGJUAL/1.11)*100)
                          ELSE (((PRMD_HRGJUAL-(ST_LASTCOST*PRD_FRAC))/PRMD_HRGJUAL)*100)
                        END AS MARGIN_L_MD FROM(SELECT PRD_KODEDIVISI,
                  PRD_PRDCD,
                  PRD_DESKRIPSIPANJANG,
                  PRD_FRAC,
                  PRD_UNIT,
                  PRD_KODETAG,
                  ST_SALDOAKHIR,
                  PRD_HRGJUAL,
                  ST_LASTCOST,prd_flagbkp2,prd_flagbkp1,ST_AVGCOST,
                  CASE
                    WHEN PRD_UNIT='KG'
                    THEN (ST_LASTCOST*PRD_FRAC)/1000
                    ELSE ST_LASTCOST *PRD_FRAC
                  END AS LCOST,
                  CASE
                    WHEN PRD_UNIT='KG'
                    THEN (ST_AVGCOST*PRD_FRAC)/1000
                    ELSE ST_AVGCOST *PRD_FRAC
                  END AS ACOST,
                  CASE
                    WHEN PRD_UNIT='KG'
                    THEN ((ST_AVGCOST*PRD_FRAC)/1000)*1.11
                    ELSE (ST_AVGCOST *PRD_FRAC)*1.11
                  END AS ACOST_INCLUDE,
                    
                        CASE
                          WHEN PRD_UNIT='KG'
                          THEN (((PRD_HRGJUAL-(ST_AVGCOST*PRD_FRAC/1000))/PRD_HRGJUAL)*100)
                          WHEN COALESCE(prd_flagbkp1,'T') ='Y' and COALESCE(prd_flagbkp2,'T') ='Y'
                          THEN (((PRD_HRGJUAL/1.11)-(ST_AVGCOST*PRD_FRAC))/(PRD_HRGJUAL/1.11)*100)
                          ELSE (((PRD_HRGJUAL-(ST_AVGCOST*PRD_FRAC))/PRD_HRGJUAL)*100)
                        END AS MARGIN_A,
                  
                        CASE
                          WHEN PRD_UNIT='KG'
                          THEN (((PRD_HRGJUAL-(ST_LASTCOST*PRD_FRAC/1000))/PRD_HRGJUAL)*100)
                          WHEN COALESCE(prd_flagbkp1,'T') ='Y' and COALESCE(prd_flagbkp2,'T') ='Y'
                          THEN (((PRD_HRGJUAL/1.11)-(ST_LASTCOST*PRD_FRAC))/(PRD_HRGJUAL/1.11)*100)
                          ELSE (((PRD_HRGJUAL-(ST_LASTCOST*PRD_FRAC))/PRD_HRGJUAL)*100)
                        END AS MARGIN_L
                  
                FROM
                (SELECT SUBSTR(PRD_PRDCD,1,6)
                  ||0 PLU,
                  PRD_PRDCD,
                  PRD_KODEDIVISI,
                  PRD_KODEDEPARTEMENT,
                  PRD_KODEKATEGORIBARANG,
                  PRD_KODETAG,
                  PRD_DESKRIPSIPANJANG,
                  PRD_UNIT,
                  PRD_FRAC,
                  PRD_HRGJUAL,
                  prd_flagbkp1,
                  prd_flagbkp2
                FROM tbmaster_prodmast
                )prd LEFT JOIN
                (SELECT ST_PRDCD,
                  ST_SALDOAKHIR,
                  ST_LASTCOST,
                  ST_AVGCOST
                FROM tbmaster_Stock
                WHERE st_lokasi='01'
                )stk ON prd.PLU=stk.st_prdcd 
                  WHERE COALESCE (PRD_KODETAG,'0') NOT IN ('N','X','Z') AND ST_SALDOAKHIR <>0 ORDER BY PRD_PRDCD ASC)HRG_N LEFT JOIN 
                 (SELECT PRMD_PRDCD AS PLUMD,
                  PRMD_HRGJUAL
                FROM TBTR_PROMOMD
                WHERE CURRENT_DATE BETWEEN DATE(PRMD_TGLAWAL) AND DATE(PRMD_TGLAKHIR)
                )PRMD ON HRG_N.PRD_PRDCD=PRMD.PLUMD)MARGINM WHERE (MARGIN_A<0 OR MARGIN_A_MD<0)
            `;

            const res = await db.query(queryMargin);
            const data = res.rows;

            if (data.length > 0) {
                const limit = 10;
                const totalMinus = data.length;
                
                let listMsg = `⚠️ *Ditemukan ${totalMinus} Produk dengan Margin Minus*\n`;
                listMsg += `_Menampilkan max ${limit} produk:_\n\n`;

                data.slice(0, limit).forEach((row, i) => {
                    let minusInfo = '';
                    if (row.margin < 0 && row.margin_a_md < 0) {
                        minusInfo = `*Normal:* ${row.margin}% | *MD:* ${row.margin_a_md}%`;
                    } else if (row.margin < 0) {
                        minusInfo = `*Normal:* ${row.margin}%`;
                    } else if (row.margin_a_md < 0) {
                        minusInfo = `*MD:* ${row.margin_a_md}%`;
                    }

                    listMsg += `*${i + 1}. [${row.div}] ${row.deskripsi.trim()}*\n`;
                    listMsg += `├ PLU: ${row.plu}\n`;
                    listMsg += `├ Stock: ${row.lpp}\n`;
                    listMsg += `└ Mgn: ${minusInfo}\n\n`;
                });

                if (totalMinus > limit) {
                    listMsg += `_...dan ${totalMinus - limit} produk lainnya._\n`;
                    listMsg += `_Cek web portal untuk detail lengkap._`;
                }

                msg.reply(listMsg.trim());
            } else {
                msg.reply("✅ *Aman!* Tidak ditemukan produk dengan margin minus (Harga Normal & Promo MD) saat ini.");
            }

        } catch (err) {
            console.error('Error Query Margin Minus:', err);
            msg.reply('❌ Terjadi kesalahan saat menarik data Margin Minus.');
        }
    }

    // --- 7. FITUR CEK PB ONGKIR MANUAL (Bisa filter Hari Ini, Kemarin, Tanggal Tertentu, atau Bulan Berjalan) ---
    else if (pesan === '.cekpbongkir' || pesan === '.pbongkir' || pesan.startsWith('.cekpbongkir ') || pesan.startsWith('.pbongkir ')) {
        const parts = pesan.trim().split(/\s+/);
        const arg = parts.slice(1).join(' ').trim();

        let whereClause = '';
        let labelPeriode = '';
        let queryParams = [];

        if (!arg || arg === 'hari ini' || arg === 'today' || arg === 'skrg') {
            whereClause = `obi_tglpb::date = CURRENT_DATE`;
            labelPeriode = `Hari Ini (${new Date().toLocaleDateString('id-ID')})`;
        } else if (arg === 'kemarin' || arg === 'kmrn' || arg === 'yesterday') {
            whereClause = `obi_tglpb::date = CURRENT_DATE - INTERVAL '1 day'`;
            const yest = new Date();
            yest.setDate(yest.getDate() - 1);
            labelPeriode = `Kemarin (${yest.toLocaleDateString('id-ID')})`;
        } else if (arg === 'all' || arg === 'bulan' || arg === 'semua') {
            whereClause = `obi_tglpb BETWEEN DATE_TRUNC('month', CURRENT_DATE) AND CURRENT_DATE`;
            labelPeriode = `Bulan Berjalan (${new Date().toLocaleDateString('id-ID', { month: 'long', year: 'numeric' })})`;
        } else {
            // Coba parsing tanggal
            let targetDate = null;
            if (/^\d{4}-\d{2}-\d{2}$/.test(arg)) {
                targetDate = arg;
            } else if (/^\d{8}$/.test(arg)) {
                targetDate = `${arg.slice(0, 4)}-${arg.slice(4, 6)}-${arg.slice(6, 8)}`;
            } else {
                const dmy = arg.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
                if (dmy) {
                    const d = dmy[1].padStart(2, '0');
                    const m = dmy[2].padStart(2, '0');
                    const y = dmy[3];
                    targetDate = `${y}-${m}-${d}`;
                } else if (/^\d{1,2}$/.test(arg)) {
                    const day = parseInt(arg);
                    if (day >= 1 && day <= 31) {
                        const now = new Date();
                        const y = now.getFullYear();
                        const m = String(now.getMonth() + 1).padStart(2, '0');
                        const d = String(day).padStart(2, '0');
                        targetDate = `${y}-${m}-${d}`;
                    }
                }
            }

            if (targetDate) {
                whereClause = `obi_tglpb::date = $1::date`;
                queryParams.push(targetDate);
                labelPeriode = `Tanggal ${targetDate}`;
            } else {
                msg.reply(`⚠️ *Format Tanggal Tidak Dikenal:*\nKetik contoh:\n• *.pbongkir* (Hari ini)\n• *.pbongkir kemarin* (Kemarin)\n• *.pbongkir 2026-10-12* atau *.pbongkir 12-10-2026*\n• *.pbongkir all* (Semua bulan ini)`);
                return;
            }
        }

        console.log(`User ${msg.from} meminta laporan PB Ongkir (${labelPeriode}).`);
        msg.reply(`⏳ Sedang mengecek PB Ongkir untuk *${labelPeriode}*...`);

        try {
            const queryOngkirManual = `
                SELECT
                    obi_nopb AS NOPB,
                    obi_kdmember AS MEMBER,
                    cus_namamember AS NAMA,
                    cus_pic_member AS MR,
                    cus_alamatmember8 AS TUJUAN_KIRIM,
                    TO_CHAR(obi_tglpb, 'YYYY-MM-DD') AS TGL_PB,
                    obi_ekspedisi AS ONGKIR,
                    obi_ttlorder + obi_ttlppn - obi_ttldiskon AS RP_PESANAN
                FROM
                    tbtr_obi_h
                LEFT JOIN
                    tbmaster_customer ON obi_kdmember = cus_kodemember AND cus_kodeigr = '2P'
                WHERE 
                    ${whereClause}
                    AND obi_kdekspedisi IN ('Indopaket Mobil (Max 2 Ton)', 'Indopaket Motor (Max 25kg) NEXTDAY')
                    AND obi_recid IS NULL
                    AND obi_EKSPEDISI > '1'
                ORDER BY
                    obi_tglpb ASC, obi_nopb ASC
            `;

            const res = await db.query(queryOngkirManual, queryParams);

            if (res.rows.length > 0) {
                let totalOngkir = 0;
                let totalPesanan = 0;

                res.rows.forEach(r => {
                    totalOngkir += parseFloat(r.ongkir || 0);
                    totalPesanan += parseFloat(r.rp_pesanan || 0);
                });

                let replyMsg = `🚚 *DAFTAR PB ONGKIR (SIAP SEND HANDHELD)* 🚚\n`;
                replyMsg += `📅 Periode: *${labelPeriode}*\n`;
                replyMsg += `📊 Total PB: *${res.rows.length} PB*\n`;
                replyMsg += `💰 Total Ongkir: *${formatRupiah(totalOngkir)}*\n`;
                replyMsg += `💵 Total Nilai: *${formatRupiah(totalPesanan)}*\n`;
                replyMsg += `---------------------------\n\n`;

                const limitDisplay = 30;
                const rowsToDisplay = res.rows.slice(0, limitDisplay);

                rowsToDisplay.forEach((row, i) => {
                    const picMR = row.mr && row.mr.trim() ? row.mr.trim() : '-';
                    replyMsg += `${i + 1}. *${row.nopb}*\n`;
                    replyMsg += `   📅 Tgl PB: ${row.tgl_pb}\n`;
                    replyMsg += `   👤 Member: ${row.member} - ${row.nama ? row.nama.trim() : '-'}\n`;
                    replyMsg += `   👤 PIC/MR: ${picMR}\n`;
                    replyMsg += `   📍 Tujuan: ${row.tujuan_kirim || '-'}\n`;
                    replyMsg += `   💰 Ongkir: ${formatRupiah(row.ongkir)}\n`;
                    replyMsg += `   💵 Pesanan: ${formatRupiah(row.rp_pesanan)}\n`;
                    replyMsg += `   📝 Status: _SIAP SEND HANDHELD_\n\n`;
                });

                if (res.rows.length > limitDisplay) {
                    replyMsg += `_...dan ${res.rows.length - limitDisplay} PB lainnya (Menampilkan 30 dari ${res.rows.length} PB). Gunakan .pbongkir <tanggal> untuk melihat detail per tanggal._\n`;
                }

                msg.reply(replyMsg.trim());
            } else {
                msg.reply(`Bersih! Tidak ada PB Ongkir (Siap Send Handheld) untuk ${labelPeriode}.`);
            }
        } catch (err) {
            console.error('Error Query PB Ongkir Manual:', err);
            msg.reply('❌ Gagal mengambil data PB Ongkir.');
        }
    }

    // --- 8. FITUR CEK KASIR MANUAL ---
    else if (pesan === '.cekkasir' || pesan === '.kasir') {
        console.log(`User ${msg.from} meminta status kasir.`);
        msg.reply('⏳ Sedang mengecek status Open/Closing seluruh kasir...');
        
        try {
            const queryCekKasir = `
                SELECT SLS.STAT AS STATION,
                SLS.KASIR AS KASIR,
                USR.USERNAME AS NAMA,
                SLS.CUSTOMER AS CUSTOMER,
                SLS.STRUK AS STRUK,
                SLS.PRODUK AS PRODUK,
                SLS.GROSS AS GROSS,
                SLS.NETTO AS NETTO,
                SLS.HPP AS HPP,
                SLS.MARGIN AS MARGIN,
                CASE
                    WHEN SLS.STAT || '.' || SLS.KASIR IN (
                        SELECT JS_CASHIERSTATION || '.' || JS_CASHIERID
                        FROM (
                            SELECT JS_KODEIGR, JS_RECORDID, JS_CASHIERID, JS_CASHIERSTATION, JS_TRANSACTIONDATE, JS_CASHSTARTAMT, JS_TOTSALESAMT, JS_TOTCASHSALESAMT, JS_TOTCREDITSALESAMT, JS_TOTCC1AMT, JS_TOTCC2AMT, JS_TOTDEBITAMT, JS_TOTKMMAMT, JS_TOTVOUCHERQTY, JS_TOTVOUCHERAMT, JS_TOTREFUNDAMT, JS_TOTCASHREFUNDAMT, JS_TOTCREDITREFUNDAMT, JS_TOTCCREFUNDAMT, JS_FREQCASHDRAWL, JS_FREQCANCELTRANSACTION, JS_CASHDRAWALAMT, JS_CASHDRAWEROPENCNT, JS_TOTCASHADVANCEAMT, JS_TOTCHARGEAMT, JS_TOTREMAINVOUCHERVALUE, JS_RESETAMT, JS_CASHDRAWERSTART, JS_CASHDRAWEREND, JS_TOTCCADMFEE1, JS_TOTCCADMFEE2, JS_CREATE_BY, JS_CREATE_DT, JS_MODIFY_BY, JS_MODIFY_DT
                            FROM tbtr_jualsummary
                            WHERE DATE_TRUNC('day', js_transactiondate) = CURRENT_DATE 
                            AND js_cashdrawerend IS NULL
                        ) AS subquery
                    ) AND SLS.KASIR NOT IN ('IDM', 'OMI', 'BKL', 'ONL', 'ARE','SOS' )
                    THEN 'OPEN'
                    ELSE 'CLOSING'
                END AS STATUS
            FROM (
            SELECT DTL_STAT AS STAT,
                    DTL_KASIR AS KASIR,
                    COUNT(DISTINCT DTL_CUSNO) AS CUSTOMER,
                    COUNT(DISTINCT DTL_STRUK) AS STRUK,
                    COUNT(DISTINCT DTL_PRDCD_CTN) AS PRODUK,
                    TRUNC(SUM(DTL_GROSS)) AS GROSS,
                    TRUNC(SUM(DTL_NETTO)) AS NETTO,
                    TRUNC(SUM(DTL_HPP)) AS HPP,
                    TRUNC(SUM(DTL_MARGIN)) AS MARGIN
            FROM (
                SELECT dtl_rtype, dtl_tanggal, dtl_struk, dtl_stat, dtl_kasir, dtl_no_struk, dtl_seqno, dtl_prdcd_ctn, dtl_prdcd, dtl_nama_barang, dtl_unit, dtl_frac, dtl_tag, dtl_bkp,
                    CASE WHEN dtl_rtype = 'S' THEN dtl_qty_pcs ELSE dtl_qty_pcs * -1 END AS dtl_qty_pcs,
                    CASE WHEN dtl_rtype = 'S' THEN dtl_qty ELSE dtl_qty * -1 END AS dtl_qty,
                    dtl_harga_jual, dtl_diskon,
                    CASE WHEN dtl_rtype = 'S' THEN dtl_gross ELSE dtl_gross * -1 END AS dtl_gross,
                    CASE WHEN dtl_rtype = 'S' THEN dtl_netto ELSE dtl_netto * -1 END AS dtl_netto,
                    CASE WHEN dtl_rtype = 'S' THEN dtl_hpp ELSE dtl_hpp * -1 END AS dtl_hpp,
                    CASE WHEN dtl_rtype = 'S' THEN dtl_netto - dtl_hpp ELSE (dtl_netto - dtl_hpp) * -1 END AS dtl_margin,
                    dtl_k_div, dtl_k_dept, dtl_k_katb, dtl_cusno, dtl_namamember, dtl_memberkhusus, dtl_outlet, dtl_suboutlet,
                    CASE
                        WHEN dtl_memberkhusus = 'Y' THEN 1
                        WHEN dtl_memberkhusus IS NULL AND dtl_kasir <> 'IDM' AND dtl_kasir <> 'OMI' AND dtl_kasir <> 'BKL' THEN 2
                        ELSE 3
                    END AS dtl_tipemember
                FROM (
                    SELECT sls.trjd_transactiontype AS dtl_rtype, DATE_TRUNC('day', sls.trjd_transactiondate) AS dtl_tanggal, TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') || sls.trjd_cashierstation || sls.trjd_create_by || sls.trjd_transactionno || sls.trjd_transactiontype AS dtl_struk, sls.trjd_cashierstation AS dtl_stat, sls.trjd_create_by AS dtl_kasir, sls.trjd_transactionno AS dtl_no_struk, sls.trjd_seqno AS dtl_seqno, SUBSTR(sls.trjd_prdcd, 1, 6) || '0' AS dtl_prdcd_ctn, sls.trjd_prdcd AS dtl_prdcd, prd.prd_deskripsipanjang AS dtl_nama_barang, prd.prd_unit AS dtl_unit, prd.prd_frac AS dtl_frac, prd.prd_kodetag AS dtl_tag, sls.trjd_flagtax1 AS dtl_bkp, sls.trjd_quantity * prd.prd_frac AS dtl_qty_pcs, sls.trjd_quantity AS dtl_qty, sls.trjd_unitprice AS dtl_harga_jual, sls.trjd_discount AS dtl_diskon,
                        CASE WHEN TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') > '20230430' AND sls.trjd_flagtax2 = 'Y' AND sls.trjd_create_by IN ('IDM', 'ID1', 'ID2', 'OMI', 'BKL') THEN sls.trjd_nominalamt * 1.11 WHEN TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') BETWEEN '20220331' AND '20230430' AND sls.trjd_flagtax1 = 'Y' AND sls.trjd_create_by IN ('IDM', 'ID1', 'ID2', 'OMI', 'BKL') THEN sls.trjd_nominalamt * 1.11 WHEN sls.trjd_flagtax1 = 'Y' AND sls.trjd_create_by IN ('IDM', 'ID1', 'ID2', 'OMI', 'BKL') AND TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') <= '20220331' THEN sls.trjd_nominalamt * 11 / 10 ELSE sls.trjd_nominalamt END AS dtl_gross,
                        CASE WHEN sls.trjd_flagtax1 = 'Y' AND sls.trjd_create_by NOT IN ('IDM', 'ID1', 'ID2', 'OMI', 'BKL') AND TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') <= '20220331' THEN sls.trjd_nominalamt / 11 * 10 WHEN sls.trjd_flagtax2 = 'Y' AND sls.trjd_create_by NOT IN ('IDM', 'ID1', 'ID2', 'OMI', 'BKL') AND TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') > '20230430' THEN sls.trjd_nominalamt / 11.1 * 10 WHEN sls.trjd_flagtax1 = 'Y' AND sls.trjd_create_by NOT IN ('IDM', 'ID1', 'ID2', 'OMI', 'BKL') AND TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') BETWEEN '20220331' AND '20230430' THEN sls.trjd_nominalamt / 11.1 * 10 ELSE sls.trjd_nominalamt END AS dtl_netto,
                        CASE WHEN prd.prd_unit = 'KG' THEN sls.trjd_quantity * sls.trjd_baseprice / 1000 ELSE sls.trjd_quantity * sls.trjd_baseprice END AS dtl_hpp,
                        sls.trjd_divisioncode AS dtl_k_div, SUBSTR(sls.trjd_division, 1, 2) AS dtl_k_dept, SUBSTR(sls.trjd_division, 3, 2) AS dtl_k_katb, sls.trjd_cus_kodemember AS dtl_cusno, cus.cus_namamember AS dtl_namamember, cus.cus_flagmemberkhusus AS dtl_memberkhusus, cus.cus_kodeoutlet AS dtl_outlet, cus.cus_kodesuboutlet AS dtl_suboutlet
                    FROM (
                        SELECT DISTINCT trjd_recordid, trjd_transactiontype, trjd_transactiondate, trjd_cashierstation, trjd_create_by, trjd_transactionno, trjd_seqno, trjd_prdcd, trjd_flagtax1, trjd_flagtax2, trjd_quantity, trjd_unitprice, trjd_discount, trjd_nominalamt, trjd_baseprice, trjd_divisioncode, trjd_division, trjd_cus_kodemember
                        FROM (
                            SELECT trjd_recordid, trjd_transactiontype, trjd_transactiondate, trjd_cashierstation, trjd_create_by, trjd_transactionno, trjd_seqno, trjd_prdcd, trjd_flagtax1, trjd_flagtax2, trjd_quantity, trjd_unitprice, trjd_discount, trjd_nominalamt, trjd_baseprice, trjd_divisioncode, trjd_division, trjd_cus_kodemember
                            FROM tbtr_jualdetail WHERE DATE_TRUNC('day', trjd_transactiondate) = CURRENT_DATE AND trjd_recordid IS NULL
                            UNION ALL
                            SELECT trjd_recordid, trjd_transactiontype, trjd_transactiondate, trjd_cashierstation, trjd_create_by, trjd_transactionno, trjd_seqno, trjd_prdcd, trjd_flagtax1, trjd_flagtax2, trjd_quantity, trjd_unitprice, trjd_discount, trjd_nominalamt, trjd_baseprice, trjd_divisioncode, trjd_division, trjd_cus_kodemember
                            FROM tbtr_jualdetail_interface WHERE DATE_TRUNC('day', trjd_transactiondate) = CURRENT_DATE AND trjd_recordid IS NULL
                        ) AS livesls
                    ) AS sls
                    LEFT JOIN tbmaster_prodmast prd ON sls.trjd_prdcd = prd.prd_prdcd
                    LEFT JOIN tbmaster_customer cus ON sls.trjd_cus_kodemember = cus.cus_kodemember
                    WHERE sls.trjd_recordid IS NULL AND sls.trjd_quantity <> 0
                ) AS subquery
            ) AS subquery2
            GROUP BY DTL_STAT, DTL_KASIR
            ORDER BY DTL_STAT DESC, DTL_KASIR ASC
            ) AS SLS
            LEFT JOIN TBMASTER_USER USR ON SLS.KASIR = USR.USERID 
            ORDER BY STATUS DESC, STAT ASC
            `;

            const res = await db.query(queryCekKasir);

            if (res.rows.length > 0) {
                let openKasir = [];
                let closedKasir = [];

                res.rows.forEach(r => {
                    if (r.kasir !== 'ONL') { // Abaikan ONL
                        if (r.status === 'OPEN') openKasir.push(r);
                        else closedKasir.push(r);
                    }
                });

                let replyMsg = `📊 *STATUS KASIR HARI INI*\n\n`;
                
                replyMsg += `🟢 *OPEN (${openKasir.length})*\n`;
                openKasir.forEach(r => {
                    replyMsg += `• St. ${r.station} | ${r.kasir} (${r.nama ? r.nama.trim() : '-'}) | Sales: ${formatRupiah(r.netto)}\n`;
                });

                replyMsg += `\n🔴 *CLOSING (${closedKasir.length})*\n`;
                closedKasir.forEach(r => {
                    replyMsg += `• St. ${r.station} | ${r.kasir} (${r.nama ? r.nama.trim() : '-'}) | Sales: ${formatRupiah(r.netto)}\n`;
                });

                msg.reply(replyMsg.trim());
            } else {
                msg.reply("Tidak ada data kasir hari ini.");
            }
        } catch (err) {
            console.error('Error Cek Kasir:', err);
            msg.reply('❌ Gagal menarik data kasir.');
        }
    }
    // --- 9. FITUR LAPORAN SALES PER MR ---
    else if (pesan === '.salesmr' || pesan === '.mr') {
        console.log(`User ${msg.from} meminta laporan Sales per MR.`);
        msg.reply('⏳ Sedang menarik data Sales & Status PB per MR hari ini. Mohon tunggu...');

        try {
            // Query 1: Data Sales & Margin per MR (Transkasi Selesai / Struk)
            const querySalesMR = `
                SELECT
                    z.dtl_tanggal AS tanggal,
                    z.cus_pic_member AS mr,
                    COUNT(DISTINCT z.dtl_cusno) AS member,
                    COUNT(DISTINCT z.dtl_struk) AS struk, -- Diganti jadi struk karena ini transaksi riil
                    SUM(z.dtl_gross) AS gross,
                    SUM(z.dtl_netto) AS netto,
                    SUM(z.dtl_margin) AS margin,
                    ROUND(COALESCE(SUM(z.dtl_margin), 0) / NULLIF(SUM(z.dtl_netto), 0) * 100, 2) AS margin_persen,
                    SUM(CASE WHEN z.dtl_seqno = 1 THEN z.pot_ongkir ELSE 0 END) AS ongkir,
                    SUM(z.dtl_margin) - SUM(CASE WHEN z.dtl_seqno = 1 THEN z.pot_ongkir ELSE 0 END) AS margin_in_ongkir,
                    ROUND(
                        (SUM(z.dtl_margin) - SUM(CASE WHEN z.dtl_seqno = 1 THEN z.pot_ongkir ELSE 0 END)) 
                        / NULLIF(SUM(z.dtl_netto), 0) * 100, 2
                    ) AS persen_margin_in_ongkir
                FROM
                    (
                        SELECT
                            dtl_rtype, dtl_tanggal, dtl_jam, dtl_struk, dtl_stat, dtl_kasir, dtl_no_struk, dtl_seqno, dtl_prdcd_ctn, dtl_prdcd, dtl_nama_barang, dtl_unit, dtl_frac, dtl_tag, dtl_bkp, dtl_qty_pcs, dtl_qty, dtl_harga_jual, dtl_diskon,
                            CASE WHEN dtl_rtype = 'S' THEN dtl_gross ELSE dtl_gross * - 1 END AS dtl_gross,
                            CASE WHEN dtl_rtype = 'R' THEN ( dtl_netto * - 1 ) ELSE dtl_netto END AS dtl_netto,
                            CASE WHEN dtl_rtype = 'R' THEN ( dtl_hpp * - 1 ) ELSE dtl_hpp END AS dtl_hpp,
                            CASE WHEN dtl_rtype = 'S' THEN dtl_netto - dtl_hpp ELSE ( dtl_netto - dtl_hpp ) * - 1 END AS dtl_margin,
                            dtl_k_div, dtl_nama_div, dtl_k_dept, dtl_nama_dept, dtl_k_katb, dtl_nama_katb, dtl_cusno, dtl_namamember, dtl_memberkhusus, dtl_outlet, dtl_suboutlet, dtl_kategori, dtl_subkategori, dtl_tipemember, dtl_group_member,
                            hgb_kodesupplier AS dtl_kodesupplier, sup_namasupplier AS dtl_namasupplier,
                            jh_belanja_pertama AS dtl_belanja_pertama, jh_belanja_terakhir AS dtl_belanja_terakhir,
                            cus_pic_member, cus_jarak, obi_nopb, obi_recid, obi_kdekspedisi,
                            COALESCE(klk.pot_ongkir, 0) AS pot_ongkir
                        FROM
                            (
                                SELECT
                                    date_trunc('day', trjd_transactiondate) AS dtl_tanggal, to_char(trjd_transactiondate, 'hh24:mi:ss') AS dtl_jam,
                                    to_char(trjd_transactiondate, 'yyyymmdd') || trjd_create_by || trjd_transactionno || trjd_transactiontype AS dtl_struk,
                                    trjd_cashierstation AS dtl_stat, trjd_create_by AS dtl_kasir, trjd_transactionno AS dtl_no_struk,
                                    substr(trjd_prdcd, 1, 6) || '0' AS dtl_prdcd_ctn, trjd_prdcd AS dtl_prdcd, prd_deskripsipanjang AS dtl_nama_barang, prd_unit AS dtl_unit, prd_frac AS dtl_frac,
                                    coalesce(prd_kodetag, ' ') AS dtl_tag, trjd_flagtax1 AS dtl_bkp, trjd_transactiontype AS dtl_rtype, TRIM(trjd_divisioncode) AS dtl_k_div, div_namadivisi AS dtl_nama_div,
                                    substr(trjd_division, 1, 2) AS dtl_k_dept, dep_namadepartement AS dtl_nama_dept, substr(trjd_division, 3, 2) AS dtl_k_katb, kat_namakategori AS dtl_nama_katb,
                                    trjd_cus_kodemember AS dtl_cusno, cus_namamember AS dtl_namamember, cus_flagmemberkhusus AS dtl_memberkhusus, cus_kodeoutlet AS dtl_outlet, upper(cus_kodesuboutlet) AS dtl_suboutlet,
                                    crm_kategori AS dtl_kategori, crm_subkategori AS dtl_subkategori, trjd_quantity AS dtl_qty, trjd_unitprice AS dtl_harga_jual, trjd_discount AS dtl_diskon, trjd_seqno AS dtl_seqno,
                                    CASE
                                        WHEN cus_jenismember = 'T' THEN 'TMI' WHEN cus_flagmemberkhusus = 'Y' THEN 'KHUSUS'
                                        WHEN trjd_create_by IN ( 'IDM', 'ID1', 'ID2' ) THEN 'IDM' WHEN trjd_create_by IN ( 'OMI', 'BKL' ) THEN 'OMI' ELSE 'REGULER'
                                    END AS dtl_tipemember,
                                    CASE
                                        WHEN cus_flagmemberkhusus = 'Y' THEN 'GROUP_1_KHUSUS' WHEN trjd_create_by = 'IDM' THEN 'GROUP_2_IDM'
                                        WHEN trjd_create_by IN ( 'OMI', 'BKL' ) THEN 'GROUP_3_OMI' WHEN cus_flagmemberkhusus IS NULL AND cus_kodeoutlet = '6' THEN 'GROUP_4_END_USER' ELSE 'GROUP_5_OTHERS'
                                    END AS dtl_group_member,
                                    CASE WHEN prd_unit = 'KG' AND prd_frac = 1000 THEN trjd_quantity ELSE trjd_quantity * prd_frac END AS dtl_qty_pcs,
                                    CASE WHEN trjd_flagtax1 = 'Y' AND trjd_create_by IN ( 'IDM', 'OMI', 'BKL' ) THEN trjd_nominalamt * 11.1 / 10 ELSE trjd_nominalamt END AS dtl_gross,
                                    CASE
                                        WHEN trjd_divisioncode = '5' AND substr(trjd_division, 1, 2) = '39' THEN CASE WHEN 'Y' = 'Y' THEN trjd_nominalamt END
                                        ELSE CASE WHEN coalesce(tko_kodesbu, 'z') IN ( 'O', 'I' ) THEN CASE WHEN tko_tipeomi IN ( 'HE', 'HG' ) THEN trjd_nominalamt - ( CASE WHEN trjd_flagtax1 = 'Y' AND coalesce(trjd_flagtax2, 'z') IN ( 'Y', 'z' ) AND coalesce(prd_kodetag, 'zz') <> 'Q' THEN ( trjd_nominalamt - ( trjd_nominalamt / ( 1 + ( coalesce(prd_ppn, 10) / 100 ) ) ) ) ELSE 0 END ) ELSE trjd_nominalamt END ELSE trjd_nominalamt - ( CASE WHEN substr(trjd_create_by, 1, 2) = 'EX' THEN 0 ELSE CASE WHEN trjd_flagtax1 = 'Y' AND coalesce(trjd_flagtax2, 'z') IN ( 'Y', 'z' ) AND coalesce(prd_kodetag, 'zz') <> 'Q' THEN ( trjd_nominalamt - ( trjd_nominalamt / ( 1 + ( coalesce(prd_ppn, 10) / 100 ) ) ) ) ELSE 0 END END ) END
                                    END AS dtl_netto,
                                    CASE
                                        WHEN trjd_divisioncode = '5' AND substr(trjd_division, 1, 2) = '39' THEN CASE WHEN 'Y' = 'Y' THEN trjd_nominalamt - ( CASE WHEN prd_markupstandard IS NULL THEN ( 5 * trjd_nominalamt ) / 100 ELSE ( prd_markupstandard * trjd_nominalamt ) / 100 END ) END
                                        ELSE ( trjd_quantity / CASE WHEN prd_unit = 'KG' THEN 1000 ELSE 1 END ) * trjd_baseprice
                                    END AS dtl_hpp,
                                    cus_pic_member, cus_jarak, obi_nopb, obi_recid, obi_kdekspedisi
                                FROM
                                    tbtr_jualdetail
                                    LEFT JOIN tbmaster_prodmast ON trjd_prdcd = prd_prdcd
                                    LEFT JOIN tbmaster_tokoigr ON trjd_cus_kodemember = tko_kodecustomer
                                    LEFT JOIN tbmaster_customer ON trjd_cus_kodemember = cus_kodemember
                                    LEFT JOIN tbmaster_customercrm ON trjd_cus_kodemember = crm_kodemember
                                    LEFT JOIN tbmaster_divisi ON trjd_division = div_kodedivisi
                                    LEFT JOIN tbmaster_departement ON substr(trjd_division, 1, 2) = dep_kodedepartement
                                    LEFT JOIN tbmaster_kategori ON trjd_division = kat_kodedepartement || kat_kodekategori
                                    LEFT JOIN tbtr_obi_h ON trjd_transactiondate = obi_tglstruk AND trjd_cus_kodemember = obi_kdmember AND trjd_transactionno = obi_nostruk 
                            ) sls
                            LEFT JOIN (
                                SELECT m.hgb_prdcd hgb_prdcd, m.hgb_kodesupplier, s.sup_namasupplier
                                FROM tbmaster_hargabeli m LEFT JOIN tbmaster_supplier s ON m.hgb_kodesupplier = s.sup_kodesupplier
                                WHERE m.hgb_tipe = '2' AND m.hgb_recordid IS NULL
                            ) gb ON dtl_prdcd_ctn = hgb_prdcd
                            LEFT JOIN (
                                SELECT jh_cus_kodemember, date_trunc('day', MIN(jh_transactiondate)) AS jh_belanja_pertama, date_trunc('day', MAX(jh_transactiondate)) AS jh_belanja_terakhir
                                FROM tbtr_jualheader WHERE jh_cus_kodemember IS NOT NULL GROUP BY jh_cus_kodemember
                            ) blj ON dtl_cusno = jh_cus_kodemember
                            LEFT JOIN (
                                SELECT kode_member, no_pb, pot_ongkir FROM payment_klikigr WHERE pot_ongkir <> 0
                            ) klk ON dtl_cusno = kode_member AND obi_nopb = no_pb
                    ) z
                WHERE
                    z.dtl_tanggal = CURRENT_DATE
                GROUP BY 
                    z.dtl_tanggal, z.cus_pic_member
                HAVING 
                    COALESCE(SUM(z.dtl_netto), 0) <> 0;
            `;

            // Query 2: Status PB Live Hari Ini Per MR
            const queryStatusPB = `
                SELECT 
                    CASE
                        WHEN obi_recid = '6' THEN 'SELESAI'
                        WHEN obi_recid = '1' THEN 'SIAP PICKING'
                        WHEN obi_recid = '2' THEN 'SIAP PACKING'
                        WHEN obi_recid = '3' THEN 'SIAP DRAFT STRUK'
                        WHEN obi_recid = '4' THEN 'KONFIRMASI PEMBAYARAN'
                        WHEN obi_recid = '5' THEN 'SIAP STRUK'
                        WHEN obi_recid LIKE 'B%' THEN 'BATAL'
                        WHEN obi_recid IS NULL THEN 'SIAP SEND HANDHELD'
                        ELSE obi_recid
                    END AS status,
                    COUNT(obi_nopb) AS pb,
                    cus_pic_member AS mr
                FROM 
                    tbtr_obi_h 
                LEFT JOIN 
                    tbmaster_customer ON obi_kdmember = cus_kodemember
                WHERE 
                    obi_tglpb::date = CURRENT_DATE
                GROUP BY
                    obi_recid, cus_pic_member;
            `;

            // Jalankan kedua query secara paralel biar cepet
            const [resSales, resPB] = await Promise.all([
                db.query(querySalesMR),
                db.query(queryStatusPB)
            ]);
            
            // Gabungkan Data ke dalam Object (Map) berdasarkan MR
            let dataMR = {};

            // 1. Masukkan data Sales
            resSales.rows.forEach(row => {
                const mrKey = row.mr ? row.mr.trim() : 'TANPA_MR';
                if (!dataMR[mrKey]) dataMR[mrKey] = { sales: null, pb_list: [], total_pb: 0 };
                dataMR[mrKey].sales = row;
            });

            // 2. Masukkan data Status PB
            resPB.rows.forEach(row => {
                const mrKey = row.mr ? row.mr.trim() : 'TANPA_MR';
                if (!dataMR[mrKey]) dataMR[mrKey] = { sales: null, pb_list: [], total_pb: 0 };
                
                const jmlPB = parseInt(row.pb) || 0;
                dataMR[mrKey].pb_list.push({ status: row.status, qty: jmlPB });
                dataMR[mrKey].total_pb += jmlPB;
            });

            // Render Output Pesan WhatsApp
            const keysMR = Object.keys(dataMR).sort(); // Urutkan nama MR sesuai alfabet

            if (keysMR.length > 0) {
                const today = new Date().toLocaleDateString('id-ID', {
                    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
                });

                let replyMsg = `📊 *LAPORAN SALES & PB PER MR*\n📅 ${today}\n`;
                replyMsg += `---------------------------\n`;

                let totalAllSales = 0;
                let totalAllMargin = 0;
                let totalSemuaPB = 0;

                keysMR.forEach(mrName => {
                    const mr = dataMR[mrName];
                    const namaMRDisplay = (mrName === 'TANPA_MR') ? 'TANPA MR (KOSONG)' : mrName;
                    
                    replyMsg += `👤 *MR: ${namaMRDisplay}*\n`;
                    
                    // Jika ada data sales-nya hari ini
                    if (mr.sales) {
                        const s = mr.sales;
                        const pMgn = s.margin_persen || 0;
                        const pMgnOngkir = s.persen_margin_in_ongkir || 0;
                        
                        totalAllSales += parseFloat(s.netto) || 0;
                        totalAllMargin += parseFloat(s.margin) || 0;

                        replyMsg += `*-- [ DATA SALES ] --*\n`;
                        replyMsg += `├ Cust/Member: ${formatAngka(s.member)} | Struk: ${formatAngka(s.struk)}\n`;
                        replyMsg += `├ Netto: ${formatRupiah(s.netto)}\n`;
                        replyMsg += `├ Margin: ${formatRupiah(s.margin)} (${pMgn}%)\n`;
                        replyMsg += `├ Ongkir: ${formatRupiah(s.ongkir)}\n`;
                        replyMsg += `└ Mgn In Ongkir: ${formatRupiah(s.margin_in_ongkir)} (${pMgnOngkir}%)\n`;
                    } else {
                        replyMsg += `*-- [ DATA SALES ] --*\n`;
                        replyMsg += `└ _Belum ada transaksi struk/sales._\n`;
                    }

                    // Jika ada data pergerakan PB-nya hari ini
                    replyMsg += `*-- [ STATUS PB ] --*\n`;
                    if (mr.pb_list.length > 0) {
                        replyMsg += `Total PB Masuk: *${formatAngka(mr.total_pb)}*\n`;
                        mr.pb_list.forEach(p => {
                            replyMsg += ` 🔹 ${p.qty} - ${p.status}\n`;
                        });
                        totalSemuaPB += mr.total_pb;
                    } else {
                        replyMsg += `└ _Tidak ada pergerakan PB._\n`;
                    }
                    replyMsg += `\n`; // Spasi antar MR
                });

                replyMsg += `---------------------------\n`;
                replyMsg += `📋 *GRAND TOTAL KESELURUHAN*\n`;
                replyMsg += `Total Seluruh PB Hari Ini: *${formatAngka(totalSemuaPB)} PB*\n`;
                replyMsg += `Total All Netto: *${formatRupiah(totalAllSales)}*\n`;
                replyMsg += `Total All Margin: *${formatRupiah(totalAllMargin)}*\n`;

                msg.reply(replyMsg.trim());
            } else {
                msg.reply("Belum ada data transaksi Sales maupun PB per MR untuk hari ini.");
            }

        } catch (err) {
            console.error('Error Query Sales MR & PB:', err);
            msg.reply('❌ Terjadi kesalahan saat menarik data. Cek error log di console/PM2.');
        }
    }

    // ==========================================
    // --- FITUR ADMIN: KONTROL CMS STOKPOIN ---
    // ==========================================

    // 1. Cek Status Produk
    else if (pesan.startsWith('.cek ') || pesan.startsWith('!cek ')) {
        if (!isAdminUser(msg.from, msg.author)) {
            msg.reply('⛔ *Akses Ditolak:* Perintah ini khusus untuk Admin.');
            return;
        }

        const rawPlu = msg.body.trim().split(/\s+/)[1];
        if (!rawPlu) {
            msg.reply('⚠️ *Format Salah!* Masukkan nomor PLU produk.\nContoh: `.cek 60410` atau `.cek 1416940`');
            return;
        }

        const formattedPlu = formatPLU(rawPlu);
        msg.reply(`⏳ Sedang memeriksa PLU *${formattedPlu}* di CMS Stokpoin...`);

        try {
            const result = await stokpoinService.checkStatus(rawPlu);
            if (!result.found) {
                msg.reply(`❌ *PRODUK TIDAK DITEMUKAN*\n\nPLU: *${formattedPlu}*\nKeterangan: ${result.message || 'Tidak ada data di tabel CMS.'}`);
                return;
            }

            const isAktif = result.status.toLowerCase().includes('aktif') && !result.status.toLowerCase().includes('non');
            const statusIcon = isAktif ? '🟢 AKTIF' : '🔴 NON-AKTIF';

            const replyText =
                `📦 *DETAIL PRODUK CMS STOKPOIN*\n` +
                `──────────────────────────\n` +
                `🏢 *Cabang:* ${result.cabIgr}\n` +
                `🏷️ *PLU:* ${result.plu}\n` +
                `📝 *Nama:* ${result.deskripsi}\n` +
                `📊 *QTY Stock:* ${result.qty}\n` +
                `🛒 *Booking:* ${result.qtyBooking} | *Transit:* ${result.stockInTransit}\n` +
                `🔘 *Status:* *${statusIcon}*\n` +
                `──────────────────────────\n` +
                `💡 *Aksi Cepat:*\n` +
                (isAktif
                    ? `Ketik \`.off ${rawPlu}\` untuk mematikan produk ini.`
                    : `Ketik \`.on ${rawPlu}\` untuk mengaktifkan produk ini.`);

            msg.reply(replyText);
        } catch (err) {
            console.error('[Error .cek]', err);
            msg.reply(`❌ Terjadi kesalahan: ${err.message}`);
        }
    }

    // 2. Matikan Produk (OFF)
    else if (pesan.startsWith('.off ') || pesan.startsWith('!off ') || pesan.startsWith('.mati ') || pesan.startsWith('.nonaktif ')) {
        if (!isAdminUser(msg.from, msg.author)) {
            msg.reply('⛔ *Akses Ditolak:* Perintah ini khusus untuk Admin.');
            return;
        }

        const rawPlu = msg.body.trim().split(/\s+/)[1];
        if (!rawPlu) {
            msg.reply('⚠️ *Format Salah!* Masukkan nomor PLU yang ingin dimatikan.\nContoh: `.off 60410`');
            return;
        }

        const formattedPlu = formatPLU(rawPlu);
        msg.reply(`⏳ Memproses *OFF* untuk PLU *${formattedPlu}* di CMS Stokpoin...`);

        try {
            const result = await stokpoinService.toggleStatus(rawPlu, 'off');
            msg.reply(result.message);
        } catch (err) {
            console.error('[Error .off]', err);
            msg.reply(`❌ Gagal mematikan produk: ${err.message}`);
        }
    }

    // 3. Aktifkan Produk (ON)
    else if (pesan.startsWith('.on ') || pesan.startsWith('!on ') || pesan.startsWith('.hidup ') || pesan.startsWith('.aktif ')) {
        if (!isAdminUser(msg.from, msg.author)) {
            msg.reply('⛔ *Akses Ditolak:* Perintah ini khusus untuk Admin.');
            return;
        }

        const rawPlu = msg.body.trim().split(/\s+/)[1];
        if (!rawPlu) {
            msg.reply('⚠️ *Format Salah!* Masukkan nomor PLU yang ingin diaktifkan.\nContoh: `.on 60410`');
            return;
        }

        const formattedPlu = formatPLU(rawPlu);
        msg.reply(`⏳ Memproses *ON* untuk PLU *${formattedPlu}* di CMS Stokpoin...`);

        try {
            const result = await stokpoinService.toggleStatus(rawPlu, 'on');
            msg.reply(result.message);
        } catch (err) {
            console.error('[Error .on]', err);
            msg.reply(`❌ Gagal mengaktifkan produk: ${err.message}`);
        }
    }

    // 4. Set Auto-OFF PLU saat Kasir Closing (.setoff)
    else if (pesan === '.setoff' || pesan === '!setoff' || pesan.startsWith('.setoff ') || pesan.startsWith('!setoff ')) {
        if (!isAdminUser(msg.from, msg.author)) {
            msg.reply('⛔ *Akses Ditolak:* Perintah ini khusus untuk Admin.');
            return;
        }

        const rawArgs = msg.body.trim().replace(/^[.!][sS][eE][tT][oO][fF][fF]\s*/, '').trim();
        if (!rawArgs) {
            if (autoOffPlus.length === 0) {
                msg.reply('📋 *DAFTAR AUTO-OFF KASIR CLOSING*\n\n_Belum ada PLU yang diset._\nContoh tambah: `.setoff 60410` atau `.setoff 60410 1416940`');
            } else {
                msg.reply(`⏳ Mengecek status ${autoOffPlus.length} PLU di CMS Stokpoin...`);
                const lines = [];
                let changed = false;
                for (let i = 0; i < autoOffPlus.length; i++) {
                    const item = autoOffPlus[i];
                    const info = await getStokpoinInfo(item.plu);
                    if (info.deskripsi && info.deskripsi !== '-' && item.deskripsi !== info.deskripsi) {
                        item.deskripsi = info.deskripsi;
                        changed = true;
                    }
                    lines.push(
                        `${i + 1}. *${info.plu}* — ${info.deskripsi}\n` +
                        `   └ Status CMS: *${info.statusIcon}* (Stock: ${info.qty})`
                    );
                }
                if (changed) saveAutoOffPlus(autoOffPlus);
                msg.reply(`📋 *DAFTAR AUTO-OFF KASIR CLOSING (${autoOffPlus.length} PLU)*\n\n${lines.join('\n')}\n\n_Akan otomatis di-OFF-kan di CMS Stokpoin setiap ada notif kasir closing._\nKetik \`.setclear\` untuk menghapus.`);
            }
            return;
        }

        const tokens = rawArgs.split(/[\s,]+/).filter(Boolean);
        msg.reply(`⏳ Mengecek detail & status PLU di CMS Stokpoin...`);

        const added = [];
        const already = [];
        const invalid = [];

        for (const tok of tokens) {
            const formatted = formatPLU(tok);
            if (!formatted) {
                invalid.push(tok);
                continue;
            }

            const info = await getStokpoinInfo(formatted);
            const existing = autoOffPlus.find(item => item.plu === formatted);

            if (existing) {
                if (info.deskripsi && info.deskripsi !== '-') {
                    existing.deskripsi = info.deskripsi;
                    saveAutoOffPlus(autoOffPlus);
                }
                already.push(info);
            } else {
                autoOffPlus.push({ plu: formatted, deskripsi: info.deskripsi !== '-' ? info.deskripsi : '' });
                added.push(info);
            }
        }

        if (added.length > 0) {
            saveAutoOffPlus(autoOffPlus);
        }

        let replyText = `⏰ *PENGATURAN AUTO-OFF KASIR CLOSING*\n\n`;
        if (added.length > 0) {
            replyText += `✅ *Ditambahkan:*\n`;
            added.forEach(info => {
                replyText += `• \`${info.plu}\` — *${info.deskripsi}*\n`;
                replyText += `  └ Status Admin Panel: *${info.statusIcon}* (Stock: ${info.qty})\n`;
            });
            replyText += `\n`;
        }
        if (already.length > 0) {
            replyText += `ℹ️ *Sudah ada di daftar:*\n`;
            already.forEach(info => {
                replyText += `• \`${info.plu}\` — *${info.deskripsi}*\n`;
                replyText += `  └ Status Admin Panel: *${info.statusIcon}* (Stock: ${info.qty})\n`;
            });
            replyText += `\n`;
        }
        if (invalid.length > 0) replyText += `⚠️ *Format salah:* ${invalid.join(', ')}\n\n`;
        replyText += `📌 *Total aktif saat ini:* ${autoOffPlus.length} PLU\n`;
        replyText += `_Ketik \`.job\` untuk cek seluruh job aktif atau \`.setclear\` untuk menghapus._`;

        msg.reply(replyText.trim());
    }

    // 5. Hapus Daftar Auto-OFF PLU (.setclear)
    else if (pesan === '.setclear' || pesan === '!setclear' || pesan.startsWith('.setclear ') || pesan.startsWith('!setclear ')) {
        if (!isAdminUser(msg.from, msg.author)) {
            msg.reply('⛔ *Akses Ditolak:* Perintah ini khusus untuk Admin.');
            return;
        }

        const rawArgs = msg.body.trim().replace(/^[.!][sS][eE][tT][cC][lL][eE][aA][rR]\s*/, '').trim();
        if (!rawArgs) {
            const prevCount = autoOffPlus.length;
            autoOffPlus = [];
            saveAutoOffPlus(autoOffPlus);
            msg.reply(`🗑️ *AUTO-OFF CLEARED*\n\nBerhasil menghapus *${prevCount} PLU* dari jadwal auto-OFF kasir closing.`);
            return;
        }

        const tokens = rawArgs.split(/[\s,]+/).filter(Boolean).map(formatPLU).filter(Boolean);
        const removed = [];
        const notFound = [];

        for (const plu of tokens) {
            const foundItem = autoOffPlus.find(item => item.plu === plu);
            if (foundItem) {
                autoOffPlus = autoOffPlus.filter(item => item.plu !== plu);
                removed.push(foundItem.deskripsi ? `${plu} (${foundItem.deskripsi})` : plu);
            } else {
                notFound.push(plu);
            }
        }

        if (removed.length > 0) {
            saveAutoOffPlus(autoOffPlus);
        }

        let replyText = `🗑️ *HAPUS AUTO-OFF PLU*\n\n`;
        if (removed.length > 0) replyText += `✅ *Dihapus:* ${removed.join(', ')}\n`;
        if (notFound.length > 0) replyText += `ℹ️ *Tidak ada di daftar:* ${notFound.map(p => `\`${p}\``).join(', ')}\n`;
        replyText += `\n📌 *Sisa aktif:* ${autoOffPlus.length} PLU`;
        msg.reply(replyText.trim());
    }

    // ==========================================
    // --- FITUR MONITORING JOB & CRON (.job) ---
    // ==========================================
    else if (pesan === '.job' || pesan === '!job') {
        const fmtTime = (dt) => dt ? dt.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) : '_Belum pernah jalan_';

        let jobMsg = `⚙️ *STATUS JOB & CRON BOT*\n`;
        jobMsg += `──────────────────────────\n`;
        jobMsg += `🟢 *Bot Aktif Sejak:* ${fmtTime(jobStats.botStartedAt)}\n`;
        jobMsg += `🎯 *Target Notif:* \`${TARGET_NUMBER || '-'}\`\n\n`;

        jobMsg += `1️⃣ *INTERVAL AUTO-CEK (Setiap ${INTERVAL_CEK_MENIT} Menit)*\n`;
        jobMsg += `   • Cek Kasir Closing\n`;
        jobMsg += `   • Cek PB Ongkir Siap Send HH\n`;
        jobMsg += `   • Cek Margin Minus & Auto-OFF Marmin\n`;
        jobMsg += `   • Terakhir jalan: ${fmtTime(jobStats.lastIntervalRun)}\n\n`;

        jobMsg += `2️⃣ *CRON HARIAN (0 8,16 * * * — 08:00 & 16:00)*\n`;
        jobMsg += `   • Cek Pending PB ADT (SPI)\n`;
        jobMsg += `   • Cek Pending PB Kirim (IPP)\n`;
        jobMsg += `   • Terakhir jalan: ${fmtTime(jobStats.lastCronRun)}\n\n`;

        jobMsg += `3️⃣ *AUTO-OFF PLU SAAT KASIR CLOSING (.setoff)*\n`;
        if (autoOffPlus.length === 0) {
            jobMsg += `   • Status: _Kosong (belum ada PLU diset)_\n`;
        } else {
            jobMsg += `   • Status: 🔴 *AKTIF (${autoOffPlus.length} PLU)*\n`;
            for (const item of autoOffPlus) {
                const info = await getStokpoinInfo(item.plu);
                if (info.deskripsi && info.deskripsi !== '-' && !item.deskripsi) {
                    item.deskripsi = info.deskripsi;
                    saveAutoOffPlus(autoOffPlus);
                }
                jobMsg += `   • \`${info.plu}\` — *${info.deskripsi}*\n`;
                jobMsg += `     └ Admin Panel: *${info.statusIcon}* (Stock: ${info.qty})\n`;
            }
        }
        jobMsg += `   • Terakhir eksekusi: ${fmtTime(jobStats.lastAutoOffRun)}\n`;
        jobMsg += `──────────────────────────\n`;
        jobMsg += `_Admin: \`.setoff <plu>\` untuk tambah, \`.setclear\` untuk hapus._`;

        msg.reply(jobMsg.trim());
    }

    // ==========================================
    // --- FITUR AI ASSISTANT (GEMINI) ---
    // ==========================================
    else if (pesan === '.resetai' || pesan === '!resetai') {
        if (!aiService.isAIAllowed(msg.from, msg.author)) return;
        const senderKey = msg.author || msg.from;
        clearAIMessageBuffer(`${msg.from}::${senderKey}`);
        aiService.clearHistory(msg.from);
        msg.reply('🧹 Riwayat obrolan AI untuk chat ini sudah direset.');
    }

    else {
        if (msg.from === 'status@broadcast') return;

        const trimmedBody = msg.body.trim();
        const isExplicitAI = pesan === '.ai' || pesan === '!ai' || pesan.startsWith('.ai ') || pesan.startsWith('!ai ');

        // Abaikan command berawalan . atau ! yang tidak dikenal (selain .ai / !ai)
        if (!isExplicitAI && (trimmedBody.startsWith('.') || trimmedBody.startsWith('!'))) {
            return;
        }

        const senderKey = msg.author || msg.from;
        const bufferKey = `${msg.from}::${senderKey}`;
        const hasActiveBuffer = aiMessageBuffers.has(bufferKey);

        const isGroup = msg.from.endsWith('@g.us');
        let shouldTriggerAI = isExplicitAI;

        if (!shouldTriggerAI && !msg.fromMe) {
            if (!isGroup) {
                // Di DM / Private Chat: langsung respon tanpa perlu .ai
                shouldTriggerAI = true;
            } else if (hasActiveBuffer) {
                // Lanjutan chat beruntun di grup saat buffer masih aktif
                shouldTriggerAI = true;
            } else {
                // Di Grup: respon jika mention bot atau reply pesan bot
                const botWid = client.info?.wid?._serialized;
                const isMentioned = botWid && Array.isArray(msg.mentionedIds) && msg.mentionedIds.includes(botWid);
                let isReplyingBot = false;
                if (!isMentioned && msg.hasQuotedMsg) {
                    const quotedMsg = await msg.getQuotedMessage().catch(() => null);
                    isReplyingBot = Boolean(quotedMsg?.fromMe);
                }
                shouldTriggerAI = isMentioned || isReplyingBot;
            }
        }

        if (!shouldTriggerAI) return;

        // Validasi Dual Whitelist (ADMIN_WHITELIST atau AI_WHITELIST)
        if (!aiService.isAIAllowed(msg.from, msg.author)) {
            if (isExplicitAI) {
                msg.reply('⛔ *Akses AI Ditolak:* Nomor/grup ini belum terdaftar di `AI_WHITELIST` atau `ADMIN_WHITELIST`.');
            }
            return;
        }

        const promptText = isExplicitAI
            ? trimmedBody.replace(/^[.!][aA][iI]\s*/, '').trim()
            : trimmedBody;

        if (!promptText) {
            msg.reply('💬 Ketik pertanyaan setelah `.ai`, contoh:\n`.ai sales hari ini berapa?`');
            return;
        }

        enqueueAIMessage({
            bufferKey,
            chatId: msg.from,
            senderKey,
            promptText,
            msg,
            isAdmin: isAdminUser(msg.from, msg.author),
        });
    }
});

// --- Buffer Debounce Pesan Beruntun untuk AI ---
const aiMessageBuffers = new Map(); // `${chatId}::${senderKey}` -> { messages, timer, lastMsg, isAdmin }

function clearAIMessageBuffer(bufferKey) {
    const existing = aiMessageBuffers.get(bufferKey);
    if (existing?.timer) {
        clearTimeout(existing.timer);
    }
    aiMessageBuffers.delete(bufferKey);
}

function enqueueAIMessage({ bufferKey, chatId, senderKey, promptText, msg, isAdmin }) {
    const existing = aiMessageBuffers.get(bufferKey);
    const debounceMs = AI_CONFIG.debounceMs || 3000;

    if (existing) {
        clearTimeout(existing.timer);
        existing.messages.push(promptText);
        existing.lastMsg = msg;
        existing.isAdmin = isAdmin;
    }

    const entry = existing || {
        messages: [promptText],
        lastMsg: msg,
        isAdmin,
        timer: null,
    };

    entry.timer = setTimeout(async () => {
        aiMessageBuffers.delete(bufferKey);
        const combinedPrompt = entry.messages.join('\n').trim();
        const targetMsg = entry.lastMsg;
        if (!combinedPrompt) return;

        try {
            const chat = await targetMsg.getChat().catch(() => null);
            if (chat) await chat.sendStateTyping().catch(() => {});

            const aiReply = await aiService.ask({
                chatId,
                senderKey,
                prompt: combinedPrompt,
                isAdmin: entry.isAdmin,
                deps: {
                    db,
                    stokpoinService,
                    getPendingPBADTSPIMessage,
                    getPendingKirimMessage,
                },
            });

            if (aiReply) {
                targetMsg.reply(aiReply);
            }
        } catch (err) {
            console.error('❌ [Error AI Assistant]:', err?.message || err);
            const isRateLimit = /429|RESOURCE_EXHAUSTED|UNAVAILABLE/i.test(String(err?.message || err));
            targetMsg.reply(isRateLimit
                ? '⏳ Server AI lagi rame/kena limit nih bro, tunggu bentar terus gas lagi ya!'
                : '❌ Waduh AI-nya lagi ngadat bentar bro, coba ulangin lagi ya!');
        }
    }, debounceMs);

    aiMessageBuffers.set(bufferKey, entry);
}

// Start the client
client.initialize();
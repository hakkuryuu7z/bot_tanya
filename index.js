const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const { Client: PgClient } = require('pg');

// --- 1. Konfigurasi Database PostgreSQL ---
const dbConfig = {
    user: 'edp',      // Username database Anda
    host: '172.31.147.216',     // Host database (biasanya localhost)
    database: 'spibdg2p',   // Nama database Anda
    password: '3dp1grVIEW', // Password database Anda
    port: 5432,            // Port default Postgres
};

const db = new PgClient(dbConfig);

// Koneksi ke Database
db.connect()
    .then(() => console.log('✅ Terhubung ke PostgreSQL'))
    .catch(err => console.error('❌ Gagal konek DB', err.stack));

// --- 2. Konfigurasi Bot WhatsApp ---
const client = new Client({
    authStrategy: new LocalAuth(), // Menyimpan sesi agar tidak perlu scan QR ulang
    puppeteer: {
        args: ['--no-sandbox'], // Diperlukan jika run di server/VPS tertentu
    }
});

// Generate QR Code di terminal
client.on('qr', (qr) => {
    qrcode.generate(qr, { small: true });
    console.log('Silakan scan QR Code di atas dengan WhatsApp Anda.');
});

client.on('ready', () => {
    console.log('✅ Bot WhatsApp siap digunakan!');
});

client.on('message', async msg => {
    if (msg.body.toLowerCase() === '.cekpb' || msg.body.toLowerCase() === '.laporan') {
        
        console.log(`User ${msg.from} meminta laporan PB.`);
        
        try {
            // --- QUERY YANG SUDAH DIPERBAIKI ---
            // Kita bungkus query "benar" Anda ke dalam subquery (t)
            // lalu kita GROUP BY status untuk mendapatkan jumlahnya.
            const queryText = `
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

            const res = await db.query(queryText);
            const rows = res.rows;

            // Hitung Total Keseluruhan
            let totalRows = 0;
            let statusList = '';

            if (rows.length > 0) {
                rows.forEach(row => {
                    const count = parseInt(row.jumlah);
                    totalRows += count;
                    // Format: Nama Status : Jumlah
                    statusList += `• ${row.status} : ${count}\n`;
                });
            } else {
                statusList = '• Tidak ada data PB hari ini.\n';
            }

            // Ambil Tanggal Hari Ini (Format Indo)
            const today = new Date().toLocaleDateString('id-ID', {
                weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
            });

            // Format Pesan Balasan
            const replyMsg = `
📊 *LAPORAN PB HARI INI*
📅 ${today}

*TOTAL PB (ROWS): ${totalRows}*
---------------------------
${statusList}
---------------------------
_Data diambil real-time dari server._
            `.trim();

            msg.reply(replyMsg);

        } catch (err) {
            console.error('Error Query:', err);
            msg.reply('❌ Terjadi kesalahan saat mengambil data laporan.');
        }
    }
});
client.initialize();
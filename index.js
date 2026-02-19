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
    const pesan = msg.body.toLowerCase();

    // --- 1. MENU UTAMA (.tanya) ---
    if (pesan === '.tanya' || pesan === '.menu') {
        const menuMsg = `
🤖 *MAIN MENU BOT*

1️⃣ *.cekpb*
   👉 Laporan PB (Siap Picking/Struk) hari ini.

2️⃣ *.sales*
   👉 Laporan Sales, Margin, & Member Real-time.

3️⃣ *.tanya*
   👉 Menampilkan menu ini.

_Silakan ketik perintah di atas._
        `.trim();
        msg.reply(menuMsg);
        return; // Stop disini agar tidak lanjut ke bawah
    }

    // --- 2. LOGIC CEK PB (Codingan lama Anda) ---
    if (pesan === '.cekpb' || pesan === '.laporan') {
       // ... codingan PB yang sudah jalan ...
    }

    // --- 3. LOGIC CEK SALES (Codingan lama Anda) ---
    if (pesan === '.sales' || pesan === '.ceksales') {
       // ... codingan Sales yang sudah jalan ...
    }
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
    // --- FITUR CEK SALES ---
    if (msg.body.toLowerCase() === '.ceksales' || msg.body.toLowerCase() === '.sales') {
        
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

                // --- Helper Format Rupiah ---
                const formatRupiah = (angka) => {
                    return new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 }).format(angka || 0);
                };
                // --- Helper Format Angka Biasa ---
                const formatAngka = (angka) => {
                    return new Intl.NumberFormat('id-ID').format(angka || 0);
                };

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

});


client.initialize();
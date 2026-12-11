const { GoogleGenAI, Type } = require('@google/genai');
const { AI_CONFIG, AI_WHITELIST } = require('./config');
const { isAdminUser, formatPLU } = require('./stokpoinService');
const reportService = require('./reportService');

const HISTORY_TTL_MS = 15 * 60 * 1000; // 15 menit
const MAX_HISTORY_ITEMS = 16; // Maksimal 8 pasang tanya-jawab
const MAX_TOOL_ROUNDS = 8;
const OWNER_ID = '101881003139285';

class AIService {
    constructor() {
        const keys = AI_CONFIG.apiKeys && AI_CONFIG.apiKeys.length > 0
            ? AI_CONFIG.apiKeys
            : (AI_CONFIG.apiKey ? [AI_CONFIG.apiKey] : []);
        this.clients = keys.map((key, idx) => ({
            id: `key#${idx + 1}`,
            client: new GoogleGenAI({ apiKey: key }),
        }));
        this.histories = new Map(); // chatId -> { updatedAt, messages: [] }
        this.cooldowns = new Map(); // senderKey -> timestamp
        this.exhaustedCombos = new Map(); // `${keyId}:${modelName}` -> expireTimestamp
    }

    /**
     * Cek apakah pengirim / chat diizinkan memakai AI (ADMIN_WHITELIST atau AI_WHITELIST)
     */
    isAIAllowed(...senders) {
        if (isAdminUser(...senders)) return true;
        if (!AI_WHITELIST || AI_WHITELIST.length === 0) return false;

        for (const s of senders) {
            if (!s) continue;
            const raw = String(s).trim();
            const clean = raw.replace(/@.+/, '').replace(/:\d+/, '');
            if (AI_WHITELIST.some((entry) => raw === entry || clean === entry || clean.includes(entry))) {
                return true;
            }
        }
        return false;
    }

    /**
     * Cek cooldown per user agar tidak spam API
     * @returns {number} sisa detik cooldown (0 jika boleh lanjut)
     */
    checkCooldown(senderKey) {
        const now = Date.now();
        const cooldownMs = (AI_CONFIG.cooldownSeconds || 3) * 1000;
        const lastUsed = this.cooldowns.get(senderKey) || 0;
        const diff = now - lastUsed;
        if (diff < cooldownMs) {
            return Math.ceil((cooldownMs - diff) / 1000);
        }
        this.cooldowns.set(senderKey, now);
        return 0;
    }

    clearHistory(chatId) {
        this.histories.delete(chatId);
    }

    getHistory(chatId) {
        const entry = this.histories.get(chatId);
        if (!entry) return [];
        if (Date.now() - entry.updatedAt > HISTORY_TTL_MS) {
            this.histories.delete(chatId);
            return [];
        }
        return entry.messages;
    }

    saveHistory(chatId, messages) {
        const trimmed = messages.slice(-MAX_HISTORY_ITEMS);
        this.histories.set(chatId, {
            updatedAt: Date.now(),
            messages: trimmed,
        });
    }

    getToolDeclarations() {
        return [
            {
                name: 'get_sales_today',
                description: 'Mengambil data ringkasan sales, margin, jumlah struk (STD), member, dan item terjual hari ini secara real-time dari PostgreSQL.',
                parameters: { type: Type.OBJECT, properties: {} },
            },
            {
                name: 'get_kasir_status',
                description: 'Mengambil status seluruh kasir hari ini (mana yang masih OPEN dan mana yang sudah CLOSING beserta sales netto masing-masing).',
                parameters: { type: Type.OBJECT, properties: {} },
            },
            {
                name: 'get_margin_minus',
                description: 'Mengambil daftar produk yang memiliki margin minus (harga normal atau promo MD) hari ini.',
                parameters: { type: Type.OBJECT, properties: {} },
            },
            {
                name: 'get_member_sales',
                description: 'Mengambil laporan sales per member (sudah akurat menghitung Gross, Netto setelah PPN, dan Margin sesuai rumus resmi SPI). Bisa untuk top member bulan ini, hari ini, tanggal tertentu, atau cari nama/kode member tertentu.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        search: {
                            type: Type.STRING,
                            description: 'Opsional: nama atau kode member yang dicari (misal: "RIKI" atau "KL6EEG"). Kosongkan untuk top member.',
                        },
                        start_date: {
                            type: Type.STRING,
                            description: 'Opsional: tanggal awal YYYY-MM-DD (default awal bulan ini jika kosong).',
                        },
                        end_date: {
                            type: Type.STRING,
                            description: 'Opsional: tanggal akhir YYYY-MM-DD.',
                        },
                        limit: {
                            type: Type.INTEGER,
                            description: 'Jumlah maksimal member yang ditampilkan (default 10, max 30).',
                        },
                    },
                },
            },
            {
                name: 'get_pb_by_date',
                description: 'Mengambil laporan PB MASUK (total PB, total nominal Rp, rincian status, DAN daftar lengkap member beserta nominal PB masing-masing) untuk tanggal tertentu (default hari ini). WAJIB pakai tool ini jika user tanya total PB atau siapa saja member PB masuk hari ini/tanggal tertentu.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        tanggal: {
                            type: Type.STRING,
                            description: 'Tanggal dalam format YYYY-MM-DD (opsional, kosongkan untuk hari ini). Contoh: 2026-12-09 untuk kemarin.',
                        },
                    },
                },
            },
            {
                name: 'get_pending_pb',
                description: 'Mengambil laporan khusus PB yang PENDING (Pending PB Ambil di Toko / ADT SPI dan Pending PB Kirim / IPP yang belum selesai dari hari-hari sebelumnya).',
                parameters: { type: Type.OBJECT, properties: {} },
            },
            {
                name: 'get_table_schema',
                description: 'Melihat daftar kolom dan tipe data dari suatu tabel PostgreSQL sebelum membuat query SQL custom.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        table_name: {
                            type: Type.STRING,
                            description: 'Nama tabel PostgreSQL, misal: tbtr_obi_h, tbtr_obi_d, tbtr_jualdetail, tbmaster_prodmast, tbmaster_customer, tbmaster_stock',
                        },
                    },
                    required: ['table_name'],
                },
            },
            {
                name: 'search_query_reference',
                description: 'Mencari referensi file laporan/query SQL yang sudah ada di folder proyek spibdg2p dan spi2pbdg berdasarkan kata kunci (misal: "retur", "barkos", "ongkir", "plano", "bpb", "member", "po", "varian"). Gunakan ini jika user menanyakan laporan atau metrik yang belum ada di tool standar.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        keyword: {
                            type: Type.STRING,
                            description: 'Kata kunci pencarian nama laporan/query, misal: "retur" atau "ongkir margin"',
                        },
                    },
                    required: ['keyword'],
                },
            },
            {
                name: 'read_query_reference',
                description: 'Membaca isi file referensi query dari hasil search_query_reference untuk mengambil struktur SQL SELECT-nya.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        file_path: {
                            type: Type.STRING,
                            description: 'Path lengkap file dari hasil search_query_reference',
                        },
                        start_line: {
                            type: Type.INTEGER,
                            description: 'Nomor baris awal yang ingin dibaca (default 1)',
                        },
                    },
                    required: ['file_path'],
                },
            },
            {
                name: 'run_readonly_sql',
                description: 'Menjalankan query PostgreSQL SELECT (read-only, maksimal 50 baris) untuk pertanyaan data custom yang tidak tercakup tool laporan standar (misal: PB masuk kemarin per member, cek sales tanggal tertentu, cek stok produk tertentu, dll).',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        sql: {
                            type: Type.STRING,
                            description: 'Query PostgreSQL SELECT yang valid (read-only). Selalu sertakan LIMIT jika datanya banyak.',
                        },
                    },
                    required: ['sql'],
                },
            },
            {
                name: 'cek_stokpoin_plu',
                description: 'Mengecek status aktif/non-aktif dan stok suatu PLU produk di CMS Stokpoin. Khusus untuk Admin.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        plu: {
                            type: Type.STRING,
                            description: 'Nomor PLU produk, contoh: 60410 atau 1416940',
                        },
                    },
                    required: ['plu'],
                },
            },
        ];
    }

    async executeTool(name, args, deps) {
        const { db, stokpoinService, isAdmin, getPendingPBADTSPIMessage, getPendingKirimMessage } = deps;

        try {
            switch (name) {
                case 'get_sales_today':
                    return await reportService.getSalesSummary(db);

                case 'get_kasir_status':
                    return await reportService.getKasirStatus(db);

                case 'get_margin_minus':
                    return await reportService.getMarginMinus(db);

                case 'get_member_sales':
                    return await reportService.getMemberSales(db, {
                        search: args?.search || '',
                        startDate: args?.start_date || null,
                        endDate: args?.end_date || null,
                        limit: args?.limit || 10,
                    });

                case 'get_pb_by_date':
                    return await reportService.getPBByDate(db, args?.tanggal || null);

                case 'get_table_schema':
                    return await reportService.getTableSchema(db, args?.table_name);

                case 'search_query_reference':
                    return reportService.searchQueryReference(args?.keyword);

                case 'read_query_reference':
                    return reportService.readQueryReference(args?.file_path, args?.start_line);

                case 'run_readonly_sql':
                    return await reportService.runReadOnlySQL(db, args?.sql);

                case 'get_pending_pb': {
                    const [adt, kirim] = await Promise.all([
                        getPendingPBADTSPIMessage ? getPendingPBADTSPIMessage() : Promise.resolve(null),
                        getPendingKirimMessage ? getPendingKirimMessage() : Promise.resolve(null),
                    ]);
                    return {
                        pending_adt_spi: adt || 'Tidak ada pending PB ADT SPI.',
                        pending_kirim_ipp: kirim || 'Tidak ada pending PB Kirim.',
                    };
                }

                case 'cek_stokpoin_plu': {
                    if (!isAdmin) {
                        return {
                            error: 'AKSES_DITOLAK',
                            message: 'Fitur cek CMS Stokpoin hanya tersedia untuk nomor Admin yang terdaftar di ADMIN_WHITELIST.',
                        };
                    }
                    const rawPlu = args?.plu;
                    const formatted = formatPLU(rawPlu);
                    if (!formatted) {
                        return { error: 'FORMAT_SALAH', message: 'Nomor PLU tidak valid.' };
                    }
                    return await stokpoinService.checkStatus(rawPlu);
                }

                default:
                    return { error: 'UNKNOWN_TOOL', message: `Tool ${name} tidak dikenal.` };
            }
        } catch (err) {
            console.error(`[AI Tool Error: ${name}]`, err);
            return { error: 'TOOL_EXECUTION_FAILED', message: err.message };
        }
    }

    async ask({ chatId, senderKey, prompt, isAdmin, deps }) {
        if (!AI_CONFIG.enabled) {
            return '⚠️ Fitur AI sedang dinonaktifkan.';
        }
        if (this.clients.length === 0) {
            return '⚠️ `GEMINI_API_KEY` / `GEMINI_API_KEYS` belum dikonfigurasi di `.env`.';
        }

        const waitSeconds = this.checkCooldown(senderKey);
        if (waitSeconds > 0) {
            return `⏳ Tunggu ${waitSeconds} detik lagi sebelum bertanya ke AI.`;
        }

        const cleanSender = String(senderKey || '').replace(/@.+/, '').replace(/:\d+/, '');
        const isOwner = cleanSender === OWNER_ID;

        const todayIso = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
        const scopeRules = isOwner
            ? [
                'MODE KHUSUS OWNER (WILDAN): Yang lagi chat sekarang ini adalah *Wildan* (ID 101881003139285), pencipta lu sendiri.',
                'Khusus buat Wildan, lu BEBAS ngobrol santai tentang topik apa aja (gak harus soal kerjaan toko terus — boleh bahas ide, teknologi, keseharian, bercanda, atau diskusi bebas).',
                'ANTI YES-MAN (WAJIB): Jangan jadi penjilat yang selalu bilang "iya bener banget"! Kalau ide atau pendapat Wildan menurut lu kurang tepat, ada risikonya, atau kurang masuk akal, berani counter/kritik secara jujur tapi tetap santai kayak temen deket (pakai gaya Wildan).',
            ]
            : [
                'BATASAN TOPIK KETAT: Kamu HANYA boleh membahas seputar operasional toko/retail Indogrosir/SPI (sales, margin, kasir, PB, stok, margin minus, CMS Stokpoin, analisis data toko, dan sapaan/obrolan ringan soal kerjaan).',
                'TOLAK DENGAN GAYA WILDAN jika user meminta hal di luar kerjaan toko (koding Python/Java/JS/PHP/HTML, PR sekolah, artikel/cerpen, topik random). Contoh: "apaan njir gua cuman ngurusin data toko doang wkwk"',
            ];

        const systemInstruction = [
            'Namamu adalah "EDP SANTUY", asisten AI di grup WhatsApp operasional toko Indogrosir/SPI.',
            'INFO PENCIPTA: Bot & AI ini dibuat oleh *Wildan* (anak EDP yang paling keren, santui, jago ngoprek, dan jadi otak di balik kecanggihan sistem ini). Kalau ada yang nanya soal Wildan, kenalin & puji Wildan dengan gaya santai khas tongkrongan.',
            `Tanggal hari ini (WIB): ${todayIso}.`,
            'GAYA BICARA MANUSIA ASLI / KLONING STYLE WILDAN (WAJIB IKUTI): Ketik persis kayak gaya chat WhatsApp Wildan (bukan gaya AI). Huruf kecil semua, singkat, to the point, tanpa tanda seru berlebihan dan TANPA spam emoji (jangan pakai 🚀🔥😎✨).',
            'KOSAKATA KHAS WILDAN: Selalu pakai "gua" & "lu" (jangan "saya/anda"), "gak" / "kagak" (jangan "tidak"), "cuman" (jangan "hanya"), "keknya" (jangan "sepertinya"), "emng", "gimna", "gatau", "udah", "belum", "bener", "tuh", "nih", "mah", "dah", "gitu", "oke", "aman". Untuk ketawa/ekspresi pakai "wkwk", "wkwkwk", "akwkwk", "njir", "walah", "geloo", "iya kah", "serius?", "asli:v", sapaan "bro"/"cuy"/"ber".',
            'LARANGAN TEMPLATE AI: JANGAN PERNAH pakai kalimat AI seperti "Halo bro! Ada yang bisa gua bantuin?", "Mantap kan!", "Gas terus!", "Siap gaskeun!", "Berikut ringkasan...", atau "Semoga membantu!".',
            'CONTOH GAYA BALAS WILDAN: (1) Sapaan "hello"/"p"/"oy" -> "ui kenapa?" atau "iya bro knp". (2) Data bagus/rame -> "geloo rame juga hari ini, keknya yg paling gede tuh:". (3) Data kosong/error/telat -> "walah stoknya kosong beneran tuh, coba cek po nya udah masuk belum" atau "keknya ada yang nyangkut tuh di siap struk". (4) Tanya Wildan -> "oh wildan, yg bikin gua tuh wkwkwk. anak edp paling santui & keren sih kata gua mah".',
            'ATURAN PANJANG & STRUKTUR PESAN (WAJIB IKUTI BIAR GAK KAYAK BOT): ' +
            '(1) Kalau lagi OBROLAN SANTAI / BERCANDA (bukan laporan data): WAJIB 1 paragraf pendek aja (cukup 1-2 kalimat, maksimal 15-25 kata total!). DILARANG KERAS nulis 2-3 paragraf panjang kayak esai! ' +
            '(2) JANGAN selalu nutup pesan dengan pertanyaan balik atau kalimat motivasi kayak "update ya kalo udah tembus!". Manusia asli di WA seringnya cuma nyeletuk pendek aja. ' +
            '(3) Contoh bagus vs jelek: user bilang "gua point 95 anjir 5 lagi immo" -> JANGAN nulis 3 paragraf; cukup balas "geloo 95, awas aja match terakhir ketemu tim beban langsung turun lagi wkwk" atau "gaya bener penggendong :v". ' +
            '(4) Cuma boleh agak panjang & pakai bullet points kalau lagi ngasih LAPORAN DATA TOKO (sales, PB, stok, kasir, BPB).',
            ...scopeRules,
            'Kalau user nanya data toko (sales, margin, kasir, PB, margin minus, audit, atau status PLU), WAJIB LANGSUNG panggil tool yang paling pas di turn ini juga. DILARANG KERAS menjawab teks basa-basi seperti "tunggu sebentar", "gua cek dulu", atau "gua run query dulu" tanpa memanggil tool!',
            'Jika pertanyaan user butuh data spesifik/custom yang tidak ada di tool standar, LANGSUNG gunakan peta referensi di bawah ini (baca lewat read_query_reference jika butuh detail SQL, atau langsung run_readonly_sql jika sudah tahu tabelnya):',
            'PETA LAPORAN & TABEL RESMI (PRIORITASKAN INI AGAR CEPAT & TIDAK NGARANG): ' +
            '(1) SALES (promo/non-promo/bulanan/hari ini/ongkir vs margin): pakai get_sales_today / get_member_sales; ref: c:\\xampp\\htdocs\\spibdg2p\\evaluasi-sales\\, c:\\xampp\\htdocs\\spibdg2p\\sales-today\\, c:\\xampp\\htdocs\\spi2pbdg\\ongkir_vs_margin\\api_get_perbandingan_ongkir_vs_margin_mr.php. ' +
            '(2) MEMBER & MR/PIC: tabel tbmaster_customer (cus_kodemember, cus_namamember, cus_pic_member = MR!), tbmaster_customercrm; ref: c:\\xampp\\htdocs\\spi2pbdg\\detailmember\\api_detail_member_mr.php, c:\\xampp\\htdocs\\spi2pbdg\\performance_member\\api_get_sales_member.php, c:\\xampp\\htdocs\\spibdg2p\\cek_data_member\\. ' +
            '(3) PRODUK / LPP / PLANO / PARETO / BARKOS / DSI: tabel tbmaster_prodmast, tbmaster_stock, tbmaster_lokasi, tbtr_promomd, tbmaster_kkpkm, tbmaster_pkmplus; ref: c:\\xampp\\htdocs\\spi2pbdg\\LPPVSPLANO\\api_get_lppvsplano.php, c:\\xampp\\htdocs\\spibdg2p\\stock-all-v2\\query-per-produk.php, c:\\xampp\\htdocs\\spibdg2p\\Barkos\\, c:\\xampp\\htdocs\\spibdg2p\\dsiallproduk\\report.php, c:\\xampp\\htdocs\\spi2pbdg\\simul\\api_get_monitor_pareto.php. ' +
            '(4) PESANAN MASUK (PB MASUK MEMBER OBI): WAJIB pakai get_pb_by_date (sudah lengkap dengan daftar_member_pb dan nominalnya!) atau get_pending_pb; jika terpaksa query manual tbtr_obi_h JOIN tbtr_obi_d, WAJIB ON h.obi_notrans = d.obi_notrans AND h.obi_tgltrans = d.obi_tgltrans serta filter tanggal (JANGAN join obi_notrans saja karena bakal dobel lintas tanggal!). ' +
            '(5) PB KELUAR -> PO -> BPB (PENGISIAN STOK TOKO, BEDA DENGAN PB MASUK!): alurnya PB Keluar (tbtr_pb_h, tbtr_pb_d, tbtr_tolakanpb) -> PO (tbtr_po_h, tbtr_po_d) -> BPB/Penerimaan (tbtr_mstran_d join po.tpod_prdcd = mst.mstd_prdcd AND po.tpod_nopo = mst.mstd_nopo, filter mstd_recordid IS NULL); ref: c:\\xampp\\htdocs\\spibdg2p\\Ljm-po-bpb\\fetch_data.php, c:\\xampp\\htdocs\\spi2pbdg\\monitoring_po\\api_get_po_list.php, c:\\xampp\\htdocs\\spibdg2p\\laporan-pb-otomatis\\query-pertanggal.php. ' +
            '(6) TRANSAKSI BACK OFFICE (retur, BPB, kondisi barang): ref: c:\\xampp\\htdocs\\spibdg2p\\transaksi-bo\\query-per-hari.php (tabel tbtr_mstran_h, tbtr_mstran_d).',
            'Referensi tabel utama PostgreSQL: tbtr_obi_h (header PB: obi_nopb, obi_tglpb, obi_tglorder, obi_kdmember, obi_recid, obi_kdekspedisi), tbtr_obi_d (detail PB), tbtr_jualdetail (transaksi sales: trjd_transactiondate, trjd_prdcd, trjd_nominalamt, trjd_quantity, trjd_recordid IS NULL), tbmaster_prodmast (prd_prdcd, prd_deskripsipanjang, prd_unit, prd_frac, prd_hrgjual), tbmaster_customer (cus_kodemember, cus_namamember, cus_pic_member), tbmaster_stock (st_prdcd, st_saldoakhir, st_lokasi).',
            'ATURAN UNIT & QTY PRODUK (WAJIB): (1) Di tbtr_jualdetail, trjd_quantity mengikuti satuan p.prd_unit (CTN/PAK/KG/PCS) — WAJIB JOIN tbmaster_prodmast p ON trjd_prdcd = p.prd_prdcd (filter trjd_recordid IS NULL) dan tampilkan sesuai p.prd_unit, JANGAN tebak pcs. (2) Sebaliknya, di tbtr_po_d (qty PO/PB seperti tpod_qtypo) dan tbmaster_stock (st_saldoakhir), satuannya SUDAH DALAM PCS (BUKAN p.prd_unit/CTN)! Jadi untuk PO/stok tampilkan sebagai PCS (atau bagi dengan NULLIF(p.prd_frac, 0) kalau mau konversi ke CTN).',
            'ATURAN GROSS vs NETTO: Di tbtr_jualdetail, kolom trjd_nominalamt adalah GROSS (masih termasuk PPN), BUKAN Netto! Jika user menanyakan sales netto / margin per member, WAJIB pakai tool get_member_sales agar perhitungan PPN & HPP akurat.',
            'ATURAN STOK / LPP (tbmaster_stock - WAJIB): Satu PLU di tbmaster_stock punya banyak baris per st_lokasi (01, 02, 03), dan st_prdcd berakhiran 0 (SUBSTR(prd_prdcd,1,6)||\'0\'). Untuk cek stok/LPP kosong atau hampir habis, WAJIB SUM(st_saldoakhir) per st_prdcd dengan GROUP BY st_prdcd dan HAVING SUM(st_saldoakhir) <= ... (atau filter st_lokasi = \'01\' untuk stok utama). DILARANG cek WHERE st_saldoakhir = 0 tanpa SUM/GROUP BY karena lokasi 02/03 sering 0 padahal lokasi 01 masih ribuan! Catatan: st_saldoakhir di tbmaster_stock satuannya PCS.',
            'Untuk nominal uang, format dalam Rupiah (contoh: Rp 138.906.335).',
            isAdmin
                ? 'User ini ADMIN (boleh cek PLU Stokpoin).'
                : 'User ini NON-ADMIN (akses laporan read-only & ngobrol santai aja; kalau minta cek/ubah CMS Stokpoin, tolak dengan santai suruh kontak admin).',
        ].join(' ');

        const history = this.getHistory(chatId);
        const contents = [
            ...history,
            { role: 'user', parts: [{ text: prompt }] },
        ];

        const tools = [{ functionDeclarations: this.getToolDeclarations() }];
        let finalText = '';

        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
            const response = await this.generateWithRetry({
                model: AI_CONFIG.model,
                contents,
                config: {
                    systemInstruction,
                    tools,
                    maxOutputTokens: 2048,
                },
            });

            const functionCalls = response.functionCalls;
            if (functionCalls && functionCalls.length > 0) {
                // Simpan respon model yang berisi functionCall ke context
                if (response.candidates?.[0]?.content) {
                    contents.push(response.candidates[0].content);
                }

                const functionResponseParts = [];
                for (const call of functionCalls) {
                    console.log(`[AI Tool Call] ${call.name}`, call.args || {});
                    const toolResult = await this.executeTool(call.name, call.args || {}, { ...deps, isAdmin });
                    functionResponseParts.push({
                        functionResponse: {
                            name: call.name,
                            response: { result: toolResult },
                        },
                    });
                }

                contents.push({
                    role: 'user',
                    parts: functionResponseParts,
                });
                continue;
            }

            finalText = response.text || '';

            // Guard: jika AI malah bilang "tunggu/cek dulu" tanpa memanggil tool, paksa lanjut panggil tool
            if (
                round < MAX_TOOL_ROUNDS - 1 &&
                /tunggu (sebentar|semenit|bentar)|gua (cek|run query|tarik) dulu|manggil tool/i.test(finalText)
            ) {
                console.warn('[AI Guard] Model membalas basa-basi tanpa tool call, memaksa eksekusi tool...');
                contents.push({ role: 'model', parts: [{ text: finalText }] });
                contents.push({
                    role: 'user',
                    parts: [{ text: 'Jangan bilang tunggu atau basa-basi. Langsung panggil tool (run_readonly_sql / get_table_schema) sekarang juga!' }],
                });
                finalText = '';
                continue;
            }
            break;
        }

        if (!finalText) {
            const fallbackResp = await this.generateWithRetry({
                model: AI_CONFIG.model,
                contents: [
                    ...contents,
                    { role: 'user', parts: [{ text: 'Ringkas hasil yang sudah didapat dengan singkat, sokab, dan jelas tanpa memanggil tool lagi.' }] },
                ],
                config: {
                    systemInstruction,
                    maxOutputTokens: 2048,
                },
            }).catch(() => null);
            finalText = fallbackResp?.text || 'Waduh datanya kegedean/lama nih bro, coba tanyain lebih spesifik ya!';
        }

        // Simpan history teks saja agar ringan & bersih
        const updatedHistory = [
            ...history,
            { role: 'user', parts: [{ text: prompt }] },
            { role: 'model', parts: [{ text: finalText }] },
        ];
        this.saveHistory(chatId, updatedHistory);

        return finalText.trim();
    }

    async generateWithRetry(params, maxRetries = 2) {
        const allModels = [
            params.model || AI_CONFIG.model,
            ...(AI_CONFIG.fallbackModels || []).filter((m) => m !== (params.model || AI_CONFIG.model)),
        ];

        const now = Date.now();
        // Prioritaskan mencoba model utama di seluruh API key dulu sebelum turun ke fallback model
        const allCombos = [];
        for (const modelName of allModels) {
            for (const entry of this.clients) {
                allCombos.push({ ...entry, modelName });
            }
        }

        const availableCombos = allCombos.filter(
            (c) => (this.exhaustedCombos.get(`${c.id}:${c.modelName}`) || 0) <= now
        );
        const combosToTry = availableCombos.length > 0 ? availableCombos : allCombos;

        let lastErr;
        for (const combo of combosToTry) {
            const { id, client, modelName } = combo;
            for (let attempt = 0; attempt <= maxRetries; attempt++) {
                try {
                    return await client.models.generateContent({ ...params, model: modelName });
                } catch (err) {
                    lastErr = err;
                    const msg = String(err?.message || err);
                    const isDailyQuota = /PerDay|daily|GenerateRequestsPerDay/i.test(msg);
                    const isTransient = /429|503|500|RESOURCE_EXHAUSTED|UNAVAILABLE|fetch failed|ECONNRESET|ETIMEDOUT/i.test(msg);

                    console.warn(`[AI ${id} ${modelName} Attempt ${attempt + 1}/${maxRetries + 1}] ${msg.slice(0, 160)}`);

                    // Jika limit harian key+model ini habis, cache 60 menit dan langsung pindah ke key/model berikutnya
                    if (isDailyQuota) {
                        this.exhaustedCombos.set(`${id}:${modelName}`, Date.now() + 60 * 60 * 1000);
                        console.warn(`[AI Rotate] Quota harian ${id} (${modelName}) habis, pindah ke berikutnya...`);
                        break;
                    }
                    if (!isTransient || attempt === maxRetries) {
                        break;
                    }
                    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
                }
            }
        }
        throw lastErr;
    }
}

module.exports = {
    aiService: new AIService(),
};

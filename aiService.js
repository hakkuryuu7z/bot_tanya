const { GoogleGenAI, Type } = require('@google/genai');
const { AI_CONFIG, AI_WHITELIST } = require('./config');
const { isAdminUser, formatPLU } = require('./stokpoinService');
const reportService = require('./reportService');

const HISTORY_TTL_MS = 15 * 60 * 1000; // 15 menit
const MAX_HISTORY_ITEMS = 16; // Maksimal 8 pasang tanya-jawab
const MAX_TOOL_ROUNDS = 8;

class AIService {
    constructor() {
        this.client = AI_CONFIG.apiKey ? new GoogleGenAI({ apiKey: AI_CONFIG.apiKey }) : null;
        this.histories = new Map(); // chatId -> { updatedAt, messages: [] }
        this.cooldowns = new Map(); // senderKey -> timestamp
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
                description: 'Mengambil laporan PB (total PB, total sales PB Rp, dan rincian status seperti Siap Send HH, Siap Picking, Siap Struk, Selesai Struk) untuk tanggal tertentu (default hari ini jika tanggal dikosongkan).',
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
        if (!this.client) {
            return '⚠️ `GEMINI_API_KEY` belum dikonfigurasi di `.env`.';
        }

        const waitSeconds = this.checkCooldown(senderKey);
        if (waitSeconds > 0) {
            return `⏳ Tunggu ${waitSeconds} detik lagi sebelum bertanya ke AI.`;
        }

        const todayIso = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
        const systemInstruction = [
            'Namamu adalah "EDP SANTUY", asisten AI di grup WhatsApp operasional toko Indogrosir/SPI.',
            'INFO PENCIPTA: Bot & AI ini dibuat oleh *Wildan* (anak EDP yang paling keren, santui, jago ngoprek, dan jadi otak di balik kecanggihan sistem ini). Kalau ada yang nanya soal Wildan atau siapa yang bikin bot ini, kenalin & puji Wildan dengan gaya sokab dan santai!',
            `Tanggal hari ini (WIB): ${todayIso}.`,
            'Gaya bicaramu HARUS SOKAB (sok akrab), asik, santai, dan ceplas-ceplos kayak temen tongkrongan / rekan kerja deket (pakai "bro", "cuy", "gua", "lu", "nih", "gas", "aman", "mantap", dll).',
            'HINDARI bahasa kaku/formal kayak "Berikut ringkasan...", "Segera dikoordinasikan dengan tim terkait...", atau "Apakah ada yang bisa saya bantu?".',
            'ATURAN PANJANG JAWABAN: Jawab SINGKAT, PADAT, dan TO THE POINT (maksimal sekitar 4-7 baris untuk obrolan/ringkasan biasa, jangan bertele-tele atau bikin paragraf panjang). Pakai format WhatsApp (*tebal*, bullet points) seperlunya.',
            'BATASAN TOPIK KETAT: Kamu HANYA boleh membahas seputar operasional toko/retail Indogrosir/SPI (sales, margin, kasir, PB, stok, margin minus, CMS Stokpoin, analisis data toko, dan sapaan/obrolan ringan soal kerjaan).',
            'TOLAK DENGAN SANTAI & SOKAB jika user meminta hal di luar kerjaan toko, seperti: membuat/memperbaiki kodingan (Python, Java, JS, PHP, HTML, dll), mengerjakan tugas/PR sekolah, menulis artikel/cerpen/puisi, curhat asmara, atau topik random yang tidak ada hubungannya dengan operasional toko. Contoh penolakan: "Waduh sori bro, gua EDP GANTENG khusus ngurusin kerjaan & data toko aja nih. Kalo soal ngoding/di luar kerjaan, skip dulu ya cuy! 😎"',
            'Kalau user nanya data toko (sales, margin, kasir, PB, margin minus, audit, atau status PLU), WAJIB LANGSUNG panggil tool yang paling pas di turn ini juga. DILARANG KERAS menjawab teks basa-basi seperti "tunggu sebentar", "gua cek dulu", atau "gua run query dulu" tanpa memanggil tool!',
            'Jika pertanyaan user butuh data spesifik/custom yang tidak ada di tool standar (misal: retur, barkos, plano, BPB, ongkir vs margin, daftar PB kemarin, cek produk tertentu, dll), gunakan search_query_reference untuk mencari contoh query di folder spibdg2p/spi2pbdg lalu read_query_reference dan jalankan query SELECT-nya lewat run_readonly_sql (atau pakai get_table_schema jika perlu).',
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
                    maxOutputTokens: 550,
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
                    maxOutputTokens: 550,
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
        let lastErr;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                return await this.client.models.generateContent(params);
            } catch (err) {
                lastErr = err;
                const msg = String(err?.message || err);
                const isTransient = /429|503|500|RESOURCE_EXHAUSTED|UNAVAILABLE|fetch failed|ECONNRESET|ETIMEDOUT/i.test(msg);
                console.warn(`[AI Retry ${attempt + 1}/${maxRetries + 1}] ${msg}`);
                if (!isTransient || attempt === maxRetries) {
                    throw err;
                }
                await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
            }
        }
        throw lastErr;
    }
}

module.exports = {
    aiService: new AIService(),
};

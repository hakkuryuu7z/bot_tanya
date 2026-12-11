const fs = require('fs');
const path = require('path');

const REFERENCE_ROOTS = [
    path.resolve('c:\\xampp\\htdocs\\spibdg2p'),
    path.resolve('c:\\xampp\\htdocs\\spi2pbdg'),
];

const SKIP_DIRS = new Set([
    'node_modules', 'vendor', 'assets', 'plugins', 'dist', 'build',
    'img', 'images', 'css', 'js', 'jquery', 'lib', 'fonts', '.git',
    'bootstrap', 'fontawesome', 'datatables', 'sweetalert',
]);

let cachedRefFiles = null;

function collectRefFiles() {
    if (cachedRefFiles) return cachedRefFiles;
    const files = [];

    function walk(dir) {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!SKIP_DIRS.has(entry.name.toLowerCase())) {
                    walk(fullPath);
                }
            } else if (entry.isFile()) {
                const ext = path.extname(entry.name).toLowerCase();
                if (ext === '.php' || ext === '.sql') {
                    files.push(fullPath);
                }
            }
        }
    }

    for (const root of REFERENCE_ROOTS) {
        if (fs.existsSync(root)) walk(root);
    }

    cachedRefFiles = files;
    return files;
}

function searchQueryReference(keyword) {
    const kw = String(keyword || '').trim().toLowerCase();
    if (!kw || kw.length < 2) {
        return { error: 'Keyword minimal 2 karakter.' };
    }

    const files = collectRefFiles();
    const terms = kw.split(/\s+/).filter(Boolean);
    const matches = [];

    // 1. Prioritaskan kecocokan nama folder/file yang mengandung SQL
    for (const filePath of files) {
        const lowerPath = filePath.toLowerCase();
        if (/(koneksi|connection|config|\.env|password)/i.test(path.basename(lowerPath))) continue;

        const pathMatched = terms.every(t => lowerPath.includes(t));
        if (pathMatched) {
            matches.push({ file_path: filePath, match_type: 'path' });
            if (matches.length >= 15) break;
        }
    }

    // 2. Jika belum cukup, cari di dalam isi file yang mengandung SELECT
    if (matches.length < 10) {
        const seen = new Set(matches.map(m => m.file_path));
        for (const filePath of files) {
            if (seen.has(filePath)) continue;
            if (/(koneksi|connection|config|\.env|password)/i.test(path.basename(filePath))) continue;

            try {
                const stat = fs.statSync(filePath);
                if (stat.size > 200 * 1024) continue; // Skip file > 200KB
                const content = fs.readFileSync(filePath, 'utf8');
                const lowerContent = content.toLowerCase();
                if (!lowerContent.includes('select ')) continue;

                if (terms.every(t => lowerContent.includes(t))) {
                    matches.push({ file_path: filePath, match_type: 'content' });
                    if (matches.length >= 15) break;
                }
            } catch {
                // Skip unreadable files
            }
        }
    }

    return {
        total_indexed_files: files.length,
        matches,
    };
}

function readQueryReference(filePath, startLine = 1) {
    const resolved = path.resolve(String(filePath || ''));
    const isInsideRoot = REFERENCE_ROOTS.some(root => resolved.startsWith(root + path.sep) || resolved === root);
    if (!isInsideRoot) {
        return { error: 'Akses ditolak: hanya boleh membaca file di folder spibdg2p atau spi2pbdg.' };
    }

    const base = path.basename(resolved).toLowerCase();
    if (/(koneksi|connection|config|\.env|password)/i.test(base)) {
        return { error: 'Akses ditolak: file konfigurasi/koneksi tidak boleh dibaca.' };
    }

    if (!fs.existsSync(resolved)) {
        return { error: 'File tidak ditemukan.' };
    }

    const lines = fs.readFileSync(resolved, 'utf8').split(/\r?\n/);
    const startIdx = Math.max(0, (parseInt(startLine, 10) || 1) - 1);
    const endIdx = Math.min(lines.length, startIdx + 200);

    return {
        file_path: resolved,
        total_lines: lines.length,
        showing_lines: `${startIdx + 1}-${endIdx}`,
        content: lines.slice(startIdx, endIdx).join('\n'),
    };
}

/**
 * Service untuk mengambil data laporan real-time dari PostgreSQL
 * dalam bentuk JSON terstruktur untuk AI Function Calling.
 */

async function getSalesSummary(db) {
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
    if (res.rows.length === 0) {
        return { found: false, message: 'Belum ada data transaksi hari ini.' };
    }
    const row = res.rows[0];
    return {
        found: true,
        tanggal: new Date().toLocaleDateString('id-ID', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }),
        sales_rp: Number(row.sales || 0),
        margin_rp: Number(row.margin || 0),
        std_struk: Number(row.std || 0),
        members: Number(row.members || 0),
        produk_beli: Number(row.produk_beli || 0),
        prod_mix: Number(row.prod_mix || 0),
    };
}

async function getKasirStatus(db) {
    const queryCekKasir = `
        SELECT SLS.STAT AS STATION,
            SLS.KASIR AS KASIR,
            USR.USERNAME AS NAMA,
            SLS.STRUK AS STRUK,
            SLS.NETTO AS NETTO,
            SLS.MARGIN AS MARGIN,
            CASE
                WHEN SLS.STAT || '.' || SLS.KASIR IN (
                    SELECT JS_CASHIERSTATION || '.' || JS_CASHIERID
                    FROM (
                        SELECT JS_CASHIERID, JS_CASHIERSTATION
                        FROM tbtr_jualsummary
                        WHERE DATE_TRUNC('day', js_transactiondate) = CURRENT_DATE
                        AND js_cashdrawerend IS NULL
                    ) AS subquery
                ) AND SLS.KASIR NOT IN ('IDM', 'OMI', 'BKL', 'ONL', 'ARE','SOS')
                THEN 'OPEN'
                ELSE 'CLOSING'
            END AS STATUS
        FROM (
            SELECT DTL_STAT AS STAT,
                DTL_KASIR AS KASIR,
                COUNT(DISTINCT DTL_STRUK) AS STRUK,
                TRUNC(SUM(DTL_NETTO)) AS NETTO,
                TRUNC(SUM(DTL_MARGIN)) AS MARGIN
            FROM (
                SELECT dtl_rtype, dtl_struk, dtl_stat, dtl_kasir,
                    CASE WHEN dtl_rtype = 'S' THEN dtl_netto ELSE dtl_netto * -1 END AS dtl_netto,
                    CASE WHEN dtl_rtype = 'S' THEN dtl_netto - dtl_hpp ELSE (dtl_netto - dtl_hpp) * -1 END AS dtl_margin
                FROM (
                    SELECT sls.trjd_transactiontype AS dtl_rtype,
                        TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') || sls.trjd_cashierstation || sls.trjd_create_by || sls.trjd_transactionno || sls.trjd_transactiontype AS dtl_struk,
                        sls.trjd_cashierstation AS dtl_stat,
                        sls.trjd_create_by AS dtl_kasir,
                        CASE WHEN sls.trjd_flagtax1 = 'Y' AND sls.trjd_create_by NOT IN ('IDM', 'ID1', 'ID2', 'OMI', 'BKL') AND TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') <= '20220331' THEN sls.trjd_nominalamt / 11 * 10 WHEN sls.trjd_flagtax2 = 'Y' AND sls.trjd_create_by NOT IN ('IDM', 'ID1', 'ID2', 'OMI', 'BKL') AND TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') > '20230430' THEN sls.trjd_nominalamt / 11.1 * 10 WHEN sls.trjd_flagtax1 = 'Y' AND sls.trjd_create_by NOT IN ('IDM', 'ID1', 'ID2', 'OMI', 'BKL') AND TO_CHAR(sls.trjd_transactiondate, 'YYYYMMDD') BETWEEN '20220331' AND '20230430' THEN sls.trjd_nominalamt / 11.1 * 10 ELSE sls.trjd_nominalamt END AS dtl_netto,
                        CASE WHEN prd.prd_unit = 'KG' THEN sls.trjd_quantity * sls.trjd_baseprice / 1000 ELSE sls.trjd_quantity * sls.trjd_baseprice END AS dtl_hpp
                    FROM (
                        SELECT DISTINCT trjd_recordid, trjd_transactiontype, trjd_transactiondate, trjd_cashierstation, trjd_create_by, trjd_transactionno, trjd_seqno, trjd_prdcd, trjd_flagtax1, trjd_flagtax2, trjd_quantity, trjd_nominalamt, trjd_baseprice
                        FROM (
                            SELECT trjd_recordid, trjd_transactiontype, trjd_transactiondate, trjd_cashierstation, trjd_create_by, trjd_transactionno, trjd_seqno, trjd_prdcd, trjd_flagtax1, trjd_flagtax2, trjd_quantity, trjd_nominalamt, trjd_baseprice
                            FROM tbtr_jualdetail WHERE DATE_TRUNC('day', trjd_transactiondate) = CURRENT_DATE AND trjd_recordid IS NULL
                            UNION ALL
                            SELECT trjd_recordid, trjd_transactiontype, trjd_transactiondate, trjd_cashierstation, trjd_create_by, trjd_transactionno, trjd_seqno, trjd_prdcd, trjd_flagtax1, trjd_flagtax2, trjd_quantity, trjd_nominalamt, trjd_baseprice
                            FROM tbtr_jualdetail_interface WHERE DATE_TRUNC('day', trjd_transactiondate) = CURRENT_DATE AND trjd_recordid IS NULL
                        ) AS livesls
                    ) AS sls
                    LEFT JOIN tbmaster_prodmast prd ON sls.trjd_prdcd = prd.prd_prdcd
                    WHERE sls.trjd_recordid IS NULL AND sls.trjd_quantity <> 0
                ) AS subquery
            ) AS subquery2
            GROUP BY DTL_STAT, DTL_KASIR
        ) AS SLS
        LEFT JOIN TBMASTER_USER USR ON SLS.KASIR = USR.USERID
        ORDER BY STATUS DESC, STAT ASC
    `;

    const res = await db.query(queryCekKasir);
    const open = [];
    const closing = [];

    for (const r of res.rows) {
        if (r.kasir === 'ONL') continue;
        const item = {
            station: r.station,
            kasir: r.kasir,
            nama: r.nama ? r.nama.trim() : '-',
            struk: Number(r.struk || 0),
            sales_netto_rp: Number(r.netto || 0),
        };
        if (r.status === 'OPEN') open.push(item);
        else closing.push(item);
    }

    return {
        open_count: open.length,
        closing_count: closing.length,
        open,
        closing,
    };
}

async function getMarginMinus(db) {
    const queryMargin = `
        SELECT PRD_KODEDIVISI DIV,
            PRD_PRDCD PLU,
            PRD_DESKRIPSIPANJANG DESKRIPSI,
            ST_SALDOAKHIR LPP,
            PRD_HRGJUAL HRG,
            PRMD_HRGJUAL HRG_P,
            ROUND(MARGIN_A::numeric, 2) MARGIN,
            ROUND(MARGIN_A_MD::numeric, 2) MARGIN_A_MD
        FROM (
            SELECT PRD_KODEDIVISI,
                PRD_PRDCD,
                PRD_DESKRIPSIPANJANG,
                ST_SALDOAKHIR,
                PRD_HRGJUAL,
                PRMD_HRGJUAL,
                MARGIN_A,
                CASE
                    WHEN PRD_UNIT='KG' THEN (((PRMD_HRGJUAL-(ST_AVGCOST*PRD_FRAC/1000))/PRMD_HRGJUAL)*100)
                    WHEN COALESCE(prd_flagbkp1,'T') ='Y' and COALESCE(prd_flagbkp2,'T') ='Y' THEN (((PRMD_HRGJUAL/1.11)-(ST_AVGCOST*PRD_FRAC))/(PRMD_HRGJUAL/1.11)*100)
                    ELSE (((PRMD_HRGJUAL-(ST_AVGCOST*PRD_FRAC))/PRMD_HRGJUAL)*100)
                END AS MARGIN_A_MD
            FROM (
                SELECT PRD_KODEDIVISI,
                    PRD_PRDCD,
                    PRD_DESKRIPSIPANJANG,
                    PRD_UNIT,
                    PRD_FRAC,
                    ST_SALDOAKHIR,
                    PRD_HRGJUAL,
                    prd_flagbkp2,
                    prd_flagbkp1,
                    ST_AVGCOST,
                    CASE
                        WHEN PRD_UNIT='KG' THEN (((PRD_HRGJUAL-(ST_AVGCOST*PRD_FRAC/1000))/PRD_HRGJUAL)*100)
                        WHEN COALESCE(prd_flagbkp1,'T') ='Y' and COALESCE(prd_flagbkp2,'T') ='Y' THEN (((PRD_HRGJUAL/1.11)-(ST_AVGCOST*PRD_FRAC))/(PRD_HRGJUAL/1.11)*100)
                        ELSE (((PRD_HRGJUAL-(ST_AVGCOST*PRD_FRAC))/PRD_HRGJUAL)*100)
                    END AS MARGIN_A
                FROM (
                    SELECT SUBSTR(PRD_PRDCD,1,6)||0 PLU,
                        PRD_PRDCD,
                        PRD_KODEDIVISI,
                        PRD_KODETAG,
                        PRD_DESKRIPSIPANJANG,
                        PRD_UNIT,
                        PRD_FRAC,
                        PRD_HRGJUAL,
                        prd_flagbkp1,
                        prd_flagbkp2
                    FROM tbmaster_prodmast
                ) prd
                LEFT JOIN (
                    SELECT ST_PRDCD, ST_SALDOAKHIR, ST_AVGCOST
                    FROM tbmaster_Stock
                    WHERE st_lokasi='01'
                ) stk ON prd.PLU=stk.st_prdcd
                WHERE COALESCE(PRD_KODETAG,'0') NOT IN ('N','X','Z') AND ST_SALDOAKHIR <> 0
                ORDER BY PRD_PRDCD ASC
            ) HRG_N
            LEFT JOIN (
                SELECT PRMD_PRDCD AS PLUMD, PRMD_HRGJUAL
                FROM TBTR_PROMOMD
                WHERE CURRENT_DATE BETWEEN DATE(PRMD_TGLAWAL) AND DATE(PRMD_TGLAKHIR)
            ) PRMD ON HRG_N.PRD_PRDCD=PRMD.PLUMD
        ) MARGINM
        WHERE (MARGIN_A < 0 OR MARGIN_A_MD < 0)
    `;

    const res = await db.query(queryMargin);
    return {
        total_produk_minus: res.rows.length,
        sample_top_10: res.rows.slice(0, 10).map(r => ({
            div: r.div,
            plu: r.plu,
            deskripsi: r.deskripsi ? r.deskripsi.trim() : '-',
            stock_lpp: Number(r.lpp || 0),
            harga_jual: Number(r.hrg || 0),
            harga_promo_md: r.hrg_p ? Number(r.hrg_p) : null,
            margin_normal_persen: Number(r.margin),
            margin_md_persen: r.margin_a_md !== null ? Number(r.margin_a_md) : null,
        })),
    };
}

async function getPBByDate(db, dateStr = null) {
    const isValidDate = dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr);
    const dateFilterH = isValidDate ? `h.obi_tglpb::date = $1::date` : `h.obi_tglpb::date = current_date`;
    const dateFilterOrder = isValidDate ? `h.obi_tglorder::date = $1::date` : `h.obi_tglorder::date = current_date`;
    const params = isValidDate ? [dateStr] : [];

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
            FROM tbtr_obi_h as h
            WHERE ${dateFilterH}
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
        WHERE ${dateFilterOrder}
        AND (h.obi_recid IS NULL OR h.obi_recid NOT LIKE 'B%');
    `;

    const queryMembersText = `
        SELECT
            h.obi_kdmember AS kode_member,
            COALESCE(MAX(c.cus_namamember), 'NON MEMBER') AS nama_member,
            MAX(c.cus_pic_member) AS mr,
            COUNT(DISTINCT h.obi_nopb) AS jumlah_pb,
            SUM(
                ROUND(
                    (CASE
                        WHEN COALESCE(d.obi_qtyrealisasi, 0) <> 0 THEN d.obi_qtyrealisasi
                        ELSE d.obi_qtyorder
                    END) * (d.obi_hargasatuan + COALESCE(d.obi_ppn, 0) - COALESCE(d.obi_diskon, 0))
                )
            ) AS total_pb_rp
        FROM tbtr_obi_h h
        JOIN tbtr_obi_d d ON h.obi_notrans = d.obi_notrans AND h.obi_tgltrans = d.obi_tgltrans
        LEFT JOIN tbmaster_customer c ON h.obi_kdmember = c.cus_kodemember
        WHERE ${dateFilterOrder}
        AND (h.obi_recid IS NULL OR h.obi_recid NOT LIKE 'B%')
        GROUP BY h.obi_kdmember
        ORDER BY total_pb_rp DESC;
    `;

    const [resStatus, resSales, resMembers] = await Promise.all([
        db.query(queryStatusText, params),
        db.query(querySalesText, params),
        db.query(queryMembersText, params),
    ]);

    let totalRows = 0;
    const rincianStatus = resStatus.rows.map(row => {
        const jumlah = parseInt(row.jumlah, 10) || 0;
        totalRows += jumlah;
        return { status: row.status, jumlah };
    });

    const daftarMemberPB = resMembers.rows.map(r => ({
        kode_member: r.kode_member,
        nama_member: r.nama_member ? r.nama_member.trim() : '-',
        mr: r.mr ? r.mr.trim() : '-',
        jumlah_pb: parseInt(r.jumlah_pb, 10) || 0,
        total_pb_rp: parseFloat(r.total_pb_rp) || 0,
    }));

    const targetDate = isValidDate ? new Date(`${dateStr}T00:00:00`) : new Date();
    return {
        tanggal: targetDate.toLocaleDateString('id-ID', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }),
        total_pb_rows: totalRows,
        total_sales_pb_rp: resSales.rows[0]?.total_sales ? parseFloat(resSales.rows[0].total_sales) : 0,
        rincian_status: rincianStatus,
        daftar_member_pb: daftarMemberPB,
    };
}

async function getTableSchema(db, tableName) {
    const cleanTable = String(tableName || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (!cleanTable) {
        return { error: 'Nama tabel tidak valid.' };
    }
    const res = await db.query(
        `SELECT table_schema, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
           AND table_name = $1
         ORDER BY table_schema, ordinal_position`,
        [cleanTable]
    );
    if (res.rows.length === 0) {
        return { found: false, message: `Tabel '${cleanTable}' tidak ditemukan.` };
    }
    return {
        found: true,
        schema: res.rows[0].table_schema,
        table: cleanTable,
        columns: res.rows.map(r => `${r.column_name} (${r.data_type})`),
    };
}

async function runReadOnlySQL(db, rawSql) {
    if (!rawSql || typeof rawSql !== 'string') {
        return { error: 'Query SQL kosong.' };
    }

    // Hapus trailing semicolon & cek multi-statement
    const sql = rawSql.trim().replace(/;+\s*$/, '');
    if (sql.includes(';')) {
        return { error: 'Hanya boleh menjalankan 1 statement SELECT saja.' };
    }

    // Pastikan diawali SELECT atau WITH
    if (!/^(select|with)\b/i.test(sql)) {
        return { error: 'Hanya query SELECT (read-only) yang diizinkan.' };
    }

    // Blokir keyword berbahaya
    const forbidden = /\b(insert|update|delete|drop|alter|truncate|create|grant|revoke|replace|copy|execute|call|do|pg_sleep)\b/i;
    if (forbidden.test(sql)) {
        return { error: 'Query mengandung perintah yang dilarang (khusus read-only SELECT).' };
    }

    // Batasi maksimal 50 baris jika belum ada LIMIT
    const finalSql = /\blimit\s+\d+/i.test(sql) ? sql : `${sql}\nLIMIT 50`;

    const client = await db.connect();
    try {
        await client.query('BEGIN READ ONLY');
        await client.query('SET LOCAL statement_timeout = 20000');
        const res = await client.query(finalSql);
        await client.query('COMMIT');
        return {
            row_count: res.rows.length,
            rows: res.rows.slice(0, 50),
        };
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        return { error: `SQL Error: ${err.message}` };
    } finally {
        client.release();
    }
}

async function getMemberSales(db, { search = '', startDate = null, endDate = null, limit = 10 } = {}) {
    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 30);
    const hasStart = startDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate);
    const hasEnd = endDate && /^\d{4}-\d{2}-\d{2}$/.test(endDate);

    const params = [];
    let dateCondition = `trjd_transactiondate >= DATE_TRUNC('month', CURRENT_DATE) AND trjd_transactiondate < CURRENT_DATE + INTERVAL '1 day'`;
    if (hasStart && hasEnd) {
        params.push(startDate, endDate);
        dateCondition = `DATE(trjd_transactiondate) BETWEEN $1::date AND $2::date`;
    } else if (hasStart) {
        params.push(startDate);
        dateCondition = `DATE(trjd_transactiondate) = $1::date`;
    }

    let searchCondition = '';
    if (search && String(search).trim()) {
        params.push(`%${String(search).trim()}%`);
        const idx = params.length;
        searchCondition = `AND (dtl_cusno ILIKE $${idx} OR dtl_namamember ILIKE $${idx})`;
    }

    params.push(safeLimit);
    const limitIdx = params.length;

    const query = `
        SELECT
            dtl_cusno AS kode_member,
            COALESCE(MAX(dtl_namamember), 'NON MEMBER') AS nama_member,
            MAX(cus_pic_member) AS mr,
            COUNT(DISTINCT dtl_struk) AS jumlah_struk,
            ROUND(SUM(dtl_gross), 0) AS gross_rp,
            ROUND(SUM(dtl_netto), 2) AS netto_rp,
            ROUND(SUM(dtl_margin), 2) AS margin_rp
        FROM (
            SELECT
                to_char(trjd_transactiondate, 'yyyymmdd') || trjd_cashierstation || trjd_create_by || trjd_transactionno || trjd_transactiontype AS dtl_struk,
                trjd_cus_kodemember AS dtl_cusno,
                cus_namamember AS dtl_namamember,
                cus_pic_member,
                CASE WHEN trjd_transactiontype = 'S' THEN dtl_gross ELSE dtl_gross * -1 END AS dtl_gross,
                CASE WHEN trjd_transactiontype = 'R' THEN dtl_netto * -1 ELSE dtl_netto END AS dtl_netto,
                CASE WHEN trjd_transactiontype = 'S' THEN (dtl_netto - dtl_hpp) ELSE (dtl_netto - dtl_hpp) * -1 END AS dtl_margin
            FROM (
                SELECT
                    trjd_transactiondate,
                    trjd_cashierstation,
                    trjd_create_by,
                    trjd_transactionno,
                    trjd_transactiontype,
                    trjd_cus_kodemember,
                    cus_namamember,
                    cus_pic_member,
                    CASE
                        WHEN trjd_flagtax1 = 'Y' AND trjd_create_by IN ('IDM', 'OMI', 'BKL') THEN trjd_nominalamt * 11.1 / 10
                        ELSE trjd_nominalamt
                    END AS dtl_gross,
                    CASE
                        WHEN trjd_divisioncode = '5' AND substr(trjd_division, 1, 2) = '39' THEN trjd_nominalamt
                        WHEN coalesce(tko_kodesbu, 'z') IN ('O', 'I') THEN
                            CASE
                                WHEN tko_tipeomi IN ('HE', 'HG') THEN
                                    trjd_nominalamt - (CASE WHEN trjd_flagtax1 = 'Y' AND coalesce(trjd_flagtax2, 'z') IN ('Y', 'z') AND coalesce(prd_kodetag, 'zz') <> 'Q' THEN (trjd_nominalamt - (trjd_nominalamt / (1 + (coalesce(prd_ppn, 10) / 100)))) ELSE 0 END)
                                ELSE trjd_nominalamt
                            END
                        ELSE
                            trjd_nominalamt - (CASE WHEN substr(trjd_create_by, 1, 2) = 'EX' THEN 0 ELSE CASE WHEN trjd_flagtax1 = 'Y' AND coalesce(trjd_flagtax2, 'z') IN ('Y', 'z') AND coalesce(prd_kodetag, 'zz') <> 'Q' THEN (trjd_nominalamt - (trjd_nominalamt / (1 + (coalesce(prd_ppn, 10) / 100)))) ELSE 0 END END)
                    END AS dtl_netto,
                    CASE
                        WHEN trjd_divisioncode = '5' AND substr(trjd_division, 1, 2) = '39' THEN
                            trjd_nominalamt - (CASE WHEN prd_markupstandard IS NULL THEN (5 * trjd_nominalamt) / 100 ELSE (prd_markupstandard * trjd_nominalamt) / 100 END)
                        ELSE (trjd_quantity / CASE WHEN prd_unit = 'KG' THEN 1000 ELSE 1 END) * trjd_baseprice
                    END AS dtl_hpp
                FROM tbtr_jualdetail
                LEFT JOIN tbmaster_prodmast ON trjd_prdcd = prd_prdcd
                LEFT JOIN tbmaster_tokoigr ON trjd_cus_kodemember = tko_kodecustomer
                LEFT JOIN tbmaster_customer ON trjd_cus_kodemember = cus_kodemember
                WHERE trjd_recordid IS NULL
                  AND ${dateCondition}
            ) base
        ) calc
        WHERE 1=1 ${searchCondition}
        GROUP BY dtl_cusno
        ORDER BY netto_rp DESC
        LIMIT $${limitIdx}
    `;

    const res = await db.query(query, params);
    return {
        jumlah_member: res.rows.length,
        members: res.rows.map(r => ({
            kode_member: r.kode_member,
            nama_member: r.nama_member ? r.nama_member.trim() : '-',
            mr: r.mr ? r.mr.trim() : '-',
            jumlah_struk: Number(r.jumlah_struk || 0),
            gross_rp: Number(r.gross_rp || 0),
            netto_rp: Number(r.netto_rp || 0),
            margin_rp: Number(r.margin_rp || 0),
        })),
    };
}

module.exports = {
    getSalesSummary,
    getKasirStatus,
    getMarginMinus,
    getPBByDate,
    getMemberSales,
    getTableSchema,
    runReadOnlySQL,
    searchQueryReference,
    readQueryReference,
};

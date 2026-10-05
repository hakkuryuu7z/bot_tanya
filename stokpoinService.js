const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');

// Konfigurasi Admin & CMS dari config.js (.env)
const { CMS_CONFIG, ADMIN_WHITELIST } = require('./config');

/**
 * Format PLU sesuai aturan 7 digit dengan akhiran 0
 * @param {string|number} rawPlu 
 * @returns {string|null}
 */
function formatPLU(rawPlu) {
  if (!rawPlu) return null;
  let cleaned = String(rawPlu).trim().replace(/\D/g, '');
  if (!cleaned) return null;

  // Ubah digit terakhir jadi 0
  cleaned = cleaned.slice(0, -1) + '0';

  // Format menjadi 7 digit dengan leading zero
  return cleaned.padStart(7, '0');
}

/**
 * Validasi apakah pengirim pesan adalah Admin di whitelist
 * @param {...string} senders 
 * @returns {boolean}
 */
function isAdminUser(...senders) {
  for (const s of senders) {
    if (!s) continue;
    const clean = String(s).replace(/@.+/, '').replace(/:\d+/, '');
    if (ADMIN_WHITELIST.some(adminNum => clean === adminNum || clean.includes(adminNum))) {
      return true;
    }
  }
  return false;
}

class StokpoinService {
  constructor() {
    this.browser = null;
    this.page = null;
    this.isInitializing = false;
    this.actionQueue = Promise.resolve();
  }

  enqueue(action) {
    this.actionQueue = this.actionQueue
      .then(() => action())
      .catch((err) => {
        console.error('[Stokpoin] Error in action:', err);
        throw err;
      });
    return this.actionQueue;
  }

  async init() {
    if (this.browser && this.browser.isConnected() && this.page && !this.page.isClosed()) {
      return this.page;
    }

    if (this.isInitializing) {
      while (this.isInitializing) {
        await new Promise((r) => setTimeout(r, 500));
      }
      return this.page;
    }

    this.isInitializing = true;
    try {
      console.log('[Stokpoin] Meluncurkan browser...');
      const sessionDir = path.join(__dirname, 'puppeteer_stokpoin_session');
      if (!fs.existsSync(sessionDir)) {
        fs.mkdirSync(sessionDir, { recursive: true });
      }

      const launchArgs = [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage'
      ];

      if (!CMS_CONFIG.headless) {
        launchArgs.push('--start-maximized');
        launchArgs.push('--window-position=0,0');
      }

      this.browser = await puppeteer.launch({
        headless: CMS_CONFIG.headless ? 'new' : false,
        userDataDir: sessionDir,
        defaultViewport: CMS_CONFIG.headless ? { width: 1366, height: 768 } : null,
        args: launchArgs
      });

      const pages = await this.browser.pages();
      this.page = pages.length > 0 ? pages[0] : await this.browser.newPage();

      if (!CMS_CONFIG.headless) {
        await this.page.bringToFront().catch(() => {});
      }

      console.log('[Stokpoin] Browser siap digunakan.');
      return this.page;
    } catch (error) {
      console.error('[Stokpoin] Gagal inisialisasi browser:', error);
      throw error;
    } finally {
      this.isInitializing = false;
    }
  }

  async ensureLoggedIn() {
    await this.init();

    console.log('[Stokpoin] Memeriksa status login ke CMS...');
    await this.page.goto(`${CMS_CONFIG.baseUrl}/stock`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));

    const isLoginPage = this.page.url().includes('/login') || (await this.page.$('input[type="password"]')) !== null;

    if (isLoginPage) {
      console.log('[Stokpoin] Status: Belum login. Mengisi email & password...');
      await this.page.waitForSelector('input[name="email"], input[type="email"], #email', { timeout: 15000 });

      const emailSelector = 'input[name="email"], input[type="email"], #email';
      await this.page.click(emailSelector, { clickCount: 3 });
      await this.page.type(emailSelector, CMS_CONFIG.email, { delay: 40 });

      const passSelector = 'input[name="password"], input[type="password"], #password';
      await this.page.click(passSelector, { clickCount: 3 });
      await this.page.type(passSelector, CMS_CONFIG.password, { delay: 40 });

      console.log('[Stokpoin] Menekan tombol Login...');
      const loginBtnSelector = 'button[type="submit"], input[type="submit"], .btn-primary';
      await Promise.all([
        this.page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {}),
        this.page.click(loginBtnSelector)
      ]);

      await new Promise((r) => setTimeout(r, 2000));
      console.log('[Stokpoin] Login berhasil! URL saat ini:', this.page.url());
    } else {
      console.log('[Stokpoin] Sesi login CMS aktif.');
    }
  }

  async goToStockPage() {
    await this.ensureLoggedIn();

    if (!this.page.url().includes('/stock')) {
      console.log('[Stokpoin] Membuka halaman /stock...');
      await this.page.goto(`${CMS_CONFIG.baseUrl}/stock`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  async searchPLU(rawPlu) {
    const plu = formatPLU(rawPlu);
    if (!plu) {
      throw new Error(`Format PLU tidak valid: ${rawPlu}`);
    }

    await this.goToStockPage();

    console.log(`[Stokpoin] Mencari PLU: ${plu} (Input: ${rawPlu})...`);
    await this.page.waitForSelector('#pluIgr', { timeout: 15000 });

    await this.page.click('#pluIgr', { clickCount: 3 });
    await this.page.keyboard.press('Backspace');
    await this.page.type('#pluIgr', plu, { delay: 30 });

    await this.page.click('#btnCari');
    await new Promise((r) => setTimeout(r, 2500));

    const result = await this.page.evaluate((targetPlu) => {
      const table = document.querySelector('#stockTable') || document.querySelector('table');
      if (!table) return { found: false, message: 'Tabel stock tidak ditemukan.' };

      const rows = Array.from(table.querySelectorAll('tbody tr'));
      if (rows.length === 0) return { found: false, message: 'Data tidak tersedia.' };

      const firstRow = rows[0];
      const text = firstRow.innerText.trim();

      if (
        text.includes('No data available') ||
        text.includes('tidak ada data') ||
        firstRow.querySelectorAll('td').length < 5
      ) {
        return { found: false, message: `PLU ${targetPlu} tidak ditemukan di database.` };
      }

      const cols = Array.from(firstRow.querySelectorAll('td')).map(td => td.innerText.trim());

      const checkbox = firstRow.querySelector('input[type="checkbox"]');
      const switchId = checkbox ? checkbox.id : null;
      const isChecked = checkbox ? checkbox.checked : false;

      return {
        found: true,
        cabIgr: cols[0] || '',
        plu: cols[1] || targetPlu,
        deskripsi: cols[2] || '',
        qty: cols[3] || '0',
        status: cols[4] || (isChecked ? 'Aktif' : 'Non Aktif'),
        isChecked,
        switchId,
        qtyBooking: cols[6] || '0',
        stockInTransit: cols[7] || '0'
      };
    }, plu);

    return { ...result, queryPlu: plu, rawPlu };
  }

  async checkStatus(rawPlu) {
    return this.enqueue(async () => {
      return await this.searchPLU(rawPlu);
    });
  }

  async toggleStatus(rawPlu, targetState) {
    return this.enqueue(async () => {
      const product = await this.searchPLU(rawPlu);

      if (!product.found) {
        return {
          success: false,
          message: `⚠️ Produk dengan PLU *${formatPLU(rawPlu)}* tidak ditemukan di CMS Stokpoin.`
        };
      }

      const isCurrentlyActive =
        product.status.toLowerCase().includes('aktif') &&
        !product.status.toLowerCase().includes('non') &&
        !product.status.toLowerCase().includes('tidak');

      if (targetState === 'off' && !isCurrentlyActive) {
        return {
          success: true,
          alreadyInState: true,
          product,
          message:
            `ℹ️ *STATUS SUDAH NON-AKTIF*\n\n` +
            `📦 *PLU:* ${product.plu}\n` +
            `📝 *Nama:* ${product.deskripsi}\n` +
            `📊 *QTY:* ${product.qty}\n` +
            `🔘 *Status:* 🔴 NON-AKTIF\n\n` +
            `_Produk sudah dalam keadaan non-aktif sebelumnya._`
        };
      }

      if (targetState === 'on' && isCurrentlyActive) {
        return {
          success: true,
          alreadyInState: true,
          product,
          message:
            `ℹ️ *STATUS SUDAH AKTIF*\n\n` +
            `📦 *PLU:* ${product.plu}\n` +
            `📝 *Nama:* ${product.deskripsi}\n` +
            `📊 *QTY:* ${product.qty}\n` +
            `🔘 *Status:* 🟢 AKTIF\n\n` +
            `_Produk sudah dalam keadaan aktif sebelumnya._`
        };
      }

      console.log(`[Stokpoin] Mengubah status PLU ${product.plu} ke ${targetState.toUpperCase()}...`);

      const stockId = product.switchId ? product.switchId.replace(/\D/g, '') : null;

      // Klik switch di tabel
      await this.page.evaluate(() => {
        const table = document.querySelector('#stockTable') || document.querySelector('table');
        const firstRow = table ? table.querySelector('tbody tr') : null;
        if (!firstRow) return false;

        const chk = firstRow.querySelector('input[type="checkbox"]');
        if (chk) {
          chk.click();
          return true;
        }

        const switchLabel = firstRow.querySelector('label.switch') || firstRow.querySelector('.slider');
        if (switchLabel) {
          switchLabel.click();
          return true;
        }
        return false;
      });

      // Tangani popup SweetAlert konfirmasi
      let confirmedViaSwal = false;
      try {
        const confirmBtn = await this.page.waitForSelector('.swal2-confirm, button:has-text("Ya,")', {
          timeout: 4000
        });
        if (confirmBtn) {
          await confirmBtn.click();
          confirmedViaSwal = true;
          console.log('[Stokpoin] Tombol konfirmasi SweetAlert diklik.');
        }
      } catch (e) {
        console.log('[Stokpoin] Tidak ada modal SweetAlert atau timeout.');
      }

      // Fallback AJAX langsung jika SweetAlert tidak muncul
      if (!confirmedViaSwal && stockId) {
        console.log(`[Stokpoin] Fallback AJAX toggle langsung untuk stockID: ${stockId}...`);
        await this.page.evaluate((id) => {
          return new Promise((resolve) => {
            if (window.$ && window.$.ajax) {
              window.$.ajax({
                url: 'https://cms.stokpoin.com/stock/toggle/' + id,
                success: () => resolve(true),
                error: () => resolve(false)
              });
            } else {
              fetch('https://cms.stokpoin.com/stock/toggle/' + id).then(resolve).catch(resolve);
            }
          });
        }, stockId);
      }

      await new Promise((r) => setTimeout(r, 2500));

      // Tutup popup "Sukses!" jika ada
      await this.page.evaluate(() => {
        const okBtn = document.querySelector('.swal2-confirm, .swal2-popup button');
        if (okBtn) okBtn.click();
      }).catch(() => {});

      await new Promise((r) => setTimeout(r, 1000));

      // Verifikasi status terbaru
      const updatedProduct = await this.searchPLU(rawPlu);
      const isNowActive =
        updatedProduct.status.toLowerCase().includes('aktif') &&
        !updatedProduct.status.toLowerCase().includes('non') &&
        !updatedProduct.status.toLowerCase().includes('tidak');

      const isTargetReached =
        (targetState === 'on' && isNowActive) ||
        (targetState === 'off' && !isNowActive);

      return {
        success: isTargetReached,
        product: updatedProduct,
        targetState,
        message: isTargetReached
          ? `✅ *BERHASIL DI-${targetState.toUpperCase()}KAN*\n\n` +
            `📦 *PLU:* ${updatedProduct.plu}\n` +
            `📝 *Nama:* ${updatedProduct.deskripsi}\n` +
            `📊 *QTY:* ${updatedProduct.qty}\n` +
            `🔘 *Status Baru:* *${isNowActive ? '🟢 AKTIF' : '🔴 NON-AKTIF'}*\n` +
            `🏢 *Cabang:* ${updatedProduct.cabIgr}\n` +
            `⏰ *Waktu:* ${new Date().toLocaleTimeString('id-ID')}`
          : `⚠️ Perintah dikirim, namun status saat ini masih *${updatedProduct.status}*. Coba ketik \`.cek ${product.plu}\` untuk memastikan.`
      };
    });
  }

  async close() {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
      this.page = null;
    }
  }
}

const stokpoinService = new StokpoinService();

module.exports = {
  stokpoinService,
  formatPLU,
  isAdminUser,
  ADMIN_WHITELIST,
  CMS_CONFIG
};

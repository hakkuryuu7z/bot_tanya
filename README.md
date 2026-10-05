<div align="center">
  <!-- Replace the src with your actual project Hero Image or SVG -->
  <img src="./image.png" width="100%" alt="Bot Tanya Banner" style="border-radius: 12px; margin-bottom: 20px;">

  # 🤖 Bot Tanya

  **A Powerful WhatsApp Assistant for Retail & Sales Monitoring**

  [![Node.js](https://img.shields.io/badge/Node.js-14.x+-43853D?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
  [![WhatsApp Web JS](https://img.shields.io/badge/whatsapp--web.js-^1.34.6-25D366?style=flat-square&logo=whatsapp&logoColor=white)](https://wwebjs.dev/)
  [![PostgreSQL](https://img.shields.io/badge/PostgreSQL-^8.18.0-336791?style=flat-square&logo=postgresql&logoColor=white)](https://www.postgresql.org/)
  [![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg?style=flat-square)](https://opensource.org/licenses/ISC)
</div>

<br>

<p align="center">
  <strong>Bot Tanya</strong> is an automated WhatsApp bot built to streamline retail operations, monitor sales performance, and track cashier activities in real-time through seamless PostgreSQL integration. Designed to reduce manual checking and improve response times for business operations.
</p>

<br>

## ✨ Highlights & Features

<table>
  <tr>
    <td width="50%">
      <h3>🔄 Real-Time DB Sync</h3>
      <p>Directly queries PostgreSQL for live, up-to-the-minute operational data, ensuring you never miss a beat.</p>
    </td>
    <td width="50%">
      <h3>📊 Sales & Margin Tracking</h3>
      <p>Instantly check sales data, margins, and SPI reports on the go using commands like <code>.ceksales</code> and <code>.rekapspi</code>.</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <h3>🛒 Cashier Monitoring</h3>
      <p>Automated background jobs check for closed cashiers and pending items, notifying the team proactively.</p>
    </td>
    <td width="50%">
      <h3>🔐 Local Authentication</h3>
      <p>Saves your WhatsApp session automatically. No need to repeatedly scan QR codes on server restarts.</p>
    </td>
  </tr>
</table>

<br>

## 🚀 Getting Started

### 1. Prerequisites
Ensure you have the following installed on your server or local machine:
- **[Node.js](https://nodejs.org/)** (v14 or higher recommended)
- **[PostgreSQL](https://www.postgresql.org/)** Database
- A dedicated **WhatsApp Account** for the bot

### 2. Installation
Clone the repository (or navigate to your working directory) and install the dependencies:
```bash
cd c:\xampp\htdocs\bot_tanya
npm install
```

### 3. Environment & Credentials Configuration
Salin file `.env.example` menjadi `.env`, lalu sesuaikan kredensial database PostgreSQL, akun CMS Stokpoin, nomor WhatsApp admin whitelist, dan nomor tujuan notifikasi:
```bash
cp .env.example .env
```

Contoh konfigurasi di dalam file `.env`:
```env
# Database PostgreSQL
DB_USER=your_db_username
DB_HOST=127.0.0.1
DB_NAME=your_db_name
DB_PASSWORD=your_db_password
DB_PORT=5432

# Bot & Notifikasi WhatsApp
TARGET_NUMBER=your_target_group_or_number@g.us
INTERVAL_CEK_MENIT=5

# CMS Stokpoin & Admin Whitelist
ADMIN_WHITELIST=6281234567890,6289876543210
CMS_BASE_URL=https://cms.stokpoin.com
CMS_EMAIL=your_email@example.com
CMS_PASSWORD=your_cms_password
CMS_HEADLESS=true
```

### 4. Running the Bot
Launch the bot. On the first run, a QR code will be generated in your terminal.
```bash
node index.js
```
*Scan the QR code using the "Linked Devices" feature in your WhatsApp mobile app. Once authenticated, the bot will display `✅ Bot WhatsApp siap digunakan!`.*

<br>

## 💬 Command Reference

Interact with the bot using the following commands. All commands are case-insensitive.

| Command | Alias | Description |
| :--- | :--- | :--- |
| `.menu` | `.tanya` | Show the main help menu and all available commands. |
| `.cekid` | - | Retrieve your unique WhatsApp Chat ID. |
| `.cekkasir` | `.kasir` | Check current cashier closing status. |
| `.ceksales` | `.sales` | Monitor daily sales performance. |
| `.cekpb` | `.pb` | Check pending item (Pending Barang) status. |
| `.cekpbongkir` | `.pbongkir` | Check pending items including shipping costs. |
| `.rekapspi` | `.spi` | View Daily SPI Recap. |
| `.spibulan` | `.rekapspibulan`| View Monthly SPI Recap. |
| `.cekmarmin` | `.marmin` | Check minimum margin alerts. |
| `.salesmr` | `.mr` | Check MR sales data. |

<br>

## ⚙️ Automation Scripts
The project includes `.bat` scripts for easy management on Windows servers:
- `login_bot.bat` - Script to initialize and log in.
- `logout_bot.bat` - Script to safely log out the session.
- `restart_bot.bat` - Script to restart the Node process.

<br>

<div align="center">
  <p>Built with ❤️ using <a href="https://github.com/pedroslopez/whatsapp-web.js">whatsapp-web.js</a></p>
</div>

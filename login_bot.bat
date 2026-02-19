@echo off
title WA Bot Login Manager
color 0A

echo ===================================================
echo 🔄 MENYALAKAN BOT DI BACKGROUND (PM2)...
echo ===================================================
call pm2 start bot_tanya >nul 2>&1
call pm2 save >nul 2>&1

echo.
echo ---------------------------------------------------
echo 📱 MENAMPILKAN LOG UNTUK SCAN QR CODE...
echo ---------------------------------------------------
echo ⚠️ PENTING:
echo 1. Jika layarnya kurang tinggi, silakan SCROLL KE ATAS.
echo 2. Tunggu sampai muncul tulisan "Bot WhatsApp siap digunakan!"
echo 3. Setelah siap, tekan CTRL + C lalu Y untuk menutup layar.
echo ---------------------------------------------------
echo.
pause

:: Menggunakan --raw agar teks hijau hilang & --lines 70 agar QR tidak terpotong
call pm2 log bot_tanya --raw --lines 70
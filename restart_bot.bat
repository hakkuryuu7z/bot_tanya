@echo off
title WA Bot Restart Manager
color 0B

echo ===================================================
echo 🔄 MERESTART BOT WHATSAPP (bot_tanya)
echo ===================================================
echo.

:: Menjalankan perintah restart PM2
call pm2 restart bot_tanya

echo.
echo ===================================================
echo ✅ BOT BERHASIL DI-RESTART!
echo Perubahan kode terbaru Anda sekarang sudah aktif.
echo ===================================================
echo.
pause
@echo off
title WA Bot Logout Manager
color 0C

echo ===================================================
echo 🛑 PROSES LOGOUT BOT WHATSAPP
echo ===================================================
echo.

:: Matikan bot di background
echo 1. Mematikan proses bot_tanya di PM2...
call pm2 stop bot_tanya >nul 2>&1

:: Tunggu 2 detik agar proses Chrome selesai melepaskan file lock
timeout /t 2 /nobreak >nul 2>&1

:: Hapus folder auth untuk mereset sesi
echo 2. Menghapus data sesi (Logout)...
IF EXIST ".wwebjs_auth" (
    rmdir /s /q ".wwebjs_auth" >nul 2>&1
    if exist ".wwebjs_auth" (
        timeout /t 2 /nobreak >nul 2>&1
        rmdir /s /q ".wwebjs_auth" >nul 2>&1
    )
    IF NOT EXIST ".wwebjs_auth" (
        echo    [OK] Data sesi berhasil dihapus.
    ) ELSE (
        echo    [INFO] Sebagian file masih terkunci oleh proses sistem.
    )
) ELSE (
    echo    [INFO] Data sesi memang sudah kosong.
)

echo.
echo ===================================================
echo ✅ LOGOUT BERHASIL!
echo Silakan buka file login_bot.bat untuk scan QR baru.
echo ===================================================
echo.
pause
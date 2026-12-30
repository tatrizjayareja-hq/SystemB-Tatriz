require('dotenv').config();
const APP_VERSION = Date.now();
const express = require('express');
const { Pool } = require('pg');
const path = require('path');
const bodyParser = require('body-parser');
const multer = require('multer');
const session = require('express-session');
// --- PENTING: Import pgSession di sini ---
const pgSession = require('connect-pg-simple')(session);
const bcrypt = require('bcrypt');
const app = express();
const port = process.env.PORT || 3000;

// --- 1. KONEKSI DATABASE (PostgreSQL) ---
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

const db = {
    query: (text, params) => pool.query(text, params),
    get: async (text, params) => {
        const res = await pool.query(text, params);
        return res.rows[0];
    },
    all: async (text, params) => {
        const res = await pool.query(text, params);
        return res.rows;
    }
};
const cron = require('node-cron');

pool.on('error', (err) => {
    console.error('🔥 Unexpected error on idle client', err);
    process.exit(-1);
});

// --- 2. KONEKSI STORAGE (Supabase SDK) ---
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_ANON_KEY;
let supabase = null;

if (supabaseUrl && supabaseKey) {
    const { createClient } = require('@supabase/supabase-js');
    supabase = createClient(supabaseUrl, supabaseKey);
}

// --- 3. KONFIGURASI MULTER ---
const storage = multer.memoryStorage();
const upload = multer({ 
    storage: storage,
    limits: { fileSize: 2 * 1024 * 1024 } 
});

// --- 4. MIDDLEWARE DASAR & PROXY ---
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));
app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.json());

// WAJIB UNTUK VERCEL agar session secure bisa terbaca
app.set('trust proxy', 1); 

// --- 5. KONFIGURASI SESSION (FIXED) ---
app.use(session({
    store: new pgSession({
        pool : pool,                
        tableName : 'session',
        createTableIfMissing: false 
    }),
    secret: process.env.SESSION_SECRET || 'kunci-rahasia-tatriz',
    resave: true, 
    saveUninitialized: false,       
    cookie: { 
        maxAge: 12 * 60 * 60 * 1000, // 12 Jam
        secure: true,                // HTTPS di Vercel
        httpOnly: true,
        sameSite: 'lax'
    }
}));

const isAuth = (req, res, next) => {
    if (req.session.userId) return next();
    res.redirect('/');
};

// 2. Cek Role Admin
const isAdmin = (req, res, next) => {
    if (req.session.userId && req.session.role === 'admin') return next();
    res.status(403).send("Akses Ditolak: Hanya untuk Admin!");
};

// 3. Cek Role QC atau Admin
const isQC = (req, res, next) => {
    // Pastikan user sudah login
    if (!req.session.userId) {
        return res.status(401).send("Akses Ditolak: Silakan login terlebih dahulu!");
    }

    // Paksa role dari session menjadi huruf kecil semua agar aman
    const userRole = (req.session.role || '').toLowerCase();

    // Sekarang "QC" atau "qc", "ADMIN" atau "admin" semuanya pasti lolos
        if (userRole === 'qc' || userRole === 'admin') {
        return next();
    }

    res.status(403).send("Akses Ditolak: Fitur Khusus QC!");
};

// 4. Cek Super Admin (khusus master)
const isMaster = (req, res, next) => {
    if (!res.locals.access || !res.locals.access.isSuperAdmin) {
        console.warn(`🚨 Akses ilegal ke /driver-check oleh User ID: ${req.session.userId} dari Tenant: ${req.session.tenantId}`);
        return res.status(403).render('404', { message: "Akses Ditolak: Fitur Khusus Super Admin!" });
    }
    next();
};

// ==============================================================
// ENDPOINT KHUSUS AI LOKAL (PEMBUATAN ORDER MULTI-ITEM)
// ==============================================================
app.post('/api/ai/create-order', async (req, res) => {
    try {
        const authHeader = req.headers['authorization'];
        const expectedKey = `Bearer ${process.env.AI_SECRET_KEY || 'proyek_ai_untuk_tatriz_systemB_88'}`;

        if (!authHeader || authHeader !== expectedKey) {
            return res.status(401).json({ success: false, error: 'Akses ditolak: API Key tidak valid' });
        }

        // 1. Destructure variabel dengan aman (termasuk po_name & status)
        const { customer_name, po_name, status, items, down_payment, deadline } = req.body;

        if (!customer_name || !items || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ 
                success: false, 
                error: 'Data tidak lengkap. Nama pelanggan dan minimal 1 item bordir wajib diisi.' 
            });
        }

        const tenantId = 1; 
        const tanggalHariIni = new Date().toISOString().split('T')[0];
        
        // 2. Pastikan po_name aman dari error undefined
        const namaPO = (po_name && typeof po_name === 'string' && po_name.trim() !== '') 
            ? po_name.trim() 
            : `Order AI - ${customer_name} (${tanggalHariIni})`;

        // Status default adalah 'Antri', kecuali jika AI mengirimkan status khusus (misal 'Design')
        const statusPO = (status && typeof status === 'string' && status.trim() !== '') 
            ? status.trim() 
            : 'Antri';

        // Hitung total harga seluruh item
        let totalHargaPO = 0;
        items.forEach(item => {
            const qty = parseInt(item.quantity) || 0;
            const price = parseFloat(item.price_per_unit) || 0;
            totalHargaPO += (qty * price);
        });

        await db.query("BEGIN");

        // A. Insert Header PO (po_utama)
        const sqlHeader = `
            INSERT INTO po_utama (tenant_id, tanggal, nama_po, customer, status, total_harga_customer) 
            VALUES ($1, $2, $3, $4, $5, $6) RETURNING id
        `;
        const headerRes = await db.query(sqlHeader, [tenantId, tanggalHariIni, namaPO, customer_name, statusPO, totalHargaPO]);
        const poId = headerRes.rows[0].id;

        // B. Insert Detail PO (po_detail)
        const sqlDetail = `
            INSERT INTO po_detail (
                po_id, jenis_bordir, nama_desain, jumlah, 
                qty_internal, qty_cmt, 
                harga_operator, harga_customer, harga_cmt
            ) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        `;

        for (const item of items) {
            const qty = parseInt(item.quantity) || 0;
            const price = parseFloat(item.price_per_unit) || 0;
            const priceCmt = parseFloat(item.price_per_unit_cmt) || price;
            const jenis = item.jenis_bordir || 'Bordir Komputer';
            const desain = item.nama_desain || 'Logo';

            await db.query(sqlDetail, [
                poId, 
                jenis,
                desain,
                qty,
                qty,
                0,
                price,     // harga_operator
                price,     // harga_customer
                priceCmt   // harga_cmt
            ]);
        }

        // C. Simpan DP jika ada
        const dpVal = parseFloat(down_payment) || 0;
        if (dpVal > 0) {
            await db.query(`
                INSERT INTO arus_kas (tenant_id, tanggal, jenis, kategori, po_id, jumlah, keterangan)
                VALUES ($1, $2, 'PEMASUKAN', 'DP/CICILAN', $3, $4, $5)
            `, [tenantId, tanggalHariIni, poId, dpVal, `DP Order via AI (${customer_name})`]);

            if (statusPO !== 'Design') {
                await db.query("UPDATE po_utama SET status = 'DP/Cicil' WHERE id = \$1", [poId]);
            }
        }

        await db.query("COMMIT");

        return res.json({
            success: true,
            message: `Order "${namaPO}" untuk ${customer_name} berhasil disimpan dengan status ${statusPO}!`,
            data: {
                po_id: poId,
                customer: customer_name,
                po_name: namaPO,
                status: statusPO,
                total_items: items.length,
                total_harga: totalHargaPO
            }
        });

    } catch (err) {
        await db.query("ROLLBACK").catch(() => {});
        console.error("🔥 Error API AI Create Order:", err.message);
        return res.status(500).json({ success: false, error: 'Gagal menyimpan ke database: ' + err.message });
    }
});

// API: Ambil daftar customer aktif yang memiliki PO produksi
app.api_customer_po = true; // penanda
app.get('/api/customer-active-pos', async (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: "Unauthorized" });
    const tId = req.session.tenantId;

    try {
        // Ambil daftar customer unik beserta PO aktif mereka
        const sql = `
            SELECT DISTINCT p.customer, p.id as po_id, p.nama_po, p.tanggal
            FROM po_utama p
            JOIN po_detail d ON p.id = d.po_id
            WHERE p.tenant_id = $1 
            AND p.status IN ('Produksi', 'DP/Cicil', 'CMT', 'Parsial CMT') 
            AND (
                d.qty_internal > 0 
                OR 
                (d.qty_internal = 0 AND d.qty_cmt = 0 AND d.jumlah > 0)
            )
            ORDER BY p.customer ASC, p.tanggal DESC
        `;
        const result = await db.query(sql, [tId]);
        res.json(result.rows || []);
    } catch (err) {
        console.error("🔥 Error API Customer Active POs:", err.message);
        res.status(500).json([]);
    }
});

app.use((req, res, next) => {
    // res.locals membuat variabel 'user' otomatis tersedia di SEMUA file .ejs
    res.locals.user = req.session.userId ? {
        id: req.session.userId,
        username: req.session.username,
        nama_lengkap: req.session.nama_lengkap,
        role: req.session.role,
        tenantId: req.session.tenantId
    } : null;
    next(); // Sangat penting agar request berlanjut ke rute di bawahnya
});

// --- RUTE HALAMAN LOGIN ---
app.get('/', async (req, res) => {
    // Header anti-cache untuk HTML tetap biarkan
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');

    try {
        const result = await db.query("SELECT COUNT(*) as jml FROM settings");
        const isNewSystem = (result.rows[0].jml === '0');

        res.render('landing-page', { 
            isNew: isNewSystem,
            version: APP_VERSION // <--- TAMBAHKAN BARIS INI
        });
    } catch (err) {
        console.error(err);
        res.render('landing-page', { isNew: false, version: APP_VERSION });
    }
});

// --- ROUTE LOGIN (INI YANG HILANG, JADI 404) ---
app.get('/login', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');

    // kalau sudah login, lempar sesuai role
    if (req.session && req.session.userId) {
        const roleAman = (req.session.role || '').toLowerCase();
        if (roleAman === 'admin') return res.redirect('/dashboard');
        if (roleAman === 'qc') return res.redirect('/qc-input');
        return res.redirect('/operator');
    }

    // render login.ejs (versi baru yang sudah ada link Daftar Perusahaan -> /daftar-baru)
    res.render('login', {
        isNew: false,
        version: APP_VERSION,
        error: req.query.error || null,
        reason: req.query.reason || null,
        username: req.query.u || ''
    });
});

app.get('/daftar-baru', (req, res) => {
    res.render('daftar-baru', { error: null });
});

// ==============================================================
// 1. PROSES LOGIN UTAMA (DENGAN PROTEKSI BRUTE-FORCE)
// ==============================================================
app.post('/login', async (req, res) => {
    const { username, password } = req.body;
    console.log(`Log: Mencoba login untuk user: ${username}`);

    try {
        const checkSystem = await db.query("SELECT COUNT(*) as jml FROM settings");
        if (checkSystem.rows[0].jml === '0') {
            console.log("Log: Sistem masih kosong. Memaksa user ke halaman setup/register.");
            return res.send(`
                <script>
                    alert('Sistem belum dikonfigurasi. Anda akan diarahkan ke halaman Setup Awal / Registrasi Perusahaan.');
                    window.location='/register';
                </script>
            `);
        }
        
        // 1. CARI USER BERDASARKAN USERNAME
        const result = await db.query(
            "SELECT * FROM users WHERE username = $1",
            [username]
        );

        if (result.rows.length === 0) {
            console.log("Log: Username tidak ditemukan");
            return res.redirect('/?error=invalid_credentials'); 
        }

        const loggedInUser = result.rows[0];
        if (loggedInUser.status === 'resign') {
            console.log(`Log: Login ditolak. Akun ${username} sudah berstatus resign.`);
            return res.send("<script>alert('Akun ini sudah tidak aktif (Resign). Silakan hubungi Admin.'); window.location='/';</script>");
        }

        // ==============================================================
        // BLOK PROTEKSI BRUTE-FORCE (CEK APAKAH AKUN TERKUNCI)
        // ==============================================================
        if (loggedInUser.account_locked_until) {
            const now = new Date();
            const lockTime = new Date(loggedInUser.account_locked_until);

            if (now < lockTime) {
                console.log(`Log: Akun ${username} sedang terkunci.`);
                return res.send("<script>alert('Akun terkunci sementara karena terlalu banyak percobaan gagal. Silakan coba lagi dalam 15 menit.'); window.location='/';</script>");
            }
        }

        // 2. VERIFIKASI PASSWORD MENGGUNAKAN BCRYPT
        const isPasswordValid = await bcrypt.compare(password, loggedInUser.password);

        if (!isPasswordValid) {
            console.log("Log: Password salah");
            let attempts = (loggedInUser.failed_login_attempts || 0) + 1;
            
            if (attempts >= 5) {
                await db.query(
                    "UPDATE users SET failed_login_attempts = $1, account_locked_until = NOW() + INTERVAL '15 minutes' WHERE id = $2",
                    [attempts, loggedInUser.id]
                );
                return res.send("<script>alert('Anda telah gagal login 5 kali berturut-turut. Akun dikunci selama 15 menit demi keamanan.'); window.location='/';</script>");
            } else {
                await db.query(
                    "UPDATE users SET failed_login_attempts = $1 WHERE id = $2",
                    [attempts, loggedInUser.id]
                );
                return res.redirect('/?error=invalid_credentials');
            }
        }

        // --- JIKA BENAR: RESET HITUNGAN GAGAL & KUNCI ---
        await db.query(
            "UPDATE users SET failed_login_attempts = 0, account_locked_until = NULL WHERE id = $1",
            [loggedInUser.id]
        );

        // ==============================================================
        // BLOK CEK PASSWORD SEMENTARA (FORCE CHANGE DALAM 6 JAM)
        // ==============================================================
        if (loggedInUser.must_change_password) {
            const now = new Date();
            const expiryTime = new Date(loggedInUser.temp_password_expires);

            if (now > expiryTime) {
                console.log(`Log: Password sementara user ${loggedInUser.username} kedaluwarsa.`);
                return res.send("<script>alert('Sandi sementara Anda sudah KEDALUWARSA (lebih dari 6 jam). Silakan minta reset ulang ke Developer.'); window.location='/';</script>");
            }

            req.session.tempUserId = loggedInUser.id; 
            req.session.tempUsername = loggedInUser.username;
            
            return res.send(`
                <script>
                    alert('Ini adalah sandi sementara. Demi keamanan, Anda WAJIB membuat sandi permanen baru sekarang.');
                    window.location='/buat-password-baru';
                </script>
            `);
        }

        console.log(`Log: User diverifikasi, Tenant ID: ${loggedInUser.tenant_id}`);

        // 3. CEK STATUS TENANT
        // PERBAIKAN: Sekarang kita panggil juga kolom is_setup_complete di query ini
        const statusRes = await db.query(
            "SELECT is_active, level, is_setup_complete FROM settings WHERE tenant_id = $1", 
            [loggedInUser.tenant_id]
        );

        const settings = statusRes.rows[0];

        if (settings && settings.is_active === false) {
            // Cek apakah ini user baru pending atau suspend karena pembayaran
            // Kalau tenant baru (< 7 hari) dan belum pernah aktif, anggap pending
            const isNewPending = settings.created_at && (new Date() - new Date(settings.created_at)) < 7*24*60*60*1000;
            const reason = isNewPending ? 'pending' : 'payment';
            return res.redirect(`/?error=suspended&reason=${reason}&u=${loggedInUser.username}`);
        }

        // 4. SIMPAN SESSION NORMAL
        req.session.userId = loggedInUser.id;
        req.session.username = loggedInUser.username;
        req.session.nama_lengkap = loggedInUser.nama_lengkap;
        req.session.role = loggedInUser.role;
        req.session.tenantId = loggedInUser.tenant_id;
        req.session.tenantLevel = settings.level || 1;

        // 5. PAKSA SIMPAN SESSION SEBELUM REDIRECT
        req.session.save((err) => {
    if (err) {
        console.error("Log: Gagal simpan session:", err);
        return res.redirect('/?error=session_failed');
    }
        
    console.log(`Log: Login sukses, redirect ke role: ${loggedInUser.role}`);
    
    // PERBAIKAN: Ubah role menjadi huruf kecil semua sebelum dicek
    const roleAman = (loggedInUser.role || '').toLowerCase();
    
    if (roleAman === 'admin') {
        if (settings && settings.is_setup_complete === false) {
            req.session.isAdminSetup = true; 
            console.log(`Log: Tenant ${loggedInUser.tenant_id} belum setup. Mengarahkan ke /setup`);
            return res.redirect('/setup');
        }
        return res.redirect('/dashboard');
    } else if (roleAman === 'qc') { 
        // Sekarang "QC", "Qc", maupun "qc" dari database akan sukses masuk ke sini!
        return res.redirect('/qc-input'); 
    } else {
        return res.redirect('/operator'); 
    }
});

    } catch (err) {
        console.error("🔥 Login Error:", err);
        res.redirect('/?error=server_error');
    }
});

// ==============================================================
// 2. HALAMAN BUAT PASSWORD BARU (KUSUS FORCE CHANGE)
// ==============================================================
app.get('/buat-password-baru', (req, res) => {
    // Cegah akses langsung jika tidak memiliki sesi tempUserId
    if (!req.session.tempUserId) {
        return res.redirect('/'); 
    }
    
    res.send(`
        <!DOCTYPE html>
        <html lang="id">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Buat Password Baru</title>
            <style>
                body { font-family: 'Segoe UI', sans-serif; background: #f4f7f6; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; }
                .card { background: white; padding: 40px; border-radius: 12px; box-shadow: 0 10px 25px rgba(0,0,0,0.1); text-align: center; width: 350px; max-width: 90%; }
                input { width: 100%; padding: 12px; margin: 15px 0; border: 1px solid #ddd; border-radius: 8px; box-sizing: border-box; }
                button { width: 100%; padding: 12px; background: #2ecc71; color: white; border: none; border-radius: 8px; font-weight: bold; cursor: pointer; transition: 0.3s; }
                button:hover { background: #27ae60; }
            </style>
        </head>
        <body>
            <div class="card">
                <h3 style="margin-top:0;">Halo, ${req.session.tempUsername}!</h3>
                <p style="font-size: 14px; color: #666;">Silakan buat kata sandi permanen yang baru untuk akun Anda.</p>
                <form action="/simpan-password-baru" method="POST">
                    <input type="password" name="newPassword" placeholder="Ketik Sandi Baru..." required autofocus>
                    <button type="submit">SIMPAN & LOGIN</button>
                </form>
            </div>
        </body>
        </html>
    `);
});


// ==============================================================
// 3. PROSES SIMPAN PASSWORD BARU KE DATABASE
// ==============================================================
app.post('/simpan-password-baru', async (req, res) => {
    // Tolak jika sesi sementara tidak ada
    if (!req.session.tempUserId) {
        return res.redirect('/');
    }

    const { newPassword } = req.body;

    // Validasi input
    if (!newPassword || newPassword.length < 5) {
        return res.send("<script>alert('Password minimal 5 karakter!'); window.history.back();</script>");
    }

    try {
        // Hash password permanen yang baru diketik user
        const hashedPassword = await bcrypt.hash(newPassword, 10);

        // Update password, matikan status wajib ganti, hapus masa kedaluwarsa
        await db.query(`
            UPDATE users 
            SET password = $1, 
                must_change_password = FALSE, 
                temp_password_expires = NULL 
            WHERE id = $2
        `, [hashedPassword, req.session.tempUserId]);

        // Bersihkan sesi sementara agar tidak disalahgunakan
        req.session.tempUserId = null;
        req.session.tempUsername = null;

        // Arahkan user untuk login kembali dengan sandi barunya
        res.send("<script>alert('Sandi berhasil diperbarui! Silakan Login kembali dengan sandi baru Anda.'); window.location='/';</script>");

    } catch (err) {
        console.error("🔥 Error Simpan Password Baru:", err);
        res.status(500).send("Gagal memproses perubahan password. Silakan hubungi admin.");
    }
});

//app.get('/migrate-passwords-massal', async (req, res) => {
    //const bcrypt = require('bcrypt');
    
    //try {
        // 1. Ambil semua data user dari database
        //const result = await db.query("SELECT id, username, password FROM users");
        //const users = result.rows;
        //let updatedCount = 0;

        //for (const user of users) {
            // 2. Cek apakah password SUDAH di-hash. 
            // Hash bcrypt selalu diawali dengan '$2a$', '$2b$', atau '$2y$'
            //if (user.password && !user.password.startsWith('$2')) {
                
                // 3. Jika masih teks biasa, lakukan hashing
                //const hashedPassword = await bcrypt.hash(user.password, 10);
                
                // 4. Update password di database untuk user ini
                //await db.query(
                    //"UPDATE users SET password = $1 WHERE id = $2",
                    //[hashedPassword, user.id]
                //);
                
                //updatedCount++;
                //console.log(`Log: Password untuk user ${user.username} berhasil di-hash.`);
            //}
        //}

        //res.send(`
            //<div style="font-family: sans-serif; padding: 20px;">
                //<h2 style="color: #2ecc71;">✅ Migrasi Selesai!</h2>
                //<p>Berhasil mengamankan password untuk <b>${updatedCount}</b> akun.</p>
                //<p style="color: #e74c3c; font-weight: bold;">PENTING: Segera hapus rute '/migrate-passwords-massal' dari server.js Anda!</p>
            //</div>
        //`);

    //} catch (err) {
        //console.error("🔥 Error saat migrasi:", err);
        //res.status(500).send("Terjadi kesalahan pada server saat migrasi massal.");
    //}
//});

app.use(async (req, res, next) => {
    // 1. Data Default (Fallback jika DB error atau belum login)
    res.locals.config = { 
        nama_aplikasi: "Tatriz System", 
        nama_perusahaan: "Tatriz", 
        logo_path: "default.png",
        target_bonus: 0,
        nominal_buffer: 0,
        beban_tetap: 0,
        level: 1 // Default level standar
    };
    res.locals.uangKunci = { saldoLaci: 0, totalUangDikunci: 0, profitBolehAmbil: 0, statusAman: true };
    
    // Sinkronisasi data user untuk EJS
    res.locals.user = req.session.userId ? {
        ...req.session,
        tenantLevel: req.session.tenantLevel || 1
    } : null;

    const tId = req.session ? req.session.tenantId : null;
    const tLevel = req.session ? req.session.tenantLevel : 1;

    // --- LOGIKA PEMBEDA TENANT & AKSES ---
    // isInternal: Owner (1) & Cabang Pilihan (100) -> Bisa lihat Harga Op & Bonus
    const isInternal = (tId === 1 || tId === 100);
    
    res.locals.access = {
        isInternal: isInternal, 
        // canManageAssets: Internal atau Tenant Umum PRO (Level 2) bisa tambah mesin
        canManageAssets: (isInternal || tLevel >= 2),
        // isSuperAdmin: Hanya Tenant 1 yang bisa akses master-users/fitur developer
        isSuperAdmin: (tId === 1),
        type: isInternal ? 'INTERNAL' : (tLevel >= 2 ? 'PRO' : 'STD')
    };

    if (!tId) return next();

    try {
        const bulanIni = new Date().toISOString().slice(0, 7); // Format: YYYY-MM

        // 2. Ambil Settings (Data Perusahaan & Level Tenant)
        const config = await db.get("SELECT * FROM settings WHERE tenant_id = $1", [tId]);
        if (config) {
            res.locals.config = config;
            if (!res.locals.config.logo_path) res.locals.config.logo_path = "default.png";
            // Pastikan level terbaru dari DB masuk ke session
            if (res.locals.user) res.locals.user.tenantLevel = config.level || 1;
        }

        // 3. Hitung Saldo Kas Riil (Pemasukan - Pengeluaran)
        const saldoRes = await db.get(`
            SELECT SUM(CASE WHEN jenis = 'PEMASUKAN' THEN jumlah ELSE -jumlah END) as saldo 
            FROM arus_kas WHERE tenant_id = $1`, [tId]);
        
        // 4. Hitung Beban Kontrakan Terbayar
        const bebanRes = await db.get(`
            SELECT SUM(jumlah) as terbayar FROM arus_kas 
            WHERE kategori = 'BIAYA KONTRAKAN' 
            AND TO_CHAR(tanggal::DATE, 'YYYY-MM') = $1 
            AND tenant_id = $2`, [bulanIni, tId]);

        const saldoLaci = parseFloat(saldoRes?.saldo || 0);
        const terbayar = parseFloat(bebanRes?.terbayar || 0);
        const conf = res.locals.config;
        
        // 5. Logika Uang Dikunci
        const targetBeban = parseFloat(conf.beban_tetap) || 0;
        const sisaBebanKontrakan = Math.max(0, targetBeban - terbayar);
        const uangDikunci = (parseFloat(conf.nominal_buffer) || 0) + sisaBebanKontrakan;

        res.locals.uangKunci = {
            saldoLaci,
            totalUangDikunci: uangDikunci,
            profitBolehAmbil: saldoLaci - uangDikunci,
            statusAman: saldoLaci >= uangDikunci
        };

        next();
    } catch (err) {
        console.error("🔥 DATABASE ERROR:", err.message);
        res.locals.config.nama_perusahaan = "Tatriz (Offline Mode)";
        next(); 
    }
});


app.get('/dashboard', isAdmin, async (req, res) => {
    if (!req.session.userId) return res.redirect('/');
    const tId = req.session.tenantId;

    try {
        // 1. Statistik Status PO
        const stats = await db.get(`
            SELECT 
                COUNT(CASE WHEN status = 'Design' THEN 1 END) as jml_design,
                COUNT(CASE WHEN status = 'Antri' THEN 1 END) as jml_antri,
                COUNT(CASE WHEN status = 'Produksi' THEN 1 END) as jml_produksi,
                COUNT(CASE WHEN status = 'Clear' THEN 1 END) as jml_invoice
            FROM po_utama WHERE tenant_id = $1`, [tId]);

        // 2. Hitung Total Piutang
        const piutangRes = await db.get(`
            SELECT SUM(sisa_per_po) as total_piutang
            FROM (
                SELECT 
                    (p.total_harga_customer - COALESCE(bayar.total, 0)) as sisa_per_po
                FROM po_utama p
                LEFT JOIN (
                    SELECT po_id, SUM(jumlah) as total 
                    FROM arus_kas 
                    WHERE kategori IN ('PEMBAYARAN BORDIR', 'PELUNASAN', 'DP/CICILAN') 
                    GROUP BY po_id
                ) bayar ON p.id = bayar.po_id
                WHERE p.status NOT IN ('Lunas', 'Design') 
                AND p.tenant_id = $1
            ) subquery 
            WHERE sisa_per_po > 0`, [tId]);

        // 3. Cek Masalah Produksi
        const masalahRes = await db.get(`
            SELECT COUNT(*) as total FROM (
                SELECT h.detail_id 
                FROM hasil_kerja h 
                JOIN po_detail d ON h.detail_id = d.id 
                WHERE h.tenant_id = $1 
                GROUP BY h.detail_id, d.jumlah 
                HAVING SUM(h.jumlah_setor) > d.jumlah
            ) as subquery`, [tId]);

        // ==========================================
        // 4. DATA GRAFIK: TREN PROFIT (Sesuai Rumus Analisis Profit)
        // ==========================================
        
        // A. Ambil Config (Beban Tetap)
        const configRes = await db.query("SELECT beban_tetap FROM settings WHERE tenant_id = $1", [tId]);
        const bebanTetap = parseFloat(configRes.rows[0]?.beban_tetap || 0);

        // B. Siapkan array 6 bulan terakhir
        const last6Months = [];
        const chartBulan = [];
        const chartPemasukan = []; // Akan diisi Omzet Produksi
        const chartPengeluaran = []; // Akan diisi Operasional Murni + Beban Tetap
        const chartProfit = []; // Akan diisi Profit Nett

        for (let i = 5; i >= 0; i--) {
            const d = new Date();
            d.setMonth(d.getMonth() - i);
            const monthStr = d.toISOString().substring(0, 7); 
            const monthLabel = new Intl.DateTimeFormat('id-ID', { month: 'short' }).format(d);
            last6Months.push({ id: monthStr, label: monthLabel });
        }

        // C. Query Omzet Produksi (Sama seperti di Analisis Profit)
        const prodRes = await db.query(`
            SELECT TO_CHAR(h.tanggal::DATE, 'YYYY-MM') as bulan, SUM(h.jumlah_setor * d.harga_customer) as total
            FROM hasil_kerja h
            JOIN po_detail d ON h.detail_id = d.id
            WHERE h.tenant_id = $1 AND h.tanggal::DATE >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '5 months'
            GROUP BY TO_CHAR(h.tanggal::DATE, 'YYYY-MM')
        `, [tId]);

        // D. Query Pengeluaran Murni (Sama seperti di Analisis Profit)
        const opsRes = await db.query(`
            SELECT TO_CHAR(tanggal::DATE, 'YYYY-MM') as bulan, SUM(jumlah) as total
            FROM arus_kas 
            WHERE tenant_id = $1 AND jenis = 'PENGELUARAN' 
            AND kategori NOT IN ('BIAYA KONTRAKAN', 'BAYAR HUTANG', 'JATAH PROFIT OWNER', 'BAYAR CMT / VENDOR')
            AND tanggal::DATE >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '5 months'
            GROUP BY TO_CHAR(tanggal::DATE, 'YYYY-MM')
        `, [tId]);

        // E. Gabungkan data ke dalam array berdasarkan urutan 6 bulan
        const mapProd = {}; 
        if (prodRes.rows) prodRes.rows.forEach(r => mapProd[r.bulan] = parseFloat(r.total));
        
        const mapOps = {}; 
        if (opsRes.rows) opsRes.rows.forEach(r => mapOps[r.bulan] = parseFloat(r.total));

        last6Months.forEach(m => {
            chartBulan.push(m.label);
            
            const omzet = mapProd[m.id] || 0;
            const operasional = (mapOps[m.id] || 0) + bebanTetap; // Ditambah beban tetap
            const profitNett = omzet - operasional;

            chartPemasukan.push(omzet);
            chartPengeluaran.push(operasional);
            chartProfit.push(profitNett);
        });

        // --- PENGIRIMAN SEMUA DATA KE EJS ---
        res.render('dashboard', {
            stats: stats || { jml_design: 0, jml_antri: 0, jml_produksi: 0, jml_invoice: 0 },
            totalPiutangSemua: parseFloat(piutangRes?.total_piutang || 0),
            jumlahMasalah: parseInt(masalahRes?.total || 0),
            uangKunci: res.locals.uangKunci,
            
            // Variabel Data Grafik (Kini sudah sinkron dengan Analisis Profit)
            chartBulan,
            chartPemasukan,
            chartPengeluaran,
            chartProfit
        });

    } catch (err) {
        console.error("🔥 Dashboard Error:", err.message);
        res.status(500).send("Gagal memuat dashboard: " + err.message);
    }
});

app.post('/save-settings-all', upload.single('logo'), async (req, res) => {
    const tId = req.session.tenantId;
    if (!tId) return res.send("<script>alert('Sesi habis, silakan login kembali'); window.location='/';</script>");

    try {
        const oldConfigRes = await db.query("SELECT * FROM settings WHERE tenant_id = $1", [tId]);
        const oldConfig = oldConfigRes.rows[0] || {};
        
        const isInternal = (tId === 1 || tId === 100);

        // 1. TAMBAHKAN: bank_nama, bank_rekening, bank_atas_nama
        let { 
            nama_perusahaan, alamat, no_hp, nominal_buffer, 
            target_bonus, nominal_bonus_dasar, beban_tetap,
            jam_kerja_reguler, pembagi_lembur, kelipatan_bonus, nominal_bonus_lipat,
            nama_mesin_baru,
            bank_nama, bank_rekening, bank_atas_nama 
        } = req.body;

        if (!isInternal) {
            target_bonus = oldConfig.target_bonus;
            nominal_bonus_dasar = oldConfig.nominal_bonus_dasar;
            kelipatan_bonus = oldConfig.kelipatan_bonus;
            nominal_bonus_lipat = oldConfig.nominal_bonus_lipat;
        }

        // --- Pastikan nomor HP selalu berawalan 62 dan bersih dari karakter lain ---
        let noWaValid = '';
        if (no_hp) {
            let cleanNo = no_hp.replace(/\D/g, '').replace(/^0/, '').replace(/^62/, '');
            noWaValid = '62' + cleanNo;
        }

        let logoUrl = null;

        if (req.file) {
            const fileName = `logo-${tId}-${Date.now()}${path.extname(req.file.originalname)}`;
            const { data, error } = await supabase.storage
                .from('uploads')
                .upload(fileName, req.file.buffer, {
                    contentType: req.file.mimetype,
                    upsert: true
                });

            if (error) throw error;
            const { data: publicData } = supabase.storage.from('uploads').getPublicUrl(fileName);
            logoUrl = publicData.publicUrl;
        }

        // 2. TAMBAHKAN kolom bank ke dalam query SQL (Perhatikan index parameter $12, $13, $14)
        let sql = `UPDATE settings SET 
                    nama_perusahaan = $1, alamat = $2, no_hp = $3, 
                    nominal_buffer = $4, target_bonus = $5, 
                    nominal_bonus_dasar = $6, beban_tetap = $7,
                    jam_kerja_reguler = $8, pembagi_lembur = $9,
                    kelipatan_bonus = $10, nominal_bonus_lipat = $11,
                    bank_nama = $12, bank_rekening = $13, bank_atas_nama = $14,
                    is_setup_complete = true,
                    jatuh_tempo = COALESCE(jatuh_tempo, CURRENT_DATE + INTERVAL '30 days')`; 
        
        // 3. TAMBAHKAN variabel bank ke dalam array params
        let params = [
            nama_perusahaan || 'Tatriz Unit', 
            alamat || '', 
            noWaValid, // Gunakan variabel nomor WA yang sudah diformat
            parseFloat(nominal_buffer) || 0, 
            parseFloat(target_bonus) || 0, 
            parseFloat(nominal_bonus_dasar) || 0, 
            parseFloat(beban_tetap) || 0,
            parseInt(jam_kerja_reguler) || 8,
            parseInt(pembagi_lembur) || 4,
            parseInt(kelipatan_bonus) || 0,
            parseInt(nominal_bonus_lipat) || 0,
            bank_nama || '',        // $12
            bank_rekening || '',    // $13
            bank_atas_nama || ''    // $14
        ];

        // 4. UBAH index parameter karena params dasar sekarang berjumlah 14
        if (logoUrl) {
            sql += `, logo_path = $15 WHERE tenant_id = $16`;
            params.push(logoUrl, tId); // logoUrl jadi $15, tId jadi $16
        } else {
            sql += ` WHERE tenant_id = $15`;
            params.push(tId); // tId jadi $15
        }

        await db.query(sql, params);

        if (nama_mesin_baru && nama_mesin_baru.trim() !== "") {
            const tLevel = req.session.tenantLevel;
            const canAdd = (isInternal || tLevel >= 2);
            
            if (canAdd) {
                await db.query(
                    "INSERT INTO mesin (tenant_id, nama_mesin) VALUES ($1, $2)",
                    [tId, nama_mesin_baru.trim()]
                );
            }
        }

        req.session.isAdminSetup = false;
        res.send("<script>alert('Semua perubahan berhasil disimpan! Selamat datang di Dashboard.'); window.location='/dashboard';</script>");

    } catch (err) {
        console.error("🔥 Setup Save Error:", err);
        res.status(500).send("Gagal simpan konfigurasi setup.");
    }
});


// Menampilkan Halaman Register
app.get('/register', (req, res) => {
    res.render('register');
});

app.post('/register-tenant', async (req, res) => {
    const { nama_toko, username, password, activation_code } = req.body;

    try {
        const masterRes = await db.query("SELECT registration_secret FROM settings WHERE tenant_id = 1");
        const validCode = masterRes.rows[0]?.registration_secret || 'SYSTEMB2026';

        if (activation_code !== validCode) {
            return res.send("<script>alert('Kode Aktivasi Salah atau Kadaluwarsa!'); window.history.back();</script>");
        }

        const row = await db.query("SELECT MAX(tenant_id) as maxid FROM settings");
        let currentMax = parseInt(row.rows[0]?.maxid || 0);
        let newTenantId = (currentMax < 100) ? 100 : currentMax + 1;

        await db.query("BEGIN");

        // 4. Simpan ke Settings
        await db.query(
            "INSERT INTO settings (tenant_id, nama_perusahaan, level, nama_aplikasi, registration_secret) VALUES ($1, $2, 1, $3, $4)",
            [newTenantId, nama_toko, 'Tatriz SystemB', validCode] 
        );

        // --- PERBAIKAN: HASH PASSWORD SEBELUM DISIMPAN ---
        const hashedPassword = await bcrypt.hash(password, 10);

        // 5. Simpan Akun User (Gunakan hashedPassword)
        await db.query(
            "INSERT INTO users (tenant_id, username, password, role, nama_lengkap) VALUES ($1, $2, $3, 'admin', $4)",
            [newTenantId, username, hashedPassword, 'Owner ' + nama_toko]
        );

        // --- TAMBAHAN: Simpan 1 Mesin Default (WAJIB ADA) ---
        await db.query(
            "INSERT INTO mesin (tenant_id, nama_mesin) VALUES ($1, $2)",
            [newTenantId, 'Mesin Utama']
        );

        await db.query("COMMIT");
        res.send("<script>alert('Pendaftaran Berhasil! Silakan Login.'); window.location='/';</script>");

    } catch (err) {
        if (db) await db.query("ROLLBACK");
        console.error("🔥 Register Error:", err.message);
        res.send("<script>alert('Gagal mendaftar: " + err.message + "'); window.history.back();</script>");
    }
});

// 1. Tampilkan halaman daftar baru (link khusus orang awam)
// URL: /daftar-baru
app.get('/daftar-baru', (req, res) => {
    res.render('daftar-baru'); // file daftar-baru.ejs yang tadi
});

// VERSI FINAL - PAKAI JATUH_TEMPO YANG SUDAH ADA
app.post('/daftar-baru', async (req, res) => {
    const { nama_toko, username, password, no_hp, alamat } = req.body;
    try {
        if (!nama_toko || !username || !password || !no_hp) {
            return res.json({ success: false, message: 'Data wajib belum lengkap' });
        }
        const checkUser = await db.query("SELECT username FROM users WHERE username = $1", [username]);
        if (checkUser.rows.length > 0) {
            return res.json({ success: false, message: 'Username sudah dipakai' });
        }

        const row = await db.query("SELECT MAX(tenant_id) as maxid FROM settings");
        let currentMax = parseInt(row.rows[0]?.maxid || 0);
        let newTenantId = (currentMax < 100) ? 100 : currentMax + 1;

        await db.query("BEGIN");

        // GRATIS 1 BULAN = JATUH_TEMPO + 30 HARI, LANGSUNG AKTIF
        await db.query(
            `INSERT INTO settings 
            (tenant_id, nama_perusahaan, level, nama_aplikasi, no_hp, nomor_wa_admin, alamat, is_active, jatuh_tempo, registration_secret) 
            VALUES ($1, $2, 1, $3, $4, $5, $6, true, CURRENT_DATE + INTERVAL '30 days', 'TRIAL-30-DAYS')`,
            [newTenantId, nama_toko, 'Tatriz SystemB', no_hp, no_hp, alamat]
        );

        const hashedPassword = await bcrypt.hash(password, 10);
        await db.query(
            "INSERT INTO users (tenant_id, username, password, role, nama_lengkap) VALUES ($1, $2, $3, 'admin', $4)",
            [newTenantId, username, hashedPassword, 'Owner ' + nama_toko]
        );
        await db.query("INSERT INTO mesin (tenant_id, nama_mesin) VALUES ($1, $2)", [newTenantId, 'Mesin Utama']);
        await db.query(`INSERT INTO dev_logs (admin_id, aksi, target_info, keterangan) VALUES ($1, $2, $3, $4)`, 
            [1, 'REGISTER-TRIAL', `Tenant #${newTenantId}`, `Trial 30 hari: ${nama_toko} (${username}) - jatuh tempo 30 hari`]
        );

        await db.query("COMMIT");
        res.json({ success: true, tenant_id: newTenantId });

    } catch (err) {
        await db.query("ROLLBACK");
        console.error("🔥 Daftar Baru Error:", err.message);
        res.json({ success: false, message: 'Gagal: ' + err.message });
    }
});

// 1. Halaman Verifikasi Password Admin (GET)
app.get('/setup-auth', isAdmin, async (req, res) => {
    try {
        // Ambil data nama perusahaan untuk ditampilkan di EJS
        const configRes = await db.query(
            "SELECT nama_perusahaan FROM settings WHERE tenant_id = $1", 
            [req.session.tenantId]
        );
        
        const config = configRes.rows[0] || { nama_perusahaan: "Perusahaan Anda" };

        res.render('setup-auth', { config: config });
    } catch (err) {
        console.error("Error muat halaman verifikasi:", err.message);
        res.status(500).send("Terjadi kesalahan server.");
    }
});

// 2. Proses Verifikasi Password Admin (POST)
app.post('/setup-auth', isAdmin, async (req, res) => {
    const { password } = req.body;
    const tId = req.session.tenantId;
    const userId = req.session.userId;

    try {
        // Ambil password (yang sudah di-hash) milik admin yang sedang login
        const result = await db.query(
            "SELECT password FROM users WHERE id = $1 AND tenant_id = $2", 
            [userId, tId]
        );

        const user = result.rows[0];

        if (!user) {
            return res.send("<script>alert('Sesi tidak valid!'); window.location='/login';</script>");
        }

        // --- CEK PASSWORD MENGGUNAKAN BCRYPT ---
        const isPasswordValid = await bcrypt.compare(password, user.password);

        if (isPasswordValid) {
            // Password benar! Beri izin khusus di sesi
            req.session.isAdminSetup = true; 
            
            // Simpan sesi dan arahkan ke halaman pengaturan
            req.session.save((err) => {
                if (err) throw err;
                res.redirect('/setup');
            });
        } else {
            // Password salah
            res.send("<script>alert('Password Salah! Silakan coba lagi.'); window.location='/setup-auth';</script>");
        }
        
    } catch (err) {
        console.error("🔥 Error Verifikasi Setup:", err.message);
        res.status(500).send("Terjadi kesalahan saat memverifikasi.");
    }
});

// Halaman Pengaturan Utama
// 1. HALAMAN UTAMA SETUP (DENGAN PENGIERIMAN DATA LENGKAP)
// ==============================================================
app.get('/setup', isAdmin, async (req, res) => {
    // Jika tidak diizinkan bypass lewat login, lempar ke auth password
    if (!req.session.isAdminSetup) return res.redirect('/setup-auth');
    
    const tId = req.session.tenantId;
    
    try {
        // PERBAIKAN 1: Ambil data profile perusahaan (config) dari tabel settings
        const configRes = await db.query("SELECT * FROM settings WHERE tenant_id = $1", [tId]);
        const config = configRes.rows[0] || {};

        // PERBAIKAN 2: Gunakan db.query (bukan db.all) untuk PostgreSQL
        const machinesRes = await db.query("SELECT * FROM mesin WHERE tenant_id = $1 ORDER BY id ASC", [tId]);
        const machines = machinesRes.rows;

        // PERBAIKAN 3: Bungkus data user dari session untuk EJS
        const user = {
            tenantId: req.session.tenantId,
            tenantLevel: req.session.tenantLevel
        };

        // Kirimkan semua variabel yang dibutuhkan oleh setup.ejs
        res.render('setup', { 
            machines: machines, 
            config: config, 
            user: user 
        });

    } catch (err) {
        console.error("🔥 Error Load Setup Page:", err.message);
        res.status(500).send("Gagal memuat halaman setup.");
    }
});

// Simpan atau Edit Mesin
app.post('/save-mesin', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const { mesin_id, nama_mesin } = req.body;

    try {
        if (mesin_id) {
            await db.query("UPDATE mesin SET nama_mesin = $1 WHERE id = $2 AND tenant_id = $3", [nama_mesin, mesin_id, tId]);
        } else {
            await db.query("INSERT INTO mesin (tenant_id, nama_mesin) VALUES ($1, $2)", [tId, nama_mesin]);
        }
        res.redirect('/setup');
    } catch (err) {
        res.status(500).send("Error Simpan Mesin");
    }
});

// Hapus Mesin
app.get('/delete-mesin/:id', isAdmin, async (req, res) => {
    try {
        await db.query("DELETE FROM mesin WHERE id = $1 AND tenant_id = $2", [req.params.id, req.session.tenantId]);
        res.redirect('/setup');
    } catch (err) {
        res.status(500).send("Error Hapus Mesin");
    }
});

app.get('/logout', (req, res) => {
    req.session.destroy((err) => {
        if (err) {
            console.error("🔥 Logout Error:", err);
        }
        res.redirect('/'); // Lempar kembali ke halaman login
    });
});

app.post('/save-po', isAdmin, async (req, res) => {
    if (!req.session.userId) return res.redirect('/');
    
    const tId = req.session.tenantId;
    // Pengecekan Internal (Owner 1 & Cabang 100)
    const isInternal = (tId === 1 || tId === 100);

    const { tanggal, nama_po, customer, status, jenis_bordir, nama_desain, jumlah, harga_operator, harga_customer } = req.body;

    // Pastikan data rincian diproses sebagai array
    const jbList = Array.isArray(jenis_bordir) ? jenis_bordir : [jenis_bordir];
    const dsList = Array.isArray(nama_desain) ? nama_desain : [nama_desain];
    const jmlList = Array.isArray(jumlah) ? jumlah : [jumlah];
    const hOpList = Array.isArray(harga_operator) ? harga_operator : [harga_operator];
    const hCuList = Array.isArray(harga_customer) ? harga_customer : [harga_customer];

    try {
        await db.query("BEGIN"); 

        // 1. Simpan Header PO
        const sqlHeader = `
            INSERT INTO po_utama (tenant_id, tanggal, nama_po, customer, status) 
            VALUES ($1, $2, $3, $4, $5) RETURNING id
        `;
        const headerRes = await db.query(sqlHeader, [tId, tanggal, nama_po, customer, status]);
        const poId = headerRes.rows[0].id;

        let totalTagihan = 0;

        // 2. Simpan Rincian ke po_detail
        for (let i = 0; i < jbList.length; i++) {
            if (!jbList[i]) continue;

            const qty = parseInt(jmlList[i]) || 0;
            const hCu = parseFloat(hCuList[i]) || 0;
            
            // LOGIKA PEMISAHAN HARGA OPERATOR
            let hOp;
            if (isInternal) {
                // Owner & Cabang 100: Ambil harga_operator dari input (jika kosong gunakan hCu)
                hOp = parseFloat(hOpList[i]) || hCu;
            } else {
                // Tenant Umum: Paksa harga_operator = harga_customer
                hOp = hCu;
            }

            totalTagihan += (qty * hCu);

            const sqlDetail = `
                INSERT INTO po_detail (po_id, jenis_bordir, nama_desain, jumlah, harga_operator, harga_customer) 
                VALUES ($1, $2, $3, $4, $5, $6)
            `;
            await db.query(sqlDetail, [poId, jbList[i], dsList[i], qty, hOp, hCu]);
        }

        // 3. Update Total Harga di Header
        await db.query("UPDATE po_utama SET total_harga_customer = $1 WHERE id = $2", [totalTagihan, poId]);

        await db.query("COMMIT");
        res.send("<script>window.location='po-data-v2';</script>");

    } catch (err) {
        await db.query("ROLLBACK");
        console.error("🔥 Save PO Error:", err.message);
        res.status(500).send("Gagal menyimpan PO: " + err.message);
    }
});

app.get('/delete-po/:id', isAdmin, async (req, res) => {
    const poId = req.params.id;
    const tId = req.session.tenantId;

    try {
        // Mulai transaksi (agar jika satu gagal, semua batal)
        await db.query('BEGIN');

        // 1. Hapus Arus Kas yang berhubungan dengan PO ini
        await db.query("DELETE FROM arus_kas WHERE po_id = $1 AND tenant_id = $2", [poId, tId]);

        // 2. Hapus Hasil Kerja (karena hasil_kerja biasanya nyambung ke po_detail)
        // Kita gunakan subquery untuk mencari detail mana saja yang milik PO ini
        await db.query(`
            DELETE FROM hasil_kerja 
            WHERE detail_id IN (SELECT id FROM po_detail WHERE po_id = $1)
            AND tenant_id = $2
        `, [poId, tId]);

        // 3. Hapus po_detail
        await db.query("DELETE FROM po_detail WHERE po_id = $1", [poId]);

        // 4. Baru hapus po_utama (Akar masalahnya)
        await db.query("DELETE FROM po_utama WHERE id = $1 AND tenant_id = $2", [poId, tId]);

        // Selesaikan transaksi
        await db.query('COMMIT');
        
        res.redirect('/po-data-v2');
    } catch (err) {
        await db.query('ROLLBACK'); // Batalkan semua jika ada error
        console.error("Detail Error Hapus PO:", err.message);
        res.status(500).send("Gagal menghapus PO karena masih ada data kas atau hasil kerja yang terikat.");
    }
});

app.post('/update-po/:id', isAdmin, async (req, res) => {
    const poId = req.params.id;
    const tId = req.session.tenantId;
    const tLevel = req.session.tenantLevel;

    if (!tId) return res.redirect('/');

    const isInternal = (tId === 1 || tId === 100);

    let { 
        tanggal, nama_po, customer, status, 
        detail_ids, jenis_bordir, nama_desain, 
        jumlah, harga_cmt, harga_operator, harga_customer,
        deleted_ids 
    } = req.body;

    const idList = Array.isArray(detail_ids) ? detail_ids : (detail_ids ? [detail_ids] : []);
    const jbList = Array.isArray(jenis_bordir) ? jenis_bordir : (jenis_bordir ? [jenis_bordir] : []);
    const dsList = Array.isArray(nama_desain) ? nama_desain : [nama_desain];
    const jmlList = Array.isArray(jumlah) ? jumlah : [jumlah];
    const hrgCmtList = Array.isArray(harga_cmt) ? harga_cmt : [harga_cmt];
    const hrgOpList = Array.isArray(harga_operator) ? harga_operator : [harga_operator];
    const hrgCuList = Array.isArray(harga_customer) ? harga_customer : [harga_customer];

    try {
        await db.query("BEGIN");

        // --- 1. PROSES PENGHAPUSAN ---
        if (deleted_ids && deleted_ids.trim() !== "") {
            const idsToDelete = deleted_ids.split(',').filter(id => id.trim() !== "");
            if (idsToDelete.length > 0) {
                await db.query(
                    `DELETE FROM po_detail WHERE id = ANY($1::int[]) AND po_id = $2`,
                    [idsToDelete, poId]
                );
            }
        }

        // --- 2. UPDATE HEADER PO ---
        await db.query(
            `UPDATE po_utama SET tanggal=$1, nama_po=$2, customer=$3, status=$4 
             WHERE id=$5 AND tenant_id=$6`, 
            [tanggal, nama_po, customer, status, poId, tId]
        );

        let totalTagihanBaru = 0;

        // --- 3. OLAH RINCIAN ITEM ---
        for (let i = 0; i < jbList.length; i++) {
            if (!jbList[i] || jbList[i].trim() === "") continue;

            const qty = Number(jmlList[i]) || 0;
            const hCu = Number(hrgCuList[i]) || 0;
            
            let finalHOp, finalHCmt;

            if (isInternal) {
                const cmtInput = Number(hrgCmtList[i]) || 0;
                const opInput = Number(hrgOpList[i]) || 0;
                finalHCmt = cmtInput > 0 ? cmtInput : opInput;
                finalHOp = finalHCmt; 
            } else {
                finalHCmt = hCu;
                finalHOp = hCu;
            }

            totalTagihanBaru += (qty * hCu);

            if (idList[i] && idList[i] !== "") {
                // A. UPDATE DETAIL PO - FINAL FIX
                // Kalau full internal (qty_cmt=0), qty_internal ikut jumlah baru biar edit 50->49 jadi LENGKAP
                // Kalau sudah campur (qty_cmt>0), qty_internal jangan ikut berubah
                await db.query(
                    `UPDATE po_detail SET 
                        jenis_bordir=$1, nama_desain=$2, jumlah=$3, 
                        harga_cmt=$4, harga_operator=$5, harga_customer=$6,
                        qty_internal = CASE 
                          WHEN COALESCE(qty_cmt,0) = 0 THEN $3
                          ELSE qty_internal
                        END
                    WHERE id=$7 AND po_id=$8`,
                    [jbList[i], dsList[i], qty, finalHCmt, finalHOp, hCu, idList[i], poId]
                );

                // B. SINKRONISASI OTOMATIS KE SURAT JALAN CMT
                await db.query(
                    `UPDATE cmt_surat_jalan_detail 
                     SET harga_cmt_saat_ini = $1 
                     WHERE po_detail_id = $2`,
                    [finalHCmt, idList[i]]
                );

                const affectedSJ = await db.query(
                    `SELECT DISTINCT sj_id FROM cmt_surat_jalan_detail WHERE po_detail_id = $1`,
                    [idList[i]]
                );

                for (let rowSJ of affectedSJ.rows) {
                    await db.query(`
                        UPDATE cmt_surat_jalan 
                        SET total_biaya_vendor = (
                            SELECT SUM(sjd.qty_dikirim * sjd.harga_cmt_saat_ini) 
                            FROM cmt_surat_jalan_detail sjd 
                            WHERE sjd.sj_id = cmt_surat_jalan.id
                        )
                        WHERE id = $1
                    `, [rowSJ.sj_id]);
                }

            } else {
                // INSERT DETAIL BARU - langsung set full internal biar bersih
                await db.query(
                    `INSERT INTO po_detail (po_id, jenis_bordir, nama_desain, jumlah, harga_cmt, harga_operator, harga_customer, qty_internal, qty_cmt) 
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $4, 0)`,
                    [poId, jbList[i], dsList[i], qty, finalHCmt, finalHOp, hCu]
                );
            }
        }
        
        // --- 4. UPDATE TOTAL TAGIHAN ---
        await db.query(`UPDATE po_utama SET total_harga_customer = $1 WHERE id = $2`, [totalTagihanBaru, poId]);
        
        await db.query("COMMIT");
        res.redirect('/po-data-v2');

    } catch (err) {
        await db.query("ROLLBACK").catch(() => {});
        console.error("🔥 Update PO Critical Error:", err.message);
        res.status(500).send("Gagal update PO: " + err.message);
    }
});


app.get('/edit-po/:id', async (req, res) => {
    const tId = req.session.tenantId;
    const poId = req.params.id;

    if (!tId) return res.redirect('/');

    try {
        const po = await db.get("SELECT * FROM po_utama WHERE id = $1 AND tenant_id = $2", [poId, tId]);
        const details = await db.all("SELECT * FROM po_detail WHERE po_id = $1 ORDER BY id ASC", [poId]);

        if (!po) return res.status(404).render('404');

        // Pastikan format tanggal aman untuk HTML5 Input Date
        if (po.tanggal) {
            po.tanggal = new Date(po.tanggal).toISOString().split('T')[0];
        }

        // --- PERBAIKAN DI SINI ---
        res.render('po-edit', { // Sesuaikan dengan nama file po-edit.ejs
            po, 
            details: details || [],
            user: req.session 
        });

    } catch (err) {
        console.error("🔥 Error Load po-edit:", err.message);
        res.status(500).render('404');
    }
});

//=============== JALUR BARU DATA PO =======================

// 1. RENDER HALAMAN INPUT PO V2
app.get('/po-baru-v2', isAdmin, (req, res) => {
    if (!req.session.userId) return res.redirect('/');
    // Pastikan file EJS Anda dinamakan po-baru-v2.ejs
    res.render('po-baru-v2');
});
// 2. PROSES SIMPAN DATA PO V2
app.post('/save-po-v2', isAdmin, async (req, res) => {
    if (!req.session.userId) return res.redirect('/');
    
    const tId = req.session.tenantId;
    const isInternal = (tId === 1 || tId === 100);

    const { 
        tanggal, nama_po, customer, status, 
        jenis_bordir, nama_desain, jumlah, 
        harga_cmt, harga_customer, harga_operator 
    } = req.body;

    // Pastikan data rincian diproses sebagai array
    const jbList = Array.isArray(jenis_bordir) ? jenis_bordir : [jenis_bordir];
    const dsList = Array.isArray(nama_desain) ? nama_desain : [nama_desain];
    const jmlList = Array.isArray(jumlah) ? jumlah : [jumlah];
    const hCmtList = Array.isArray(harga_cmt) ? harga_cmt : [harga_cmt];
    const hCuList = Array.isArray(harga_customer) ? harga_customer : [harga_customer];
    const hOpList = Array.isArray(harga_operator) ? harga_operator : [harga_operator];

    try {
        await db.query("BEGIN"); 

        // 1. SIMPAN HEADER PO
        const sqlHeader = `
            INSERT INTO po_utama (tenant_id, tanggal, nama_po, customer, status) 
            VALUES ($1, $2, $3, $4, $5) RETURNING id
        `;
        const headerRes = await db.query(sqlHeader, [tId, tanggal, nama_po, customer, status]);
        const poId = headerRes.rows[0].id;

        let totalTagihan = 0;

        // 2. SIMPAN RINCIAN KE PO_DETAIL
        for (let i = 0; i < jbList.length; i++) {
            if (!jbList[i]) continue; 

            const qty = parseInt(jmlList[i]) || 0;
            const hCu = parseFloat(hCuList[i]) || 0;
            
            let finalCmt, finalOp;

            if (isInternal) {
                // Logika Internal: Ambil CMT, Operator ikut CMT
                let cmtInput = parseFloat(hCmtList[i]) || 0;
                let opInput = parseFloat(hOpList[i]) || 0;
                
                finalCmt = cmtInput > 0 ? cmtInput : opInput;
                finalOp = finalCmt; 
            } else {
                // Logika Umum: Semua ikut Harga Customer
                finalCmt = hCu;
                finalOp = hCu;
            }

            totalTagihan += (qty * hCu);

            // ==========================================
            // 🌟 BAGIAN YANG BERUBAH HANYA DI BAWAH INI
            // ==========================================
            const sqlDetail = `
                INSERT INTO po_detail (
                    po_id, jenis_bordir, nama_desain, jumlah, 
                    qty_internal, qty_cmt, -- Kolom baru ditambahkan
                    harga_operator, harga_customer, harga_cmt
                ) 
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            `;
            
            await db.query(sqlDetail, [
                poId, 
                jbList[i], 
                dsList[i], 
                qty,        // $4: untuk kolom 'jumlah' (total)
                qty,        // $5: untuk kolom 'qty_internal' (set default sama dengan jumlah pesanan)
                0,          // $6: untuk kolom 'qty_cmt' (set default 0 saat awal buat PO)
                finalOp, 
                hCu, 
                finalCmt
            ]);
            // ==========================================
        }

        // 3. UPDATE TOTAL HARGA DI HEADER
        await db.query("UPDATE po_utama SET total_harga_customer = $1 WHERE id = $2", [totalTagihan, poId]);

        await db.query("COMMIT");
        res.redirect('/po-data-v2');

    } catch (err) {
        // Tetap lakukan rollback di background agar koneksi database tidak error/macet
        await db.query("ROLLBACK").catch(() => {}); 
        
        console.error("🔥 Save PO V2 Error:", err.message);
        
        // Kirim alert dan kembalikan user ke halaman input
        res.send(`
            <script>
                alert("Gagal menyimpan: ${err.message.replace(/"/g, "'")}");
                window.location.href = '/po-baru-v2';
            </script>
        `);
    }
});

app.get('/po-data-v2', isAdmin, async (req, res) => {
    if (!req.session.userId) return res.redirect('/');
    const tId = req.session.tenantId;

    const isPro = (tId === 1 || req.session.tenantLevel >= 2);
    const isInternal = (tId === 1 || tId === 100);

    const page = parseInt(req.query.page) || 1;
    const limit = 20;
    const offset = (page - 1) * limit;
    
    const searchQuery = req.query.search || '';
    const statusQuery = req.query.status || 'ALL';
    const hideLunas = req.query.hideLunas === 'true';

    try {
        let whereClauses = `u.tenant_id = $1`;
        let queryParams = [tId];
        let paramIndex = 2;

        if (searchQuery) {
            whereClauses += ` AND (LOWER(u.nama_po) LIKE LOWER($${paramIndex}) OR LOWER(u.customer) LIKE LOWER($${paramIndex}))`;
            queryParams.push(`%${searchQuery}%`);
            paramIndex++;
        }

        if (statusQuery !== 'ALL') {
            if (statusQuery === 'Produksi') {
                whereClauses += ` AND (u.status = $${paramIndex} OR u.status = $${paramIndex + 1})`;
                queryParams.push(statusQuery, 'Parsial CMT');
                paramIndex += 2; 
            } else {
                whereClauses += ` AND u.status = $${paramIndex}`;
                queryParams.push(statusQuery);
                paramIndex++;
            }
        }

        if (hideLunas) {
            whereClauses += ` AND u.status != 'Lunas'`;
        }

        const countQuery = `SELECT COUNT(*) FROM po_utama u WHERE ${whereClauses}`;
        const countResult = await db.query(countQuery, queryParams);
        const totalRows = parseInt(countResult.rows[0]?.count || 0);
        const totalPages = Math.ceil(totalRows / limit) || 1;

        const sqlOrders = `
            SELECT 
                u.*, 
                (SELECT SUM(jumlah) FROM po_detail WHERE po_id = u.id) as qty_tampil,
                (SELECT SUM(COALESCE(qty_cmt,0)) FROM po_detail WHERE po_id = u.id) as total_cmt,
                (SELECT SUM(COALESCE(qty_internal, jumlah)) FROM po_detail WHERE po_id = u.id) as total_internal,
                (SELECT COUNT(*) FROM po_detail WHERE po_id = u.id) as variasi_jumlah,
                EXISTS (
                    SELECT 1 FROM po_detail d 
                    WHERE d.po_id = u.id 
                    AND COALESCE(d.qty_cmt,0) > 0 
                    AND COALESCE(d.qty_internal, d.jumlah) > 0
                ) as is_campur,
                CASE WHEN u.status != 'Lunas' THEN
                  EXISTS (
                    SELECT 1 FROM po_detail d2
                    LEFT JOIN hasil_kerja h2 ON d2.id = h2.detail_id
                    WHERE d2.po_id = u.id
                    AND COALESCE(d2.qty_internal, d2.jumlah) > 0
                    GROUP BY d2.id, d2.jumlah, d2.qty_internal
                    HAVING SUM(COALESCE(h2.jumlah_setor, 0)) > COALESCE(d2.qty_internal, d2.jumlah)
                  )
                ELSE false END as is_over,
                CASE WHEN u.status != 'Lunas' THEN
                  EXISTS (
                    SELECT 1 FROM po_detail d2
                    LEFT JOIN hasil_kerja h2 ON d2.id = h2.detail_id
                    WHERE d2.po_id = u.id
                    AND COALESCE(d2.qty_internal, d2.jumlah) > 0
                    GROUP BY d2.id, d2.jumlah, d2.qty_internal
                    HAVING SUM(COALESCE(h2.jumlah_setor, 0)) > 0 
                    AND SUM(COALESCE(h2.jumlah_setor, 0)) < COALESCE(d2.qty_internal, d2.jumlah)
                  )
                ELSE false END as is_under,
                CASE WHEN u.status IN ('Antri','Produksi','CMT','Parsial CMT','QC') THEN
                  EXISTS (
                    SELECT 1 FROM po_detail d2
                    LEFT JOIN hasil_kerja h2 ON d2.id = h2.detail_id
                    WHERE d2.po_id = u.id
                    AND COALESCE(d2.qty_internal, d2.jumlah) > 0
                    GROUP BY d2.id, d2.jumlah, d2.qty_internal
                    HAVING SUM(COALESCE(h2.jumlah_setor, 0)) = 0
                  )
                ELSE false END as is_empty
            FROM po_utama u 
            WHERE ${whereClauses}
            ORDER BY 
                CASE u.status 
                    WHEN 'Design' THEN 1
                    WHEN 'Antri' THEN 2
                    WHEN 'Produksi' THEN 3
                    WHEN 'Parsial CMT' THEN 3
                    WHEN 'CMT' THEN 4
                    WHEN 'QC' THEN 5
                    WHEN 'Clear' THEN 6
                    WHEN 'DP/Cicil' THEN 7
                    WHEN 'Lunas' THEN 8
                    ELSE 9
                END ASC,
                u.tanggal DESC, 
                u.id DESC
            LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
        `;
        
        const finalParams = [...queryParams, limit, offset];
        const orders = await db.query(sqlOrders, finalParams);

        const sqlVendors = `SELECT id, nama_vendor FROM vendor_cmt WHERE tenant_id = $1 ORDER BY nama_vendor ASC`;
        const vendors = await db.query(sqlVendors, [tId]);

        res.render('po-data-v2', { 
            orders: orders.rows, 
            vendors: vendors.rows,
            user: req.session,
            isPro: isPro,
            isInternal: isInternal,
            currentPage: page,
            totalPages: totalPages,
            totalRows: totalRows, // <-- BARU, dipakai EJS buat info "X PO"
            searchQuery: searchQuery,
            statusQuery: statusQuery,
            hideLunas: hideLunas
        });

    } catch (err) {
        console.error("🔥 Error po-data-v2:", err.message);
        res.status(500).send("Gagal memuat data V2.");
    }
});

// ============================================================
// BARU: API ambil SEMUA ID PO sesuai filter aktif
// Dipakai tombol "Pilih SEMUA PO Customer Ini (Semua Halaman)"
// WAJIB: logika where-nya SAMA PERSIS dengan route di atas
// ============================================================
app.get('/api/po-ids-filtered', isAdmin, async (req, res) => {
    if (!req.session.userId) return res.json([]);
    const tId = req.session.tenantId;
    const searchQuery = req.query.search || '';
    const statusQuery = req.query.status || 'ALL';
    const hideLunas = req.query.hideLunas === 'true';

    let whereClauses = `u.tenant_id = $1`;
    let queryParams = [tId];
    let paramIndex = 2;

    if (searchQuery) {
        whereClauses += ` AND (LOWER(u.nama_po) LIKE LOWER($${paramIndex}) OR LOWER(u.customer) LIKE LOWER($${paramIndex}))`;
        queryParams.push(`%${searchQuery}%`);
        paramIndex++;
    }
    if (statusQuery !== 'ALL') {
        if (statusQuery === 'Produksi') {
            whereClauses += ` AND (u.status = $${paramIndex} OR u.status = $${paramIndex + 1})`;
            queryParams.push(statusQuery, 'Parsial CMT');
            paramIndex += 2;
        } else {
            whereClauses += ` AND u.status = $${paramIndex}`;
            queryParams.push(statusQuery);
            paramIndex++;
        }
    }
    if (hideLunas) whereClauses += ` AND u.status != 'Lunas'`;

    try {
        const r = await db.query(
            `SELECT u.id, u.customer FROM po_utama u WHERE ${whereClauses} ORDER BY u.id ASC`,
            queryParams
        );
        res.json(r.rows);
    } catch (e) {
        console.error("🔥 Error po-ids-filtered:", e.message);
        res.json([]);
    }
});

// --- RUTE HALAMAN KHUSUS ARSIP / RIWAYAT PO MASA JALU ---
app.get('/po-arsip', isAdmin, async (req, res) => {
    if (!req.session.userId) return res.redirect('/');
    const tId = req.session.tenantId;

    const isPro = (tId === 1 || req.session.tenantLevel >= 2);
    const isInternal = (tId === 1 || tId === 100);
    
    const searchQuery = req.query.search || '';

    try {
        let queryParams = [tId];
        let whereClauses = ["u.tenant_id = \$1", "u.status IN ('Lunas', 'Clear')"]; // Fokus khusus data arsip/lunas/clear
        let paramIndex = 2;

        if (searchQuery) {
            whereClauses.push(`(u.nama_po ILIKE $${paramIndex} OR u.customer ILIKE $${paramIndex})`);
            queryParams.push(`%${searchQuery}%`);
            paramIndex++;
        }

        let whereString = `WHERE ${whereClauses.join(' AND ')}`;

        // Ambil data arsip dengan limit yang wajar atau pagination, didukung pencarian kata kunci
        const sqlOrders = `
            SELECT 
                u.*, 
                (SELECT SUM(jumlah) FROM po_detail WHERE po_id = u.id) as qty_tampil,
                (SELECT COUNT(*) FROM po_detail WHERE po_id = u.id) as variasi_jumlah
            FROM po_utama u 
            ${whereString}
            ORDER BY u.tanggal DESC, u.id DESC
            LIMIT 100
        `;
        const orders = await db.query(sqlOrders, queryParams);

        const poIds = orders.rows.map(r => r.id);
        let details = { rows: [] };
        if (poIds.length > 0) {
            const sqlDetails = `
                SELECT d.*, 
                       (SELECT COALESCE(SUM(h.jumlah_setor), 0) FROM hasil_kerja h WHERE h.detail_id = d.id) as total_produksi
                FROM po_detail d
                WHERE d.po_id = ANY($1::int[])
                ORDER BY d.id ASC
            `;
            details = await db.query(sqlDetails, [poIds]);
        }

        res.render('po-arsip', { 
            orders: orders.rows, 
            details: details.rows,
            searchQuery: searchQuery,
            user: req.session,
            isPro: isPro,      
            isInternal: isInternal 
        });

    } catch (err) {
        console.error("🔥 Error po-arsip:", err.message);
        res.status(500).send("Gagal memuat halaman arsip.");
    }
});

// Endpoint untuk mengambil PO berdasarkan Customer (Termasuk yang Lunas khusus untuk arsip/cek)
app.get('/api/customer-po-history', (req, res, next) => {
    // Gunakan middleware pengecekan login yang sudah ada di server.js Anda, 
    // atau biarkan lolos jika sudah menggunakan session check standar:
    if (!req.session.userId) {
        return res.status(401).json({ error: "Unauthorized" });
    }
    next();
}, async (req, res) => {
    const tId = req.session.tenantId;
    const customerName = req.query.customer;

    if (!customerName) {
        return res.json([]);
    }

    try {
        const queryStr = `
            SELECT id, nama_po, tanggal, status, total_harga_customer 
            FROM po_utama 
            WHERE tenant_id = $1 AND customer = $2 
            ORDER BY id DESC 
            LIMIT 50
        `;
        const result = await db.query(queryStr, [tId, customerName]);
        res.json(result.rows);
    } catch (err) {
        console.error("🔥 Error get customer PO history:", err.message);
        res.status(500).json({ error: "Gagal memuat riwayat PO customer." });
    }
});

// RUTE HALAMAN DATA PO V2
app.get('/po-data-ori', isAdmin, async (req, res) => {
    if (!req.session.userId) return res.redirect('/');
    const tId = req.session.tenantId;

    // Tambahkan variabel ini agar sinkron dengan EJS
    const isPro = (tId === 1 || req.session.tenantLevel >= 2);
    const isInternal = (tId === 1 || tId === 100);

    try {
        // Query Header PO
        const sqlOrders = `
            SELECT 
                u.*, 
                (SELECT SUM(jumlah) FROM po_detail WHERE po_id = u.id) as qty_tampil,
                (SELECT COUNT(*) FROM po_detail WHERE po_id = u.id) as variasi_jumlah,
                
                -- 1. Cek jika ada yang LEBIH
                EXISTS (
                    SELECT 1 FROM po_detail d2
                    LEFT JOIN hasil_kerja h2 ON d2.id = h2.detail_id
                    WHERE d2.po_id = u.id
                    GROUP BY d2.id, d2.jumlah
                    HAVING SUM(COALESCE(h2.jumlah_setor, 0)) > d2.jumlah
                ) as is_over,
                
                -- 2. Cek jika ada yang KURANG (tapi operator sudah input > 0)
                EXISTS (
                    SELECT 1 FROM po_detail d2
                    LEFT JOIN hasil_kerja h2 ON d2.id = h2.detail_id
                    WHERE d2.po_id = u.id
                    GROUP BY d2.id, d2.jumlah
                    HAVING SUM(COALESCE(h2.jumlah_setor, 0)) > 0 
                    AND SUM(COALESCE(h2.jumlah_setor, 0)) < d2.jumlah
                ) as is_under,
                
                -- 3. Cek jika ada item yang BELUM DISETOR sama sekali (0)
                EXISTS (
                    SELECT 1 FROM po_detail d2
                    LEFT JOIN hasil_kerja h2 ON d2.id = h2.detail_id
                    WHERE d2.po_id = u.id
                    GROUP BY d2.id, d2.jumlah
                    HAVING SUM(COALESCE(h2.jumlah_setor, 0)) = 0
                ) as is_empty

            FROM po_utama u 
            WHERE u.tenant_id = $1 
            ORDER BY 
                CASE u.status 
                    WHEN 'Design' THEN 1
                    WHEN 'Antri' THEN 2
                    WHEN 'Produksi' THEN 3
                    WHEN 'QC' THEN 4
                    WHEN 'CMT' THEN 5
                    WHEN 'Clear' THEN 6
                    WHEN 'DP/Cicil' THEN 7
                    WHEN 'Lunas' THEN 8
                    ELSE 9
                END ASC,
                u.tanggal DESC, 
                u.id DESC
        `;
        const orders = await db.query(sqlOrders, [tId]);

        // Query Detail PO
        const sqlDetails = `
            SELECT 
                d.*, 
                (SELECT COALESCE(SUM(h.jumlah_setor), 0) FROM hasil_kerja h WHERE h.detail_id = d.id) as total_produksi,
                (SELECT COALESCE(SUM(q.jumlah_qc), 0) FROM hasil_qc q WHERE q.detail_id = d.id) as total_qc
            FROM po_detail d
            JOIN po_utama u ON d.po_id = u.id
            WHERE u.tenant_id = $1
            ORDER BY d.id ASC
        `;
        const details = await db.query(sqlDetails, [tId]);

        // 🌟 TAMBAHAN BARU: Query Daftar Vendor CMT
        const sqlVendors = `SELECT id, nama_vendor FROM vendor_cmt WHERE tenant_id = $1 ORDER BY nama_vendor ASC`;
        const vendors = await db.query(sqlVendors, [tId]);

        res.render('po-data-v2', { 
            orders: orders.rows, 
            details: details.rows,
            vendors: vendors.rows, // 🌟 Kirim data vendor ke EJS
            user: req.session,
            isPro: isPro,      // WAJIB: Agar tombol Nota Gabungan tidak error
            isInternal: isInternal // Agar filter tampilan CMT di EJS jalan
        });

    } catch (err) {
        console.error("🔥 Error po-data-v2:", err.message);
        res.status(500).send("Gagal memuat data V2.");
    }
});

app.post('/simpan-distribusi-cmt', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    // TAMBAHAN: Anda perlu mengirim qty_dikirim dari form frontend
    const { po_id, detail_id, nama_vendor, qty_dikirim_ke_vendor } = req.body; 

    if (!po_id) return res.status(400).send("ID PO tidak valid.");

    try {
        await db.query('BEGIN');

        // HAPUS atau UBAH logika UPDATE po_utama ini. 
        // Biarkan status PO tetap "Produksi" atau ubah menjadi "Parsial CMT"
        // await db.query("UPDATE po_utama SET status = 'CMT' WHERE id = $1 AND tenant_id = $2", [po_id, tId]);
        await db.query("UPDATE po_utama SET status = 'Parsial CMT' WHERE id = $1 AND tenant_id = $2", [po_id, tId]);

        if (detail_id && Array.isArray(detail_id)) {
            for (let i = 0; i < detail_id.length; i++) {
                const vendor = nama_vendor[i].trim();
                // Ambil qty yang diketik dari form (default ke qty_full jika tidak ada)
                const qtyKirim = parseInt(qty_dikirim_ke_vendor[i]) || 0; 
                
                if (vendor !== '' && qtyKirim > 0) {
                    const detRes = await db.query("SELECT jumlah, harga_cmt, qty_internal, qty_cmt FROM po_detail WHERE id = $1", [detail_id[i]]);
                    
                    const qtyTotalAsli = detRes.rows[0].jumlah;
                    const qtyCmtLama = detRes.rows[0].qty_cmt || 0;
                    
                    // Kalkulasi pemecahan kuantitas
                    const qtyCmtBaru = qtyCmtLama + qtyKirim;
                    const qtyInternalBaru = qtyTotalAsli - qtyCmtBaru;

                    // 1. UPDATE tabel po_detail dengan kuantitas yang terpecah
                    await db.query(`
                        UPDATE po_detail 
                        SET qty_cmt = $1, qty_internal = $2 
                        WHERE id = $3
                    `, [qtyCmtBaru, qtyInternalBaru, detail_id[i]]);

                    const hargaCmt = detRes.rows[0].harga_cmt || 0; 

                    // 2. Buat Surat Jalan (Sama seperti kode asli Anda)
                    const sjRes = await db.query(`
                        INSERT INTO cmt_surat_jalan (tenant_id, nama_vendor, status, status_pembayaran)
                        VALUES ($1, $2, 'PROSES', 'BELUM') RETURNING id
                    `, [tId, vendor]);
                    const sjId = sjRes.rows[0].id;

                    // 3. Masukkan ke Surat Jalan Detail menggunakan qtyKirim, bukan qtyFull
                    await db.query(`
                        INSERT INTO cmt_surat_jalan_detail (sj_id, po_detail_id, qty_dikirim, harga_cmt_saat_ini)
                        VALUES ($1, $2, $3, $4)
                    `, [sjId, detail_id[i], qtyKirim, hargaCmt]);
                }
            }
        }

        await db.query('COMMIT');
        res.redirect('/po-data-v2');

    } catch (err) {
        await db.query('ROLLBACK'); 
        console.error("🔥 Error Auto-CMT:", err.message);
        res.status(500).send("Gagal proses CMT: " + err.message);
    }
});

app.get('/admin/repeat-po/:id', isAdmin, async (req, res) => {
    const oldPoId = req.params.id;
    const tId = req.session.tenantId;
    const hariIni = new Date().toISOString().split('T')[0]; // Format YYYY-MM-DD

    try {
        await db.query("BEGIN");

        // 1. Ambil data Header PO lama
        const oldPo = await db.query("SELECT * FROM po_utama WHERE id = $1 AND tenant_id = $2", [oldPoId, tId]);
        if (oldPo.rows.length === 0) throw new Error("PO asal tidak ditemukan.");

        const po = oldPo.rows[0];

        // 2. Insert ke po_utama sebagai PO baru (Nama PO ditambahkan kata 'Repeat')
        const newPoRes = await db.query(
            `INSERT INTO po_utama (tenant_id, tanggal, nama_po, customer, status) 
            VALUES ($1, $2, $3, $4, 'Design') RETURNING id`,
            [tId, hariIni, po.nama_po + " (Repeat)", po.customer]
        );
        const newPoId = newPoRes.rows[0].id;

        // 3. Ambil Detail PO lama
        const oldDetails = await db.query("SELECT * FROM po_detail WHERE po_id = $1", [oldPoId]);

        // 4. Salin semua detail ke PO baru
        for (let detail of oldDetails.rows) {
            await db.query(
                `INSERT INTO po_detail 
                (po_id, nama_desain, jenis_bordir, jumlah, harga_operator, harga_cmt, harga_customer) 
                VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                [
                    newPoId, 
                    detail.nama_desain, 
                    detail.jenis_bordir, 
                    detail.jumlah, 
                    detail.harga_operator, 
                    detail.harga_cmt, 
                    detail.harga_customer
                ]
            );
        }

        await db.query("COMMIT");
        
        // Redirect ke halaman edit jika user ingin mengubah jumlah atau nama
        res.redirect(`/edit-po/${newPoId}`);

    } catch (err) {
        if (db) await db.query("ROLLBACK");
        console.error("🔥 Error Repeat PO:", err.message);
        res.status(500).send("Gagal menyalin PO: " + err.message);
    }
});

app.get('/jadwal-produksi', isAdmin, async (req, res) => {
    if (!req.session.userId) return res.redirect('/');
    const tId = req.session.tenantId;

    if (tId !== 1 && tId !== 100 && req.session.tenantLevel < 2) {
        return res.status(403).send("Akses Ditolak. Khusus Owner/Admin Level 2.");
    }

    try {
        // 🌟 TAMBAHAN: Ambil setting target harian
        const configRes = await db.query("SELECT target_omzet_harian FROM settings WHERE tenant_id = $1", [tId]);
        const targetHarian = configRes.rows[0]?.target_omzet_harian || 1000000;

        const sqlOrders = `
            SELECT 
                u.id, u.tanggal, u.nama_po, u.customer, u.status, u.total_harga_customer, u.urutan_prioritas,
                (SELECT SUM(jumlah) FROM po_detail WHERE po_id = u.id) as total_qty
            FROM po_utama u 
            WHERE u.tenant_id = $1 AND u.status IN ('Produksi', 'Antri')
            ORDER BY 
                COALESCE(u.urutan_prioritas, 9999) ASC,
                CASE WHEN u.status = 'Produksi' THEN 1 ELSE 2 END, 
                u.tanggal ASC
        `;
        const orders = await db.query(sqlOrders, [tId]);

        res.render('jadwal-produksi', { 
            orders: orders.rows, 
            targetHarian: targetHarian, // 🌟 LEMPAR KE EJS
            user: req.session 
        });

    } catch (err) {
        console.error("🔥 Error jadwal-produksi:", err.message);
        res.status(500).send("Gagal memuat data jadwal.");
    }
});
// Rute untuk update target harian dari halaman Jadwal Produksi
app.post('/simpan-target-harian', isAdmin, async (req, res) => {
    const { target } = req.body;
    try {
        await db.query("UPDATE settings SET target_omzet_harian = $1 WHERE tenant_id = $2", [target, req.session.tenantId]);
        res.json({ success: true });
    } catch (err) {
        console.error("Error simpan target:", err.message);
        res.status(500).json({ success: false });
    }
});

// Rute untuk menyimpan urutan jadwal yang baru digeser
app.post('/simpan-urutan-jadwal', isAdmin, async (req, res) => {
    if (!req.session.userId) return res.status(401).send("Unauthorized");
    
    const urutanData = req.body.data; // Array berisi [{id: 1, urutan: 1}, {id: 5, urutan: 2}, ...]

    try {
        // Lakukan update ke database untuk setiap PO
        // Karena ini multi-query, idealnya menggunakan database transaction, 
        // tapi cara looping sederhana ini juga bisa digunakan:
        for (let item of urutanData) {
            await db.query(
                `UPDATE po_utama SET urutan_prioritas = $1 WHERE id = $2 AND tenant_id = $3`, 
                [item.urutan, item.id, req.session.tenantId]
            );
        }
        res.json({ success: true, message: "Urutan berhasil disimpan." });
    } catch (err) {
        console.error("🔥 Error simpan urutan:", err.message);
        res.status(500).json({ success: false, message: "Gagal menyimpan." });
    }
});

app.get('/cetak-nota-gabungan', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    let ids = req.query.ids; 
    const mode = req.query.mode || 'standard'; 
    
    if (!ids) return res.send("Tidak ada PO yang dipilih.");
    
    // Pastikan konversi ID aman (entah dari klik 1 PO atau banyak PO)
    let idList = Array.isArray(ids) ? ids : ids.split(',');
    idList = idList.map(id => parseInt(id)).filter(id => !isNaN(id));

    if (idList.length === 0) return res.send("ID PO tidak valid.");

    try {
        const config = await db.get("SELECT * FROM settings WHERE tenant_id = $1", [tId]);

        // Query PO Utama (Mendukung 1 atau Banyak ID sekaligus)
        const sqlOrders = `
            SELECT p.*, COALESCE(bayar.total, 0) as total_bayar 
            FROM po_utama p
            LEFT JOIN (
                SELECT po_id, SUM(jumlah) as total 
                FROM arus_kas 
                GROUP BY po_id
            ) bayar ON p.id = bayar.po_id
            WHERE p.id = ANY($1::int[]) AND p.tenant_id = $2
            ORDER BY p.id ASC
        `;
        const orders = await db.all(sqlOrders, [idList, tId]);

        // Query Detail PO berdasarkan ID yang terpilih
        const details = await db.all(`
            SELECT * FROM po_detail 
            WHERE po_id = ANY($1::int[]) 
            ORDER BY id ASC
        `, [idList]);

        if (!orders || orders.length === 0) return res.send("Data PO tidak ditemukan.");

        res.render('print-nota-gabungan', { 
            orders, 
            details, 
            config: config || {},
            mode: mode 
        });

    } catch (err) {
        console.error("🔥 Error Cetak Nota Universal:", err.message);
        res.status(500).send("Gagal memproses cetak nota: " + err.message);
    }
});

app.get('/print-kas/:id', isAdmin, async (req, res) => {
    const { id } = req.params;
    const tId = req.session.tenantId;

    try {
        const sqlPrint = `
            SELECT ak.*, 
                   p.nama_po, 
                   p.customer,
                   (SELECT STRING_AGG(DISTINCT sj.nama_vendor, ', ') 
                    FROM cmt_surat_jalan sj 
                    WHERE sj.id::TEXT = ANY(STRING_TO_ARRAY(COALESCE(ak.cmt_sj_id, ''), ','))) as nama_vendor
            FROM arus_kas ak
            LEFT JOIN po_utama p ON ak.po_id = p.id
            WHERE ak.id = $1 AND ak.tenant_id = $2
        `;
        
        const kasRes = await db.query(sqlPrint, [id, tId]);
        if (kasRes.rows.length === 0) return res.status(404).send("Data transaksi kas tidak ditemukan.");
        const kas = kasRes.rows[0];

        let rincianItems = [];
        
        try {
            // A. LOGIKA PENGELUARAN VENDOR 
            if (kas.kategori === 'BAYAR CMT / VENDOR' && kas.cmt_sj_id) {
                const sqlDetailCMT = `
                    SELECT p.nama_po, 
                           d.nama_desain, 
                           SUM(sjd.qty_dikirim) as qty, 
                           d.harga_cmt as harga, 
                           (SUM(sjd.qty_dikirim) * d.harga_cmt) as subtotal
                    FROM cmt_surat_jalan_detail sjd
                    JOIN po_detail d ON sjd.po_detail_id = d.id
                    JOIN po_utama p ON d.po_id = p.id
                    WHERE sjd.sj_id::TEXT = ANY(STRING_TO_ARRAY($1, ','))
                    GROUP BY p.nama_po, d.nama_desain, d.harga_cmt
                `;
                const itemRes = await db.query(sqlDetailCMT, [kas.cmt_sj_id]);
                rincianItems = itemRes.rows;
            } 
            // B. LOGIKA PEMASUKAN CUSTOMER 
            else if (kas.po_id) {
                const sqlDetailPO = `
                    SELECT p.nama_po, 
                           d.nama_desain, 
                           COALESCE(d.jumlah, 0) as qty, 
                           d.harga_customer as harga, 
                           (COALESCE(d.jumlah, 0) * d.harga_customer) as subtotal
                    FROM po_detail d
                    JOIN po_utama p ON d.po_id = p.id
                    WHERE d.po_id = $1
                `;
                const itemRes = await db.query(sqlDetailPO, [kas.po_id]);
                rincianItems = itemRes.rows;
            }
        } catch (detailErr) {
            console.error("🔥 Error Detail PO di Struk:", detailErr.message);
        }

        res.render('print-kas', { kas, rincianItems });

    } catch (err) {
        console.error("🔥 Error Print Kas:", err.message);
        res.status(500).send("Gagal memuat data print: " + err.message);
    }
});

// 1. Halaman Daftar Piutang
app.get('/piutang-customer', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;

    const sql = `
        SELECT 
            p.customer, 
            COUNT(p.id) as total_po_aktif, 
            SUM(p.total_harga_customer) as total_nilai_po,
            SUM(COALESCE(bayar.total, 0)) as total_telah_dibayar,
            SUM(p.total_harga_customer - COALESCE(bayar.total, 0)) as sisa_piutang_customer
        FROM po_utama p
        LEFT JOIN (
            SELECT po_id, SUM(jumlah) as total 
            FROM arus_kas 
            WHERE kategori IN ('PEMBAYARAN BORDIR', 'PELUNASAN', 'DP/CICILAN') 
            GROUP BY po_id
        ) bayar ON p.id = bayar.po_id
        WHERE p.status IN ('Produksi','CMT','Parsial CMT','QC','Clear','DP/Cicil') 
        AND p.tenant_id = $1
        GROUP BY p.customer 
        HAVING SUM(p.total_harga_customer - COALESCE(bayar.total, 0)) > 0
        ORDER BY sisa_piutang_customer DESC`;

    try {
        const rows = await db.all(sql, [tId]);
        res.render('piutang-customer', { daftar: rows || [] });
    } catch (err) {
        console.error("🔥 Error Piutang List:", err.message);
        res.status(500).send("Error memuat piutang.");
    }
});

// 2. API Detail PO per Customer (Untuk Modal)
app.get('/api/piutang-detail/:customer', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const customerName = req.params.customer;

    // Query luar biasa Anda, dipertahankan 100% untuk akurasi sisa uang piutang
    const sql = `
        SELECT 
            p.id, p.nama_po, p.tanggal, p.total_harga_customer,
            COALESCE(SUM(ak.jumlah), 0) as telah_bayar
        FROM po_utama p
        LEFT JOIN arus_kas ak ON p.id = ak.po_id 
             AND ak.kategori IN ('PEMBAYARAN BORDIR', 'PELUNASAN', 'DP/CICILAN')
        WHERE p.customer = $1 AND p.tenant_id = $2 AND p.status != 'Lunas'
        GROUP BY p.id, p.nama_po, p.tanggal, p.total_harga_customer
        HAVING (p.total_harga_customer - COALESCE(SUM(ak.jumlah), 0)) > 0
    `;

    try {
        // 🔴 PERBAIKAN: Gunakan db.query (PostgreSQL) menggantikan db.all (SQLite)
        const result = await db.query(sql, [customerName, tId]);
        
        // Kirimkan datanya dalam bentuk array JSON .rows
        res.json(result.rows || []);
    } catch (err) {
        console.error("🔥 Error Piutang Detail API:", err.message);
        res.status(500).json([]);
    }
});

// TAMBAHKAN KODE INI DI BACKEND (server.js) Anda:
app.get('/api/customer-piutang', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;

    // Query cerdas Anda untuk mengambil nama customer yang memang masih punya piutang aktif
    const sql = `
        SELECT p.customer 
        FROM po_utama p
        LEFT JOIN (
            SELECT po_id, SUM(jumlah) as total 
            FROM arus_kas 
            WHERE kategori IN ('PEMBAYARAN BORDIR', 'PELUNASAN', 'DP/CICILAN') 
            GROUP BY po_id
        ) bayar ON p.id = bayar.po_id
        WHERE p.status NOT IN ('Lunas', 'Design') AND p.tenant_id = $1
        GROUP BY p.customer 
        HAVING SUM(p.total_harga_customer - COALESCE(bayar.total, 0)) > 0
        ORDER BY p.customer ASC
    `;

    try {
        // Gunakan db.query standar PostgreSQL Anda
        const result = await db.query(sql, [tId]);
        res.json(result.rows || []); // Mengembalikan data mentah array untuk dibaca dropdown
    } catch (err) {
        console.error("🔥 Error API Customer Piutang:", err.message);
        res.status(500).json([]);
    }
});

app.get('/laporan-kas', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const isPro = (tId === 1 || tId === 100 || req.session.tenantLevel >= 2);
    
    // HANYA AKTIF UNTUK TENANT 1
    const isOwnerSpecial = (tId === 1); 
    const bulanIni = req.query.bulan || new Date().toISOString().slice(0, 7);
    
    try {
        // 0. Ambil Config
        const configRes = await db.query("SELECT * FROM settings WHERE tenant_id = $1", [tId]);
        const conf = configRes.rows[0] || { beban_tetap: 0, nominal_buffer: 0 };

        // Definisi bebanTetap dipindah ke atas, supaya bisa dipakai kalkulasi akumulasi
        const bebanTetap = parseFloat(conf.beban_tetap) || 0;

        // 1. Query Statistik Keuangan BULAN INI
        const sqlData = `
            SELECT 
                (SELECT COALESCE(SUM(h.jumlah_setor * d.harga_customer), 0) FROM hasil_kerja h JOIN po_detail d ON h.detail_id = d.id WHERE TO_CHAR(h.tanggal::DATE, 'YYYY-MM') = $1 AND h.tenant_id = $2) as prod_bln,
                
                -- Hasil Khusus Mesin 22 (Utuk - utuk) DIPERBAIKI
                (SELECT COALESCE(SUM(h.jumlah_setor * d.harga_customer), 0) 
                 FROM hasil_kerja h 
                 JOIN po_detail d ON h.detail_id = d.id 
                 WHERE TO_CHAR(h.tanggal::DATE, 'YYYY-MM') = $1 
                 AND h.tenant_id = $2 
                 AND h.mesin_id::TEXT = '20') as prod_mesin_22_bln,
                
                -- PENGECUALIAN: Jatah khusus tidak dianggap operasional agar profit global tidak turun
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE jenis = 'PENGELUARAN' AND kategori NOT IN ('BIAYA KONTRAKAN', 'BAYAR SEWA MESIN', 'BAYAR HUTANG', 'JATAH PROFIT OWNER', 'BAYAR CMT / VENDOR', 'JATAH KHUSUS UTUK & CMT') AND TO_CHAR(tanggal::DATE, 'YYYY-MM') = $1 AND tenant_id = $2) as op_bln,
                
                (SELECT COALESCE(SUM(ak.jumlah), 0) 
                    FROM arus_kas ak 
                    WHERE ak.jenis = 'PEMASUKAN' 
                    AND ak.po_id IS NOT NULL
                    AND EXISTS (
                        SELECT 1 FROM po_detail pd 
                        JOIN cmt_surat_jalan_detail sjd ON pd.id = sjd.po_detail_id 
                        WHERE pd.po_id = ak.po_id
                    )
                    AND TO_CHAR(ak.tanggal::DATE, 'YYYY-MM') = $1 
                    AND ak.tenant_id = $2
                    ) as omzet_cmt_bln,
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE kategori = 'BAYAR CMT / VENDOR' AND TO_CHAR(tanggal::DATE, 'YYYY-MM') = $1 AND tenant_id = $2) as hpp_cmt_bln,
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE kategori = 'BIAYA KONTRAKAN' AND TO_CHAR(tanggal::DATE, 'YYYY-MM') = $1 AND tenant_id = $2) as k_bayar_bln,
                (SELECT COALESCE(SUM(CASE WHEN kategori = 'HUTANG' THEN jumlah WHEN kategori = 'BAYAR HUTANG' THEN -jumlah ELSE 0 END), 0) FROM arus_kas WHERE tenant_id = $2) as hutang_riil,
                (SELECT COALESCE(SUM(CASE WHEN jenis = 'PEMASUKAN' THEN jumlah ELSE -jumlah END), 0) FROM arus_kas WHERE tenant_id = $2) as saldo_laci,
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE kategori = 'JATAH PROFIT OWNER' AND TO_CHAR(tanggal::DATE, 'YYYY-MM') = $1 AND tenant_id = $2) as profit_ditarik_bln,
                
                -- Nominal Jatah Khusus yang sudah diambil bulan ini
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE kategori = 'JATAH KHUSUS UTUK & CMT' AND TO_CHAR(tanggal::DATE, 'YYYY-MM') = $1 AND tenant_id = $2) as tarik_khusus_bln
        `;
        const dataRes = await db.query(sqlData, [bulanIni, tId]);
        const data = dataRes.rows[0];

        // 🌟 2. Query Tabungan Profit AKUMULASI (ALL-TIME) 
        const sqlAkumulasi = `
            SELECT 
                (SELECT COALESCE(SUM(h.jumlah_setor * d.harga_customer), 0) FROM hasil_kerja h JOIN po_detail d ON h.detail_id = d.id WHERE h.tenant_id = $1) as prod_all,
                
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE jenis = 'PENGELUARAN' AND kategori NOT IN ('BIAYA KONTRAKAN', 'BAYAR SEWA MESIN','BAYAR HUTANG', 'JATAH PROFIT OWNER', 'BAYAR CMT / VENDOR', 'JATAH KHUSUS UTUK & CMT') AND tenant_id = $1) as op_all,
                
                (SELECT COALESCE(SUM(ak.jumlah), 0) 
                    FROM arus_kas ak 
                    WHERE ak.jenis = 'PEMASUKAN' 
                    AND ak.po_id IS NOT NULL
                    AND EXISTS (
                        SELECT 1 FROM po_detail pd 
                        JOIN cmt_surat_jalan_detail sjd ON pd.id = sjd.po_detail_id 
                        WHERE pd.po_id = ak.po_id
                    )
                    AND ak.tenant_id = $1
                    ) as omzet_cmt_all,
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE kategori = 'BAYAR CMT / VENDOR' AND tenant_id = $1) as hpp_cmt_all,
                
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE kategori IN ('JATAH PROFIT OWNER', 'JATAH KHUSUS UTUK & CMT') AND tenant_id = $1) as ditarik_all,

                -- Jumlah bulan yang ada produksinya, untuk pengali beban_tetap
                (SELECT COUNT(DISTINCT TO_CHAR(tanggal::DATE, 'YYYY-MM')) FROM hasil_kerja WHERE tenant_id = $1) as jumlah_bulan_prod
        `;
        const akumulasiRes = await db.query(sqlAkumulasi, [tId]);
        const akData = akumulasiRes.rows[0];

        // Kalkulasi All-Time Retained Earnings
        // Beban tetap pakai settings, bukan realisasi bayar
        const bebanTetapAllTime = bebanTetap * parseFloat(akData.jumlah_bulan_prod || 0);
        const profitKotorAllTime = (parseFloat(akData.prod_all) - parseFloat(akData.op_all)) + (parseFloat(akData.omzet_cmt_all) - parseFloat(akData.hpp_cmt_all)) - bebanTetapAllTime;
        const sisaProfitAkumulasi = profitKotorAllTime - parseFloat(akData.ditarik_all);

        // 3. Query Piutang Berjalan & Bulan Ini
        const sqlPiutang = `SELECT (COALESCE((SELECT SUM(h2.jumlah_setor * d2.harga_customer) FROM hasil_kerja h2 JOIN po_detail d2 ON h2.detail_id = d2.id WHERE h2.tenant_id = $1), 0) - COALESCE((SELECT SUM(jumlah) FROM arus_kas WHERE kategori IN ('PEMBAYARAN BORDIR', 'PELUNASAN', 'DP/CICILAN') AND tenant_id = $1), 0)) as piutang_total`;
        const rowPRes = await db.query(sqlPiutang, [tId]);
        const rowP = rowPRes.rows[0];
        const sqlPiutangBulanIni = `SELECT COALESCE(SUM(GREATEST(0, (COALESCE((SELECT SUM(h.jumlah_setor * d.harga_customer) FROM hasil_kerja h JOIN po_detail d ON h.detail_id = d.id WHERE h.po_id = p.id), 0) - COALESCE((SELECT SUM(jumlah) FROM arus_kas WHERE po_id = p.id AND kategori IN ('PEMBAYARAN BORDIR', 'PELUNASAN', 'DP/CICILAN')), 0)))), 0) as total_piutang_bulan_ini FROM po_utama p WHERE p.tenant_id = $2 AND EXISTS (SELECT 1 FROM hasil_kerja h WHERE h.po_id = p.id AND TO_CHAR(h.tanggal::DATE, 'YYYY-MM') = $1)`;
        const pbRes = await db.query(sqlPiutangBulanIni, [bulanIni, tId]);

        // 4. Query Tabel List
        const rincianRes = await db.query(`SELECT ak.*, p.customer as customer_bordir, p.nama_po as po_bordir, (SELECT STRING_AGG(DISTINCT sj.nama_vendor, ', ') FROM cmt_surat_jalan sj WHERE sj.id::TEXT = ANY(STRING_TO_ARRAY(COALESCE(ak.cmt_sj_id, ''), ','))) as nama_vendor, (SELECT STRING_AGG(DISTINCT p2.nama_po, ', ') FROM cmt_surat_jalan sj JOIN cmt_surat_jalan_detail sjd ON sj.id = sjd.sj_id JOIN po_detail d2 ON sjd.po_detail_id = d2.id JOIN po_utama p2 ON d2.po_id = p2.id WHERE sj.id::TEXT = ANY(STRING_TO_ARRAY(COALESCE(ak.cmt_sj_id, ''), ','))) as po_vendor, (SELECT STRING_AGG(DISTINCT p2.customer, ', ') FROM cmt_surat_jalan sj JOIN cmt_surat_jalan_detail sjd ON sj.id = sjd.sj_id JOIN po_detail d2 ON sjd.po_detail_id = d2.id JOIN po_utama p2 ON d2.po_id = p2.id WHERE sj.id::TEXT = ANY(STRING_TO_ARRAY(COALESCE(ak.cmt_sj_id, ''), ','))) as customer_vendor FROM arus_kas ak LEFT JOIN po_utama p ON ak.po_id = p.id WHERE TO_CHAR(ak.tanggal::DATE, 'YYYY-MM') = $1 AND ak.tenant_id = $2 ORDER BY ak.tanggal DESC, ak.id DESC`, [bulanIni, tId]);
        const monitorRes = await db.query(`SELECT TO_CHAR(h.tanggal::DATE, 'YYYY-MM-DD') as tanggal, SUM(h.jumlah_setor * d.harga_customer) as total_harian FROM hasil_kerja h JOIN po_detail d ON h.detail_id = d.id WHERE TO_CHAR(h.tanggal::DATE, 'YYYY-MM') = $1 AND h.tenant_id = $2 GROUP BY h.tanggal ORDER BY h.tanggal DESC`, [bulanIni, tId]);

        // Kalkulasi Standar
        const prodMesin = parseFloat(data?.prod_bln || 0);
        const opMesin = parseFloat(data?.op_bln || 0);
        const labaMesin = prodMesin - opMesin;
        const omzetCmt = parseFloat(data?.omzet_cmt_bln || 0);
        const hppCmt = parseFloat(data?.hpp_cmt_bln || 0);
        const labaCmt = omzetCmt - hppCmt;
        const estimasiProfit = labaMesin + labaCmt - bebanTetap;
        const profitDitarik = parseFloat(data?.profit_ditarik_bln || 0);

        // Kalkulasi Khusus Tenant 1 (Utuk - utuk & CMT)
        const prodMesin22 = parseFloat(data?.prod_mesin_22_bln || 0);
        const tarikKhusus = parseFloat(data?.tarik_khusus_bln || 0);
        const alokasiKhusus = labaCmt + prodMesin22; 
        const sisaAlokasiKhusus = alokasiKhusus - tarikKhusus;

        res.render('laporan-kas', {
            bulanIni,
            prodMesin, opMesin, labaMesin,
            omzetCmt, hppCmt, labaCmt,
            sisaHutangRiil: parseFloat(data?.hutang_riil || 0),
            sisaBebanKontrakan: Math.max(0, bebanTetap - parseFloat(data?.k_bayar_bln || 0)),
            estimasiProfit, profitDitarik, 
            sisaProfitBulanIni: estimasiProfit - profitDitarik,
            sisaProfitAkumulasi,
            saldoRiil: parseFloat(data?.saldo_laci || 0),
            piutangBerjalan: parseFloat(rowP?.piutang_total || 0),
            piutangBulanIni: parseFloat(pbRes.rows[0].total_piutang_bulan_ini),
            monitorHarian: monitorRes.rows || [],
            rincianKas: rincianRes.rows || [],
            config: conf,
            isPro: isPro,
            
            // Variabel Ekstra Khusus Tenant 1
            isOwnerSpecial, prodMesin22, tarikKhusus, alokasiKhusus, sisaAlokasiKhusus
        });

    } catch (err) {
        console.error("🔥 Laporan Kas Error:", err.message);
        res.status(500).send("Gagal memuat laporan kas: " + err.message);
    }
});

app.get('/laporan-kas-v2', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const isPro = (tId === 1 || tId === 100 || req.session.tenantLevel >= 2);
    
    // HANYA AKTIF UNTUK TENANT 1
    const isOwnerSpecial = (tId === 1); 
    const bulanIni = req.query.bulan || new Date().toISOString().slice(0, 7);
    
    try {
        // 0. Ambil Config
        const configRes = await db.query("SELECT * FROM settings WHERE tenant_id = $1", [tId]);
        const conf = configRes.rows[0] || { beban_tetap: 0, nominal_buffer: 0 };

        // 1. Query Statistik Keuangan BULAN INI
        const sqlData = `
            SELECT 
                (SELECT COALESCE(SUM(h.jumlah_setor * d.harga_customer), 0) FROM hasil_kerja h JOIN po_detail d ON h.detail_id = d.id WHERE TO_CHAR(h.tanggal::DATE, 'YYYY-MM') = $1 AND h.tenant_id = $2) as prod_bln,
                
                -- Hasil Khusus Mesin 22 (Utuk - utuk) DIPERBAIKI
                (SELECT COALESCE(SUM(h.jumlah_setor * d.harga_customer), 0) 
                 FROM hasil_kerja h 
                 JOIN po_detail d ON h.detail_id = d.id 
                 WHERE TO_CHAR(h.tanggal::DATE, 'YYYY-MM') = $1 
                 AND h.tenant_id = $2 
                 AND h.mesin_id::TEXT = '20') as prod_mesin_22_bln,
                
                -- PENGECUALIAN: Jatah khusus tidak dianggap operasional agar profit global tidak turun
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE jenis = 'PENGELUARAN' AND kategori NOT IN ('BIAYA KONTRAKAN', 'BAYAR HUTANG', 'JATAH PROFIT OWNER', 'BAYAR CMT / VENDOR', 'JATAH KHUSUS UTUK & CMT') AND TO_CHAR(tanggal::DATE, 'YYYY-MM') = $1 AND tenant_id = $2) as op_bln,
                
                (SELECT COALESCE(SUM(ak.jumlah), 0) 
                    FROM arus_kas ak 
                    WHERE ak.jenis = 'PEMASUKAN' 
                    AND ak.po_id IS NOT NULL
                    AND EXISTS (
                        SELECT 1 FROM po_detail pd 
                        JOIN cmt_surat_jalan_detail sjd ON pd.id = sjd.po_detail_id 
                        WHERE pd.po_id = ak.po_id
                    )
                    AND TO_CHAR(ak.tanggal::DATE, 'YYYY-MM') = $1 
                    AND ak.tenant_id = $2
                    ) as omzet_cmt_bln,
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE kategori = 'BAYAR CMT / VENDOR' AND TO_CHAR(tanggal::DATE, 'YYYY-MM') = $1 AND tenant_id = $2) as hpp_cmt_bln,
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE kategori = 'BIAYA KONTRAKAN' AND TO_CHAR(tanggal::DATE, 'YYYY-MM') = $1 AND tenant_id = $2) as k_bayar_bln,
                (SELECT COALESCE(SUM(CASE WHEN kategori = 'HUTANG' THEN jumlah WHEN kategori = 'BAYAR HUTANG' THEN -jumlah ELSE 0 END), 0) FROM arus_kas WHERE tenant_id = $2) as hutang_riil,
                (SELECT COALESCE(SUM(CASE WHEN jenis = 'PEMASUKAN' THEN jumlah ELSE -jumlah END), 0) FROM arus_kas WHERE tenant_id = $2) as saldo_laci,
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE kategori = 'JATAH PROFIT OWNER' AND TO_CHAR(tanggal::DATE, 'YYYY-MM') = $1 AND tenant_id = $2) as profit_ditarik_bln,
                
                -- Nominal Jatah Khusus yang sudah diambil bulan ini
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE kategori = 'JATAH KHUSUS UTUK & CMT' AND TO_CHAR(tanggal::DATE, 'YYYY-MM') = $1 AND tenant_id = $2) as tarik_khusus_bln
        `;
        const dataRes = await db.query(sqlData, [bulanIni, tId]);
        const data = dataRes.rows[0];

        // 🌟 2. Query Tabungan Profit AKUMULASI (ALL-TIME) 
        const sqlAkumulasi = `
            SELECT 
                (SELECT COALESCE(SUM(h.jumlah_setor * d.harga_customer), 0) FROM hasil_kerja h JOIN po_detail d ON h.detail_id = d.id WHERE h.tenant_id = $1) as prod_all,
                
                -- PENGECUALIAN Jatah Khusus dari operasional All Time
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE jenis = 'PENGELUARAN' AND kategori NOT IN ('BIAYA KONTRAKAN', 'BAYAR HUTANG', 'JATAH PROFIT OWNER', 'BAYAR CMT / VENDOR', 'JATAH KHUSUS UTUK & CMT') AND tenant_id = $1) as op_all,
                
                (SELECT COALESCE(SUM(ak.jumlah), 0) 
                    FROM arus_kas ak 
                    WHERE ak.jenis = 'PEMASUKAN' 
                    AND ak.po_id IS NOT NULL
                    AND EXISTS (
                        SELECT 1 FROM po_detail pd 
                        JOIN cmt_surat_jalan_detail sjd ON pd.id = sjd.po_detail_id 
                        WHERE pd.po_id = ak.po_id
                    )
                    AND ak.tenant_id = $1
                    ) as omzet_cmt_all,
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE kategori = 'BAYAR CMT / VENDOR' AND tenant_id = $1) as hpp_cmt_all,
                
                -- Gabungkan penarikan Jatah Owner biasa & Jatah Khusus agar Sisa Profit All-Time akurat
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE kategori IN ('JATAH PROFIT OWNER', 'JATAH KHUSUS UTUK & CMT') AND tenant_id = $1) as ditarik_all,
                
                (SELECT COALESCE(SUM(jumlah), 0) FROM arus_kas WHERE kategori = 'BIAYA KONTRAKAN' AND tenant_id = $1) as kontrakan_all
        `;
        const akumulasiRes = await db.query(sqlAkumulasi, [tId]);
        const akData = akumulasiRes.rows[0];

        // Kalkulasi All-Time Retained Earnings
        const profitKotorAllTime = (parseFloat(akData.prod_all) - parseFloat(akData.op_all)) + (parseFloat(akData.omzet_cmt_all) - parseFloat(akData.hpp_cmt_all)) - parseFloat(akData.kontrakan_all);
        const sisaProfitAkumulasi = profitKotorAllTime - parseFloat(akData.ditarik_all);

        // 3. Query Piutang Berjalan & Bulan Ini
        const sqlPiutang = `SELECT (COALESCE((SELECT SUM(h2.jumlah_setor * d2.harga_customer) FROM hasil_kerja h2 JOIN po_detail d2 ON h2.detail_id = d2.id WHERE h2.tenant_id = $1), 0) - COALESCE((SELECT SUM(jumlah) FROM arus_kas WHERE kategori IN ('PEMBAYARAN BORDIR', 'PELUNASAN', 'DP/CICILAN') AND tenant_id = $1), 0)) as piutang_total`;
        const rowPRes = await db.query(sqlPiutang, [tId]);
        const rowP = rowPRes.rows[0];
        const sqlPiutangBulanIni = `SELECT COALESCE(SUM(GREATEST(0, (COALESCE((SELECT SUM(h.jumlah_setor * d.harga_customer) FROM hasil_kerja h JOIN po_detail d ON h.detail_id = d.id WHERE h.po_id = p.id), 0) - COALESCE((SELECT SUM(jumlah) FROM arus_kas WHERE po_id = p.id AND kategori IN ('PEMBAYARAN BORDIR', 'PELUNASAN', 'DP/CICILAN')), 0)))), 0) as total_piutang_bulan_ini FROM po_utama p WHERE p.tenant_id = $2 AND EXISTS (SELECT 1 FROM hasil_kerja h WHERE h.po_id = p.id AND TO_CHAR(h.tanggal::DATE, 'YYYY-MM') = $1)`;
        const pbRes = await db.query(sqlPiutangBulanIni, [bulanIni, tId]);

        // 4. Query Tabel List
        const rincianRes = await db.query(`SELECT ak.*, p.customer as customer_bordir, p.nama_po as po_bordir, (SELECT STRING_AGG(DISTINCT sj.nama_vendor, ', ') FROM cmt_surat_jalan sj WHERE sj.id::TEXT = ANY(STRING_TO_ARRAY(COALESCE(ak.cmt_sj_id, ''), ','))) as nama_vendor, (SELECT STRING_AGG(DISTINCT p2.nama_po, ', ') FROM cmt_surat_jalan sj JOIN cmt_surat_jalan_detail sjd ON sj.id = sjd.sj_id JOIN po_detail d2 ON sjd.po_detail_id = d2.id JOIN po_utama p2 ON d2.po_id = p2.id WHERE sj.id::TEXT = ANY(STRING_TO_ARRAY(COALESCE(ak.cmt_sj_id, ''), ','))) as po_vendor, (SELECT STRING_AGG(DISTINCT p2.customer, ', ') FROM cmt_surat_jalan sj JOIN cmt_surat_jalan_detail sjd ON sj.id = sjd.sj_id JOIN po_detail d2 ON sjd.po_detail_id = d2.id JOIN po_utama p2 ON d2.po_id = p2.id WHERE sj.id::TEXT = ANY(STRING_TO_ARRAY(COALESCE(ak.cmt_sj_id, ''), ','))) as customer_vendor FROM arus_kas ak LEFT JOIN po_utama p ON ak.po_id = p.id WHERE TO_CHAR(ak.tanggal::DATE, 'YYYY-MM') = $1 AND ak.tenant_id = $2 ORDER BY ak.tanggal DESC, ak.id DESC`, [bulanIni, tId]);
        const monitorRes = await db.query(`SELECT TO_CHAR(h.tanggal::DATE, 'YYYY-MM-DD') as tanggal, SUM(h.jumlah_setor * d.harga_customer) as total_harian FROM hasil_kerja h JOIN po_detail d ON h.detail_id = d.id WHERE TO_CHAR(h.tanggal::DATE, 'YYYY-MM') = $1 AND h.tenant_id = $2 GROUP BY h.tanggal ORDER BY h.tanggal DESC`, [bulanIni, tId]);

        // Kalkulasi Standar
        const prodMesin = parseFloat(data?.prod_bln || 0);
        const opMesin = parseFloat(data?.op_bln || 0);
        const labaMesin = prodMesin - opMesin;
        const omzetCmt = parseFloat(data?.omzet_cmt_bln || 0);
        const hppCmt = parseFloat(data?.hpp_cmt_bln || 0);
        const labaCmt = omzetCmt - hppCmt;
        const bebanTetap = parseFloat(conf.beban_tetap) || 0;
        const estimasiProfit = labaMesin + labaCmt - bebanTetap;
        const profitDitarik = parseFloat(data?.profit_ditarik_bln || 0);

        // Kalkulasi Khusus Tenant 1 (Utuk - utuk & CMT)
        const prodMesin22 = parseFloat(data?.prod_mesin_22_bln || 0);
        const tarikKhusus = parseFloat(data?.tarik_khusus_bln || 0);
        const alokasiKhusus = labaCmt + prodMesin22; 
        const sisaAlokasiKhusus = alokasiKhusus - tarikKhusus;

        res.render('laporan-kas-v2', {
            bulanIni,
            prodMesin, opMesin, labaMesin,
            omzetCmt, hppCmt, labaCmt,
            sisaHutangRiil: parseFloat(data?.hutang_riil || 0),
            sisaBebanKontrakan: Math.max(0, bebanTetap - parseFloat(data?.k_bayar_bln || 0)),
            estimasiProfit, profitDitarik, 
            sisaProfitBulanIni: estimasiProfit - profitDitarik,
            sisaProfitAkumulasi,
            saldoRiil: parseFloat(data?.saldo_laci || 0),
            piutangBerjalan: parseFloat(rowP?.piutang_total || 0),
            piutangBulanIni: parseFloat(pbRes.rows[0].total_piutang_bulan_ini),
            monitorHarian: monitorRes.rows || [],
            rincianKas: rincianRes.rows || [],
            config: conf,
            isPro: isPro,
            
            // Variabel Ekstra Khusus Tenant 1
            isOwnerSpecial, prodMesin22, tarikKhusus, alokasiKhusus, sisaAlokasiKhusus
        });

    } catch (err) {
        console.error("🔥 Laporan Kas Error:", err.message);
        res.status(500).send("Gagal memuat laporan kas: " + err.message);
    }
});

app.get('/hapus-kas/:id', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const kasId = req.params.id;

    try {
        const row = await db.get("SELECT po_id FROM arus_kas WHERE id = $1 AND tenant_id = $2", [kasId, tId]);
        const poIdTerikat = row ? row.po_id : null;

        await db.query("DELETE FROM arus_kas WHERE id = $1 AND tenant_id = $2", [kasId, tId]);

        if (poIdTerikat) updateStatusPO(poIdTerikat);
        res.redirect('/laporan-kas');
    } catch (err) {
        console.error("🔥 Hapus Kas Error:", err.message);
        res.status(500).send("Gagal menghapus transaksi.");
    }
});

app.get('/input-kas', async (req, res) => {
    if (!req.session.userId) return res.redirect('/');
    const tId = req.session.tenantId;

    // 🔴 KOREKSI NAMA KOLOM: sjd.qty_dikirim
    const sqlPO = `
        SELECT p.id, p.nama_po, p.customer, p.total_harga_customer, p.status
        FROM po_utama p 
        WHERE p.tenant_id = $1
          AND (
              p.status NOT IN ('Lunas', 'Design') 
              OR 
              (
                  -- Syarat 1: Pernah masuk ke Surat Jalan CMT
                  EXISTS (
                      SELECT 1 FROM po_detail pd 
                      JOIN cmt_surat_jalan_detail sjd ON pd.id = sjd.po_detail_id 
                      WHERE pd.po_id = p.id
                  )
                  AND 
                  -- Syarat 2: Total Kas Keluar < Total Tagihan Vendor (qty_dikirim)
                  (SELECT COALESCE(SUM(ak.jumlah), 0) FROM arus_kas ak WHERE ak.po_id = p.id AND ak.kategori = 'BAYAR CMT / VENDOR') 
                  < 
                  (SELECT COALESCE(SUM(sjd.qty_dikirim * pd.harga_cmt), 0) FROM po_detail pd JOIN cmt_surat_jalan_detail sjd ON pd.id = sjd.po_detail_id WHERE pd.po_id = p.id)
              )
          )
        ORDER BY p.tanggal DESC, p.id DESC
    `; 
    
    try {
        const posResult = await db.query(sqlPO, [tId]);
        res.render('input-kas', { pos: posResult.rows || [] });
    } catch (err) {
        console.error("🔥 Error Load Input Kas:", err.message);
        res.status(500).send("Gagal memuat daftar PO.");
    }
});

async function updateStatusPO(poId) {
    try {
        // 1. Ambil status lama dan kalkulasi nilai bayar
        const checkPO = await db.query("SELECT status, total_harga_customer FROM po_utama WHERE id = $1", [poId]);
        const poLama = checkPO.rows[0];
        if (!poLama) return;

        // 🔴 PERBAIKAN: Hanya hitung Pemasukan (Uang Masuk dari Customer)
        const dataRes = await db.query(`
            SELECT COALESCE(SUM(jumlah), 0) as total_masuk
            FROM arus_kas 
            WHERE po_id = $1 
              AND jenis = 'PEMASUKAN' 
              AND kategori IN ('PEMBAYARAN BORDIR', 'PELUNASAN', 'DP/CICILAN')
        `, [poId]);
        
        const totalMasuk = parseFloat(dataRes.rows[0]?.total_masuk || 0);

        // 2. Tentukan status baru secara logis
        let statusBaru = poLama.status; 

        if (totalMasuk >= parseFloat(poLama.total_harga_customer)) {
            statusBaru = 'Lunas';
        } else if (totalMasuk > 0) {
            // Jika masuk uang cicilan dan status sebelumnya bukan CMT/Produksi, set ke DP/Cicil
            if (poLama.status !== 'CMT' && poLama.status !== 'Produksi') {
                statusBaru = 'DP/Cicil';
            }
        }
        
        await db.query("UPDATE po_utama SET status = $1 WHERE id = $2", [statusBaru, poId]);
    } catch (err) {
        console.error("🔥 Error Update Status PO:", err.message);
    }
}

app.get('/analisis-profit', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const isPro = (tId === 1 || tId === 100 || req.session.tenantLevel >= 2);

    if (!isPro) return res.send("<script>alert('Fitur ini khusus Akun PRO'); window.history.back();</script>");

    try {
        // 1. Ambil Config (Beban Tetap)
        const configRes = await db.query("SELECT * FROM settings WHERE tenant_id = $1", [tId]);
        const conf = configRes.rows[0] || { beban_tetap: 0 };
        const bebanTetap = parseFloat(conf.beban_tetap || 0);

        // 2. Query Profit per Bulan
        // Perbaikan: Kita bungkus dulu produksi per bulan, lalu JOIN dengan operasional per bulan
        const sqlProfitBulanan = `
            SELECT 
                prod.bulan,
                prod.prod_bln,
                COALESCE(ops.total_op, 0) as op_bln
            FROM (
                /* Sub-tabel Produksi */
                SELECT 
                    TO_CHAR(h.tanggal::DATE, 'YYYY-MM') as bulan,
                    SUM(h.jumlah_setor * d.harga_customer) as prod_bln
                FROM hasil_kerja h
                JOIN po_detail d ON h.detail_id = d.id
                WHERE h.tenant_id = $1
                GROUP BY TO_CHAR(h.tanggal::DATE, 'YYYY-MM')
            ) prod
            LEFT JOIN (
                /* Sub-tabel Pengeluaran Operasional */
                SELECT 
                    TO_CHAR(tanggal::DATE, 'YYYY-MM') as bulan,
                    SUM(jumlah) as total_op
                FROM arus_kas 
                WHERE tenant_id = $1 
                AND jenis = 'PENGELUARAN' 
                AND kategori NOT IN ('BIAYA KONTRAKAN', 'BAYAR SEWA MESIN', 'BAYAR HUTANG', 'JATAH PROFIT OWNER', 'BAYAR CMT / VENDOR')
                GROUP BY TO_CHAR(tanggal::DATE, 'YYYY-MM')
            ) ops ON prod.bulan = ops.bulan
            ORDER BY prod.bulan DESC
        `;
        
        const profitRes = await db.query(sqlProfitBulanan, [tId]);
        
        const listProfit = profitRes.rows.map(row => {
            const prod = parseFloat(row.prod_bln || 0);
            const op = parseFloat(row.op_bln || 0);
            const bTetap = parseFloat(conf.beban_tetap || 0);
            return {
                bulan: row.bulan,
                produksi: prod,
                operasional: op,
                bebanTetap: bTetap,
                profitNett: prod - op - bTetap
            };
        });

        // 3. Ambil Rincian Penarikan
        const penarikanRes = await db.query(`
            SELECT tanggal, jumlah, keterangan 
            FROM arus_kas 
            WHERE tenant_id = $1 AND kategori = 'JATAH PROFIT OWNER'
            ORDER BY tanggal DESC
        `, [tId]);

        // 4. Hitung Total Akumulasi
        const totalProfitKumulatif = listProfit.reduce((sum, item) => sum + item.profitNett, 0);
        const totalSudahDiambil = penarikanRes.rows.reduce((sum, item) => sum + parseFloat(item.jumlah || 0), 0);

        res.render('admin/analisis-profit', {
            listProfit,
            listPenarikan: penarikanRes.rows,
            totalProfitKumulatif,
            totalSudahDiambil,
            sisaJatah: totalProfitKumulatif - totalSudahDiambil,
            config: conf
        });

    } catch (err) {
        console.error("🔥 Analisis Profit Error Detail:", err.message);
        res.status(500).send("Terjadi kesalahan sistem: " + err.message);
    }
});

app.get('/karyawan', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;

    try {
        const sql = `
            SELECT id, nama_lengkap, username, role, COALESCE(gaji_pokok, 0) as gaji_pokok 
            FROM users 
            WHERE tenant_id = $1 AND (status IS NULL OR status = 'aktif')
            ORDER BY role DESC, nama_lengkap ASC
        `;
        
        const result = await db.query(sql, [tId]);
        res.render('karyawan', { users: result.rows || [] });
    } catch (err) {
        console.error("🔥 Gagal memuat karyawan:", err.message);
        res.status(500).send("Gagal mengambil data karyawan.");
    }
});

// Proses Tambah Karyawan Baru
app.post('/tambah-karyawan', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const { nama_lengkap, username, password, gaji_pokok, role } = req.body;

    try {
        // --- PERBAIKAN KEAMANAN: Hash password ---
        const hashedPassword = await bcrypt.hash(password, 10);

        const sql = `
            INSERT INTO users (tenant_id, nama_lengkap, username, password, gaji_pokok, role) 
            VALUES ($1, $2, $3, $4, $5, $6)
        `;

        await db.query(sql, [
            tId, 
            nama_lengkap, 
            username, 
            hashedPassword, // <-- Simpan versi hash, bukan teks asli
            parseFloat(gaji_pokok) || 0, 
            role
        ]);

        // Jika berhasil, kembalikan ke halaman daftar karyawan
        res.redirect('/karyawan');
    } catch (err) {
        console.error("🔥 Gagal tambah karyawan:", err.message);
        // Pesan error dibuat lebih aman dan umum
        res.send("<script>alert('Gagal menambah karyawan! Pastikan username belum dipakai.'); window.history.back();</script>");
    }
});

// Proses Edit Karyawan
app.post('/edit-karyawan/:id', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const { id } = req.params;
    const { nama_lengkap, username, password, gaji_pokok, role } = req.body;

    try {
        // Cek: username sudah dipakai karyawan LAIN di tenant yang sama?
        const cek = await db.query(
            `SELECT id FROM users WHERE tenant_id = $1 AND username = $2 AND id <> $3`,
            [tId, username, id]
        );
        if (cek.rows.length > 0) {
            return res.send("<script>alert('Username sudah dipakai karyawan lain!'); window.history.back();</script>");
        }

        // Jika password diisi -> hash & update. Jika kosong -> password lama tetap.
        if (password && password.trim() !== '') {
            const hashedPassword = await bcrypt.hash(password, 10);
            await db.query(
                `UPDATE users SET nama_lengkap = $1, username = $2, password = $3, gaji_pokok = $4, role = $5
                 WHERE id = $6 AND tenant_id = $7`,
                [nama_lengkap, username, hashedPassword, parseFloat(gaji_pokok) || 0, role, id, tId]
            );
        } else {
            await db.query(
                `UPDATE users SET nama_lengkap = $1, username = $2, gaji_pokok = $3, role = $4
                 WHERE id = $5 AND tenant_id = $6`,
                [nama_lengkap, username, parseFloat(gaji_pokok) || 0, role, id, tId]
            );
        }

        res.redirect('/karyawan');
    } catch (err) {
        console.error("🔥 Gagal edit karyawan:", err.message);
        res.send("<script>alert('Gagal mengedit karyawan!'); window.history.back();</script>");
    }
});

app.get('/piutang-bulanan', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const bulanIni = req.query.bulan || new Date().toISOString().slice(0, 7);

    try {
        const sql = `
            SELECT 
                p.customer,
                p.nama_po,
                p.total_harga_customer as total_nilai_po,
                
                /* 1. Nilai Produksi (Setoran) khusus bulan ini saja */
                (SELECT COALESCE(SUM(h.jumlah_setor * d.harga_customer), 0) 
                 FROM hasil_kerja h 
                 JOIN po_detail d ON h.detail_id = d.id 
                 WHERE h.po_id = p.id AND TO_CHAR(h.tanggal::DATE, 'YYYY-MM') = $1) as nilai_produksi_bulan_ini,

                /* 2. TOTAL Nilai yang SUDAH DISETOREKAN dari awal sampai sekarang (Real-time Produksi) */
                (SELECT COALESCE(SUM(h.jumlah_setor * d.harga_customer), 0) 
                 FROM hasil_kerja h 
                 JOIN po_detail d ON h.detail_id = d.id 
                 WHERE h.po_id = p.id) as total_produksi_selesai_akumulatif,
                
                /* 3. TOTAL yang sudah dibayar oleh customer ke kas */
                COALESCE((SELECT SUM(jumlah) FROM arus_kas 
                          WHERE po_id = p.id 
                          AND kategori IN ('PEMBAYARAN BORDIR', 'PELUNASAN', 'DP/CICILAN')), 0) as total_dibayar
            FROM po_utama p
            WHERE p.tenant_id = $2
            AND EXISTS (
                /* Hanya tampilkan PO yang ada aktivitas setorannya di bulan terpilih */
                SELECT 1 FROM hasil_kerja h 
                WHERE h.po_id = p.id 
                AND TO_CHAR(h.tanggal::DATE, 'YYYY-MM') = $1
            )
            ORDER BY p.customer ASC
        `;

        const result = await db.query(sql, [bulanIni, tId]);
        
        let totalPiutangRealtimeBulanIni = 0;

        const dataPiutang = result.rows.map(row => {
            // LOGIKA REAL-TIME: 
            // Piutang = Barang yang sudah dikirim/setor - Uang yang sudah masuk
            const sisaPiutangRealtime = parseFloat(row.total_produksi_selesai_akumulatif) - parseFloat(row.total_dibayar);
            
            // Kita hitung total piutang yang "layak tagih" (yang positif saja)
            if (sisaPiutangRealtime > 0) {
                totalPiutangRealtimeBulanIni += sisaPiutangRealtime;
            }

            return { 
                ...row, 
                sisaPiutangPO: sisaPiutangRealtime // Ini sekarang jadi nilai real-time
            };
        });

        res.render('admin/piutang-bulanan', {
            dataPiutang,
            totalPiutangBulanIni: totalPiutangRealtimeBulanIni,
            bulanIni
        });
    } catch (err) {
        console.error("🔥 Piutang Bulanan Error:", err.message);
        res.status(500).send("Gagal memuat data piutang.");
    }
});

// Mengubah status karyawan menjadi 'resign'
app.post('/karyawan/resign/:id', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const userId = req.params.id;

    try {
        // Update status jadi 'resign' dan ubah username/password agar tidak bisa dipakai login lagi
        const sql = `
            UPDATE users 
            SET status = 'resign', 
                username = username || '_resign_' || id, 
                password = 'DISABLED_ACCOUNT'
            WHERE id = $1 AND tenant_id = $2 AND username != 'admin'
        `;

        await db.query(sql, [userId, tId]);
        res.redirect('/karyawan');
    } catch (err) {
        console.error("🔥 Gagal memproses resign karyawan:", err.message);
        res.send("<script>alert('Gagal memproses status resign!'); window.history.back();</script>");
    }
});

app.get('/operator', async (req, res) => {
    if (!req.session.userId) return res.redirect('/');
    
    const userId = req.session.userId;
    const tId = req.session.tenantId;
    
    // Format tanggal versi ISO (YYYY-MM-DD) yang aman untuk tipe data DATE di PostgreSQL
    const tglHariIni = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());

    try {
       // 1. Ambil PO Aktif (Telah Diperbaiki untuk Mendukung Parsial CMT)
        const sqlPO = `
            SELECT DISTINCT p.id, p.nama_po, p.tanggal 
            FROM po_utama p
            JOIN po_detail d ON p.id = d.po_id
            WHERE p.tenant_id = $1 
            AND p.status IN ('Produksi', 'DP/Cicil', 'CMT', 'Parsial CMT') 
            AND COALESCE(d.qty_internal, d.jumlah) > 0
            ORDER BY p.tanggal DESC, p.id DESC
        `;
        const activePosRes = await db.query(sqlPO, [tId]);
        const active_pos = activePosRes.rows;

        // 2. Ambil Daftar Mesin
        const mesinRes = await db.query("SELECT id, nama_mesin FROM mesin WHERE tenant_id = $1 ORDER BY nama_mesin ASC", [tId]);
        const daftarMesin = mesinRes.rows;

        // 3. Ambil Pengaturan Global Perusahaan (Termasuk Target Bonus & Jam Kerja Reguler)
        const configRes = await db.query("SELECT target_bonus, jam_kerja_reguler FROM settings WHERE tenant_id = $1", [tId]);
        const config = configRes.rows[0] || { target_bonus: 500000, jam_kerja_reguler: 8 };
        const targetBonus = parseFloat(config.target_bonus || 500000);

        // 4. Hitung Realisasi Upah Hari Ini untuk Logika Sisa Target Bonus
        const sqlCekHasil = `
            SELECT SUM(h.jumlah_setor * d.harga_operator) as total_upah
            FROM hasil_kerja h
            JOIN po_detail d ON h.detail_id = d.id
            WHERE h.operator_id = $1 AND h.tanggal = $2
        `;
        const cekHasilRes = await db.query(sqlCekHasil, [userId, tglHariIni]);
        const row = cekHasilRes.rows[0];
        const totalHariIni = parseFloat(row?.total_upah || 0);
        const kurangnya = Math.max(0, targetBonus - totalHariIni);

        // 5. Kirim data ke file EJS (Ditambahkan objek config agar input jam kerja dinamis)
        res.render('operator', { 
            user: { 
                nama: req.session.nama_lengkap,
                isKiosk: req.session.isKioskMode // 🌟 TAMBAHKAN INI
            },
            active_pos: active_pos,
            daftarMesin: daftarMesin,
            kurangnya: kurangnya,
            config: config, // 🔴 PENTING: Dikirim agar form operator tahu batasan jam reguler (misal: 8 atau 7 jam)
            kiosk_po_id: req.query.po_id || null
        });
    } catch (err) {
        console.error("🔥 Error Load Operator Page:", err.message);
        res.status(500).send("Server Error");
    }
});

// --- RUTE INPUT QC (VERSI TERFILTER OTOMATIS) ---
app.get('/qc-input', isQC, async (req, res) => {
    const tId = req.session.tenantId;
    try {
        // PERBAIKAN QUERY: Hanya mengambil PO yang memiliki item dengan antrean QC > 0
        const sqlFilterPO = `
            SELECT DISTINCT p.id, p.nama_po 
            FROM po_utama p
            JOIN po_detail d ON d.po_id = p.id
            WHERE p.tenant_id = $1 
              AND p.status IN ('Produksi', 'QC', 'CMT')
              AND NOT EXISTS (
                  SELECT 1 FROM cmt_surat_jalan_detail sjd WHERE sjd.po_detail_id = d.id
              )
              -- Kunci Filter: Memastikan total yang disetor operator LEBIH BANYAK daripada yang sudah di-QC
              AND COALESCE((SELECT SUM(jumlah_setor) FROM hasil_kerja WHERE detail_id = d.id), 0) > 
                  COALESCE((SELECT SUM(jumlah_qc) FROM hasil_qc WHERE detail_id = d.id), 0)
        `;

        const result = await db.query(sqlFilterPO, [tId]);

        res.render('admin/qc-input', { 
            active_pos: result.rows || [], 
            user: req.session 
        });
    } catch (err) {
        console.error("🔥 Error QC Page:", err.message);
        res.status(500).send("Gagal memuat halaman QC");
    }
});

// Route untuk memproses input dari form QC
app.post('/simpan-qc', isQC, async (req, res) => {
    // Tangkap data tambahan (tanggal, shift, jam_reguler, jam_lembur) dari body form
    const { po_id, detail_id, jumlah_qc, tanggal, shift, jam_reguler, jam_lembur } = req.body;
    const tId = req.session.tenantId;
    const uId = req.session.userId;

    try {
        if (!detail_id || !jumlah_qc || !tanggal || !shift) {
            return res.send("<script>alert('Data tidak lengkap!'); window.history.back();</script>");
        }

        // PASTIKAN: Kolom tanggal, shift, jam_reguler, dan jam_lembur sudah ada di tabel 'hasil_qc' Supabase Anda
        await db.query(
            `INSERT INTO hasil_qc 
            (tenant_id, po_id, detail_id, user_id, jumlah_qc, tanggal, shift, jam_reguler, jam_lembur) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
                tId, 
                po_id, 
                detail_id, 
                uId, 
                parseInt(jumlah_qc), 
                tanggal, 
                shift, 
                parseFloat(jam_reguler || 0), 
                parseFloat(jam_lembur || 0)
            ]
        );

        res.send("<script>alert('Data QC dan Jam Kerja berhasil disimpan!'); window.location='/qc-input';</script>");
    } catch (err) {
        console.error("🔥 Simpan QC Error:", err.message);
        res.status(500).send("Gagal menyimpan data QC. Pastikan kolom tanggal, shift, jam_reguler, jam_lembur sudah dibuat di tabel hasil_qc Supabase.");
    }
});


app.get('/qc-monitor', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const bulanIni = req.query.bulan || new Date().toISOString().slice(0, 7);

    try {
        const sqlQC = `
            SELECT 
                p.nama_po, 
                d.nama_desain, 
                d.jenis_bordir,
                d.jumlah as target_po,
                -- Menghitung total setoran dari Operator
                (SELECT COALESCE(SUM(h.jumlah_setor), 0) 
                 FROM hasil_kerja h 
                 WHERE h.detail_id = d.id) as total_operator,
                -- Menghitung total barang yang lulus QC
                (SELECT COALESCE(SUM(q.jumlah_qc), 0) 
                 FROM hasil_qc q 
                 WHERE q.detail_id = d.id) as total_qc
            FROM po_detail d
            JOIN po_utama p ON d.po_id = p.id
            WHERE p.tenant_id = $1 AND TO_CHAR(p.tanggal::DATE, 'YYYY-MM') = $2
            ORDER BY p.nama_po ASC
        `;
        const result = await db.query(sqlQC, [tId, bulanIni]);

        res.render('admin/qc-monitor', {
            ringkasan: result.rows,
            bulanIni
        });
    } catch (err) {
        console.error("🔥 QC Monitor Error:", err.message);
        res.status(500).send("Gagal memuat monitor QC.");
    }
});

app.get('/daftar-qc', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const bulanIni = req.query.bulan || new Date().toISOString().slice(0, 7);

    const sql = `
        SELECT 
            q.id as "ID_QC", 
            TO_CHAR(q.tanggal::DATE, 'YYYY-MM-DD') as "TANGGAL", 
            u.nama_lengkap as "NAMA_QC", 
            p.nama_po as "NAMA_PO", 
            d.nama_desain as "NAMA_BORDIR", 
            d.jenis_bordir as "JENIS", 
            q.jumlah_qc as "JML"
        FROM hasil_qc q
        JOIN users u ON q.user_id = u.id
        JOIN po_utama p ON q.po_id = p.id
        JOIN po_detail d ON q.detail_id = d.id
        WHERE TO_CHAR(q.tanggal::DATE, 'YYYY-MM') = $1 AND q.tenant_id = $2
        ORDER BY q.tanggal DESC, q.id DESC
    `;

    try {
        const result = await db.query(sql, [bulanIni, tId]);
        res.render('admin/daftar-qc', { 
            dataQC: result.rows || [], 
            bulanIni, 
            user: req.session 
        });
    } catch (err) {
        console.error("🔥 Error Daftar QC:", err.message);
        res.status(500).send("Gagal memuat log QC.");
    }
});

// Route untuk Hapus Item Log QC
app.get('/hapus-qc-log/:id', isAdmin, async (req, res) => {
    try {
        await db.query("DELETE FROM hasil_qc WHERE id = $1 AND tenant_id = $2", [req.params.id, req.session.tenantId]);
        res.redirect('/daftar-qc');
    } catch (err) {
        res.status(500).send("Gagal hapus log QC.");
    }
});

app.post('/update-qc-cepat', isAdmin, async (req, res) => {
    const { detail_id, jumlah_qc_baru } = req.body;
    const tId = req.session.tenantId;
    const uId = req.session.userId;

    try {
        await db.query("BEGIN");

        // 1. Hapus riwayat QC lama khusus untuk desain ini saja
        await db.query("DELETE FROM hasil_qc WHERE detail_id = $1 AND tenant_id = $2", [detail_id, tId]);

        // 2. Masukkan angka baru sebagai total yang valid
        if (parseInt(jumlah_qc_baru) > 0) {
            await db.query(
                "INSERT INTO hasil_qc (tenant_id, detail_id, user_id, jumlah_qc, tanggal) VALUES ($1, $2, $3, $4, CURRENT_DATE)",
                [tId, detail_id, uId, parseInt(jumlah_qc_baru)]
            );
        }

        await db.query("COMMIT");
        res.redirect('/po-data-v2'); // Balik lagi ke halaman manajemen

    } catch (err) {
        await db.query("ROLLBACK").catch(() => {});
        console.error("🔥 Error Update QC Cepat:", err.message);
        res.status(500).send("Gagal memperbarui data QC.");
    }
});

app.post('/update-qc-bulk', isAdmin, async (req, res) => {
    const { data } = req.body;
    const tId = req.session.tenantId;
    const uId = req.session.userId;

    try {
        await db.query("BEGIN");
        for (const item of data) {
            // Hapus log QC lama untuk item ini agar totalnya menjadi angka baru yang diinput
            await db.query("DELETE FROM hasil_qc WHERE detail_id = $1 AND tenant_id = $2", [item.detail_id, tId]);
            
            // Simpan angka baru sebagai log koreksi Admin
            if (parseInt(item.jumlah) > 0) {
                await db.query(
                    "INSERT INTO hasil_qc (tenant_id, detail_id, user_id, jumlah_qc, tanggal) VALUES ($1, $2, $3, $4, CURRENT_DATE)",
                    [tId, item.detail_id, uId, parseInt(item.jumlah)]
                );
            }
        }
        await db.query("COMMIT");
        res.sendStatus(200);
    } catch (err) {
        await db.query("ROLLBACK").catch(() => {});
        console.error("🔥 Error Update QC Bulk:", err.message);
        res.status(500).send("Error");
    }
});

// Endpoint API untuk Detail PO (Sudah disesuaikan dengan kolom 'jumlah')
app.get('/api/po-details/:poId', async (req, res) => {
    // Pastikan user sudah login (sesuaikan dengan sistem session Anda)
    if (!req.session.userId && !req.session.user) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    const poId = req.params.poId;
    const tId = req.session.tenantId || (req.session.user ? req.session.user.tenant_id : null);

    try {
        const sql = `
            SELECT 
                d.*, 
                (SELECT COALESCE(SUM(h.jumlah_setor), 0) FROM hasil_kerja h WHERE h.detail_id = d.id) as total_produksi,
                (SELECT COALESCE(SUM(q.jumlah_qc), 0) FROM hasil_qc q WHERE q.detail_id = d.id) as total_qc,
                -- Perhitungan sisa menggunakan kolom 'd.jumlah' yang benar sesuai po-data-v2
                (d.jumlah - (SELECT COALESCE(SUM(h.jumlah_setor), 0) FROM hasil_kerja h WHERE h.detail_id = d.id)) as sisa
            FROM po_detail d
            JOIN po_utama u ON d.po_id = u.id
            WHERE d.po_id = $1 AND u.tenant_id = $2
            ORDER BY d.id ASC
        `;
        const result = await db.query(sql, [poId, tId]);
        res.json(result.rows);
    } catch (err) {
        console.error("🔥 Error api po-details:", err.message);
        res.status(500).json({ error: 'Gagal memuat detail' });
    }
});

app.post('/simpan-kerja', async (req, res) => {
    if (!req.session.userId) return res.redirect('/');
    
    // Tangkap data jam_reguler dan jam_lembur baru dari body request
    const { tanggal, shift, po_id, detail_id, jumlah_setor, mesin_id, jam_reguler, jam_lembur } = req.body;
    const userId = req.session.userId;
    const tId = req.session.tenantId;

    // Validasi input dasar
    if (!jumlah_setor || parseInt(jumlah_setor) <= 0) {
        return res.send("<script>alert('Jumlah setoran harus lebih dari 0!'); window.history.back();</script>");
    }

    try {
        // 1. Simpan Hasil Kerja + Data Jam Absensi Terintegrasi
        const sqlInsert = `
            INSERT INTO hasil_kerja (tenant_id, operator_id, po_id, detail_id, mesin_id, tanggal, shift, jumlah_setor, jam_reguler, jam_lembur) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        `;
        
        // Konversi string ke float desimal agar mendukung pecahan jam kerja (misal 7.5 jam)
        const parsedJamReguler = parseFloat(jam_reguler) || 0;
        const parsedJamLembur = parseFloat(jam_lembur) || 0;

        await db.query(sqlInsert, [
            tId, 
            userId, 
            po_id, 
            detail_id, 
            mesin_id, 
            tanggal, 
            shift, 
            parseInt(jumlah_setor), 
            parsedJamReguler, 
            parsedJamLembur
        ]);

        // 2. LOGIKA MONITORING & AUTO-QC (Menggunakan standar db.query untuk PostgreSQL)
        const sqlCheck = `
            SELECT 
                (SELECT SUM(jumlah) FROM po_detail WHERE po_id = $1) as target_total,
                (SELECT SUM(jumlah_setor) FROM hasil_kerja WHERE po_id = $1) as realisasi_total
        `;
        const checkResult = await db.query(sqlCheck, [po_id]);
        const check = checkResult.rows[0];
        
        if (check && parseFloat(check.realisasi_total) >= parseFloat(check.target_total)) {
            await db.query("UPDATE po_utama SET status = 'QC' WHERE id = $1 AND tenant_id = $2", [po_id, tId]);
        }

        res.redirect('/operator?success=true');
    } catch (err) {
        console.error("🔥 Error Simpan Kerja:", err.message);
        res.status(500).send("Gagal menyimpan data. Pastikan semua field terisi dengan benar.");
    }
});

app.get('/hasil-saya', isAuth, async (req, res) => {
    if (!req.session.userId) return res.redirect('/');

    const userId = req.session.userId;
    const tId = req.session.tenantId;
    const userName = req.session.nama_lengkap;
    const bulanDipilih = req.query.bulan || new Date().toISOString().slice(0, 7);

    const sql = `
        SELECT 
            h.id as log_id, 
            h.tanggal, 
            h.shift, 
            h.jumlah_setor,
            p.nama_po, 
            d.jenis_bordir, 
            d.nama_desain, 
            COALESCE(d.harga_operator, 0) as harga_operator
        FROM hasil_kerja h
        JOIN po_utama p ON h.po_id = p.id
        JOIN po_detail d ON h.detail_id = d.id
        WHERE h.operator_id = $1 
          AND h.tenant_id = $2
          AND CAST(h.tanggal AS TEXT) LIKE $3 || '%'
        ORDER BY h.tanggal DESC, h.id DESC
    `;

    try {
        const result = await db.query(sql, [userId, tId, bulanDipilih]);
        // BENTENG KEAMANAN: Memastikan formatnya pasti Array
        let rowsData = [];
        if (Array.isArray(result)) {
            rowsData = result;
        } else if (result && Array.isArray(result.rows)) {
            rowsData = result.rows;
        }

        const configResult = await db.query("SELECT * FROM settings WHERE tenant_id = $1", [tId]);
        let activeConfig = { target_bonus: 0, nominal_bonus_dasar: 0, kelipatan_bonus: 100000, nominal_bonus_lipat: 0 };
        
        if (Array.isArray(configResult) && configResult.length > 0) {
            activeConfig = configResult[0];
        } else if (configResult && Array.isArray(configResult.rows) && configResult.rows.length > 0) {
            activeConfig = configResult.rows[0];
        }

        res.render('hasil-kerja-operator', { 
            rows: rowsData, 
            filterBulan: bulanDipilih,
            userName: userName,
            config: activeConfig,
            user: req.session,
            access: { isInternal: (tId === 1 || tId === 100) }
        });

    } catch (err) {
        console.error("🔥 Gagal memuat rekap operator:", err.message);
        res.status(500).send("Terjadi kesalahan saat memuat rekap kerja. Hubungi Developer.");
    }
});

app.get('/input-kerja-admin', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;

    try {
        // 1. Ambil PO Produksi, ATAU PO Parsial CMT (Menggunakan logika qty_internal)
        const sqlActivePOs = `
            SELECT DISTINCT u.id, u.nama_po 
            FROM po_utama u
            JOIN po_detail d ON u.id = d.po_id
            WHERE u.tenant_id = $1 
            AND u.status IN ('Produksi', 'DP/Cicil', 'CMT', 'Parsial CMT') 
            AND COALESCE(d.qty_internal, d.jumlah) > 0
            ORDER BY u.id DESC
        `;
                
        // Perbaikan: Gunakan db.query dan ambil .rows untuk PostgreSQL
        const activePosRes = await db.query(sqlActivePOs, [tId]);
        const active_pos = activePosRes.rows;

        // 2. Ambil Daftar Mesin
        const mesinRes = await db.query("SELECT id, nama_mesin FROM mesin WHERE tenant_id = $1 ORDER BY id ASC", [tId]);
        const daftarMesin = mesinRes.rows;

        // 3. Ambil Daftar User ber-role Operator
        const sqlOperator = `
            SELECT id, nama_lengkap 
            FROM users 
            WHERE tenant_id = $1 
              AND role ILIKE 'operator' 
              AND (status != 'resign' OR status IS NULL)
            ORDER BY nama_lengkap ASC
        `;
        const operatorRes = await db.query(sqlOperator, [tId]);
        const daftarOperator = operatorRes.rows;

        // 4. Ambil Setting Toko
        const configRes = await db.query("SELECT * FROM settings WHERE tenant_id = $1", [tId]);
        const config = configRes.rows[0] || { nama_perusahaan: "Tatriz" };

        res.render('input-kerja-admin', {
            active_pos: active_pos || [],
            daftarMesin: daftarMesin || [],
            daftarOperator: daftarOperator || [], 
            config: config,
            kurangnya: 0, 
            user: req.session
        });

    } catch (err) {
        console.error("🔥 Error Load Input Kerja Admin:", err.message);
        res.status(500).send("Terjadi kesalahan pada server.");
    }
});

app.post('/admin/simpan-kerja', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const { 
        user_id_manual, tanggal, shift, po_id, 
        detail_id, jumlah_setor, mesin_id 
    } = req.body;

    let targetUserId = user_id_manual ? parseInt(user_id_manual) : req.session.userId;
    const finalJumlahSetor = parseInt(jumlah_setor) || 0;

    try {
        await db.query("BEGIN");

        // 3. Simpan ke Tabel hasil_kerja
        const sqlInsert = `
            INSERT INTO hasil_kerja 
            (tenant_id, operator_id, po_id, detail_id, mesin_id, tanggal, shift, jumlah_setor) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`;
        
        await db.query(sqlInsert, [
            tId, 
            targetUserId, 
            parseInt(po_id), 
            parseInt(detail_id), 
            parseInt(mesin_id), 
            tanggal, 
            shift, 
            finalJumlahSetor
        ]);

        // 4. AUTO-UPDATE STATUS KE QC JIKA TARGET INTERNAL TERCAPAI
        // 🌟 PERBAIKAN: Gunakan qty_internal sebagai target, BUKAN d.jumlah
        const sqlCheck = `
            SELECT 
                (SELECT SUM(
                    CASE 
                        WHEN qty_internal = 0 AND qty_cmt = 0 THEN jumlah 
                        ELSE qty_internal 
                    END
                ) FROM po_detail WHERE po_id = $1) as target,
                (SELECT COALESCE(SUM(jumlah_setor), 0) FROM hasil_kerja WHERE po_id = $1) as realisasi
        `;
        // Gunakan db.query dan .rows[0]
        const checkRes = await db.query(sqlCheck, [parseInt(po_id)]);
        const row = checkRes.rows[0];

        if (row && parseFloat(row.realisasi) >= parseFloat(row.target)) {
            // Hanya update jika status saat ini bukan CMT atau Parsial CMT yang belum selesai,
            // untuk lebih amannya, biarkan operator/admin yang merubah manual ke QC jika ada barang CMT.
            // Tapi jika ingin paksa Auto-QC, kodenya sbb:
            await db.query("UPDATE po_utama SET status = 'QC' WHERE id = $1 AND status NOT IN ('Lunas', 'Clear')", [parseInt(po_id)]);
        }

        await db.query("COMMIT");

        if (req.session.role === 'admin') {
            res.send("<script>window.location='/input-kerja-admin';</script>");
        } else {
            res.redirect('/hasil-saya');
        }

    } catch (err) {
        await db.query("ROLLBACK").catch(() => {});
        console.error("🔥 Error Simpan Kerja Admin:", err.message);
        res.status(500).send("Gagal menyimpan data: " + err.message);
    }
});

app.get('/daftar-produksi', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const bulanIni = req.query.bulan || new Date().toISOString().slice(0, 7);

    // Query 1: Mengambil data log produksi (Ditambahkan h.mesin_id)
    const sqlProduksi = `
        SELECT 
            h.id as "ID_PROD", 
            h.mesin_id as "MESIN_ID", -- Tambahan agar tahu ID mesin lama
            TO_CHAR(h.tanggal::DATE, 'YYYY-MM-DD') as "TANGGAL", 
            h.shift as "SHIFT", 
            u.nama_lengkap as "OP", 
            p.nama_po as "NAMA_PO", 
            p.customer as "PEMILIK", 
            d.nama_desain as "NAMA_BORDIR", 
            d.jenis_bordir as "JENIS_BORDIR", 
            d.jumlah as "TARGET_PO", 
            h.jumlah_setor as "JML", 
            COALESCE(d.harga_operator, 0) as "HARGA_PABRIK", 
            (h.jumlah_setor * COALESCE(d.harga_operator, 0)) as "TOTAL_H_PABRIK",
            (SELECT SUM(jumlah_setor) FROM hasil_kerja WHERE detail_id = h.detail_id) as "TOTAL_SDH_SETOR",
            COALESCE(m.nama_mesin, 'Mesin Utama') as "NAMA_MESIN"
        FROM hasil_kerja h
        JOIN users u ON h.operator_id = u.id
        JOIN po_utama p ON h.po_id = p.id
        JOIN po_detail d ON h.detail_id = d.id
        LEFT JOIN mesin m ON h.mesin_id = m.id
        WHERE TO_CHAR(h.tanggal::DATE, 'YYYY-MM') = $1 AND h.tenant_id = $2
        ORDER BY h.tanggal DESC, h.id DESC
    `;

    // Query 2: Mengambil semua daftar mesin untuk dropdown modal edit
    const sqlMesin = `SELECT id, nama_mesin FROM mesin WHERE tenant_id = $1 ORDER BY nama_mesin ASC`;

    try {
        // Jalankan kedua query secara paralel
        const [resProduksi, resMesin] = await Promise.all([
            db.query(sqlProduksi, [bulanIni, tId]),
            db.query(sqlMesin, [tId])
        ]);
        
        res.render('admin/daftar-produksi', { 
            dataProduksi: resProduksi.rows || [], 
            dataMesin: resMesin.rows || [], // Kirim data mesin ke EJS
            bulanIni: bulanIni,
            user: req.session 
        });
    } catch (err) {
        console.error("🔥 Error Daftar Produksi:", err.message);
        res.status(500).send("Gagal memuat log produksi: " + err.message);
    }
});

// --- RUTE UPDATE STATUS PO (CEPAT DARI TABEL) ---
app.post('/update-status/:id', isAdmin, async (req, res) => {
    const poId = req.params.id;
    const tId = req.session.tenantId;
    const { status_baru } = req.body;

    try {
        // Update status di po_utama berdasarkan ID dan Tenant
        const sql = `UPDATE po_utama SET status = $1 WHERE id = $2 AND tenant_id = $3`;
        await db.query(sql, [status_baru, poId, tId]);

        // Opsional: Anda bisa menambahkan log atau pesan sukses
        res.redirect('/po-data-v2');
    } catch (err) {
        console.error("🔥 Error Update Status Cepat:", err.message);
        res.status(500).send("Gagal memperbarui status: " + err.message);
    }
});

app.post('/update-produksi', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const { 
        id_prod, tanggal, op, shift, 
        nama_po, nama_bordir, jenis_bordir, 
        jumlah, harga 
    } = req.body;

    try {
        // 1. Ambil relasi ID tabel induk
        const row = await db.get("SELECT po_id, detail_id FROM hasil_kerja WHERE id = $1 AND tenant_id = $2", [id_prod, tId]);
        
        if (!row) return res.status(404).send("Data tidak ditemukan.");

        const poId = row.po_id;
        const detailId = row.detail_id;

        // 2. Jalankan rangkaian update dalam satu blok try
        // Update PO Utama
        await db.query("UPDATE po_utama SET nama_po = $1 WHERE id = $2 AND tenant_id = $3", [nama_po, poId, tId]);
        
        // Update PO Detail (Nama Desain & Harga)
        await db.query("UPDATE po_detail SET nama_desain = $1, jenis_bordir = $2, harga_operator = $3 WHERE id = $4", 
            [nama_bordir, jenis_bordir, parseFloat(harga), detailId]);

        // Update Log Hasil Kerja (Tanggal, Shift, Jumlah)
        await db.query("UPDATE hasil_kerja SET tanggal = $1, shift = $2, jumlah_setor = $3 WHERE id = $4 AND tenant_id = $5", 
            [tanggal, shift, parseInt(jumlah), id_prod, tId]);

        res.redirect('/daftar-produksi'); 

    } catch (err) {
        console.error("🔥 Gagal Update Produksi:", err.message);
        res.status(500).send("Gagal memperbarui data.");
    }
});

app.get('/hapus-produksi/:id', isAdmin, async (req, res) => {
    const idProd = req.params.id;
    const tId = req.session.tenantId;

    try {
        await db.query("DELETE FROM hasil_kerja WHERE id = $1 AND tenant_id = $2", [idProd, tId]);
        res.redirect('/daftar-produksi');
    } catch (err) {
        console.error("🔥 Gagal Hapus Produksi:", err.message);
        res.status(500).send("Gagal menghapus data.");
    }
});

app.get('/laporan-produksi', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;

    try {
        // 1. Query Ringkasan Progres per Desain
        // MODIFIKASI: Filter diperketat hanya untuk status Produksi, QC, dan DP/Cicil
        const sqlRingkasan = `
            SELECT 
                d.id as detail_id, 
                p.nama_po, 
                d.nama_desain, 
                d.jenis_bordir, 
                d.jumlah as target_po,
                SUM(COALESCE(h.jumlah_setor, 0)) as total_produksi
            FROM po_detail d
            JOIN po_utama p ON d.po_id = p.id
            LEFT JOIN hasil_kerja h ON d.id = h.detail_id
            WHERE p.tenant_id = $1 
              AND p.status IN ('Produksi', 'QC', 'DP/Cicil') 
            GROUP BY d.id, p.nama_po, d.nama_desain, d.jenis_bordir, d.jumlah, p.tanggal
            ORDER BY p.tanggal DESC, d.id DESC
        `;

        // 2. Query Detail Log (Tetap sama)
        const sqlLogs = `
            SELECT h.*, u.nama_lengkap 
            FROM hasil_kerja h
            JOIN users u ON h.operator_id = u.id
            WHERE h.tenant_id = $1
            ORDER BY h.tanggal DESC, h.id DESC
        `;

        const [ringkasan, detailLog] = await Promise.all([
            db.all(sqlRingkasan, [tId]),
            db.all(sqlLogs, [tId])
        ]);

        res.render('admin/laporan-produksi', { 
            ringkasan: ringkasan || [], 
            detailLog: detailLog || [] 
        });

    } catch (err) {
        console.error("🔥 Error Monitor Produksi:", err.message);
        res.status(500).send("Gagal memuat monitor produksi.");
    }
});

app.post('/admin/update-koreksi-produksi', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const { 
        log_id, 
        tanggal_baru, 
        shift_baru, 
        detail_id_baru, 
        jumlah_baru 
    } = req.body;

    try {
        const sql = `
            UPDATE hasil_kerja 
            SET tanggal = $1, 
                shift = $2, 
                detail_id = $3, 
                jumlah_setor = $4 
            WHERE id = $5 AND tenant_id = $6
        `;

        await db.query(sql, [
            tanggal_baru, 
            shift_baru, 
            parseInt(detail_id_baru), 
            parseInt(jumlah_baru), 
            parseInt(log_id), 
            tId
        ]);
        
        res.redirect('/laporan-produksi'); 
    } catch (err) {
        console.error("🔥 Gagal Koreksi Produksi:", err.message);
        res.status(500).send("Gagal menyimpan koreksi.");
    }
});

app.get('/admin/hapus-produksi/:id', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const logId = req.params.id;

    try {
        await db.query("DELETE FROM hasil_kerja WHERE id = $1 AND tenant_id = $2", [logId, tId]);
        res.redirect('/laporan-produksi');
    } catch (err) {
        console.error("🔥 Gagal Hapus Log:", err.message);
        res.status(500).send("Gagal menghapus log.");
    }
});

// --- 1. RUTE INPUT GAJI (Sudah Oke, cuma pastikan config terupdate) ---
app.get('/input-gaji', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const { tgl_awal, tgl_akhir } = req.query;
    const isInternal = (tId === 1 || tId === 100); 

    try {
        const configRes = await db.query("SELECT * FROM settings WHERE tenant_id = $1", [tId]);
        const activeConfig = configRes.rows[0] || { target_bonus: 0, jam_kerja_reguler: 8, pembagi_lembur: 4 };
        
        const JAM_REGULER_SISTEM = parseFloat(activeConfig.jam_kerja_reguler || 8);

        if (!tgl_awal || !tgl_akhir) {
            return res.render('admin/pilih-tanggal-gaji', { config: activeConfig, user: req.session });
        }

        // PERBAIKAN UTAMA: Menggunakan UNION ALL untuk menyatukan data Operator dan QC secara realtime
        const sql = `
            SELECT 
                u.id, u.nama_lengkap, u.gaji_pokok, u.role, 
                gabung.tanggal,
                SUM(gabung.nominal_borongan) as total_borongan_hari_ini,
                MAX(COALESCE(gabung.jam_reguler, 0)) as jam_reguler,
                MAX(COALESCE(gabung.jam_lembur, 0)) as jam_lembur
            FROM users u
            LEFT JOIN (
                -- Sumber A: Mengambil data dari laporan Operator
                SELECT 
                    operator_id as user_id, 
                    tanggal, 
                    jam_reguler, 
                    jam_lembur,
                    (CAST(jumlah_setor AS INT) * CAST(detail_harga AS NUMERIC)) as nominal_borongan
                FROM (
                    SELECT h.*, d.harga_operator as detail_harga 
                    FROM hasil_kerja h
                    LEFT JOIN po_detail d ON h.detail_id = d.id
                ) data_op
                WHERE tanggal BETWEEN $1 AND $2

                UNION ALL

                -- Sumber B: Mengambil data dari laporan QC
                SELECT 
                    user_id, 
                    tanggal, 
                    jam_reguler, 
                    jam_lembur,
                    0 as nominal_borongan -- Set 0 jika QC digaji harian/bukan borongan, atau sesuaikan rumusnya
                FROM hasil_qc
                WHERE tanggal BETWEEN $1 AND $2
            ) gabung ON u.id = gabung.user_id
            
            -- 🟢 PERUBAHAN DI SINI: Tambahkan filter status
            WHERE u.tenant_id = $3 
              AND LOWER(u.role) IN ('operator', 'qc')
              AND (u.status != 'resign' OR u.status IS NULL)
              
            GROUP BY u.id, u.nama_lengkap, u.gaji_pokok, u.role, gabung.tanggal
            ORDER BY u.nama_lengkap ASC, gabung.tanggal ASC
        `;

        const rowsRes = await db.query(sql, [tgl_awal, tgl_akhir, tId]);
        const rows = rowsRes.rows || [];
        const rekap = {};

        rows.forEach(row => {
            if (!rekap[row.id]) {
                rekap[row.id] = { 
                    id: row.id, nama: row.nama_lengkap, role: row.role, 
                    gp: parseFloat(row.gaji_pokok || 0), borongan: 0, bonus: 0, 
                    total_jam_reguler_biasa: 0, total_jam_lembur_biasa: 0, 
                    total_hari_lembur_minggu: 0, harian: {} 
                };
            }

            if (row.tanggal) {
                const tanggalObj = new Date(row.tanggal);
                const apakahHariMinggu = tanggalObj.getDay() === 0;

                const jamReg = parseFloat(row.jam_reguler || 0);
                const jamLem = parseFloat(row.jam_lembur || 0);

                if (apakahHariMinggu) {
                    if (jamReg > 0 || jamLem > 0) {
                        rekap[row.id].total_hari_lembur_minggu += 1; 
                    }
                } else {
                    rekap[row.id].total_jam_reguler_biasa += jamReg;
                    rekap[row.id].total_jam_lembur_biasa += jamLem;
                }

                const sub = parseFloat(row.total_borongan_hari_ini || 0);
                rekap[row.id].borongan += sub;
                rekap[row.id].harian[row.tanggal] = sub;
            }
        });

        // FORMAT DATA UNTUK KIRIM KE VIEW EJS
        Object.values(rekap).forEach(op => {
            const totalJamHariBiasa = op.total_jam_reguler_biasa + op.total_jam_lembur_biasa;
            
            const hariUtuh = Math.floor(totalJamHariBiasa / JAM_REGULER_SISTEM);
            const sisaJam = totalJamHariBiasa % JAM_REGULER_SISTEM;

            op.format_hari_kerja = sisaJam > 0 ? `${hariUtuh}.${sisaJam}` : `${hariUtuh}.0`;
            op.total_lembur_tampil = op.total_hari_lembur_minggu;

            if (isInternal) {
                Object.values(op.harian).forEach(totalHari => {
                    if (totalHari >= parseFloat(activeConfig.target_bonus)) {
                        let kelipatan = parseFloat(activeConfig.kelipatan_bonus) || 100000;
                        let bonusDasar = parseFloat(activeConfig.nominal_bonus_dasar) || 0;
                        let bonusLipat = Math.floor((totalHari - parseFloat(activeConfig.target_bonus)) / kelipatan) * (parseFloat(activeConfig.nominal_bonus_lipat) || 0);
                        op.bonus += (bonusDasar + bonusLipat);
                    }
                });
            }
        });

        res.render('admin/input-gaji', { 
            rekap, tgl_awal, tgl_akhir, config: activeConfig, user: req.session, isInternal 
        });

    } catch (err) {
        console.error("🔥 Error Input Gaji Dinamis:", err.message);
        res.status(500).send("Gagal memuat data gaji.");
    }
});

// A. RUTE UNTUK MENAMPILKAN LAYAR KIOSK
app.get('/kiosk-produksi', async (req, res) => {
    // 🌟 VALIDASI KEAMANAN BARU
    if (!req.session.tenantId) return res.redirect('/');
    // Hanya izinkan jika yang buka adalah Admin ATAU mesin yang sedang dalam mode Kiosk
    if (req.session.role !== 'admin' && req.session.role !== 'kiosk') {
        return res.redirect('/'); // Tolak jika operator biasa coba buka URL ini dari HP pribadi
    }
    
    const tId = req.session.tenantId;
    
    try {
        const configRes = await db.query("SELECT logo_path, nama_perusahaan, target_omzet_harian FROM settings WHERE tenant_id = $1", [tId]);
        const config = configRes.rows[0] || { logo_path: '', nama_perusahaan: 'Perusahaan', target_omzet_harian: 1000000 };

        // 1. QUERY PO UTAMA (Sama Persis dengan po-data-v2)
        const sqlOrders = `
            SELECT 
                u.*, 
                (SELECT COALESCE(SUM(jumlah), 0) FROM po_detail WHERE po_id = u.id) as qty_tampil,
                (SELECT COALESCE(SUM(jumlah_setor), 0) FROM hasil_kerja WHERE po_id = u.id) as total_setor,
                
                EXISTS (
                    SELECT 1 FROM po_detail d2
                    LEFT JOIN hasil_kerja h2 ON d2.id = h2.detail_id
                    WHERE d2.po_id = u.id
                    GROUP BY d2.id, d2.jumlah
                    HAVING SUM(COALESCE(h2.jumlah_setor, 0)) > d2.jumlah
                ) as is_over,
                
                EXISTS (
                    SELECT 1 FROM po_detail d2
                    LEFT JOIN hasil_kerja h2 ON d2.id = h2.detail_id
                    WHERE d2.po_id = u.id
                    GROUP BY d2.id, d2.jumlah
                    HAVING SUM(COALESCE(h2.jumlah_setor, 0)) > 0 
                    AND SUM(COALESCE(h2.jumlah_setor, 0)) < d2.jumlah
                ) as is_under,
                
                EXISTS (
                    SELECT 1 FROM po_detail d2
                    LEFT JOIN hasil_kerja h2 ON d2.id = h2.detail_id
                    WHERE d2.po_id = u.id
                    GROUP BY d2.id, d2.jumlah
                    HAVING SUM(COALESCE(h2.jumlah_setor, 0)) = 0
                ) as is_empty

            FROM po_utama u 
            WHERE u.tenant_id = $1 AND u.status IN ('Antri', 'Produksi')
            ORDER BY 
                COALESCE(u.urutan_prioritas, 9999) ASC,
                CASE WHEN u.status = 'Produksi' THEN 1 ELSE 2 END,
                u.tanggal DESC
        `;
        const poRes = await db.query(sqlOrders, [tId]);

        // 2. QUERY DETAIL (Sama Persis dengan po-data-v2)
        const sqlDetails = `
            SELECT 
                d.*, 
                (SELECT COALESCE(SUM(h.jumlah_setor), 0) FROM hasil_kerja h WHERE h.detail_id = d.id) as total_produksi
            FROM po_detail d
            JOIN po_utama u ON d.po_id = u.id
            WHERE u.tenant_id = $1 AND u.status IN ('Antri', 'Produksi')
            ORDER BY d.id ASC
        `;
        const detailRes = await db.query(sqlDetails, [tId]);

        // 3. QUERY KARYAWAN
        const userRes = await db.query(`
            SELECT id, nama_lengkap, username 
            FROM users 
            WHERE tenant_id = $1 AND role IN ('operator', 'qc')
            ORDER BY nama_lengkap ASC
        `, [tId]);

        // LEMPAR SEMUA DATA KE EJS
        res.render('kiosk-produksi', { 
            orders: poRes.rows,
            details: detailRes.rows,
            karyawan: userRes.rows,
            config: config
        });
    } catch (err) {
        console.error("🔥 Error Load Kiosk:", err.message);
        res.status(500).send("Gagal memuat Kiosk Produksi: " + err.message);
    }
});

// --- RUTE KHUSUS KIOSK INPUT (TERPISAH DARI ADMIN) ---

// 1. Middleware khusus pengecekan sesi Kiosk
const isKioskSession = (req, res, next) => {
    // Izinkan jika dia admin ATAU sedang dalam mode kiosk yang sah
    if (req.session.userId && (req.session.role === 'admin' || req.session.role === 'kiosk' || req.session.isKioskMode)) {
        return next();
    }
    res.redirect('/kiosk-produksi');
};

// 2. Halaman Form Input khusus Kiosk
app.get('/kiosk-input-kerja', isKioskSession, async (req, res) => {
    const tId = req.session.tenantId;
    const prePoId = req.query.po_id || null;
    const preDetailId = req.query.detail_id || null;

    try {
        // Ambil daftar PO aktif
        const activePosRes = await db.query(`
            SELECT DISTINCT u.id, u.nama_po, u.customer, u.tanggal
            FROM po_utama u
            JOIN po_detail d ON u.id = d.po_id
            WHERE u.tenant_id = $1 
            AND u.status IN ('Produksi', 'DP/Cicil', 'CMT', 'Parsial CMT') 
            AND (d.qty_internal > 0 OR (d.qty_internal = 0 AND d.qty_cmt = 0 AND d.jumlah > 0))
            ORDER BY u.id DESC
        `, [tId]);

        // Ambil daftar mesin
        const mesinRes = await db.query("SELECT id, nama_mesin FROM mesin WHERE tenant_id = \$1 ORDER BY id ASC", [tId]);

        // Ambil daftar operator (untuk dipilih siapa yang mengerjakan)
        const operatorRes = await db.query(`
            SELECT id, nama_lengkap FROM users 
            WHERE tenant_id = $1 AND role ILIKE 'operator' AND (status != 'resign' OR status IS NULL)
            ORDER BY nama_lengkap ASC
        `, [tId]);

        const configRes = await db.query("SELECT * FROM settings WHERE tenant_id = \$1", [tId]);

        res.render('admin/kiosk-input-form', {
            active_pos: activePosRes.rows || [],
            daftarMesin: mesinRes.rows || [],
            daftarOperator: operatorRes.rows || [],
            config: configRes.rows[0] || {},
            prePoId,
            preDetailId,
            user: req.session
        });

    } catch (err) {
        console.error("🔥 Error Kiosk Input Form:", err.message);
        res.status(500).send("Gagal memuat form kiosk.");
    }
});

// 3. Proses Simpan Khusus Kiosk (Otomatis kembali ke /kiosk-produksi setelah simpan)
app.post('/kiosk-simpan-kerja', isKioskSession, async (req, res) => {
    const tId = req.session.tenantId;
    const { user_id_manual, tanggal, shift, po_id, detail_id, jumlah_setor, mesin_id } = req.body;

    let targetUserId = user_id_manual ? parseInt(user_id_manual) : req.session.userId;
    const finalJumlahSetor = parseInt(jumlah_setor) || 0;

    try {
        await db.query("BEGIN");

        const sqlInsert = `
            INSERT INTO hasil_kerja 
            (tenant_id, operator_id, po_id, detail_id, mesin_id, tanggal, shift, jumlah_setor) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`;
        
        await db.query(sqlInsert, [
            tId, targetUserId, parseInt(po_id), parseInt(detail_id), 
            parseInt(mesin_id), tanggal, shift, finalJumlahSetor
        ]);

        // Cek Auto-QC jika target tercapai
        const sqlCheck = `
            SELECT 
                (SELECT SUM(CASE WHEN qty_internal = 0 AND qty_cmt = 0 THEN jumlah ELSE qty_internal END) FROM po_detail WHERE po_id = $1) as target,
                (SELECT COALESCE(SUM(jumlah_setor), 0) FROM hasil_kerja WHERE po_id = $1) as realisasi
        `;
        const checkRes = await db.query(sqlCheck, [parseInt(po_id)]);
        const row = checkRes.rows[0];

        if (row && parseFloat(row.realisasi) >= parseFloat(row.target)) {
            await db.query("UPDATE po_utama SET status = 'QC' WHERE id = \$1 AND status NOT IN ('Lunas', 'Clear')", [parseInt(po_id)]);
        }

        await db.query("COMMIT");

        // Setelah sukses, arahkan kembali ke layar utama Kiosk!
        res.redirect('/kiosk-produksi');

    } catch (err) {
        await db.query("ROLLBACK").catch(() => {});
        console.error("🔥 Error Kiosk Simpan Kerja:", err.message);
        res.status(500).send("Gagal menyimpan data: " + err.message);
    }
});

// B. RUTE UNTUK MEMPROSES LOGIN DARI POPUP KIOSK
app.post('/login-kiosk', async (req, res) => {
    const { user_id, password, po_id, detail_id } = req.body;

    try {
        // 1. Cari Karyawan berdasarkan ID yang dipilih di Dropdown
        const result = await db.query("SELECT * FROM users WHERE id = $1", [user_id]);
        
        if (result.rows.length === 0) {
            return res.send("<script>alert('Karyawan tidak ditemukan'); window.history.back();</script>");
        }

        const loggedInUser = result.rows[0];

        // 2. Verifikasi Password
        const isPasswordValid = await bcrypt.compare(password, loggedInUser.password);
        if (!isPasswordValid) {
            return res.send("<script>alert('Password Salah! Silakan coba lagi.'); window.history.back();</script>");
        }

        // 3. Login Sukses -> Set Session
        req.session.userId = loggedInUser.id;
        req.session.username = loggedInUser.username;
        req.session.nama_lengkap = loggedInUser.nama_lengkap;
        req.session.role = loggedInUser.role;
        req.session.tenantId = loggedInUser.tenant_id;
        req.session.isKioskMode = true;

        req.session.save((err) => {
            if (err) throw err;
            
            // LEMPAR po_id DAN detail_id KE URL
            const targetUrl = (loggedInUser.role === 'qc' || loggedInUser.role === 'QC') ? '/qc-input' : '/operator';
            res.redirect(`${targetUrl}?po_id=${po_id}&detail_id=${detail_id}`);
        });

    } catch (err) {
        console.error("🔥 Kiosk Login Error:", err);
        res.send("<script>alert('Terjadi kesalahan sistem'); window.history.back();</script>");
    }
});

// RUTE KHUSUS LOGOUT MESIN KIOSK
app.get('/logout-kiosk', async (req, res) => {
    // 1. Hapus identitas personal karyawan
    req.session.userId = null;
    req.session.username = null;
    req.session.nama_lengkap = null;
    
    // 2. KUNCI MESIN! Ubah role menjadi 'kiosk' agar tidak bisa akses dashboard admin
    req.session.role = 'kiosk';
    
    // 3. Tenant ID tetap dibiarkan hidup agar data PO perusahaan tetap bisa ditarik
    req.session.save((err) => {
        if (err) console.error("Error logout kiosk:", err);
        // Lempar kembali ke layar standby
        res.redirect('/kiosk-produksi');
    });
});

// --- 2. PROSES CETAK SLIP (REVISI TOTAL - DENGAN ADJ MANUAL) ---
app.post('/proses-print-gaji', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const { tgl_awal, tgl_akhir, operator_ids, nama, gp, hari_kerja, lembur, bonus, adj_manual, kasbon } = req.body;

    try {
    const config = await db.get("SELECT * FROM settings WHERE tenant_id = $1", [tId]);
    
    const jamReguler = parseInt(config?.jam_kerja_reguler) || 8;
    const pembagiLembur = parseInt(config?.pembagi_lembur) || 4;

    // 🔴 TAMBAHAN: Tangkap parameter mode cetak dari URL (?mode=thermal)
    const printMode = req.query.mode || 'standard';

    const toArray = (val) => Array.isArray(val) ? val : [val];
    
    const ids = toArray(operator_ids);
    const nmList = toArray(nama);
    const gpList = toArray(gp);
    const hkList = toArray(hari_kerja);
    const lbList = toArray(lembur);
    const bnList = toArray(bonus);
    const adjList = toArray(adj_manual);
    const kbList = toArray(kasbon);

    let dataGaji = [];

    // 🔴 PERBAIKAN: Samakan rumus pengali Hari Minggu dengan frontend
    const pengaliHariMinggu = 1 + (1 / pembagiLembur);

    for (let i = 0; i < ids.length; i++) {
        let gajiPokok = Number(gpList[i]) || 0;
        let inputHK = String(hkList[i] || "0").replace(',', '.');
        let lemburHari = Number(lbList[i]) || 0; // Diganti namanya agar tidak bingung (ini satuan hari)
        let bonusTarget = Number(bnList[i]) || 0;
        let penyesuaian = Number(adjList[i]) || 0; 
        let totalKasbon = Number(kbList[i]) || 0;

        let hariFull = 0;
        let jamSisa = 0;

        if (inputHK.includes('.')) {
            let bagian = inputHK.split('.');
            hariFull = parseInt(bagian[0]) || 0;
            jamSisa = parseInt(bagian[1]) || 0;
        } else {
            hariFull = parseInt(inputHK) || 0;
        }

        let nominalHari = hariFull * gajiPokok;
        let nominalJamSisa = (gajiPokok / jamReguler) * jamSisa;
        
        // 🔴 PERBAIKAN RUMUS LEMBUR: Terapkan pengali hari minggu (GP x 125%)
        let nominalLembur = lemburHari * (pengaliHariMinggu * gajiPokok); 
        
        let totalFinal = nominalHari + nominalJamSisa + nominalLembur + bonusTarget + penyesuaian - totalKasbon;

        dataGaji.push({
            nama: nmList[i],
            gp: gajiPokok,
            hari_kerja_tampil: inputHK,
            hari_full: hariFull,
            jam_sisa: jamSisa,
            lembur: lemburHari, 
            nominal_lembur: nominalLembur, // Opsional: kirim juga nominal lemburnya untuk dicetak
            bonus_target: bonusTarget,
            adjustment: penyesuaian, 
            kasbon: totalKasbon,
            totalFinal: Math.round(totalFinal)
        });
    }

    // 🔴 TAMBAHAN: Arahkan ke template EJS yang berbeda berdasarkan tombol yang diklik
    const templateCetak = printMode === 'thermal' ? 'admin/cetak-slip-thermal' : 'admin/cetak-slip';

    res.render(templateCetak, { 
        dataGaji, 
        tgl_awal, 
        tgl_akhir, 
        config: config || { nama_perusahaan: "Tatriz" }, 
        user: req.session 
    });

    } catch (err) {
        console.error("🔥 Error Proses Slip:", err.message);
        res.status(500).send("Gagal memproses cetak slip.");
    }
});

app.get('/cetak-nota/:id', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const poId = req.params.id;
    const mode = req.query.mode || 'standard'; // TANGKAP MODE DI SINI

    try {
        // 1. Ambil Pengaturan Toko
        const configRes = await db.query("SELECT * FROM settings WHERE tenant_id = $1", [tId]);
        const config = configRes.rows[0] || { 
            nama_perusahaan: "Tatriz System", 
            alamat: "Alamat belum diatur", 
            no_hp: "-", 
            logo_path: "default-logo.png" 
        };

        // 2. Query PO
        const sqlPO = `
            SELECT p.*, 
            (SELECT SUM(jumlah) FROM arus_kas WHERE po_id = p.id AND jenis = 'PEMASUKAN') as total_bayar 
            FROM po_utama p 
            WHERE p.id = $1 AND p.tenant_id = $2
        `;

        const poRes = await db.query(sqlPO, [poId, tId]);
        const po = poRes.rows[0];

        if (!po) {
            return res.status(404).send("<script>alert('Data PO tidak ditemukan!'); window.close();</script>");
        }

        // 3. Ambil Detail PO
        const detailsRes = await db.query("SELECT * FROM po_detail WHERE po_id = $1", [poId]);
        const details = detailsRes.rows;

        // 4. Render ke halaman nota (Kirim variabel mode)
        res.render('cetak-nota', { 
            po, 
            details, 
            config,
            mode, // PASTIKAN MODE DIKIRIM KE EJS
            tgl_sekarang: new Date().toLocaleDateString('id-ID')
        });

    } catch (err) {
        console.error("Kesalahan SQL Cetak Nota:", err.message);
        res.status(500).send("Gagal memproses nota: " + err.message);
    }
});

app.get('/cetak-nota-rinci/:id', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const poId = req.params.id;

    try {
        // 1. Ambil data Pengaturan (Config)
        const configRes = await db.query("SELECT * FROM settings WHERE tenant_id = $1", [tId]);
        const config = configRes.rows[0] || { 
            nama_perusahaan: "Tatriz System", 
            alamat: "-", 
            no_hp: "-", 
            logo_path: "default.png" 
        };

        // 2. Ambil data Header PO + Total Bayar (Gunakan $1, $2 untuk PostgreSQL)
        const sqlPo = `
            SELECT p.*, 
            (SELECT SUM(jumlah) FROM arus_kas WHERE po_id = p.id AND tenant_id = $1 AND jenis = 'PEMASUKAN') as total_bayar
            FROM po_utama p 
            WHERE p.id = $2 AND p.tenant_id = $3
        `;

        const poRes = await db.query(sqlPo, [tId, poId, tId]);
        const po = poRes.rows[0];

        if (!po) return res.status(404).send("Nota tidak ditemukan.");

        // 3. Ambil detail item bordir
        const sqlDetails = `SELECT * FROM po_detail WHERE po_id = $1`;
        const detailsRes = await db.query(sqlDetails, [poId]);

        // 4. Render ke halaman (Pastikan nama file cetak-nota-rinci.ejs)
        res.render('cetak-nota-rinci', { 
            po: po, 
            details: detailsRes.rows || [],
            config: config
        });

    } catch (err) {
        console.error("Error Cetak Nota Rinci:", err.message);
        res.status(500).send("Gagal memuat nota rinci.");
    }
});

// --- RUTE NOTA MANUAL ---
app.get('/nota-manual', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;

    try {
        // Ambil config perusahaan agar logo dan alamat muncul di nota
        const config = await db.get("SELECT * FROM settings WHERE tenant_id = $1", [tId]);
        
        res.render('nota-manual', { 
            config: config || { nama_perusahaan: "Tatriz", logo_path: "default.png", alamat: "-" },
            user: req.session 
        });
    } catch (err) {
        console.error("🔥 Error Load Nota Manual:", err.message);
        res.status(500).send("Gagal memuat halaman nota.");
    }
});

// --- RUTE CETAK NOTA PER SURAT JALAN ---
app.get('/cetak-nota-vendor', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const sjId = req.query.sj_id; 

    try {
        const configRes = await db.query("SELECT * FROM settings WHERE tenant_id = $1", [tId]);
        const config = configRes.rows[0] || { nama_perusahaan: 'TATRIZ SYSTEM' };

        const sjRes = await db.query(
            "SELECT * FROM cmt_surat_jalan WHERE id = $1 AND tenant_id = $2",
            [sjId, tId]
        );
        const sj = sjRes.rows[0];

        if (!sj) return res.send("Data Surat Jalan tidak ditemukan.");

        const detailRes = await db.query(`
            SELECT d.*, det.nama_desain, det.jenis_bordir, p.nama_po
            FROM cmt_surat_jalan_detail d
            JOIN po_detail det ON d.po_detail_id = det.id
            JOIN po_utama p ON det.po_id = p.id
            WHERE d.sj_id = $1
        `, [sjId]);

        // Menggunakan file nota-vendor-sj.ejs sesuai kode awal Anda
        res.render('admin/nota-vendor-sj', {
            config,
            sj,
            items: detailRes.rows
        });

    } catch (err) {
        console.error(err);
        res.status(500).send("Gagal cetak nota");
    }
});


// PASTIKAN NAMA ROUTE SESUAI DENGAN YANG DIPANGGIL FUNGSI JS (cetak-nota-pilihan-vendor)
app.get('/cetak-nota-pilihan-vendor', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const idsString = req.query.ids; // Menangkap string "1,2,3" dari window.open

    if (!idsString) return res.send("Tidak ada data yang dipilih.");

    try {
        const configRes = await db.query("SELECT * FROM settings WHERE tenant_id = $1", [tId]);
        const config = configRes.rows[0] || { nama_perusahaan: 'TATRIZ' };

        // Mengubah string "1,2,3" menjadi array angka [1, 2, 3]
        const sjIds = idsString.split(',').map(id => parseInt(id));

        const sjRes = await db.query(`
            SELECT * FROM cmt_surat_jalan 
            WHERE id = ANY($1) AND tenant_id = $2
            ORDER BY nama_vendor ASC, tanggal_kirim ASC
        `, [sjIds, tId]);

        const sjs = sjRes.rows;
        if (sjs.length === 0) return res.send("Data tidak ditemukan.");

        const vendorName = sjs[0].nama_vendor;

        const detailRes = await db.query(`
            SELECT d.*, det.nama_desain, p.nama_po, sj.tanggal_kirim, sj.id as sj_id
            FROM cmt_surat_jalan_detail d
            JOIN cmt_surat_jalan sj ON d.sj_id = sj.id
            JOIN po_detail det ON d.po_detail_id = det.id
            JOIN po_utama p ON det.po_id = p.id
            WHERE d.sj_id = ANY($1)
        `, [sjIds]);

        res.render('admin/nota-gabungan-vendor', {
            config,
            vendorName: sjs.length > 1 ? vendorName + " (Multiple)" : vendorName,
            sjs,
            items: detailRes.rows
        });
    } catch (err) {
        console.error(err);
        res.status(500).send("Gagal mencetak nota pilihan.");
    }
});

app.get('/performa-operator', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const isInternal = (tId === 1 || tId === 100); // Logika Internal
    const bulanIni = req.query.bulan || new Date().toISOString().slice(0, 7);

    try {
        const configData = await db.get("SELECT target_bonus FROM settings WHERE tenant_id = $1", [tId]);
        const targetDinamis = parseFloat(configData?.target_bonus || 500000);

        // 🟢 PERUBAHAN DI SINI: Tambahkan (AND status != 'resign') atau (AND status = 'active') 
        // Saya asumsikan kita filter yang bukan resign. Jika ada null (karyawan lama), pakai klausa ini.
        const sqlOps = `
            SELECT id, nama_lengkap 
            FROM users 
            WHERE tenant_id = $1 
              AND role = 'operator' 
              AND (status != 'resign' OR status IS NULL)
            ORDER BY nama_lengkap ASC
        `;
        const opsRes = await db.query(sqlOps, [tId]);
        const operators = opsRes.rows;

        // Penyesuaian SQL: Jika bukan internal, harga_operator dipaksa mengikuti harga_customer
        const sqlData = `
            SELECT 
                TO_CHAR(h.tanggal::DATE, 'YYYY-MM-DD') as tgl_key, 
                h.operator_id, 
                SUM(h.jumlah_setor * ${isInternal ? 'd.harga_operator' : 'd.harga_customer'}) as upah_op,
                SUM(h.jumlah_setor * d.harga_customer) as omzet_cust
            FROM hasil_kerja h
            JOIN po_detail d ON h.detail_id = d.id
            WHERE TO_CHAR(h.tanggal::DATE, 'YYYY-MM') = $1 AND h.tenant_id = $2
            GROUP BY TO_CHAR(h.tanggal::DATE, 'YYYY-MM-DD'), h.operator_id
        `;
        const dataRes = await db.query(sqlData, [bulanIni, tId]);
        const records = dataRes.rows;

        const matriks = {};
        const performaOps = {};

        operators.forEach(op => {
            performaOps[op.id] = { nama: op.nama_lengkap, totalUpah: 0, kaliCapaiTarget: 0 };
        });

        records.forEach(r => {
            if (!matriks[r.tgl_key]) {
                matriks[r.tgl_key] = { total_omzet_cust: 0, total_upah_op: 0 };
            }
            
            // Karena operator yang resign tidak ada di array 'operators', 
            // pastikan kita hanya menghitung data upah jika operator tersebut masih aktif (ada di object performaOps)
            if (performaOps[r.operator_id]) {
                matriks[r.tgl_key][r.operator_id] = parseFloat(r.upah_op);
                matriks[r.tgl_key].total_upah_op += parseFloat(r.upah_op);
                
                performaOps[r.operator_id].totalUpah += parseFloat(r.upah_op);
                if (parseFloat(r.upah_op) >= targetDinamis) {
                    performaOps[r.operator_id].kaliCapaiTarget += 1;
                }
            }
            // Catatan: Omzet customer tetap dihitung secara global meski operatornya sudah resign
            matriks[r.tgl_key].total_omzet_cust += parseFloat(r.omzet_cust);
        });

        const [tahun, bulan] = bulanIni.split('-').map(Number);
        const jumlahHari = new Date(tahun, bulan, 0).getDate();

        res.render('admin/performa-operator', {
            bulanIni,
            operators,
            matriks,
            performaOps,
            jumlahHari,
            targetDinamis,
            // Tambahkan variabel akses untuk digunakan di EJS
            isInternal: isInternal 
        });

    } catch (err) {
        console.error("Error Performa Operator:", err.message);
        res.status(500).send("Gagal memuat data performa.");
    }
});

// 1. TAMPILAN UTAMA & MONITOR
app.get('/admin/data-cmt', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    try {
        const sql = `
            SELECT 
                d.id as detail_id, 
                p.id as po_id, 
                p.status,
                p.nama_po, 
                p.customer, 
                d.nama_desain, 
                d.jenis_bordir, 
                d.jumlah as total_order, 
                d.harga_cmt,
                (d.jumlah * d.harga_cmt) as total_biaya_po,
                (d.jumlah - COALESCE((SELECT SUM(qty_dikirim) FROM cmt_surat_jalan_detail WHERE po_detail_id = d.id),0) 
                        - COALESCE((SELECT SUM(jumlah_setor) FROM hasil_kerja WHERE detail_id = d.id),0)
                ) as sisa_gudang,
                COALESCE(
                    (SELECT json_agg(json_build_object(
                        'sj_id', sj.id, 
                        'sj_detail_id', sjd.id, 
                        'nama_vendor', sj.nama_vendor,
                        'qty', sjd.qty_dikirim, 
                        'status_sj', sj.status, 
                        'status_bayar', sj.status_pembayaran
                    )) FROM cmt_surat_jalan_detail sjd
                    JOIN cmt_surat_jalan sj ON sjd.sj_id = sj.id
                    WHERE sjd.po_detail_id = d.id), '[]'
                ) as list_vendor
            FROM po_detail d
            JOIN po_utama p ON d.po_id = p.id
            WHERE p.tenant_id = $1 
              AND (
                  p.status = 'CMT' 
                  OR 
                  -- Buka gerbang: Ambil semua PO yang pernah disentuh oleh vendor CMT (Baik Lunas maupun Belum)
                  EXISTS (
                      SELECT 1 FROM cmt_surat_jalan_detail sjd 
                      JOIN cmt_surat_jalan sj ON sj.id = sjd.sj_id 
                      WHERE sjd.po_detail_id = d.id
                  )
              )
            ORDER BY p.tanggal DESC
        `;
        const result = await db.query(sql, [tId]);
        
        // KUNCI PERBAIKAN: Kita tidak memfilter data di backend lagi. 
        // Semua data (Lunas & Belum) dikirim ke EJS, lalu JavaScript EJS yang akan membaginya ke dalam TAB.
        res.render('admin/data-cmt', { dataCMT: result.rows });
    } catch (err) {
        res.status(500).send("Error: " + err.message);
    }
});

// 2. PROSES KIRIM BARANG (Tombol +Kirim)
app.post('/admin/kirim-ke-vendor', isAdmin, async (req, res) => {
    const { detail_id, nama_vendor, qty_kirim, harga_cmt } = req.body;
    const tId = req.session.tenantId;

    try {
        await db.query("BEGIN");

        // Hitung total biaya (qty * harga cmt)
        const totalBiaya = parseInt(qty_kirim) * parseFloat(harga_cmt);

        // 1. Masukkan ke header Surat Jalan
        const sjRes = await db.query(
            "INSERT INTO cmt_surat_jalan (tenant_id, nama_vendor, total_biaya_vendor, status, status_pembayaran) VALUES ($1, $2, $3, 'PROSES', 'BELUM LUNAS') RETURNING id",
            [tId, nama_vendor, totalBiaya]
        );
        const sjId = sjRes.rows[0].id;

        // 2. Masukkan ke detail
        await db.query(
            "INSERT INTO cmt_surat_jalan_detail (sj_id, po_detail_id, qty_dikirim, harga_cmt_saat_ini) VALUES ($1, $2, $3, $4)",
            [sjId, detail_id, qty_kirim, harga_cmt]
        );

        await db.query("COMMIT");
        res.redirect('/admin/data-cmt');
    } catch (err) {
        if (db) await db.query("ROLLBACK");
        console.error("🔥 Error Kirim CMT:", err.message);
        res.status(500).send("Gagal kirim barang: " + err.message);
    }
});

// 3. TERIMA BARANG (Tombol TERIMA)
app.get('/admin/terima-barang/:sj_detail_id', isAdmin, async (req, res) => {
    const sjDetailId = req.params.sj_detail_id;
    const tId = req.session.tenantId;

    try {
        await db.query("BEGIN");
        
        // 1. Ambil ID Surat Jalan induknya berdasarkan detail yang diklik
        const det = await db.query(`
            SELECT sj_id 
            FROM cmt_surat_jalan_detail 
            WHERE id = $1`, [sjDetailId]);

        if (det.rows.length === 0) {
            throw new Error("Data pengiriman tidak ditemukan.");
        }

        const sjId = det.rows[0].sj_id;

        // 2. Update status Surat Jalan menjadi SELESAI
        // Ini menandakan barang sudah diterima kembali di gudang.
        // Status pembayaran tetap 'BELUM LUNAS' agar tidak hilang dari monitor.
        await db.query(`
            UPDATE cmt_surat_jalan 
            SET status = 'SELESAI' 
            WHERE id = $1 AND tenant_id = $2`, 
            [sjId, tId]
        );

        await db.query("COMMIT");
        
        // Kembali ke halaman monitor
        res.redirect('/admin/data-cmt');

    } catch (err) {
        if (db) await db.query("ROLLBACK");
        console.error("🔥 Error Terima CMT:", err.message);
        res.status(500).send("Gagal memproses penerimaan CMT: " + err.message);
    }
});

// 4. LUNASI (Tombol LUNASI)
app.get('/admin/bayar-vendor/:sj_id', isAdmin, async (req, res) => {
    try {
        await db.query("UPDATE cmt_surat_jalan SET status_pembayaran = 'LUNAS' WHERE id = $1", [req.params.sj_id]);
        res.redirect('/admin/data-cmt');
    } catch (err) {
        res.status(500).send(err.message);
    }
});

// --- RUTE BATALKAN / HAPUS PENGERJAAN VENDOR ---
app.get('/admin/hapus-sj-cmt/:id', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const sjId = req.params.id;

    try {
        await db.query("BEGIN");

        // 1. Cek dulu statusnya. Jika sudah SELESAI, tidak boleh dihapus (harus lewat retur/manual)
        const check = await db.query(
            "SELECT status FROM cmt_surat_jalan WHERE id = $1 AND tenant_id = $2", 
            [sjId, tId]
        );

        if (check.rows.length === 0) return res.send("Data tidak ditemukan");
        
        if (check.rows[0].status === 'SELESAI') {
            return res.send("<script>alert('Barang sudah diterima, tidak bisa dihapus. Silakan hubungi admin untuk koreksi stok.'); window.history.back();</script>");
        }

        // 2. Hapus data (Detail akan terhapus otomatis karena ON DELETE CASCADE)
        await db.query("DELETE FROM cmt_surat_jalan WHERE id = $1 AND tenant_id = $2", [sjId, tId]);

        await db.query("COMMIT");
        res.redirect('/admin/data-cmt');
    } catch (err) {
        if (db) await db.query("ROLLBACK");
        console.error(err);
        res.status(500).send("Gagal membatalkan pengerjaan.");
    }
});

app.post('/admin/edit-qty-vendor', isAdmin, async (req, res) => {
    const { detail_id, qty_kirim } = req.body; // detail_id di sini adalah sj_detail_id
    const tId = req.session.tenantId;

    try {
        await db.query("BEGIN");

        // 1. Ambil data lama untuk sinkronisasi harga & sj_id
        const oldData = await db.query(`
            SELECT sj_id, harga_cmt_saat_ini 
            FROM cmt_surat_jalan_detail 
            WHERE id = $1`, [detail_id]);
        
        if (oldData.rows.length === 0) throw new Error("Data tidak ditemukan");
        
        const { sj_id, harga_cmt_saat_ini } = oldData.rows[0];
        const newTotalBiaya = parseInt(qty_kirim) * parseFloat(harga_cmt_saat_ini);

        // 2. Update Qty di Detail
        await db.query(
            "UPDATE cmt_surat_jalan_detail SET qty_dikirim = $1 WHERE id = $2",
            [qty_kirim, detail_id]
        );

        // 3. Update Total Biaya di Header (Surat Jalan)
        // Catatan: Jika 1 SJ bisa berisi banyak PO, gunakan SUM. 
        // Jika 1 SJ pasti 1 PO, update langsung seperti ini:
        await db.query(
            "UPDATE cmt_surat_jalan SET total_biaya_vendor = $1 WHERE id = $2 AND tenant_id = $3",
            [newTotalBiaya, sj_id, tId]
        );

        await db.query("COMMIT");
        res.redirect('/admin/data-cmt');
    } catch (err) {
        if (db) await db.query("ROLLBACK");
        console.error("🔥 Error Edit Qty CMT:", err.message);
        res.status(500).send("Gagal update jumlah: " + err.message);
    }
});

// 1. API UNTUK DETEKSI STATUS KIRIMAN PO (DIPANGGIL OLEH POPUP FRONTEND)
app.get('/api/po-cmt-status/:po_id', isAdmin, async (req, res) => {
    const { po_id } = req.params;
    const tId = req.session.tenantId;

    try {
        const sql = `
            SELECT 
                p.id as po_id,
                p.nama_po,
                p.customer,
                d.id as po_detail_id,
                d.nama_desain,
                d.jenis_bordir,
                d.harga_cmt,
                d.jumlah as total_order,
                
                -- 1. Hitung total yang sudah dikirim ke vendor CMT
                COALESCE((
                    SELECT SUM(sjd.qty_dikirim) 
                    FROM cmt_surat_jalan_detail sjd
                    JOIN cmt_surat_jalan sj ON sjd.sj_id = sj.id
                    WHERE sjd.po_detail_id = d.id AND sj.tenant_id = $1
                ), 0) as total_terkirim,

                -- 2. 🌟 TAMBAHAN BARU: Hitung total yang sudah selesai dikerjakan INTERNAL
                COALESCE((
                    SELECT SUM(h.jumlah_setor) 
                    FROM hasil_kerja h 
                    WHERE h.detail_id = d.id
                ), 0) as total_internal

            FROM po_utama p
            JOIN po_detail d ON d.po_id = p.id
            WHERE p.id = $2 AND p.tenant_id = $1
        `;
        
        const result = await db.query(sql, [tId, po_id]);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: "Data PO tidak ditemukan" });
        }

        // Susun data agar mudah dibaca oleh JavaScript Popup di frontend
        const data = result.rows.map(row => {
            
            // 🌟 LOGIKA BARU: Sisa gudang = Total - (Sudah di CMT + Sudah dikerjakan Internal)
            const sisaGudang = row.total_order - row.total_terkirim - row.total_internal;
            
            return {
                po_id: row.po_id,
                nama_po: row.nama_po,
                customer: row.customer,
                po_detail_id: row.po_detail_id,
                nama_desain: row.nama_desain,
                jenis_bordir: row.jenis_bordir, // Menambahkan jenis bordir agar sinkron dengan UI popup Anda
                harga_cmt: parseFloat(row.harga_cmt || 0),
                total_order: parseInt(row.total_order),
                total_terkirim: parseInt(row.total_terkirim),
                total_internal: parseInt(row.total_internal),
                sisa_gudang: sisaGudang < 0 ? 0 : sisaGudang // Cegah angka minus jika ada kelebihan produksi
            };
        });

        res.json(data);
    } catch (err) {
        console.error("🔥 Error API PO CMT Status:", err.message);
        res.status(500).json({ error: err.message });
    }
});

app.post('/admin/kirim-ke-vendor-parsial', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const { po_id, po_detail_ids, nama_vendors, qty_kirims, harga_cmts } = req.body;

    try {
        await db.query("BEGIN");

        const detailIds = Array.isArray(po_detail_ids) ? po_detail_ids : [po_detail_ids];
        const vendors = Array.isArray(nama_vendors) ? nama_vendors : [nama_vendors];
        const qtys = Array.isArray(qty_kirims) ? qty_kirims : [qty_kirims];
        const hargas = Array.isArray(harga_cmts) ? harga_cmts : [harga_cmts];

        let totalCmtBaru = 0;
        let totalInternalSisa = 0;

        for (let i = 0; i < vendors.length; i++) {
            const currentVendor = vendors[i]?.trim();
            const currentQty = parseInt(qtys[i]) || 0;
            const currentDetailId = detailIds[i];
            const currentHarga = parseFloat(hargas[i]) || 0;

            if (!currentVendor || currentQty <= 0) continue;

            // Ambil data asli po_detail (pakai kolom yang ADA: jumlah, qty_internal, qty_cmt)
            const detRes = await db.query("SELECT jumlah, qty_internal, qty_cmt FROM po_detail WHERE id = $1", [currentDetailId]);
            if (detRes.rows.length === 0) continue;
            
            const qtyTotalAsli = detRes.rows[0].jumlah;
            const qtyCmtLama = detRes.rows[0].qty_cmt || 0;
            const qtyInternalLama = detRes.rows[0].qty_internal ?? qtyTotalAsli;
            
            const qtyCmtBaru = qtyCmtLama + currentQty;
            let qtyInternalBaru = qtyTotalAsli - qtyCmtBaru;
            if (qtyInternalBaru < 0) qtyInternalBaru = 0;

            // Update po_detail dengan kolom yang ada saja
            await db.query(`
                UPDATE po_detail 
                SET qty_cmt = $1, qty_internal = $2 
                WHERE id = $3
            `, [qtyCmtBaru, qtyInternalBaru, currentDetailId]);

            totalCmtBaru += qtyCmtBaru;
            totalInternalSisa += qtyInternalBaru;

            const totalBiayaVendor = currentQty * currentHarga;

            // Buat Surat Jalan
            const sjRes = await db.query(
                `INSERT INTO cmt_surat_jalan (tenant_id, nama_vendor, total_biaya_vendor, status, status_pembayaran, tanggal_kirim) 
                 VALUES ($1, $2, $3, 'PROSES', 'BELUM LUNAS', CURRENT_DATE) RETURNING id`,
                [tId, currentVendor, totalBiayaVendor]
            );
            const newSjId = sjRes.rows[0].id;

            await db.query(
                `INSERT INTO cmt_surat_jalan_detail (sj_id, po_detail_id, qty_dikirim, harga_cmt_saat_ini) 
                 VALUES ($1, $2, $3, $4)`,
                [newSjId, currentDetailId, currentQty, currentHarga]
            );
        }

        const sisaRes = await db.query(`SELECT SUM(qty_internal) as sisa FROM po_detail WHERE po_id = $1`, [po_id]);
        const sisaInternalReal = parseInt(sisaRes.rows[0].sisa) || 0;
        const statusBaru = sisaInternalReal > 0 ? 'Produksi' : 'CMT';
        await db.query("UPDATE po_utama SET status = $1 WHERE id = $2 AND tenant_id = $3", [statusBaru, po_id, tId]);

        await db.query("COMMIT");
        res.redirect('/po-data-v2'); 

    } catch (err) {
        if (db) await db.query("ROLLBACK");
        console.error("🔥 Error Simpan Parsial CMT:", err.message);
        res.status(500).send("Gagal memproses pengiriman vendor: " + err.message);
    }
});

// 1. API: AMBIL DAFTAR VENDOR YANG PUNYA HUTANG (STATUS SELESAI & BELUM LUNAS)
app.get('/api/vendor-hutang', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    try {
        const sql = `
            SELECT DISTINCT nama_vendor 
            FROM cmt_surat_jalan 
            WHERE tenant_id = $1 AND status = 'SELESAI' AND status_pembayaran = 'BELUM LUNAS'
            ORDER BY nama_vendor ASC
        `;
        const result = await db.query(sql, [tId]);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 2. API: AMBIL DAFTAR SURAT JALAN BELUM LUNAS BERDASARKAN NAMA VENDOR
app.get('/api/vendor-sj-list', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const { nama_vendor } = req.query;
    
    try {
        // Menggunakan GROUP BY agar 1 Surat Jalan = 1 Baris Data (Tidak Duplikat)
        const sql = `
            SELECT 
                sj.id as sj_id,
                sj.total_biaya_vendor,
                p.nama_po,
                p.customer,
                STRING_AGG(d.nama_desain, ' & ') as nama_desain,
                SUM(sjd.qty_dikirim) as qty_dikirim
            FROM cmt_surat_jalan sj
            JOIN cmt_surat_jalan_detail sjd ON sj.id = sjd.sj_id
            JOIN po_detail d ON sjd.po_detail_id = d.id
            JOIN po_utama p ON d.po_id = p.id
            WHERE sj.tenant_id = $1 
              AND sj.nama_vendor = $2 
              AND sj.status = 'SELESAI' 
              AND sj.status_pembayaran = 'BELUM LUNAS'
            GROUP BY 
                sj.id, 
                sj.total_biaya_vendor, 
                p.nama_po, 
                p.customer
            ORDER BY sj.id ASC
        `;
        
        const result = await db.query(sql, [tId, nama_vendor]);
        res.json(result.rows);
        
    } catch (err) {
        console.error("🔥 Error API Vendor SJ List:", err.message);
        res.status(500).json({ error: "Gagal memuat data Surat Jalan Vendor" });
    }
});

app.get('/admin/batal-lunas-vendor/:id', isAdmin, async (req, res) => {
    const sjId = req.params.id;
    try {
        // PERHATIAN: Sesuaikan string 'BELUM LUNAS' di bawah ini 
        // dengan format teks yang biasa kamu gunakan di database saat data belum lunas 
        // (misalnya: 'BELUM', 'HUTANG', atau null).
        const sql = `UPDATE cmt_surat_jalan SET status_pembayaran = 'BELUM LUNAS' WHERE id = $1`;
        await db.query(sql, [sjId]);
        
        res.redirect('/admin/data-cmt');
    } catch (err) {
        console.error("Gagal membatalkan lunas:", err);
        res.status(500).send("Error: " + err.message);
    }
});

// 3. HANDLER UTAMA: SIMPAN KAS & PELUNASAN MASSAL VENDOR CMT / PIUTANG CUSTOMER
app.post('/save-kas', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const { kas_id, tanggal, jenis, kategori, po_id, jumlah, keterangan, sj_ids, bulk_po_ids } = req.body;

    try {
        await db.query("BEGIN");
        let currentKasId = kas_id;

        // ==========================================
        // 🔴 JALUR 1: PEMBAYARAN CUSTOMER MASSAL (BORDIR)
        // ==========================================
        if (kategori === "PEMBAYARAN BORDIR" && (!kas_id || kas_id === '')) {
            
            // GEMBOK PENGAMAN: Tolak transaksi jika bendahara lupa centang PO
            if (!bulk_po_ids) {
                await db.query("ROLLBACK");
                return res.status(400).json({ error: "Harap centang minimal 1 PO yang ingin dilunasi di daftar piutang!" });
            }

            const arrayPO = Array.isArray(bulk_po_ids) ? bulk_po_ids : [bulk_po_ids];
            let sisaUangUser = parseFloat(jumlah); // Uang yang diketik bendahara

            for (let idPO of arrayPO) {
                // Hitung Sisa Piutang Riil
                const sqlCek = `
                    SELECT (total_harga_customer - COALESCE((SELECT SUM(jumlah) FROM arus_kas WHERE po_id = $1), 0)) as sisa 
                    FROM po_utama WHERE id = $1 AND tenant_id = $2
                `;
                const resCek = await db.query(sqlCek, [parseInt(idPO), tId]);
                const sisaTagihan = parseFloat(resCek.rows[0]?.sisa || 0);

                if (sisaTagihan <= 0) continue; // Lewati jika sudah lunas

                let bayarUntukPOIni = 0;
                
                // Distribusi uang pintar
                if (arrayPO.length === 1) {
                    bayarUntukPOIni = sisaUangUser; 
                } else {
                    if (sisaUangUser >= sisaTagihan) {
                        bayarUntukPOIni = sisaTagihan;
                        sisaUangUser -= sisaTagihan;
                    } else {
                        bayarUntukPOIni = sisaUangUser;
                        sisaUangUser = 0;
                    }
                }

                if (bayarUntukPOIni > 0) {
                    // Masukkan Kas dengan penambahan label [PELUNASAN MASSAL]
                    const teksKeterangan = arrayPO.length > 1 ? `[PELUNASAN MASSAL] ${keterangan || ''}`.trim() : keterangan;

                    const sqlInsertKas = `
                        INSERT INTO arus_kas (tenant_id, tanggal, jenis, kategori, po_id, jumlah, keterangan)
                        VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id
                    `;
                    const kasRes = await db.query(sqlInsertKas, [
                        tId, tanggal, jenis, kategori, parseInt(idPO), bayarUntukPOIni, teksKeterangan
                    ]);
                    currentKasId = kasRes.rows[0].id;
                    
                    // Trigger perubahan status Lunas/DP
                    await updateStatusPOBawaan(parseInt(idPO), tId, db); 
                }
            }
        } 
        // ==========================================
        // 🔴 JALUR 2: UPDATE KAS LAMA ATAU KAS PENGELUARAN NORMAL
        // ==========================================
        else {
            if (kas_id && kas_id !== '') {
                await db.query(`
                    UPDATE arus_kas SET tanggal=$1, jenis=$2, kategori=$3, jumlah=$4, keterangan=$5, po_id=$6 
                    WHERE id=$7 AND tenant_id=$8`,
                    [tanggal, jenis, kategori, parseFloat(jumlah), keterangan, po_id && po_id !== '' ? po_id : null, kas_id, tId]
                );
            } else {
                const sqlInsertKas = `
                    INSERT INTO arus_kas (tenant_id, tanggal, jenis, kategori, po_id, jumlah, keterangan)
                    VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id
                `;
                const kasRes = await db.query(sqlInsertKas, [
                    tId, tanggal, jenis, kategori, po_id && po_id !== '' ? po_id : null, parseFloat(jumlah), keterangan
                ]);
                currentKasId = kasRes.rows[0].id;
            }
        }

        // ==========================================
        // 🔴 JALUR 3: UPDATE STATUS VENDOR JIKA BAYAR CMT
        // ==========================================
        if (kategori === "BAYAR CMT / VENDOR" && sj_ids) {
            const arraySJ = Array.isArray(sj_ids) ? sj_ids : [sj_ids];
            const stringSJ = arraySJ.join(','); 

            for (let idSJ of arraySJ) {
                await db.query(
                    "UPDATE cmt_surat_jalan SET status_pembayaran = 'LUNAS' WHERE id = $1 AND tenant_id = $2",
                    [parseInt(idSJ), tId]
                );
            }

            if (currentKasId) {
                await db.query(
                    "UPDATE arus_kas SET cmt_sj_id = $1 WHERE id = $2 AND tenant_id = $3",
                    [stringSJ, currentKasId, tId]
                );
            }
        }

        await db.query("COMMIT");
        res.json({ success: true, message: 'Transaksi Kas Berhasil Disimpan!' });

    } catch (err) {
        if (db) await db.query("ROLLBACK");
        console.error("🔥 Error Simpan Kas Terintegrasi:", err.message);
        res.status(500).json({ error: "Gagal menyimpan transaksi kas: " + err.message });
    }
});

// FUNGSI HELPER AGAR STATUS PO BERUBAH MENJADI DP/LUNAS
async function updateStatusPOBawaan(poId, tenantId, dbInstance) {
    try {
        const checkPO = await dbInstance.query("SELECT status, total_harga_customer FROM po_utama WHERE id = $1 AND tenant_id = $2", [poId, tenantId]);
        const poLama = checkPO.rows[0];
        if (!poLama) return;

        // PERBAIKAN EXTRA: Pastikan yang dihitung HANYA uang masuk dari pembayaran (bukan pengeluaran/belanja PO)
        const dataRes = await dbInstance.query("SELECT COALESCE(SUM(jumlah), 0) as total_masuk FROM arus_kas WHERE po_id = $1 AND jenis = 'PEMASUKAN'", [poId]);
        const totalMasuk = parseFloat(dataRes.rows[0]?.total_masuk || 0);

        let statusBaru = poLama.status; 

        if (totalMasuk >= parseFloat(poLama.total_harga_customer)) {
            // 🌟 PENGAMAN DIHAPUS: Langsung jadikan Lunas apapun status sebelumnya
            statusBaru = 'Lunas';
        } else if (totalMasuk > 0) {
            // 🌟 PENGAMAN DIHAPUS: Langsung jadikan DP/Cicil apapun status sebelumnya
            statusBaru = 'DP/Cicil';
        }
        
        // Eksekusi perubahan status ke database
        if (statusBaru !== poLama.status) {
            await dbInstance.query("UPDATE po_utama SET status = $1 WHERE id = $2 AND tenant_id = $3", [statusBaru, poId, tenantId]);
        }
    } catch (err) {
        console.error("🔥 Error Update Status PO Bawaan:", err.message);
    }
}

// API UNTUK MEMBACA NOMOR WHATSAPP DARI CONFIG SETUP/SETTINGS
app.get('/api/get-wa-perusahaan', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    try {
        // Sesuaikan nama tabel 'settings' atau 'tenant_config' sesuai database Anda
        const configRes = await db.query("SELECT phone FROM settings WHERE tenant_id = $1", [tId]);
        
        if (configRes.rows.length > 0) {
            res.json({ phone: configRes.rows[0].phone });
        } else {
            res.json({ phone: '' });
        }
    } catch (err) {
        console.error("🔥 Error API Get WA Perusahaan:", err.message);
        res.json({ phone: '' }); // Tetap return string kosong agar frontend tidak crash
    }
});

app.get('/cek-balance', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const bulanIni = req.query.bulan || new Date().toISOString().slice(0, 7);

    try {
        const configRes = await db.query("SELECT * FROM settings WHERE tenant_id = $1", [tId]);
        const conf = configRes.rows[0] || { beban_tetap: 0 };

        // Perbaikan Query: Gunakan COALESCE dan Casting ::DATE yang tepat
        const sqlAudit = `
            SELECT 
                (SELECT COALESCE(SUM(CASE WHEN jenis = 'PEMASUKAN' THEN jumlah ELSE -jumlah END), 0) 
                 FROM arus_kas WHERE tenant_id = $1) AS s_laci,

                (SELECT COALESCE(SUM(h.jumlah_setor * d.harga_customer), 0) 
                 FROM hasil_kerja h 
                 JOIN po_detail d ON h.detail_id = d.id 
                 WHERE TO_CHAR(h.tanggal::DATE, 'YYYY-MM') = $2 AND h.tenant_id = $1) AS p_prod,

                (SELECT COALESCE(SUM(jumlah), 0) 
                 FROM arus_kas 
                 WHERE kategori IN ('PEMBAYARAN BORDIR', 'PELUNASAN', 'DP/CICILAN') 
                 AND TO_CHAR(tanggal::DATE, 'YYYY-MM') = $2 AND tenant_id = $1) AS p_kas,

                (SELECT COALESCE(SUM(CASE WHEN kategori = 'PIUTANG' THEN jumlah WHEN kategori = 'SARUTANGAN' THEN -jumlah ELSE 0 END), 0) 
                 FROM arus_kas WHERE tenant_id = $1) AS k_kry,

                (SELECT COALESCE(SUM(CASE WHEN kategori = 'HUTANG' THEN jumlah WHEN kategori = 'BAYAR HUTANG' THEN -jumlah ELSE 0 END), 0) 
                 FROM arus_kas WHERE tenant_id = $1) AS s_hutang,

                (SELECT COALESCE(SUM(jumlah), 0) 
                 FROM arus_kas 
                 WHERE kategori = 'BIAYA KONTRAKAN' 
                 AND TO_CHAR(tanggal::DATE, 'YYYY-MM') = $2 AND tenant_id = $1) AS k_bayar,

                (SELECT COALESCE(SUM(jumlah), 0) 
                 FROM arus_kas 
                 WHERE kategori = 'JATAH PROFIT OWNER' 
                 AND TO_CHAR(tanggal::DATE, 'YYYY-MM') = $2 AND tenant_id = $1) AS j_owner
        `;

        const auditRes = await db.query(sqlAudit, [tId, bulanIni]);
        const row = auditRes.rows[0];

        // Pastikan konversi ke Number/Float dilakukan di sini
        const data = {
            saldoLaci: parseFloat(row.s_laci || 0),
            piutangProduksi: parseFloat(row.p_prod || 0) - parseFloat(row.p_kas || 0),
            kasbonKaryawan: parseFloat(row.k_kry || 0),
            sisaHutang: parseFloat(row.s_hutang || 0),
            kontrakan_terbayar: parseFloat(row.k_bayar || 0),
            jatahSudahDiambil: parseFloat(row.j_owner || 0)
        };

        const totalUangAda = data.saldoLaci + data.piutangProduksi + data.kasbonKaryawan;
        const bebanTetap = parseFloat(conf.beban_tetap || 0);
        const sisaKontrakan = Math.max(0, bebanTetap - data.kontrakan_terbayar);
        const profitBersih = totalUangAda - data.sisaHutang - sisaKontrakan - data.jatahSudahDiambil;

        res.render('cek-balance', { 
            data: { ...data, totalUangAda, kontrakan: sisaKontrakan, sisaProfitBersih: profitBersih }, 
            bulanIni: bulanIni 
        });

    } catch (err) {
        console.error("❌ Audit Balance Error:", err.message);
        res.status(500).send("Gagal menghitung balance: " + err.message);
    }
});

const ExcelJS = require('exceljs');

app.get('/backup-database', isAdmin, async (req, res) => {
    const tId = req.session.tenantId;
    const tgl = new Date().toISOString().slice(0, 10);
    const fileName = `Backup_Produksi_Tatriz_${tgl}.xlsx`;

    try {
        const workbook = new ExcelJS.Workbook();
        
        // --- SHEET 1: PRODUKSI & OPERATOR ---
        const sheetProduksi = workbook.addWorksheet('Data Produksi Lengkap');
        
        sheetProduksi.columns = [
            { header: 'Tanggal Kerja', key: 'tgl_kerja', width: 15 },
            { header: 'Nama PO', key: 'nama_po', width: 25 },
            { header: 'Customer', key: 'customer', width: 20 },
            { header: 'Nama Desain', key: 'nama_desain', width: 25 },
            { header: 'Operator', key: 'nama_operator', width: 20 },
            { header: 'Jumlah Setor', key: 'jumlah_setor', width: 12 },
            { header: 'Harga Cust', key: 'harga_customer', width: 15 },
            { header: 'Harga Op', key: 'harga_operator', width: 15 },
            { header: 'Omzet (Cust)', key: 'omzet', width: 18 },
            { header: 'Upah (Op)', key: 'upah', width: 18 }
        ];

        // Query JOIN 4 Tabel: PO Utama, PO Detail, Hasil Kerja, dan Users (Operator)
        const sqlProduksi = `
            SELECT 
                TO_CHAR(h.tanggal, 'YYYY-MM-DD') as tgl_kerja,
                p.nama_po, p.customer,
                d.nama_desain,
                u.nama_lengkap as nama_operator,
                h.jumlah_setor,
                d.harga_customer,
                d.harga_operator,
                (h.jumlah_setor * d.harga_customer) as omzet,
                (h.jumlah_setor * d.harga_operator) as upah
            FROM hasil_kerja h
            JOIN po_detail d ON h.detail_id = d.id
            JOIN po_utama p ON d.po_id = p.id
            JOIN users u ON h.operator_id = u.id
            WHERE h.tenant_id = $1
            ORDER BY h.tanggal DESC, p.nama_po ASC
        `;

        const prodRes = await db.query(sqlProduksi, [tId]);
        sheetProduksi.addRows(prodRes.rows);

        // --- SHEET 2: ARUS KAS ---
        const sheetKas = workbook.addWorksheet('Arus Kas');
        sheetKas.columns = [
            { header: 'Tanggal', key: 'tgl_kas', width: 15 },
            { header: 'Kategori', key: 'kategori', width: 20 },
            { header: 'Keterangan', key: 'keterangan', width: 35 },
            { header: 'Jenis', key: 'jenis', width: 12 },
            { header: 'Jumlah (Rp)', key: 'jumlah', width: 15 }
        ];

        const kasRes = await db.query(
            "SELECT TO_CHAR(tanggal, 'YYYY-MM-DD') as tgl_kas, kategori, keterangan, jenis, jumlah FROM arus_kas WHERE tenant_id = $1 ORDER BY tanggal DESC", 
            [tId]
        );
        sheetKas.addRows(kasRes.rows);

        // --- SHEET 3: DATA QC ---
        const sheetQC = workbook.addWorksheet('Data Lulus QC');
        sheetQC.columns = [
            { header: 'Tanggal QC', key: 'tgl_qc', width: 15 },
            { header: 'Nama PO', key: 'nama_po', width: 25 },
            { header: 'Item Desain', key: 'nama_desain', width: 25 },
            { header: 'Petugas QC', key: 'nama_qc', width: 20 },
            { header: 'Jumlah Lulus', key: 'jumlah_qc', width: 15 }
        ];

        const qcRes = await db.query(`
            SELECT TO_CHAR(q.tanggal, 'YYYY-MM-DD') as tgl_qc, p.nama_po, d.nama_desain, u.nama_lengkap as nama_qc, q.jumlah_qc 
            FROM hasil_qc q
            JOIN po_detail d ON q.detail_id = d.id
            JOIN po_utama p ON d.po_id = p.id
            JOIN users u ON q.user_id = u.id
            WHERE q.tenant_id = $1 ORDER BY q.tanggal DESC`, [tId]);

        sheetQC.addRows(qcRes.rows);

        // --- STYLING & FORMATTING ---
        [sheetProduksi, sheetKas].forEach(sheet => {
            // Header Tebal
            sheet.getRow(1).font = { bold: true };
            // Auto-filter agar mudah dicari di Excel
            sheet.autoFilter = {
                from: { row: 1, column: 1 },
                to: { row: 1, column: sheet.columns.length }
            };
        });

        // --- PROSES KIRIM ---
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=${fileName}`);

        await workbook.xlsx.write(res);
        res.end();

    } catch (err) {
        console.error("Gagal Backup Excel:", err.message);
        res.status(500).send("Gagal mengeksport data ke Excel.");
    }
});

// --- 1. HALAMAN MASTER USERS + LOG ---
app.get('/master-users', isAdmin, async (req, res) => {
    // Gunakan akses yang sudah divalidasi oleh middleware
    if (!res.locals.access || !res.locals.access.isSuperAdmin) {
        console.warn(`🚨 Akses ilegal ke /master-users oleh User ID: ${req.session.userId} dari Tenant: ${req.session.tenantId}`);
        return res.status(403).render('404', { message: "Akses Ditolak: Fitur Khusus Super Admin!" });
    }

    try {
        // Gunakan parameter $1 untuk menghindari SQL Injection (walaupun tId 1 sudah pasti, ini praktik terbaik)
        // GANTI query di dalam /master-users jadi ini:
        const userSql = `
            SELECT u.id, u.username, u.nama_lengkap, u.role, u.tenant_id, 
                s.nama_perusahaan, s.level, s.is_active, s.jatuh_tempo, s.nomor_wa_admin,
                CASE 
                    WHEN s.jatuh_tempo IS NOT NULL THEN (s.jatuh_tempo::date - CURRENT_DATE)
                    ELSE NULL 
                END as sisa_hari
            FROM users u 
            LEFT JOIN settings s ON u.tenant_id = s.tenant_id 
            ORDER BY u.tenant_id ASC
        `;
        const users = await db.query(userSql);

        const logSql = `
            SELECT l.*, u.username as admin_name 
            FROM dev_logs l
            LEFT JOIN users u ON l.admin_id = u.id
            ORDER BY l.created_at DESC LIMIT 10
        `;
        const logs = await db.query(logSql);

        res.render('admin/master-users', { 
            users: users.rows || [],
            devLogs: logs.rows || []
        });
    } catch (err) {
        console.error("🔥 Master Users Error:", err.message);
        // Jangan kirim detail error database ke client
        res.status(500).send("Terjadi kesalahan internal pada server.");
    }
});

// --- 2. UPDATE LEVEL TENANT + LOG ---
app.get('/update-level/:tId/:newLevel', isAdmin, async (req, res) => {
    if (req.session.tenantId !== 1) return res.status(403).send("Ditolak!");
    const { tId, newLevel } = req.params;

    try {
        await db.query("UPDATE settings SET level = $1 WHERE tenant_id = $2", [newLevel, tId]);
        
        await db.query(`INSERT INTO dev_logs (admin_id, aksi, target_info, keterangan) 
                        VALUES ($1, $2, $3, $4)`, 
            [req.session.userId, 'UPDATE_LEVEL', `Tenant #${tId}`, `Level diubah ke ${newLevel == 2 ? 'PRO' : 'STD'}`]);

        res.redirect('/master-users');
    } catch (err) {
        res.status(500).send("Gagal update level.");
    }
});

// Pastikan bcrypt sudah dideklarasikan di atas file
// const bcrypt = require('bcrypt');

app.post('/developer/reset-pass', isAdmin, async (req, res) => {
    // Validasi Super Admin (Tenant Pusat)
    if (req.session.tenantId !== 1) {
        return res.status(403).json({ message: "Akses Ditolak!" });
    }

    const { userId, newPassword } = req.body;

    if (!userId || !newPassword) {
        return res.status(400).json({ message: "Data tidak lengkap!" });
    }

    try {
        // HASH PASSWORD BARU
        const hashedPassword = await bcrypt.hash(newPassword, 10);

        const user = await db.query("SELECT username FROM users WHERE id = $1", [userId]);
        
        // --- PERBAIKAN DI SINI ---
        // Tambahkan must_change_password = TRUE dan batas waktu 6 jam
        await db.query(`
            UPDATE users 
            SET password = $1, 
                must_change_password = TRUE, 
                temp_password_expires = NOW() + INTERVAL '6 hours' 
            WHERE id = $2
        `, [hashedPassword, userId]);

        await db.query(
            "INSERT INTO dev_logs (admin_id, aksi, target_info, keterangan) VALUES ($1, $2, $3, $4)", 
            [req.session.userId, 'RESET_PASSWORD', user.rows[0].username, 'Sandi sementara diset (Aktif 6 jam).']
        );

        res.json({ success: true, message: "Sukses Reset Password!" });
    } catch (err) {
        console.error("Error Reset Pass Developer:", err.message);
        res.status(500).json({ success: false, message: "Gagal reset password." });
    }
});

// --- 4. RESET KODE AKTIVASI + LOG (POST) ---
app.post('/developer/reset-kode', isAdmin, async (req, res) => {
    if (req.session.tenantId !== 1) {
        return res.status(403).json({ message: "Akses Ditolak!" });
    }

    const { tenantId, newCode } = req.body;

    if (!tenantId || !newCode) {
        return res.status(400).json({ message: "Data tidak lengkap!" });
    }

    try {
        // Kode aktivasi biasanya tidak perlu di-hash agar admin toko bisa melihatnya,
        // namun tetap dikirim via POST agar aman dari intipan URL.
        await db.query("UPDATE settings SET registration_secret = $1 WHERE tenant_id = $2", [newCode, tenantId]);

        await db.query(
            "INSERT INTO dev_logs (admin_id, aksi, target_info, keterangan) VALUES ($1, $2, $3, $4)", 
            [req.session.userId, 'RESET_KODE', `Tenant #${tenantId}`, `Kode registrasi diperbarui.`]
        );

        res.json({ success: true, message: "Kode Aktivasi Berhasil Diubah!" });
    } catch (err) {
        console.error("Error Reset Kode Developer:", err.message);
        res.status(500).json({ success: false, message: "Gagal reset kode aktivasi." });
    }
});

// --- 5. PROSES HAPUS USER GLOBAL + LOG ---
app.get('/delete-user-global/:id', isAdmin, async (req, res) => {
    const userId = req.params.id;
    if (req.session.tenantId !== 1) return res.status(403).send("Ditolak!");
    if (userId == req.session.userId) {
        return res.send("<script>alert('Bahaya! Jangan hapus akun sendiri.'); window.history.back();</script>");
    }

    try {
        const userRes = await db.query("SELECT username FROM users WHERE id = $1", [userId]);
        const targetUser = userRes.rows[0]?.username || "Unknown";

        await db.query("DELETE FROM users WHERE id = $1", [userId]);

        await db.query(`INSERT INTO dev_logs (admin_id, aksi, target_info, keterangan) 
                        VALUES ($1, $2, $3, $4)`, 
            [req.session.userId, 'DELETE_USER', targetUser, `Akun user id ${userId} dihapus permanen.`]);

        res.redirect('/master-users');
    } catch (err) {
        res.status(500).send("Gagal menghapus user.");
    }
});

// --- 6. FITUR HAPUS TOTAL DATA TENANT (TOKO) + LOG ---
app.get('/delete-tenant-complete/:tId', isAdmin, async (req, res) => {
    const targetId = req.params.tId;
    if (req.session.tenantId !== 1 || targetId == 1) return res.status(403).send("Akses Ditolak!");

    try {
        const settingRes = await db.query("SELECT nama_perusahaan FROM settings WHERE tenant_id = $1", [targetId]);
        const targetStore = settingRes.rows[0]?.nama_perusahaan || `Tenant #${targetId}`;

        // Hapus berantai (PostgreSQL)
        await db.query("DELETE FROM hasil_kerja WHERE tenant_id = $1", [targetId]);
        await db.query("DELETE FROM arus_kas WHERE tenant_id = $1", [targetId]);
        await db.query("DELETE FROM po_detail WHERE po_id IN (SELECT id FROM po_utama WHERE tenant_id = $1)", [targetId]);
        await db.query("DELETE FROM po_utama WHERE tenant_id = $1", [targetId]);
        await db.query("DELETE FROM users WHERE tenant_id = $1", [targetId]);
        await db.query("DELETE FROM settings WHERE tenant_id = $1", [targetId]);

        await db.query(`INSERT INTO dev_logs (admin_id, aksi, target_info, keterangan) 
                        VALUES ($1, $2, $3, $4)`, 
            [req.session.userId, 'DELETE_TENANT_TOTAL', targetStore, `Seluruh data toko dimusnahkan.`]);

        res.redirect('/master-users');
    } catch (err) {
        res.status(500).send("Gagal menghapus tenant.");
    }
});

// --- 7. TOGGLE SUSPEND / AKTIFKAN ---
app.get('/toggle-tenant-status/:tId/:status', isAdmin, async (req, res) => {
    if (req.session.tenantId !== 1) return res.status(403).send("Ditolak!");
    const { tId, status } = req.params;

    try {
        await db.query("UPDATE settings SET is_active = $1 WHERE tenant_id = $2", [status, tId]);

        await db.query(`INSERT INTO dev_logs (admin_id, aksi, target_info, keterangan) 
                        VALUES ($1, $2, $3, $4)`, 
            [req.session.userId, status === 'true' ? 'ACTIVATE' : 'SUSPEND', `Tenant #${tId}`, `Status diubah menjadi ${status === 'true' ? 'Aktif' : 'Terblokir'}`]
        );

        res.redirect('/master-users');
    } catch (err) {
        res.status(500).send("Gagal mengubah status toko.");
    }
});


// Jalan otomatis setiap jam 08:00 pagi
cron.schedule('0 8 * * *', async () => {
    console.log("Log: Menjalankan pengecekan tagihan tenant bulanan...");

    try {
        // 1. CARI TENANT YANG JATUH TEMPO 5 HARI LAGI (KECUALI TENANT 1 & 100)
        const reminderRes = await db.query(`
            SELECT tenant_id, nomor_wa_admin, jatuh_tempo 
            FROM settings 
            WHERE is_active = true 
            AND tenant_id NOT IN (1, 100) 
            AND jatuh_tempo = CURRENT_DATE + INTERVAL '5 days'
        `);

        for (let tenant of reminderRes.rows) {
            const pesan = `Halo! Kami dari Tatriz mengingatkan bahwa masa aktif sistem Anda akan habis pada tanggal ${tenant.jatuh_tempo}. Mohon segera lakukan pembayaran sewa agar sistem tidak ter-suspend otomatis.`;
            
            // Panggil fungsi pengiriman WA Anda di sini
            // await kirimWhatsApp(tenant.nomor_wa_admin, pesan); 
            console.log(`Log: Kirim pengingat WA ke Tenant ${tenant.tenant_id}`);
        }

        // 2. CARI TENANT YANG LEWAT JATUH TEMPO UNTUK SUSPEND (KECUALI TENANT 1 & 100)
        const suspendRes = await db.query(`
            SELECT tenant_id, nomor_wa_admin 
            FROM settings 
            WHERE is_active = true 
            AND tenant_id NOT IN (1, 100)
            AND CURRENT_DATE > jatuh_tempo
        `);

        for (let tenant of suspendRes.rows) {
            // Update database untuk suspend
            await db.query("UPDATE settings SET is_active = false WHERE tenant_id = $1", [tenant.tenant_id]);
            
            const pesanSuspend = `Mohon maaf, akses sistem Anda telah ditangguhkan karena melewati batas waktu pembayaran. Silakan hubungi admin untuk mengaktifkannya kembali.`;
            
            // await kirimWhatsApp(tenant.nomor_wa_admin, pesanSuspend);
            
            console.log(`Log: Tenant ${tenant.tenant_id} telah di-suspend.`);
        }

    } catch (err) {
        console.error("🔥 Error pada Cron Billing:", err);
    }
});

app.get('/hitung-benang', (req, res) => {
  res.render('hitung-benang', { APP_VERSION });
});

  app.get('/driver-check', isAdmin, isMaster, (req, res) => {
      res.render('driver-check');
  });


// Handler jika rute tidak ditemukan
app.use((req, res) => {
    res.status(404).render('404', { message: "Halaman Tidak Ditemukan" });
});

// Error handling global
app.use((err, req, res, next) => {
    console.error("🔥 Server Error:", err.message);
    res.status(500).send("Terjadi kesalahan internal pada server.");
});

// Export untuk Vercel (PENTING)
module.exports = app;

// Jalankan server lokal (Hanya jika tidak di Vercel)
if (process.env.NODE_ENV !== 'production') {
    app.listen(port, () => {
        console.log(`🚀 SystemB-Tatriz Online di http://localhost:${port}`);
    });
}


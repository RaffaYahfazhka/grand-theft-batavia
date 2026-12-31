# Rencana Improvement Performa & Gameplay — Grand Theft Batavia (Target 60 FPS)

Dokumen ini merangkum roadmap bertahap untuk membawa **Grand Theft Batavia** (GTA Third-Person Mode di atas peta Jakarta 1:1 JakSim) menuju **60 FPS stabil** di Web Desktop maupun Mobile (Capacitor iOS/Android) **tanpa mengubah, menghapus, atau merusak bentuk elemen/objek yang sudah ada**.

---

## Prinsip Utama
1. **Visual & Objek Tetap Utuh:** Semua gedung, landmark (Monas, Istiqlal, Istana Merdeka, Bundaran HI), Halte TransJakarta, pagar, pohon, kendaraan, dan NPC tetap tampil lengkap di tempatnya.
2. **Optimasi di Balik Layar:** Fokus pada *draw calls*, *distance culling*, *proxy batching*, *shadow budget*, *render resolution (DRS)*, dan pemindahan beban CPU ke *Web Worker*.
3. **Zero Regression:** Setiap fase wajib lolos `npm run audit:perf`, `npm run audit:geo`, `npm run build`, dan unit test terkait.

---

## Fase 1 — Fondasi 60 FPS Mode Medium (Sudah Diterapkan, Siap Uji)
- **Batching & Proxy Jarak Jauh:** Mengaktifkan `lotTileProxy` + `updateDistance` di mode GTA Medium/Ringan (`src/world/zoning/lot-tile-proxy.js`, `src/loop/frame-loop.js`) untuk memangkas `zoned-lot` dari ribuan *draw call* menjadi puluhan *merged tile*.
- **Distance Culling Entitas:** Membatasi jarak render `VMESH` (traffic AI), `PARK_MESH` (mobil parkir), `PEDS` (NPC), `TREE_TILES`, `placeStreamer`, dan `streetStreamer` sesuai jarak kabut horizon (`far: 760 m` Medium, `540 m` Ringan).
- **Kompatibilitas 16 Texture Units (Apple Silicon):** Memangkas sampler redundan di `src/engine/renderer.js`, `src/world/ground.js`, dan `src/world/buildings/building-mat.js` hingga `0` warning.
- **Post-Processing & Shadow Lean:** Menonaktifkan MSAA hardware (`setSceneMsaa(0)`), bloom, GTAO, SSCS, dan volumetric clouds di Medium/Ringan, serta mengunci frustum bayangan (`shadowSpan: 300 m`) di sekitar pemain.

---

## Fase 2 — Offload Simulasi CPU ke Web Worker (Target: Main Thread < 4 ms/frame)
Saat ini simulasi `stepTraffic` (~4.700 kendaraan) dan `stepPeds` (~1.400 NPC) masih berjalan di *main thread* bersama rendering.
1. **Traffic & Pedestrians Worker:**
   - Pindahkan kalkulasi AI rute, *lane-following*, *yielding*, dan *crowd steering* ke `Worker` menggunakan `SharedArrayBuffer` atau *transferable* `Float32Array` (posisi, yaw, kecepatan).
   - *Main thread* cukup membaca buffer posisi untuk memperbarui `InstancedMesh` yang berada dalam radius kamera.
2. **Collision Broadphase Ringan:**
   - Pertahankan *spatial hash grid* di `src/gta/gta-collision.js` dan hindari pengecekan terhadap entitas di luar radius interaksi pemain.

---

## Fase 3 — Optimasi GPU & Draw Call Lanjutan (Target: < 250 Draw Calls, < 1M Tris)
1. **Audit & Merge Mesh Statis Padat:**
   - Kurangi *draw call* dari grup `uni_t_1` dan `archSolidMerged` di koridor padat (Thamrin–Medan Merdeka) dengan menggabungkan material yang identik.
2. **Aggressive Far-LOD & Occlusion:**
   - Pastikan bangunan di belakang gedung pencakar langit atau di luar `far` horizon tidak ikut *submit* ke GPU.
3. **Aktivasi WebGPU Penuh:**
   - Memanfaatkan fondasi WebGPU yang sudah ada di repo untuk menurunkan overhead CPU per *draw call* secara signifikan dibanding WebGL2.

---

## Fase 4 — Kesiapan Mobile (Capacitor → App Store & Play Store)
1. **Kontrol Sentuh (Touch HUD):** Tombol virtual kemudi, gas/rem, klakson, turun/naik kendaraan, dan *swipe* orbit kamera yang responsif di layar HP.
2. **Memory & Thermal Budget:** Pastikan VRAM/RAM stabil (disposal tile bersih saat berpindah distrik) dan preset **Ringan** terkunci mulus di HP mid-range.
3. **Packaging:** Bungkus `dist/` ke Capacitor iOS & Android untuk pengujian performa *native* di perangkat fisik.

---

## Fase 5 — Perbaikan Bug Grounding, Collision, Kepadatan Trafik & Radio Otomatis
1. **Anti-Mendem (Grounding & Surface Snap):**
   - Pastikan kendaraan, karakter utama, NPC, dan objek statis tidak pernah mendem ke tanah, trotoar, atau objek yang lebih tinggi (elevasi permukaan mengikuti `ROADCLS`, trotoar, ramp Halte, dan JPO secara akurat).
2. **Anti-Tabrakan Antar Elemen (Solid Collision & Clearance):**
   - Pastikan elemen gedung tidak bertabrakan/tumpang tindih dengan kendaraan maupun objek lain.
   - Kendaraan, NPC, dan karakter utama **tidak boleh menembus** pohon, tembok, dan pagar.
   - **Tiang Listrik Destructible:** Jika kendaraan menabrak tiang listrik dengan kecepatan cukup, tiang listrik bereaksi/hancur (roboh/patah + efek suara benturan) alih-alih tembus atau kaku.
3. **Kepadatan Trafik Sedang (~50%):**
   - Turunkan kepadatan kendaraan AI ke level **Medium (~50%)** agar jalanan Jakarta terasa hidup tapi tidak terlalu penuh/macet ekstrem (sekaligus meringankan beban CPU & GPU).
4. **Radio Otomatis Saat Naik/Turun Kendaraan:**
   - **Naik kendaraan (`drive`):** Radio otomatis menyala.
   - **Turun kendaraan (`walk`):** Radio otomatis mati.

---

## Fase 6 — Pengalaman Bermain & Fast Boot (Quality of Life)
1. **Progressive Boot (Masuk Game Lebih Cepat):**
   - Prioritaskan muat area sekitar pemain (Monas–Medan Merdeka) terlebih dahulu, sementara distrik jauh dimuat menyusul di *background* agar waktu tunggu loading awal jauh lebih singkat.
2. **Tuning Handling & Suspensi Kendaraan:**
   - Kalibrasi bobot, traksi, dan *drift* (`Space`) per kelas kendaraan (motor, sedan/supercar, SUV, dan bus TransJakarta), plus suspensi halus saat naik/turun trotoar atau ramp.
3. **Reaksi NPC & Trafik Terhadap Pemain:**
   - Pejalan kaki menoleh/menghindar saat diklakson (`B`) atau saat mobil melaju kencang di dekat trotoar, serta kendaraan AI mengerem/klakson balik jika jalurnya terhalang.
4. **Auto-Save Pengaturan & Posisi Terakhir:**
   - Simpan preset grafik (`Ringan`/`Medium`/`Ultra`), kendaraan pilihan, stasiun radio, dan posisi terakhir di `localStorage` agar saat *reload* tidak selalu reset dari awal.
5. **Variasi Suara Benturan Per Material:**
   - Tambahkan variasi SFX benturan di `src/gta/gta-audio.js` sesuai objek yang ditabrak (dentang logam keras + suara roboh untuk tiang listrik, benturan bodi untuk kendaraan/pagar, dan suara tumpul untuk pohon/tembok).

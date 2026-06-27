# Backlog & User Stories
## SATUSEHAT Bridge — Breakdown untuk Sprint Planning

> Dokumen pendamping `PRD_SATUSEHAT_Bridge_Middleware.md`. Setiap story dikelompokkan per Epic, dipetakan ke milestone roadmap (M1–M6), dan diberi prioritas MoSCoW + estimasi awal (T-shirt size: S/M/L/XL) sebagai starting point diskusi tim — silakan re-estimasi saat sprint planning sebenarnya.

---

## Diagram Arsitektur (ringkas)

```mermaid
flowchart LR
    SIMRS[SIMRS Lokal RS] -->|JSON mentah| API[Ingestion API<br/>REST, Stateless]
    API -->|simpan| DB[(Staging DB<br/>Postgres/SQLite)]
    API -->|push job| Q[(Redis Queue<br/>BullMQ)]
    API -->|202 + job_id| SIMRS

    Q --> W[Worker]
    DB --> W
    W -->|baca mapping_rules| MAP[(mapping_rules)]
    W --> TRF[Transformation Engine<br/>Declarative Mapper]
    TRF --> EGR[Egress Layer<br/>OAuth2 + PII Mask + Rate Limit]
    EGR -->|FHIR JSON| SS[SATUSEHAT<br/>Kemenkes]
    SS -->|response| EGR
    EGR -->|update status| DB

    ADMIN[Admin Dashboard] --> DB
    ADMIN --> MAP
    ADMIN -->|retry manual| Q
```

*(Render otomatis di GitHub/editor yang mendukung Mermaid. Kalau butuh versi gambar statis, tinggal minta — bisa digenerate terpisah.)*

> **Catatan:** skema di atas berlaku untuk **single-tenant deployment** — satu instance stack ini melayani satu RS. Tidak ada layer isolasi multi-tenant di level aplikasi.

---

## Epic 1 — Ingestion API (Milestone: M1)

| ID | User Story | Prioritas | Estimasi |
|---|---|---|---|
| ING-S1 | Sebagai developer SIMRS, saya ingin endpoint `POST /api/v1/ingest/{resource_type}` agar saya bisa kirim data lokal apa adanya tanpa transformasi di sisi saya | Must | M |
| ING-S2 | Sebagai sistem, saya ingin memvalidasi API Key di header sebelum memproses apapun, agar hanya RS terdaftar yang bisa kirim data | Must | S |
| ING-S3 | Sebagai developer SIMRS, saya ingin response `202 Accepted` + `job_id` instan, agar SIMRS saya tidak nge-block menunggu proses FHIR selesai | Must | S |
| ING-S4 | Sebagai developer SIMRS, saya ingin cek status pengiriman lewat `GET /api/v1/jobs/{job_id}`, agar saya tahu data saya sukses/gagal/masih diproses | Should | M |
| ING-S5 | Sebagai IT admin, saya ingin endpoint listing job dengan filter `status` dan `rs_id`, agar saya bisa pantau tanpa query manual ke DB | Should | M |
| ING-S6 | Sebagai sistem, saya ingin rate-limit per API Key di level ingestion, agar satu RS yang bug tidak membanjiri seluruh sistem | Could | M |

**Acceptance criteria contoh (ING-S1):**
```
Given developer SIMRS mengirim POST /api/v1/ingest/encounter dengan payload JSON valid
  dan API Key valid di header
When request diterima
Then sistem menyimpan raw payload ke incoming_payloads dengan status PENDING
  dan mendaftarkan job ke Redis queue
  dan mengembalikan HTTP 202 dengan job_id
  dalam waktu < 200ms (p95)
```

---

## Epic 2 — Persistence & Queueing (Milestone: M1–M2)

| ID | User Story | Prioritas | Estimasi |
|---|---|---|---|
| PER-S1 | Sebagai sistem, saya ingin skema tabel `incoming_payloads` siap dari awal, agar semua job punya audit trail lengkap | Must | M |
| PER-S2 | Sebagai sistem, saya ingin skema tabel `mapping_rules` per rs_id + resource_type, agar tiap RS bisa punya konfigurasi mapping sendiri | Must | M |
| PER-S3 | Sebagai sistem, saya ingin job yang gagal otomatis retry dengan exponential backoff (1m/5m/15m), agar gangguan jaringan sementara tidak bikin data hilang | Must | L |
| PER-S4 | Sebagai IT admin, saya ingin job yang gagal berkali-kali otomatis masuk status FAILED (dead-letter) bukan retry selamanya, agar antrean tidak macet | Should | M |
| PER-S5 | Sebagai maintainer, saya ingin abstraksi DB yang sama jalan di Postgres maupun SQLite, agar RS kecil bisa pakai SQLite tanpa setup tambahan | Should | L |

---

## Epic 3 — Transformation Engine / Declarative Mapper (Milestone: M1, M4)

| ID | User Story | Prioritas | Estimasi |
|---|---|---|---|
| TRF-S1 | Sebagai developer RS, saya ingin mendefinisikan mapping `source path → target path` dalam JSON config, agar saya tidak perlu sentuh kode backend | Must | L |
| TRF-S2 | Sebagai developer RS, saya ingin mapping mendukung nilai konstan (`const:finished`), agar field yang selalu sama tidak perlu source data | Must | S |
| TRF-S3 | Sebagai developer RS, saya ingin mapping mendukung ekspresi kondisional sederhana (misal ubah `L/P` jadi `male/female`), agar transformasi data umum tidak butuh custom code | Must | L |
| TRF-S4 | Sebagai sistem, saya ingin validasi schema FHIR sebelum kirim ke Egress Layer, agar error terdeteksi sedini mungkin (fail-fast) dengan pesan jelas | Should | M |
| TRF-S5 | Sebagai IT admin, saya ingin mapping rules punya versioning, agar saya bisa rollback kalau update mapping baru ternyata error | Could | M |
| TRF-S6 | Sebagai admin non-developer, saya ingin UI visual builder untuk bikin mapping rule (drag/pilih field), agar saya tidak perlu edit JSON manual | Should | XL |

**Catatan teknis (update — final):** Mapping engine dipakai library **JSONata** untuk source path & expression kondisional (TRF-S1–S3). Implementasinya tinggal define mapping rule sebagai JSONata expression dan evaluasi lewat library `jsonata` resmi — tidak perlu bangun custom evaluator/sandbox dari nol.

---

## Epic 4 — Egress Layer & Integration Gateway (Milestone: M2, M5)

| ID | User Story | Prioritas | Estimasi |
|---|---|---|---|
| EGR-S1 | Sebagai sistem, saya ingin handshake OAuth2 otomatis ke SATUSEHAT dan cache token di Redis sesuai TTL, agar tidak boros request token | Must | M |
| EGR-S2 | Sebagai sistem, saya ingin auto-refresh token sebelum expired, agar pengiriman tidak gagal karena token basi | Must | S |
| EGR-S3 | Sebagai compliance officer, saya ingin data PII (NIK, nama) dipisah dari data medis dan dienkripsi-at-rest, agar sistem patuh UU PDP | Must | L |
| EGR-S4 | Sebagai sistem, saya ingin Token Bucket rate limiter di sisi egress, agar tidak kena HTTP 429 dari server Kemenkes | Must | M |
| EGR-S5 | Sebagai IT admin, saya ingin audit log setiap request keluar (timestamp, resource_type, response code), agar ada jejak untuk audit compliance | Must | M |
| EGR-S6 | Sebagai sistem, saya ingin circuit breaker yang pause pengiriman kalau SATUSEHAT down beruntun, agar tidak memperparah kondisi & dapat notifikasi admin | Should | L |

---

## Epic 5 — Admin Dashboard (Milestone: M3–M4)

| ID | User Story | Prioritas | Estimasi |
|---|---|---|---|
| ADM-S1 | Sebagai IT admin, saya ingin login dashboard admin untuk instance RS saya (single-tenant), agar hanya orang berwenang yang bisa akses | Must | M |
| ADM-S2 | Sebagai IT admin, saya ingin melihat daftar job dan statusnya secara real-time, agar saya tahu kondisi pengiriman tanpa akses DB | Must | M |
| ADM-S3 | Sebagai IT admin, saya ingin retry manual job yang FAILED dari dashboard, agar saya tidak perlu query SQL manual | Must | S |
| ADM-S4 | Sebagai IT admin, saya ingin generate/revoke API Key dari dashboard, agar rotasi credential mudah dilakukan | Must | M |
| ADM-S5 | Sebagai IT admin, saya ingin ringkasan metrik (success rate, job per hari, top error), agar saya bisa lapor ke manajemen RS | Should | M |
| ADM-S6 | Sebagai non-developer admin, saya ingin editor mapping rule visual, agar saya bisa konfigurasi resource baru sendiri | Should | XL |

---

## Epic 6 — DevOps & Deployment (Milestone: M1, M6)

| ID | User Story | Prioritas | Estimasi |
|---|---|---|---|
| DEV-S1 | Sebagai IT RS, saya ingin satu file `docker-compose.yml` yang menjalankan semua service, agar deploy cukup `git clone` + `docker compose up -d` | Must | M |
| DEV-S2 | Sebagai maintainer, saya ingin CI pipeline (lint, test, build) di GitHub Actions, agar kontribusi terjaga kualitasnya | Should | M |
| DEV-S3 | Sebagai kontributor baru, saya ingin dokumentasi setup lokal & arsitektur yang jelas, agar onboarding cepat | Should | M |
| DEV-S4 | Sebagai maintainer, saya ingin dokumentasi OpenAPI/Swagger untuk semua endpoint, agar integrator eksternal gampang baca kontrak API | Should | M |

---

## Epic 7 — Security & Compliance (Milestone: M5)

| ID | User Story | Prioritas | Estimasi |
|---|---|---|---|
| SEC-S1 | Sebagai compliance officer, saya ingin semua komunikasi eksternal pakai TLS, agar data tidak bisa di-intercept | Must | S |
| SEC-S2 | Sebagai maintainer, saya ingin validasi syntax & whitelist function untuk setiap JSONata expression yang disimpan sebagai mapping rule, agar tidak ada risiko abuse meskipun JSONata sudah sandboxed by design | Must | M |
| SEC-S3 | Sebagai compliance officer, saya ingin staging DB tidak menyimpan PII plaintext lebih lama dari kebutuhan operasional, agar sesuai prinsip minimisasi data UU PDP | Must | L |
| SEC-S4 | Sebagai maintainer, saya ingin audit trail siapa yang mengubah mapping rules dan kapan, agar ada akuntabilitas konfigurasi | Should | M |

---

## Pemetaan Epic ke Milestone (Roadmap)

| Milestone | Epic yang dikerjakan |
|---|---|
| **M1 — MVP** | Epic 1 (Ingestion), Epic 2 (Persistence dasar), Epic 3 (Mapper dasar), Epic 6 (Deployment dasar) |
| **M2 — Reliability** | Epic 2 (retry/backoff lanjutan), Epic 4 (rate limiter, audit log) |
| **M3 — Admin Dashboard** | Epic 5 (dashboard dasar) |
| **M4 — Mapping Builder** | Epic 3 (visual builder), Epic 5 (editor mapping) |
| **M5 — Compliance Hardening** | Epic 4 (PII masking, circuit breaker), Epic 7 (security) |
| **M6 — Multi-resource & Community** | Epic 6 (dokumentasi, CI matang), resource FHIR tambahan di Epic 3 |

---

## Saran Urutan Sprint Pertama (asumsi sprint 2 minggu, tim kecil 2–3 orang)

| Sprint | Fokus |
|---|---|
| Sprint 1 | DEV-S1 (docker-compose skeleton), PER-S1/PER-S2 (skema DB), ING-S1/ING-S2/ING-S3 |
| Sprint 2 | TRF-S1/TRF-S2/TRF-S3 (mapper inti), PER-S3 (retry dasar) |
| Sprint 3 | EGR-S1/EGR-S2/EGR-S4 (OAuth2 + token bucket), ING-S4 (status check) |
| Sprint 4 | EGR-S3 (PII masking), EGR-S5 (audit log), ADM-S1/ADM-S2/ADM-S3 (dashboard MVP) |

*Update: stack sudah final — Node.js + TypeScript, Fastify, Prisma/Drizzle (ORM, pilih salah satu), dan JSONata untuk expression engine. Estimasi di atas sudah bisa dipakai sebagai baseline sprint planning, tidak perlu nunggu keputusan bahasa lagi.*

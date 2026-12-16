---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-15
scope_description: "Backend architecture for large video uploads (up to 10GB), S3-compatible object storage (MinIO/S3), background processing queue and worker (BullMQ + Redis + FFmpeg), unique video URLs, HTTP byte-range streaming, download, and video lifecycle state machine."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — Backend API and dedicated video-processing worker delivering S3-compatible object storage integration (MinIO), background queue processing (BullMQ + Redis), non-blocking multipart upload orchestration (up to 10GB), automatic FFmpeg/ffprobe metadata & thumbnail generation, unique URL slugs, HTTP byte-range streaming, attachment downloads, and PostgreSQL persistence (`videos` table linked to `channels`).
- `next-frontend/` — Out of scope for Phase 03: video upload/player UI surfaces are deferred to subsequent frontend phases.

---

## TD-01: Message Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** Video processing (container inspection, duration/codec extraction, frame capture for thumbnail generation) is CPU- and I/O-intensive and cannot run inside HTTP request handlers. The project plan (`docs/project-plan.md`) and C4 container diagram (`docs/diagrams/software-arch.mermaid`) leave the message queue implementation explicitly open (`TBD`). We need a durable, observable, NestJS-native queue with retries, exponential backoff, dead-letter handling, and container-based workers.

**Options:**

### Option A: BullMQ + Redis (`@nestjs/bullmq` + `bullmq` + `redis:7-alpine`)
- Official NestJS queue integration via `@nestjs/bullmq@^11.x` backed by Redis 7 (`redis:7-alpine` in Docker Compose). Workers extend `WorkerHost` with `@Processor(...)` and `@OnWorkerEvent(...)`. Supports retries, exponential backoff, stalled-job detection, concurrency limits, `UnrecoverableError`, and job state inspection out of the box.
- **Pros:** First-class NestJS integration (`@nestjs/bullmq`), simple operations in Docker Compose (single lightweight `redis:7-alpine` container), zero broker topology ceremony, built-in exponential backoff and retry policies, atomic Lua-script state transitions, easy integration testing against real Redis.
- **Cons:** Adds Redis as a new stateful infrastructure service alongside PostgreSQL. Requires careful Redis `maxmemory-policy noeviction` and `maxRetriesPerRequest: null` for blocking worker connections.

### Option B: RabbitMQ (`amqplib` / `@golevelup/nestjs-rabbitmq`)
- AMQP message broker with exchanges, bindings, dead-letter exchanges (DLX), and manual ack/nack semantics.
- **Pros:** Industry-standard polyglot enterprise message broker, fine-grained routing keys and fan-out exchanges.
- **Cons:** Significantly higher configuration overhead (exchanges, queues, DLX wiring, Erlang VM memory footprint), manual implementation of delayed exponential retries, heavier container startup for integration tests.

### Option C: PostgreSQL-backed Queue (`pg-boss`)
- Stores job state directly inside PostgreSQL using `SKIP LOCKED` queries.
- **Pros:** No extra infrastructure container beyond Postgres.
- **Cons:** Couples polling queue traffic to the primary relational database, no first-class NestJS `@Processor`/`WorkerHost` module, weaker job-level metrics and stalled-lock semantics under long FFmpeg runs.

**Recommendation:** **Option A (BullMQ + Redis)** — Purpose-built for Node.js/NestJS background jobs, trivially reproducible in Docker Compose with `redis:7-alpine`, requires minimal boilerplate via `@nestjs/bullmq`, and cleanly handles retries, backoff, concurrency, and unrecoverable job termination.

**Decision:** A (BullMQ + Redis — `@nestjs/bullmq@^11.x`, `bullmq@^5.x`, `redis:7-alpine`)

---

## TD-02: Object Storage SDK, Bucket Layout, and Endpoint Signing

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** Object storage technology is already established by the architecture as S3-compatible (MinIO locally in Docker Compose; AWS S3 in production). The open architectural decision is how the NestJS backend and worker interact with it: which SDK to use, how buckets and object keys are organized, and how SigV4 presigned URLs remain valid across Docker internal networking (`minio:9000`) and external host/browser clients (`localhost:9000`).

**Options:**

### Option A: AWS SDK v3 (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`) + Single Bucket with Structured Prefixes + Dual Endpoint Config
- Use official AWS SDK v3 (`@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`) configured with `forcePathStyle: true` (mandatory for MinIO), `requestChecksumCalculation: 'WHEN_REQUIRED'`, and `responseChecksumValidation: 'WHEN_REQUIRED'` (preventing SigV4 query checksum mismatch with external HTTP PUT clients on MinIO).
- Single bucket (`streamtube-videos`) auto-provisioned by `minio-init` sidecar in Compose, partitioned by deterministic object key prefixes:
  - Source videos: `videos/{channelId}/{videoId}/source.{ext}`
  - Generated thumbnails: `thumbnails/{channelId}/{videoId}/thumb.jpg`
- Dual S3 client configuration:
  - Internal client (`S3_ENDPOINT=http://minio:9000`) for container-to-container calls (`CreateMultipartUpload`, `CompleteMultipartUpload`, `AbortMultipartUpload`, `HeadObject`, `GetObject`, `PutObject`, `DeleteObject`, and internal worker FFmpeg reads).
  - Dedicated public signing client (`S3_PUBLIC_ENDPOINT=http://localhost:9000`, defaulting to `S3_ENDPOINT` if unset) used exclusively with `getSignedUrl` so the signed `Host` header matches what external clients actually send.
- **Pros:** 100% AWS S3 API parity without MinIO-specific vendor lock-in; dual signing client avoids SigV4 `SignatureDoesNotMatch` errors across Docker vs host networks; single bucket simplifies lifecycle policies, CORS, and IAM; deterministic object keys guarantee cleanup and idempotency.
- **Cons:** Requires managing two `S3Client` instances inside `StorageService` (internal vs public signer) and explicit `WHEN_REQUIRED` checksum flags in SDK v3 >= 3.729.

### Option B: MinIO Native JS SDK (`minio`)
- **Pros:** Friendly helper methods specifically for MinIO.
- **Cons:** Ties backend code to MinIO client conventions rather than AWS SDK v3; requires adapter rewrites when swapping MinIO for AWS S3 or R2 in production.

### Option C: Multiple Buckets (`videos`, `thumbnails`) with Single `S3_ENDPOINT`
- **Pros:** Logical separation at bucket level.
- **Cons:** Doubles bucket provisioning, CORS setup, and IAM rules; single `S3_ENDPOINT` fails SigV4 verification whenever the client connects from outside the Docker network (`localhost:9000` vs `minio:9000`).

**Recommendation:** **Option A (AWS SDK v3 + single bucket with structured prefixes + dual endpoint config)** — Preserves portability to AWS S3 while eliminating the two biggest MinIO Docker pitfalls (SigV4 `Host` mismatch and SDK v3 flexible checksum header mismatches).

**Decision:** A (AWS SDK v3 + single bucket `streamtube-videos` + structured prefixes + dual `S3_ENDPOINT`/`S3_PUBLIC_ENDPOINT` config)

---

## TD-03: Large Video Upload Strategy (up to 10GB) & Draft Pre-Registration

**Scope:** Cross-layer

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

> Also covers: `Pré-cadastro automático do vídeo como rascunho ao iniciar o upload`

**Context:** Buffering or proxying a 10GB video upload through NestJS/Express would exhaust container memory/disk, hit reverse-proxy timeouts, and saturate event-loop and HTTP worker sockets. Furthermore, when an upload starts, the video record must already exist as a draft linked to the authenticated user's channel so partial failures are traceable and resumable.

**Options:**

### Option A: Direct-to-Storage S3 Multipart Presigned Upload
- Three-step orchestrated workflow where **zero video bytes flow through `nestjs-api`**:
  1. **Initiate (`POST /videos/uploads/initiate`)**: Authenticates channel owner, validates title, optional description, filename, MIME allowlist (`video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`), and declared `fileSizeBytes` (`1 <= fileSizeBytes <= 10_737_418_240` bytes / 10 GiB). Inserts the `videos` row with `status = 'draft'`, generates unique `slug` and `storage_key`, calls S3 `CreateMultipartUploadCommand`, stores `upload_id` on the record, and returns `{ videoId, slug, uploadId, status: 'draft', storageKey, partSizeBytes, totalParts }`.
  2. **Sign part URLs (`POST /videos/:id/uploads/part-url`)**: Verifies ownership and `status === 'draft'`, validates `1 <= partNumber <= 10000`, returns a short-lived presigned `UploadPartCommand` PUT URL (`S3_PUBLIC_ENDPOINT`). The client uploads each part (e.g., 5–100 MB chunks) directly to MinIO/S3 over HTTP PUT and captures each response `ETag`.
  3. **Complete (`POST /videos/:id/uploads/complete`)** or **Abort (`POST /videos/:id/uploads/abort`)**:
     - On complete: verifies sorted `{ partNumber, eTag }[]` list, calls S3 `CompleteMultipartUploadCommand`, confirms actual uploaded size via `HeadObjectCommand` (`<= 10_737_418_240` bytes; aborts/deletes and fails if spoofed above 10GB), atomically transitions `draft -> processing` (clearing `upload_id`), updates `size_bytes` and `mime_type`, and enqueues the BullMQ `process-video` job.
     - On abort: calls `AbortMultipartUploadCommand` and marks/removes the aborted draft session safely.
- **Pros:** Supports objects up to 5 TB (easily covering 10 GiB where single PUT stops at 5 GiB); resilient to network drops via per-part retries; zero API bandwidth or memory pressure; atomic draft pre-registration on initiate.
- **Cons:** Client must perform multipart PUT orchestration and pass back ETags (standard in Uppy, tus-s3, AWS Amplify, or fetch loop). Requires `@Throttle` relaxation on `part-url` (global 10 req/min limit in `AuthModule` would block multi-part uploads — mitigated with a higher endpoint-specific `@Throttle` budget).

### Option B: Single Presigned PUT URL
- **Pros:** Fewer API endpoints.
- **Cons:** Hard S3/MinIO limit of **5 GiB** on single PUT objects — physically fails for 10GB uploads; no chunk resume on transient connection loss.

### Option C: Multipart Streaming Proxy through NestJS (`multer` / `busboy`)
- **Pros:** Single upload endpoint for client.
- **Cons:** Violates core architectural constraint: holds long-lived HTTP connections and streams up to 10GB through Node/Express API container, degrading API responsiveness and failing under concurrent uploads.

**Recommendation:** **Option A (Direct-to-Storage S3 Multipart Presigned Upload)** — The only S3-compliant pattern capable of 10GB uploads with zero API bottleneck, natural resume capability, and explicit `draft` pre-registration at initiation.

**Decision:** A (Direct-to-Storage S3 Multipart Presigned Upload)

---

## TD-04: Background Video Processing Worker & Media Extraction (FFmpeg/ffprobe)

**Scope:** Backend

**Capability:** Processamento automático do vídeo após upload (extração de duração e metadados)

> Also covers: `Geração automática de thumbnail a partir de um frame do vídeo`

**Context:** Once upload completes, the backend must asynchronously inspect video duration and media metadata (`width`, `height`, `codec`, `fps`, `bitrate`, `audioCodec`, `hasAudio`) and extract a JPEG thumbnail from a representative frame without downloading 10GB source files to local container disk.

**Options:**

### Option A: Dedicated `video-worker` Container + Native `ffprobe`/`ffmpeg` via `child_process.execFile` over Internal Presigned URLs
- Package a dedicated Compose service `video-worker` built from `nestjs-project/Dockerfile.worker` (Node.js runtime + `ffmpeg` / `ffprobe` system binaries). Boot a standalone NestJS `ApplicationContext` entrypoint (`src/worker.main.ts`) importing `WorkerAppModule` (Config, TypeORM, StorageModule, BullMQ queue registration, `VideoProcessingProcessor`) without binding an HTTP port.
- `VideoProcessingProcessor` (`extends WorkerHost` from `@nestjs/bullmq`) generates a short-lived internal presigned GET URL (`S3_ENDPOINT=http://minio:9000`) and executes:
  - `ffprobe -v quiet -print_format json -show_format -show_streams <presignedUrl>` via `child_process.execFile` (argument array — eliminates shell injection) to extract duration, resolution, codecs, bitrate, fps.
  - `ffmpeg -ss <seekSeconds> -i <presignedUrl> -frames:v 1 -vf scale=640:-2 -f image2pipe -vcodec mjpeg pipe:1` via `child_process.execFile` (seeking to ~10% of duration, falling back to `0` if duration < 1s or seek returns empty frame), capturing the JPEG buffer directly in memory from `stdout` without temporary local video files, then uploading `thumbnails/{channelId}/{videoId}/thumb.jpg` via `PutObjectCommand`.
- **Pros:** `ffprobe` and `ffmpeg` read HTTP byte ranges directly from MinIO — O(1) disk footprint even on 10GB files; `video-worker` scales horizontally and isolates CPU spikes from `nestjs-api`; `execFile` prevents command injection and removes unmaintained wrapper libraries (`fluent-ffmpeg`, deprecated in 2025).
- **Cons:** Requires `ffmpeg` installed in `Dockerfile.worker` (and `Dockerfile.dev` only if integration tests inspect FFmpeg inside `nestjs-api`, or run worker/FFmpeg integration tests with `ffmpeg` available in test image — therefore installing `ffmpeg` in `Dockerfile.worker` and including `ffmpeg` in `nestjs-api` dev/test image or testing via `FfmpegService` keeps integration tests runnable inside Compose). *(To keep all container tests uniform, install `ffmpeg` in both `Dockerfile.worker` and `Dockerfile.dev` — adding ~35MB to dev image ensures `FfmpegService` and full-stack E2E/integration tests execute real FFmpeg without mocks inside `nestjs-api` AND inside `video-worker`!)*

### Option B: In-Process Worker Inside `nestjs-api`
- **Pros:** One container instead of two.
- **Cons:** Breaks C4 container separation (`Video Worker` is an explicit container in `docs/diagrams/software-arch.mermaid`); FFmpeg CPU saturation impacts API latency.

### Option C: `fluent-ffmpeg` Wrapper Library
- **Pros:** Fluent JS builder API.
- **Cons:** Officially archived/unmaintained (`fluent-ffmpeg`), hides flags, unnecessary dependency over Node `child_process.execFile`.

**Recommendation:** **Option A (Dedicated `video-worker` Compose container + native `ffprobe`/`ffmpeg` via `child_process.execFile` over internal presigned URLs)** — Isolates compute, scales independently, streams HTTP byte ranges in O(1) disk space, and avoids shell injection and unmaintained wrappers.

**Decision:** A (Dedicated `video-worker` Compose container + `src/worker.main.ts` + native `ffprobe`/`ffmpeg` via `execFile` over internal presigned MinIO URLs)

---

## TD-05: Unique Video URL / Slug Generation

**Scope:** Cross-layer

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Every video requires a unique, URL-safe public identifier usable in watch/stream/download/thumbnail routes (`/videos/:slug`, `/videos/:slug/stream`, etc.) that never collides with another video regardless of duplicate video titles across users or within the same channel.

**Options:**

### Option A: Cryptographically Random 11-Character URL-Safe Base64url Slug
- Generate `slug` via Node.js built-in `crypto.randomBytes(9).toString('base64url').slice(0, 11)` (~66 bits of entropy, matching YouTube-style 11-char IDs `[A-Za-z0-9_-]{11}`, zero extra packages), backed by a PostgreSQL `UNIQUE` constraint on `videos.slug`.
- Before inserting in `VideosUploadService`, check existence (and guard insert collisions with retry loop up to 5 attempts — following `ChannelsService` pre-check pattern with no savepoints in happy path).
- **Pros:** Compact, clean URLs (`GET /videos/xK9_mP2qL7a/stream`); zero dependency overhead; immutable even if title changes in Phase 04; virtually zero collision probability (~$10^{19}$ space) guaranteed unique at DB constraint level.
- **Cons:** Non-human-readable compared to title slugs (expected and idiomatic for video-sharing platforms like YouTube).

### Option B: Title-Derived Slug
- **Pros:** Human-readable words.
- **Cons:** High collision rate ("My First Video"), awkward non-ASCII stripping, breaks external links whenever a creator renames a video in Phase 04.

### Option C: Raw UUID v4 (36 chars)
- **Pros:** Standard PK format.
- **Cons:** Exposes internal database primary keys in public URLs; overly verbose 36-char watch URLs.

**Recommendation:** **Option A (11-character URL-safe cryptographically random `slug` with DB `UNIQUE` constraint)** — Matches industry video URL semantics, stays immutable across metadata edits, avoids exposing internal UUID primary keys as public watch identifiers, and needs zero external libraries.

**Decision:** A (11-character cryptographically random Base64url `slug` + `UNIQUE` DB index + pre-check/retry)

---

## TD-06: Video Streaming and Download Delivery

**Scope:** Cross-layer

**Capability:** Reprodução via streaming (sem necessidade de download completo)

> Also covers: `Download do vídeo pelo usuário`

**Context:** Browsers and HTML5 `<video>` players stream media incrementally via RFC 9110 HTTP `Range` requests (`206 Partial Content`) for instant playback and arbitrary timeline scrubbing without downloading the entire 10GB object first. Users also need an explicit full-file download option and thumbnail retrieval. Meanwhile, MinIO runs inside Docker (`minio:9000`) while API clients connect from outside (`localhost:3000` / `localhost:3001`), and future phases require authorization and status checks (`ready` only for public routes).

**Options:**

### Option A: Backend HTTP Byte-Range Proxy Streaming + Streaming Attachment Download + Thumbnail Endpoint
- Expose three public (when `video.status === 'ready'`) streaming endpoints on `VideosController`, passing bytes as Node streams directly from S3 `GetObjectCommand` (zero full-file buffering):
  1. `GET /videos/:slug/stream` (`@Public()`, `@SkipThrottle()` — video players issue dozens of rapid Range seeks per minute):
     - Queries `Video` by `slug` requiring `status === 'ready'`.
     - Validates optional `Range` header via strict parser (`range-parser.util.ts`):
       - When `Range` present and valid (e.g., `bytes=0-1048575` or open-ended `bytes=5242880-`): caps open-ended responses to a 2 MiB (`2 * 1024 * 1024`) streaming window to keep seek responses fast and bounded; requests `GetObjectCommand({ Bucket, Key, Range: 'bytes=start-end' })`; responds `206 Partial Content` with `Accept-Ranges: bytes`, `Content-Range: bytes start-end/total`, `Content-Length`, and `Content-Type: video.mime_type`.
       - When `Range` is malformed or `start >= size_bytes`: responds `416 Range Not Satisfiable` (`INVALID_RANGE`) with `Content-Range: bytes */total`.
       - When `Range` is absent: responds `200 OK` with `Accept-Ranges: bytes`, `Content-Length: total`, `Content-Type: video.mime_type`, piping the full `GetObject` stream.
     - Attaches `res.on('close', ...)` handler to `.destroy()` the upstream S3 stream immediately if the client disconnects or scrubs mid-chunk, preventing socket/memory leaks.
  2. `GET /videos/:slug/download` (`@Public()`, `@SkipThrottle()`):
     - Verifies `status === 'ready'`, pipes `GetObjectCommand` stream with `200 OK`, `Content-Type: video.mime_type`, `Content-Length: size_bytes`, and sanitized `Content-Disposition: attachment; filename="<safe-slug>.<ext>"`.
  3. `GET /videos/:slug/thumbnail` (`@Public()`, `@SkipThrottle()`):
     - Verifies `status === 'ready'` and `thumbnail_key !== null`, streams JPEG with `200 OK`, `Content-Type: image/jpeg`, `Cache-Control: public, max-age=86400`.
- **Pros:** Works seamlessly behind Docker/NAT (clients only talk to API); strictly enforces `status = 'ready'` on every request; supports both `<video>` scrubbing (`206 Partial Content`) and forced file download (`Content-Disposition: attachment`) without exposing private object storage endpoints or buffering files in memory.
- **Cons:** Media bytes traverse the NestJS stream pipe during playback (bounded per 2 MiB chunk and destroyed immediately on client close). Future phases needing CDN edge caching can front `/stream` or swap to signed CloudFront cookies behind this same controller contract.

### Option B: 302 Redirect to Presigned MinIO GET URL
- **Pros:** Offloads egress bytes to storage server.
- **Cons:** Requires exposing MinIO host/port directly to browsers; breaks in containerized test networks where `localhost` vs `minio` differs; skips per-range API access audit/header enforcement.

### Option C: Adaptive HLS/DASH Transcoding (`.m3u8` + `.ts` segments)
- **Pros:** Adaptive bitrate ladder.
- **Cons:** Orders of magnitude more CPU/storage/complexity; transcoding multiple resolutions is explicitly outside Phase 03 scope (Phase 03 specifies metadata extraction, single thumbnail frame, streaming without full download, and original download).

**Recommendation:** **Option A (RFC 9110 Byte-Range `206 Partial Content` proxy streaming + attachment download + thumbnail endpoint)** — Directly satisfies HTML5 video seeking, forced browser download, Docker network transparency, and `ready`-status enforcement.

**Decision:** A (RFC 9110 HTTP Byte-Range `206` Streaming + Streaming Attachment Download + Thumbnail Delivery)

---

## TD-07: Video Lifecycle Status State Machine and Failure Recovery

**Scope:** Cross-layer

**Capability:** Pré-cadastro automático do vídeo como rascunho ao iniciar o upload

> Also covers: `Processamento automático do vídeo após upload (extração de duração e metadados)` and `Geração automática de thumbnail a partir de um frame do vídeo`

**Context:** A video transitions through multiple asynchronous stages across HTTP requests and background queue jobs. Uncontrolled transitions (e.g., completing an already-ready video, streaming a draft, or silently swallowing FFmpeg failures) cause race conditions and broken UX.

**Options:**

### Option A: Explicit 4-State Lifecycle (`draft` → `processing` → `ready` | `failed`) with Guarded Transitions & Owner Recovery
- Represent `VideoStatus` as PostgreSQL ENUM `"public"."videos_status_enum"` with 4 states:
  - `draft`: Created immediately on `POST /videos/uploads/initiate`. Only visible to owner (`GET /videos/my`, `GET /videos/:id/status`). Accepts `part-url`, `complete`, `abort`.
  - `processing`: Set atomically when `POST /videos/:id/uploads/complete` succeeds and before/with enqueuing BullMQ job (`process-video`). Worker verifies video is in `processing` (idempotency guard).
  - `ready`: Set atomically by worker after both metadata extraction (`duration_seconds > 0` or valid container duration + `metadata` JSONB) and thumbnail upload succeed. Only `ready` videos are accessible on public `/videos/:slug*` endpoints.
  - `failed`: Set by BullMQ `@OnWorkerEvent('failed')` once final retry attempt is exhausted (or immediately via `UnrecoverableError` when FFprobe confirms an invalid/corrupt non-video payload), persisting a diagnostic `processing_error` string (max 1000 chars) without wiping uploaded storage key if still recoverable, or allowing owner retry via `POST /videos/:id/retry-processing` (`failed` -> `processing`) and re-upload/cleanup via abort/new initiate.
- Queue retry policy: `attempts: 3`, exponential backoff (`delay: 2000` ms) for transient I/O/network errors; immediate permanent failure (`UnrecoverableError`) for malformed media.
- **Pros:** Deterministic state transitions (`draft -> processing -> ready | failed`, `failed -> processing` via retry); prevents public leaks of unfinished videos; preserves failure diagnostics for debugging and UI feedback; idempotent against duplicate BullMQ delivery.
- **Cons:** Requires strict conditional updates (`WHERE id = :id AND status = :expected`) in services and worker.

### Option B: 3-State Model (`draft` | `ready` | `failed`, omitting `processing`)
- **Cons:** Cannot distinguish an abandoned upload (`draft` waiting on client bytes) from an active queued job (`processing`), preventing accurate status feedback and duplicate-completion guards.

### Option C: Hard-Delete Record on Processing Failure
- **Cons:** Loses error visibility for the uploader and leaves orphaned S3 objects on crash.

**Recommendation:** **Option A (4-state ENUM `draft | processing | ready | failed` with guarded transitions, bounded exponential retries, `processing_error`, and owner retry endpoint)** — Clean, auditable, resilient to duplicate jobs, and ready for Phase 04 publishing workflows.

**Decision:** A (4-state ENUM `draft | processing | ready | failed` + guarded transitions + exponential backoff + `UnrecoverableError` + `POST /videos/:id/retry-processing`)

---

## Decisions Summary

| ID | Decision | Recommendation | Choice |
|----|----------|---------------|--------|
| TD-01 | Message Queue Technology | BullMQ + Redis | A (`@nestjs/bullmq` + `bullmq` + `redis:7-alpine`) |
| TD-02 | Object Storage SDK, Bucket Layout & Signing | AWS SDK v3 + single bucket + dual endpoint | A (`@aws-sdk/client-s3` + `s3-request-presigner`, bucket `streamtube-videos`, `S3_ENDPOINT`/`S3_PUBLIC_ENDPOINT`, `WHEN_REQUIRED` checksums) |
| TD-03 | Large Video Upload Strategy (up to 10GB) & Draft Pre-Registration | S3 Multipart Presigned Upload | A (Direct-to-Storage S3 Multipart Presigned Upload, `<= 10 GiB`) |
| TD-04 | Background Video Processing Worker & Media Extraction | Dedicated `video-worker` + native `ffprobe`/`ffmpeg` | A (Dedicated `video-worker` container + `child_process.execFile` over internal presigned URLs) |
| TD-05 | Unique Video URL / Slug Generation | 11-char Base64url random `slug` + `UNIQUE` | A (`crypto.randomBytes(9).toString('base64url').slice(0, 11)` + DB `UNIQUE` + retry) |
| TD-06 | Video Streaming and Download Delivery | RFC 9110 Byte-Range proxy + attachment download | A (`206 Partial Content` streaming with 2 MiB open-ended cap + attachment download + thumbnail JPEG) |
| TD-07 | Video Lifecycle Status State Machine & Failure Recovery | 4-state ENUM (`draft \| processing \| ready \| failed`) | A (4-state ENUM + guarded transitions + 3 retries/exponential backoff + `UnrecoverableError` + owner retry) |

---

## New Dependencies

| Package | Version | Purpose | Container / Service |
|---------|---------|---------|---------------------|
| `@aws-sdk/client-s3` | `^3.x` | S3-compatible object storage operations (MinIO/S3) | `nestjs-api`, `video-worker` |
| `@aws-sdk/s3-request-presigner` | `^3.x` | SigV4 presigned URLs for multipart parts & internal FFmpeg reads | `nestjs-api`, `video-worker` |
| `@nestjs/bullmq` | `^11.x` | NestJS BullMQ queue registration and `WorkerHost` processors | `nestjs-api`, `video-worker` |
| `bullmq` | `^5.x` | Redis-backed distributed job queue engine (`Queue`, `Job`, `UnrecoverableError`) | `nestjs-api`, `video-worker` |
| _System binary:_ `ffmpeg` (includes `ffprobe`) | distro pkg (Debian bookworm) | Frame thumbnail capture & media metadata extraction | `Dockerfile.worker`, `Dockerfile.dev` |
| _Docker image:_ `redis:7-alpine` | `7-alpine` | Persistent message broker / BullMQ backing store | `compose.yaml` (`redis`) |
| _Docker image:_ `cgr.dev/chainguard/minio` (+ `cgr.dev/chainguard/minio-client` init) | `latest` | Local S3-compatible object storage & automated bucket creation (replaces Docker Hub `minio/minio` due to pull access restriction) | `compose.yaml` (`minio`, `minio-init`) |

---

## Files to Create/Modify (Phase 03 Overview)

- **Infrastructure & Config (`nestjs-project/`):** `compose.yaml`, `Dockerfile.dev`, `Dockerfile.worker`, `.env.example`, `package.json`, `src/config/storage.config.ts`, `src/config/queue.config.ts`, `src/config/env.validation.ts`
- **Database (`nestjs-project/src/database/`):** `migrations/<timestamp>-CreateVideos.ts`, `migrations.integration-spec.ts`, `src/test/create-test-data-source.ts`
- **Common & Storage (`nestjs-project/src/`):** `common/exceptions/domain.exception.ts` (Video domain exceptions), `storage/storage.module.ts`, `storage/storage.service.ts`
- **Videos Domain (`nestjs-project/src/videos/`):** `entities/video.entity.ts`, `enums/video-status.enum.ts`, `utils/slug.util.ts`, `utils/range-parser.util.ts`, `dto/*`, `videos-upload.service.ts`, `videos.service.ts`, `videos.controller.ts`, `videos.module.ts`, `queues/video-processing.constants.ts`, `queues/video-processing.producer.ts`, `queues/ffmpeg.service.ts`, `queues/video-processing.processor.ts`
- **Worker Entrypoint & App Wiring (`nestjs-project/src/`):** `worker-app.module.ts`, `worker.main.ts`, `app.module.ts`
- **Tests (`*.spec.ts`, `*.integration-spec.ts`, `test/videos.e2e-spec.ts`) & Docs (`CLAUDE.md`, `AGENTS.md`, `nestjs-project/CLAUDE.md`, `nestjs-project/AGENTS.md`, `docs/diagrams/software-arch.mermaid`)**

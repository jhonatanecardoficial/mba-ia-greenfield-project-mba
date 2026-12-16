---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-15T23:23:51Z"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-16T00:08:28Z"
  docs/phases/phase-03-videos/context.md: "2026-12-16T00:08:59Z"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-16T00:08:59Z"
  docs/phases/phase-03-videos/validation.md: "2026-12-16T00:09:13Z"
  docs/phases/phase-02-auth/phase-02-auth.md: "2026-04-08T14:58:57Z"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver the complete asynchronous video ingestion, processing, and delivery pipeline for StreamTube — direct-to-storage S3 multipart uploads up to 10GB with automatic draft pre-registration, background FFmpeg/ffprobe metadata & thumbnail generation running in a dedicated BullMQ + Redis worker container, collision-free 11-character URL slugs, RFC 9110 byte-range HTTP streaming, attachment downloads, and PostgreSQL persistence linked to channels.

---

## Step Implementations

### SI-03.1 — Dependencies, Configuration Namespaces, and Docker Infrastructure

**Description:** Install all Phase 03 runtime dependencies, install `ffmpeg` in both worker and dev containers so native `ffprobe`/`ffmpeg` binaries execute inside Compose without mocks, create `storage` and `queue` config namespaces (`registerAs`), extend Joi environment validation and `.env.example`, and add `redis`, `minio`, `minio-init`, and `video-worker` services to `nestjs-project/compose.yaml`.

**Technical actions:**

- Install production dependencies in `nestjs-project/` via container (`docker compose exec -T nestjs-api npm install`): `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`, `@nestjs/bullmq@^11.x`, `bullmq@^5.x`.
- Update `nestjs-project/Dockerfile.dev` to install system `ffmpeg` package (`apt-get update && apt-get install -y ffmpeg && rm -rf /var/lib/apt/lists/*`) so `nestjs-api` integration/E2E test runners can execute real `ffmpeg`/`ffprobe` binaries inside Compose.
- Create `nestjs-project/Dockerfile.worker` (Node.js 22 + `ffmpeg`, `WORKDIR /home/node/app`, default command starting compiled/dev worker entrypoint).
- Create `nestjs-project/src/config/storage.config.ts` (`registerAs('storage', ...)`): `endpoint` (`S3_ENDPOINT`), `publicEndpoint` (`S3_PUBLIC_ENDPOINT`, defaulting to `S3_ENDPOINT`), `region` (`S3_REGION`, default `'us-east-1'`), `accessKeyId` (`S3_ACCESS_KEY`), `secretAccessKey` (`S3_SECRET_KEY`), `bucket` (`S3_BUCKET`, default `'streamtube-videos'`), `presignedUrlExpiresSeconds` (`S3_PRESIGNED_EXPIRES_SECONDS`, default `3600`), `maxFileSizeBytes` (`VIDEO_MAX_SIZE_BYTES`, default `10737418240` = 10 GiB), `uploadPartSizeBytes` (`VIDEO_UPLOAD_PART_SIZE_BYTES`, default `10485760` = 10 MiB).
- Create `nestjs-project/src/config/queue.config.ts` (`registerAs('queue', ...)`): `redisHost` (`REDIS_HOST`, default `'redis'`), `redisPort` (`REDIS_PORT`, default `6379`), `redisPassword` (`REDIS_PASSWORD`, optional).
- Update `nestjs-project/src/config/env.validation.ts` and `nestjs-project/.env.example` with all storage, queue, and video limits (`S3_ENDPOINT`, `S3_PUBLIC_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `S3_PRESIGNED_EXPIRES_SECONDS`, `REDIS_HOST`, `REDIS_PORT`, `VIDEO_MAX_SIZE_BYTES`, `VIDEO_UPLOAD_PART_SIZE_BYTES`, `VIDEO_STREAM_CHUNK_BYTES`).
- Update `nestjs-project/compose.yaml` to add:
  - `redis` (`image: redis:7-alpine`, `command: redis-server --appendonly yes`, healthcheck `redis-cli ping`, host port `"${REDIS_HOST_PORT:-6379}:6379"`).
  - `minio` (`image: cgr.dev/chainguard/minio:latest`, `command: server /data --console-address ":9001"`, TCP healthcheck on port `9000`, host ports `"${MINIO_HOST_PORT:-9000}:9000"` and `"${MINIO_CONSOLE_HOST_PORT:-9001}:9001"`).
  - `minio-init` (`image: cgr.dev/chainguard/minio-client:latest`, depends on `minio: service_healthy`, idempotently runs `mc --config-dir /tmp/mc mb --ignore-existing local/${S3_BUCKET:-streamtube-videos}`).
  - `video-worker` (builds `Dockerfile.worker`, depends on `db: service_healthy`, `redis: service_healthy`, `minio-init: service_completed_successfully`, shares `.env` and volume).
  - Update `nestjs-api` `depends_on` to wait for `redis: service_healthy` and `minio-init: service_completed_successfully`.
- Update local `nestjs-project/.env` (untracked) with Docker-internal hosts (`S3_ENDPOINT=http://minio:9000`, `S3_PUBLIC_ENDPOINT=http://localhost:9000`, `REDIS_HOST=redis`, etc.).

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/config/env.validation.integration-spec.ts` | Integration | Validates default & explicit storage/queue env vars and rejects invalid port/size bounds |

**Dependencies:** None

**Acceptance criteria:**

- `docker compose up -d --build` brings up `nestjs-api`, `db`, `mailpit`, `redis`, `minio`, `minio-init`, and `video-worker` cleanly with all services running/healthy (`minio-init` exited 0).
- Inside `nestjs-api` and `video-worker`, `ffmpeg -version` and `ffprobe -version` succeed.
- MinIO bucket `streamtube-videos` exists automatically after `docker compose up -d`.

---

### SI-03.2 — Video Entity, Status Enum, Slug Utility, Domain Exceptions, and Migration

**Description:** Model the `videos` table linked to `channels`, implement the collision-free 11-character URL-safe `slug` generator, register Phase 03 `DomainException` subclasses matching the standardized HTTP error contract, create the `CreateVideos` TypeORM migration, and update the migration/database test harness (`migrations.integration-spec.ts` and `cleanAllTables`).

**Technical actions:**

- Create `nestjs-project/src/videos/enums/video-status.enum.ts`: `VideoStatus` enum (`DRAFT = 'draft'`, `PROCESSING = 'processing'`, `READY = 'ready'`, `FAILED = 'failed'`).
- Create `nestjs-project/src/videos/interfaces/video-metadata.interface.ts`: `VideoMetadata` (`width`, `height`, `videoCodec`, `audioCodec`, `fps`, `bitrate`, `formatName`, `hasAudio`).
- Create `nestjs-project/src/videos/entities/video.entity.ts`: `@Entity('videos')` matching the Data Model specification (`id`, `channel_id`, `slug`, `title`, `description`, `status`, `storage_key`, `thumbnail_key`, `upload_id`, `mime_type`, `size_bytes`, `duration_seconds`, `metadata`, `processing_error`, `created_at`, `updated_at`), with `@ManyToOne(() => Channel, { onDelete: 'CASCADE' })` and `@JoinColumn({ name: 'channel_id' })`.
- Create `nestjs-project/src/videos/utils/slug.util.ts`: `generateVideoSlug()` using `crypto.randomBytes(9).toString('base64url').slice(0, 11)` producing 11 URL-safe `[A-Za-z0-9_-]` characters.
- Extend `nestjs-project/src/common/exceptions/domain.exception.ts` with Phase 03 domain exceptions (`VideoNotFoundException`, `VideoAccessDeniedException`, `VideoInvalidStatusException`, `VideoNotReadyException`, `VideoThumbnailNotFoundException`, `VideoFileTooLargeException`, `VideoUnsupportedMediaTypeException`, `UploadSessionNotFoundException`, `UploadInvalidPartNumberException`, `UploadCompletionFailedException`, `StorageOperationFailedException`, `InvalidRangeException`).
- Generate/create `nestjs-project/src/database/migrations/<timestamp>-CreateVideos.ts` creating `"public"."videos_status_enum"`, `"videos"` table, FK to `"channels"`, unique constraints on `slug` and `storage_key`, and indexes on `channel_id`, `status`, and `(channel_id, created_at)`. Ensure `down()` drops indexes, FK, table, and `"public"."videos_status_enum"` cleanly.
- Update `nestjs-project/src/test/create-test-data-source.ts`: delete `"videos"` first in `cleanAllTables(dataSource)` before `"channels"` and `"users"`.
- Update `nestjs-project/src/database/migrations.integration-spec.ts`: add `Video` to entities, add `CreateVideos...` to `migrations`, add `'videos'` to `MANAGED_TABLES`, add `'videos_status_enum'` to `MANAGED_ENUM_TYPES`, update assertion to 3 migrations and 5 tables, and test `undoLastMigration()` reverting `"videos"` cleanly.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/utils/slug.util.spec.ts` | Unit | Generates 11-char URL-safe `[A-Za-z0-9_-]{11}` slugs with uniqueness across sample batch |
| `src/common/filters/domain-exception.filter.spec.ts` | Unit | Maps all new Video/Upload/Storage domain exceptions to exact `{ statusCode, error, message }` payloads |
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | Enforces `slug` uniqueness, `storage_key` uniqueness, `channel_id` FK cascade, `status` default `'draft'`, nullable fields, JSONB `metadata` persistence |
| `src/database/migrations.integration-spec.ts` | Integration | Applies all 3 migrations creating 5 tables and cleanly reverts `CreateVideos` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `npm run migration:run` creates `"videos"` and `"public"."videos_status_enum"` cleanly.
- `migrations.integration-spec.ts` applies and reverts `CreateVideos` cleanly without leaked enum types or open handles.

---

### SI-03.3 — S3-Compatible Storage Module and Presigned Multipart Service

**Description:** Build `StorageModule` and `StorageService` encapsulating AWS SDK v3 S3/MinIO interactions with internal vs public endpoint separation, flexible checksum configuration (`WHEN_REQUIRED`), multipart upload lifecycle operations, `HeadObject`, range-bounded `GetObject` streams, buffer uploads, and object deletion.

**Technical actions:**

- Create `nestjs-project/src/storage/storage.service.ts` implementing `OnModuleDestroy`:
  - Injects `storageConfig.KEY` (`ConfigType<typeof storageConfig>`).
  - Maintains `internalClient` (`endpoint: config.endpoint`) and `publicSigningClient` (`endpoint: config.publicEndpoint`), both with `forcePathStyle: true`, `requestChecksumCalculation: 'WHEN_REQUIRED'`, `responseChecksumValidation: 'WHEN_REQUIRED'`.
  - Methods:
    - `createMultipartUpload(key: string, contentType: string): Promise<string>`
    - `getPresignedUploadPartUrl(key: string, uploadId: string, partNumber: number): Promise<string>` (signed via `publicSigningClient`)
    - `completeMultipartUpload(key: string, uploadId: string, parts: CompletedPartInput[]): Promise<void>` (sorts parts ascending by `PartNumber`, normalizes `ETag`)
    - `abortMultipartUpload(key: string, uploadId: string): Promise<void>`
    - `headObject(key: string): Promise<{ contentLength: number; contentType?: string }>`
    - `getPresignedInternalGetUrl(key: string, expiresInSeconds?: number): Promise<string>` (signed via `internalClient` for worker FFmpeg access)
    - `getObjectStream(key: string, range?: { start: number; end: number }): Promise<{ stream: Readable; contentLength?: number; contentRange?: string; contentType?: string }>`
    - `putObjectBuffer(key: string, body: Buffer, contentType: string): Promise<void>`
    - `deleteObject(key: string): Promise<void>`
    - `onModuleDestroy(): void` destroying both `S3Client` instances.
  - Translates AWS SDK exceptions consistently into `StorageOperationFailedException` (or explicit domain error where `NoSuchUpload` / `NoSuchKey` applies).
- Create `nestjs-project/src/storage/storage.module.ts` exporting `StorageService`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/storage/storage.service.spec.ts` | Unit | Dual client setup (`forcePathStyle`, `WHEN_REQUIRED`), ascending part sorting, error mapping |
| `src/storage/storage.service.integration-spec.ts` | Integration | Real MinIO multipart initiate -> real HTTP PUT part presigned URL -> complete -> `headObject` size verification -> byte-range `getObjectStream` -> `putObjectBuffer` -> `deleteObject` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- Presigned part PUT URLs generated by `StorageService` work over plain HTTP `PUT` against real MinIO without checksum or SigV4 `Host` errors.
- All `StorageService` integration tests pass against live MinIO with zero open handles.

---

### SI-03.4 — BullMQ Processing Queue, FFmpeg Media Service, and Video Worker Container

**Description:** Implement the BullMQ queue constants and producer in NestJS, build `FfmpegService` executing `ffprobe` and `ffmpeg` via `child_process.execFile` against internal presigned storage URLs, build `VideoProcessingProcessor` (`extends WorkerHost`), and wire `WorkerAppModule` + `src/worker.main.ts` so the `video-worker` Compose container processes queued videos asynchronously.

**Technical actions:**

- Create `nestjs-project/src/videos/queues/video-processing.constants.ts`: queue name `'video-processing'`, job name `'process-video'`, `VideoProcessingJobData` interface (`{ videoId: string; channelId: string; storageKey: string; mimeType: string }`).
- Create `nestjs-project/src/videos/queues/video-processing.producer.ts`: `@InjectQueue(VIDEO_PROCESSING_QUEUE)` publishing `'process-video'` with deterministic `jobId`, `attempts: 3`, `backoff: { type: 'exponential', delay: 2000 }`.
- Create `nestjs-project/src/videos/queues/ffmpeg.service.ts`:
  - `extractMetadata(inputUrl: string): Promise<{ durationSeconds: number; metadata: VideoMetadata }>` running `ffprobe -v quiet -print_format json -show_format -show_streams <inputUrl>` via `execFile` (bounded `timeout` + `maxBuffer`). Validates presence of a valid video stream and finite positive duration (throws specific corrupt-media error otherwise).
  - `generateThumbnail(inputUrl: string, durationSeconds: number): Promise<Buffer>` running `ffmpeg -ss <seek> -i <inputUrl> -frames:v 1 -vf scale=640:-2 -f image2pipe -vcodec mjpeg pipe:1` via `execFile` (10% of duration clamped `[0, Math.max(0, durationSeconds - 0.5)]`, falling back to `0` if seek returns empty buffer).
- Create `nestjs-project/src/videos/queues/video-processing.processor.ts` (`@Processor(VIDEO_PROCESSING_QUEUE, { concurrency: 2 }) export class VideoProcessingProcessor extends WorkerHost`):
  - Fetches `Video` row; skips idempotently if already `ready` or absent; requires `processing`.
  - Requests internal presigned GET URL from `StorageService`, runs `FfmpegService.extractMetadata` + `FfmpegService.generateThumbnail`, uploads JPEG to `thumbnails/{channelId}/{videoId}/thumb.jpg` via `StorageService.putObjectBuffer`, updates `Video` atomically (`status = VideoStatus.READY`, `duration_seconds`, `metadata`, `thumbnail_key`, `processing_error = null`).
  - Wraps deterministic malformed-media / missing-object errors in BullMQ `UnrecoverableError` so invalid files fail immediately without wasting retries.
  - `@OnWorkerEvent('failed')`: when `error instanceof UnrecoverableError` or `job.attemptsMade >= (job.opts.attempts ?? 1)`, persists `status = VideoStatus.FAILED` and `processing_error`.
- Create `nestjs-project/src/worker-app.module.ts` and `nestjs-project/src/worker.main.ts` using `NestFactory.createApplicationContext(WorkerAppModule)` with `app.enableShutdownHooks()` so SIGTERM drains active BullMQ jobs gracefully.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/queues/ffmpeg.service.spec.ts` | Unit | `ffprobe` JSON parsing, metadata normalization, seek clamping, corrupt stream error handling |
| `src/videos/queues/video-processing.processor.spec.ts` | Unit | Idempotency when not `processing`, happy path `ready` transition, `UnrecoverableError` permanent failure, final-attempt `failed` persistence |
| `src/videos/queues/ffmpeg.service.integration-spec.ts` | Integration | Generates real synthetic MP4 via `ffmpeg -f lavfi` -> serves over real MinIO internal presigned URL -> verifies real `ffprobe` metadata & valid JPEG signature `FF D8 FF` |
| `src/videos/queues/video-processing.processor.integration-spec.ts` | Integration | Real BullMQ + Redis + Postgres + MinIO + FFmpeg execution transitioning a `processing` DB record to `ready` with uploaded thumbnail (plus invalid byte payload transitioning to `failed`) |

**Dependencies:** SI-03.1, SI-03.2, SI-03.3

**Acceptance criteria:**

- `video-worker` container boots cleanly, connects to PostgreSQL, Redis, and MinIO, and consumes jobs without error.
- Real MP4 processing persists accurate `duration_seconds` + `metadata` JSONB and creates a readable JPEG thumbnail in MinIO; corrupt payloads transition cleanly to `failed` with populated `processing_error`.

---

### SI-03.5 — Multipart Upload Lifecycle & Draft Pre-Registration

**Description:** Implement `ChannelsService.findByUserId()` and build `VideosUploadService` + upload DTOs + controller upload endpoints enabling non-blocking multipart uploads up to 10GB with automatic draft pre-registration, 10 GiB limit enforcement, multipart completion verification via `HeadObject`, abort cleanup, and failed-job owner retry.

**Technical actions:**

- Update `nestjs-project/src/channels/channels.service.ts`: add `findByUserId(userId: string): Promise<Channel | null>`.
- Create upload DTOs under `nestjs-project/src/videos/dto/`:
  - `initiate-upload.dto.ts`: `title` (`string`, trimmed, min 1, max 150), `description` (`string?`, optional max 5000), `filename` (`string`, min 1, max 255), `mimeType` (`string`, allowlist `video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`), `fileSizeBytes` (`number`, `@IsInt()`, `@Min(1)`, `@Max(10_737_418_240)`).
  - `part-url.dto.ts`: `partNumber` (`@IsInt()`, `@Min(1)`, `@Max(10000)`).
  - `complete-upload.dto.ts`: `parts` (`@IsArray()`, `@ArrayMinSize(1)`, `@ArrayMaxSize(10000)`, `@ValidateNested({ each: true })` items with `partNumber` 1..10000 and non-empty `eTag` string).
  - Response DTOs (`InitiateUploadResponseDto`, `PartUrlResponseDto`, `VideoResponseDto`) with `@ApiProperty` decorators for OpenAPI compliance.
- Create `nestjs-project/src/videos/videos-upload.service.ts`:
  - `initiateUpload(userId, dto)`: resolves `Channel` by `userId` (`ChannelsService.findByUserId`), pre-checks/retries 11-char `slug`, assigns `storageKey = videos/${channel.id}/${videoId}/source.${ext}`, calls `StorageService.createMultipartUpload`, persists `Video` with `status = VideoStatus.DRAFT` and `upload_id` inside transaction/clean sequence (if DB save fails after MinIO initiate, compensates with `abortMultipartUpload`), returns `{ videoId, slug, uploadId, status: 'draft', storageKey, partSizeBytes, totalParts }`.
  - `getPartUploadUrl(userId, videoId, dto)`: checks existence (`404 VIDEO_NOT_FOUND`), ownership (`channel.user_id === userId`, `403 VIDEO_ACCESS_DENIED`), and `status === DRAFT && upload_id !== null` (`409 VIDEO_INVALID_STATUS` / `404 UPLOAD_SESSION_NOT_FOUND`), returns `{ url, partNumber, expiresInSeconds }`.
  - `completeUpload(userId, videoId, dto)`: verifies existence, ownership, and `DRAFT` + `upload_id`; calls `StorageService.completeMultipartUpload`; calls `StorageService.headObject(video.storage_key)` confirming `contentLength > 0` and `<= maxFileSizeBytes` (10 GiB — if exceeded, deletes object and throws `VideoFileTooLargeException`); updates DB (`status = VideoStatus.PROCESSING`, `upload_id = null`, `size_bytes = contentLength`, `processing_error = null`) with `WHERE id = :id AND status = 'draft'`; enqueues `VideoProcessingProducer.enqueueProcessing(...)`.
  - `abortUpload(userId, videoId)`: verifies existence, ownership, and `DRAFT`; calls `StorageService.abortMultipartUpload` (if `upload_id` present) and removes draft record.
  - `retryProcessing(userId, videoId)`: verifies existence, ownership, and `status === VideoStatus.FAILED`; transitions `failed -> processing` (`processing_error = null`) and re-enqueues processing job.
- Create initial upload endpoints in `nestjs-project/src/videos/videos.controller.ts` with Swagger annotations and `@Throttle({ default: { limit: 120, ttl: 60000 } })` on `part-url`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos-upload.service.spec.ts` | Unit | 10GB cap, MIME allowlist, ownership rejection (403), invalid status transitions (409), MinIO compensation on initiate failure, headObject size enforcement |
| `src/videos/videos-upload.service.integration-spec.ts` | Integration | Real Postgres + real MinIO + real Redis/BullMQ: initiate creates `draft` -> part-url returns valid URL -> real HTTP PUT -> complete sets `processing` & enqueues BullMQ job -> abort deletes S3 upload & DB row |

**Dependencies:** SI-03.2, SI-03.3, SI-03.4

**Acceptance criteria:**

- `POST /videos/uploads/initiate` creates a `draft` DB row immediately and accepts up to `10737418240` bytes while rejecting `> 10737418240` bytes (`400`) and non-video MIME types.
- `POST /videos/:id/uploads/complete` rejects unauthorized non-owners (`403`), completes S3 multipart assembly, updates `status` to `processing`, and enqueues the BullMQ job.

---

### SI-03.6 — Video Queries, RFC 9110 Byte-Range Streaming, Download, and Thumbnail Delivery

**Description:** Implement strict HTTP `Range` parsing, `VideosService` queries and streaming/download/thumbnail retrieval, wire the remaining `VideosController` endpoints (guaranteeing static routes precede parameterized `:slug` routes), and register `VideosModule` inside `AppModule`.

**Technical actions:**

- Create `nestjs-project/src/videos/utils/range-parser.util.ts`: parses RFC 9110 `bytes=<start>-<end?>` against `totalSize`:
  - Returns `{ start, end, isPartial: true }` clamping open-ended requests (`bytes=start-`) to `Math.min(start + streamChunkBytes - 1, totalSize - 1)` (default chunk 2 MiB = `2097152` bytes).
  - Throws `InvalidRangeException` (`416 INVALID_RANGE`) for negative, reversed (`start > end`), suffix-beyond-bounds/malformed headers, or `start >= totalSize` (controller sets `Content-Range: bytes */${totalSize}`).
- Create `nestjs-project/src/videos/videos.service.ts`:
  - `findMyVideos(userId: string): Promise<Video[]>` resolving channel by `userId` and returning videos ordered by `created_at DESC` (all statuses).
  - `findOwnerVideoStatus(userId: string, videoId: string): Promise<Video>` verifying ownership (`404`/`403`).
  - `findPublicBySlug(slug: string): Promise<Video>` returning only when `status === VideoStatus.READY` (throws `404 VIDEO_NOT_FOUND` for unknown slug or non-`ready` videos so draft/processing/failed remain hidden).
  - `openVideoStream(slug: string, rangeHeader?: string)` + `openVideoDownload(slug: string)` + `openThumbnailStream(slug: string)`.
- Complete `nestjs-project/src/videos/videos.controller.ts`:
  - Route ordering: `@Get('my')` MUST be declared before `@Get(':slug')` and `@Get(':id/status')`.
  - `@Public()` + `@SkipThrottle()` ONLY on `GET /videos/:slug`, `GET /videos/:slug/stream`, `GET /videos/:slug/download`, `GET /videos/:slug/thumbnail`.
  - Streaming pipes S3 `Readable` directly to Express `Response` (`res`) and registers `res.on('close', () => stream.destroy())`.
- Create `nestjs-project/src/videos/videos.module.ts` importing `TypeOrmModule.forFeature([Video])`, `ChannelsModule`, `StorageModule`, `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })` and register `VideosModule` in `nestjs-project/src/app.module.ts`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/utils/range-parser.util.spec.ts` | Unit | Explicit range, open-ended 2 MiB clamping, boundary last byte, invalid/out-of-bounds `416` |
| `src/videos/videos.service.spec.ts` | Unit | Public slug hiding `draft`/`processing`/`failed`, owner checks, download/thumbnail guard errors |
| `src/videos/videos.controller.spec.ts` | Unit | HTTP status `206` headers (`Accept-Ranges`, `Content-Range`, `Content-Length`), `200` full stream, `416` header, attachment header |
| `src/videos/videos.module.spec.ts` | Unit | Module compiles with DI wiring |

**Dependencies:** SI-03.5

**Acceptance criteria:**

- `GET /videos/:slug/stream` returns `206 Partial Content` with exact `Accept-Ranges: bytes` and `Content-Range` headers for `Range` requests, and `416` for invalid ranges.
- `GET /videos/:slug/download` returns `200 OK` with `Content-Disposition: attachment; filename="..."`.
- `GET /videos/:slug` hides `draft`/`processing`/`failed` records (`404`) and returns full metadata/URLs once `ready`.

---

### SI-03.7 — Full Real-Infrastructure Video E2E Suite & OpenAPI Verification

**Description:** Create an end-to-end test suite exercising the entire real stack (HTTP API + PostgreSQL + MinIO + Redis + real BullMQ `VideoProcessingProcessor` + real FFmpeg binary) with zero external service mocks, verifying Swagger/OpenAPI export compatibility and non-blocking upload contracts.

**Technical actions:**

- Create `nestjs-project/test/videos.e2e-spec.ts`:
  - Registers & confirms two distinct users via existing auth endpoints + logs in to obtain JWT access tokens.
  - Resets `ThrottlerStorage` in `beforeEach` and uses `cleanAllTables(dataSource)`.
  - Generates real synthetic MP4 buffer via `ffmpeg -f lavfi -i testsrc=duration=2:size=320x240 -f lavfi -i sine=frequency=440:duration=2 -c:v libx264 -pix_fmt yuv420p -movflags +faststart ...` (so zero large binary fixtures are committed to Git).
  - Full happy-path E2E:
    1. `POST /videos/uploads/initiate` (confirming `status: 'draft'`, 11-char unique `slug`, and non-blocking accept of up to `10737418240` bytes metadata; also rejecting `> 10GB` with `400`).
    2. `POST /videos/:id/uploads/part-url` -> real HTTP `PUT` to presigned MinIO URL (via `S3_ENDPOINT` / `fetch`) -> captures `ETag`.
    3. Verify unauthenticated `GET /videos/:slug` and `GET /videos/:slug/stream` return `404` while `draft`/`processing`, whereas owner `GET /videos/:id/status` and `GET /videos/my` return the video.
    4. Cross-user authorization checks: User B receives `403 VIDEO_ACCESS_DENIED` on User A's `:id` routes; unauthenticated user receives `401`.
    5. `POST /videos/:id/uploads/complete` transitions `draft -> processing`, real `VideoProcessingProcessor` (running against real Redis/MinIO/FFmpeg) processes job and sets `status = 'ready'` with `duration_seconds`, `metadata`, and `thumbnail_key`.
    6. Public `GET /videos/:slug` returns `200`, `GET /videos/:slug/stream` with `Range: bytes=0-1023` returns `206 Partial Content` with exact 1024-byte slice & headers, invalid range returns `416`, `GET /videos/:slug/download` returns full video with `Content-Disposition: attachment`, and `GET /videos/:slug/thumbnail` returns valid JPEG (`image/jpeg`, `FF D8 FF`).
    7. Corrupt file upload (`random bytes`) transitions to `failed` with `processing_error`, and owner retry + abort lifecycle behaves per spec.
- Re-run `swagger.e2e-spec.ts` and `openapi-export.integration-spec.ts` confirming all new Video DTOs and routes export cleanly into OpenAPI without circular/schema errors.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `test/videos.e2e-spec.ts` | E2E | Complete upload -> MinIO PUT -> BullMQ/FFmpeg processing -> ready -> Range 206 streaming -> download -> thumbnail -> corrupt failure -> ownership/auth isolation |
| `test/swagger.e2e-spec.ts` + `src/openapi-export.integration-spec.ts` | E2E / Integration | OpenAPI document includes `/videos/*` paths cleanly |

**Dependencies:** SI-03.6

**Acceptance criteria:**

- `npm run test:e2e -- --runInBand` passes 100% including `test/videos.e2e-spec.ts` against live Compose PostgreSQL, MinIO, Redis, and FFmpeg.

---

### SI-03.8 — AI Documentation Sync, Architecture Diagram Update, and Definition of Done Audit

**Description:** Update root and subproject AI documentation (`CLAUDE.md`, `AGENTS.md`, `nestjs-project/CLAUDE.md`, `nestjs-project/AGENTS.md`) and `docs/diagrams/software-arch.mermaid` strictly reflecting the implemented files, endpoints, Compose services, worker entrypoint, queue, and storage; update `progress.md` and run the complete Definition of Done check.

**Technical actions:**

- Update `docs/diagrams/software-arch.mermaid`: replace `ContainerQueue(queue, "Message Queue", "TBD", ...)` with `"Redis + BullMQ"` (matching `TD-01`).
- Update `CLAUDE.md`, `AGENTS.md`, `nestjs-project/CLAUDE.md`, and `nestjs-project/AGENTS.md`:
  - Document new Phase 03 modules (`storage/`, `videos/`, `worker.main.ts`), `videos` endpoints, `video-worker`, `redis`, `minio` services, and worker/test verification commands.
  - Cross-check every mentioned file path, symbol, service name, and command against the actual codebase (zero non-existent paths or behaviors).
- Update `docs/phases/phase-03-videos/progress.md` marking `Status: completed` and `SIs: 8/8 completed` with observed test counts per SI.
- Run complete Definition of Done inside `nestjs-api`:
  - `docker compose exec -T nestjs-api npm run migration:run`
  - `docker compose exec -T nestjs-api npm test -- --runInBand`
  - `docker compose exec -T nestjs-api npm run test:e2e -- --runInBand`
  - `docker compose exec -T nestjs-api npx tsc --noEmit`
  - `docker compose exec -T nestjs-api npm run lint`
  - `docker compose exec -T nestjs-api npm run build`

**Dependencies:** SI-03.7

**Acceptance criteria:**

- All unit, integration, and E2E suites pass inside Docker (`--runInBand`).
- `npx tsc --noEmit`, `npm run lint`, and `npm run build` exit 0.
- `CLAUDE.md` / `AGENTS.md` / `software-arch.mermaid` match the implemented Phase 03 codebase 1:1.

---

## Technical Specifications

### Data Model

#### Enum: `videos_status_enum` (PostgreSQL `"public"."videos_status_enum"`)

| Value | Description |
|-------|-------------|
| `draft` | Video pre-registered at upload initiation; upload in progress or abandoned |
| `processing` | Multipart upload completed & verified; queued for / running FFmpeg worker |
| `ready` | Metadata & thumbnail generated successfully; available for public streaming/download |
| `failed` | Worker processing exhausted retries or encountered invalid/corrupt media |

#### Table: `videos` (Entity `Video` in `src/videos/entities/video.entity.ts`)

| Column | PG Type | Nullable | Default | Constraints / Notes |
|--------|---------|----------|---------|---------------------|
| `id` | `uuid` | No | `uuid_generate_v4()` | `PRIMARY KEY` |
| `channel_id` | `uuid` | No | — | `FOREIGN KEY REFERENCES channels(id) ON DELETE CASCADE`, indexed (`IDX_videos_channel_id`) |
| `slug` | `varchar(16)` | No | — | `UNIQUE` (`UQ_videos_slug`); 11-char Base64url random URL identifier |
| `title` | `varchar(150)` | No | — | Video title validated at initiate |
| `description` | `text` | Yes | `null` | Optional description |
| `status` | `videos_status_enum` | No | `'draft'` | Lifecycle state; indexed (`IDX_videos_status`) |
| `storage_key` | `varchar(512)` | No | — | `UNIQUE` (`UQ_videos_storage_key`); `videos/{channelId}/{videoId}/source.{ext}` |
| `thumbnail_key` | `varchar(512)` | Yes | `null` | `thumbnails/{channelId}/{videoId}/thumb.jpg` |
| `upload_id` | `varchar(255)` | Yes | `null` | Active S3 multipart upload ID while `status = 'draft'` |
| `mime_type` | `varchar(100)` | No | — | e.g., `video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska` |
| `size_bytes` | `bigint` | No | `0` | Stored as `bigint` in PG (TypeORM transformer or numeric string parsing helper returning `number` safely up to $2^{53}-1$) |
| `duration_seconds` | `double precision` | Yes | `null` | Extracted by `ffprobe` |
| `metadata` | `jsonb` | Yes | `null` | `VideoMetadata` JSON object (`width`, `height`, `videoCodec`, `audioCodec`, `fps`, `bitrate`, `formatName`, `hasAudio`) |
| `processing_error` | `varchar(1000)` | Yes | `null` | Populated on `failed`, cleared on retry |
| `created_at` | `timestamp` | No | `now()` | `@CreateDateColumn()`, composite index `(channel_id, created_at)` |
| `updated_at` | `timestamp` | No | `now()` | `@UpdateDateColumn()` |

**Relationship with `Channel`:** Many `Video` records belong to one `Channel` (`video.channel_id -> channels.id`, `ON DELETE CASCADE`). Auth owner checks resolve `user.sub` (`JwtPayload`) -> `Channel` via `ChannelsService.findByUserId(user.sub)`.

---

### API Contracts

> Base URL follows global NestJS routes (`Swagger` excluded prefix rules unchanged). All authenticated routes extract `JwtPayload { sub, email }` via `@CurrentUser()` and resolve `channel` from `sub`. Static routes (`GET /videos/my`, `POST /videos/uploads/initiate`) MUST be declared before parameterized routes (`:id`, `:slug`).

#### 1. POST /videos/uploads/initiate (SI-03.5)

- **Headers:** `Authorization: Bearer <accessToken>`, `Content-Type: application/json`
- **Body:** `{ title: string, description?: string, filename: string, mimeType: string, fileSizeBytes: number }`
- **Response `201 Created`:**
  ```json
  {
    "videoId": "uuid",
    "slug": "xK9_mP2qL7a",
    "uploadId": "minio-multipart-upload-id",
    "status": "draft",
    "storageKey": "videos/<channelId>/<videoId>/source.mp4",
    "partSizeBytes": 10485760,
    "totalParts": 12
  }
  ```
- **Errors:** `400 VALIDATION_ERROR` (bad DTO / `fileSizeBytes > 10737418240` or `<= 0`), `401` (missing/invalid JWT), `415 VIDEO_UNSUPPORTED_MEDIA_TYPE`.

#### 2. POST /videos/:id/uploads/part-url (SI-03.5)

- **Headers:** `Authorization: Bearer <accessToken>`, `Content-Type: application/json`
- **Body:** `{ partNumber: number }` (`1..10000`)
- **Response `200 OK`:** `{ "url": "http://localhost:9000/...", "partNumber": 1, "expiresInSeconds": 3600 }`
- **Errors:** `400 VALIDATION_ERROR` / `UPLOAD_INVALID_PART_NUMBER`, `401`, `403 VIDEO_ACCESS_DENIED`, `404 VIDEO_NOT_FOUND` / `UPLOAD_SESSION_NOT_FOUND`, `409 VIDEO_INVALID_STATUS`.

#### 3. POST /videos/:id/uploads/complete (SI-03.5)

- **Headers:** `Authorization: Bearer <accessToken>`, `Content-Type: application/json`
- **Body:** `{ parts: [{ partNumber: number, eTag: string }] }`
- **Response `200 OK`:** `{ "videoId": "uuid", "slug": "xK9_mP2qL7a", "status": "processing", "sizeBytes": 123456 }`
- **Errors:** `400 VALIDATION_ERROR` / `UPLOAD_COMPLETION_FAILED` / `VIDEO_FILE_TOO_LARGE`, `401`, `403 VIDEO_ACCESS_DENIED`, `404 VIDEO_NOT_FOUND` / `UPLOAD_SESSION_NOT_FOUND`, `409 VIDEO_INVALID_STATUS`, `502 STORAGE_OPERATION_FAILED`.

#### 4. POST /videos/:id/uploads/abort (SI-03.5)

- **Headers:** `Authorization: Bearer <accessToken>`
- **Response `204 No Content`**
- **Errors:** `401`, `403 VIDEO_ACCESS_DENIED`, `404 VIDEO_NOT_FOUND`, `409 VIDEO_INVALID_STATUS`.

#### 5. POST /videos/:id/retry-processing (SI-03.5)

- **Headers:** `Authorization: Bearer <accessToken>`
- **Response `202 Accepted`:** `{ "videoId": "uuid", "status": "processing" }`
- **Errors:** `401`, `403 VIDEO_ACCESS_DENIED`, `404 VIDEO_NOT_FOUND`, `409 VIDEO_INVALID_STATUS` (not `'failed'`).

#### 6. GET /videos/my (SI-03.6)

- **Headers:** `Authorization: Bearer <accessToken>`
- **Response `200 OK`:** Array of owner's videos (`id`, `slug`, `title`, `description`, `status`, `mimeType`, `sizeBytes`, `durationSeconds`, `metadata`, `processingError`, `thumbnailUrl`, `streamUrl`, `downloadUrl`, `createdAt`, `updatedAt`).
- **Errors:** `401`.

#### 7. GET /videos/:id/status (SI-03.6)

- **Headers:** `Authorization: Bearer <accessToken>`
- **Response `200 OK`:** Single owner video status object (same shape as items in `GET /videos/my`).
- **Errors:** `401`, `403 VIDEO_ACCESS_DENIED`, `404 VIDEO_NOT_FOUND`.

#### 8. GET /videos/:slug (SI-03.6 — `@Public()`, `@SkipThrottle()`)

- **Response `200 OK`:** Public metadata & URLs (`id`, `slug`, `title`, `description`, `status: 'ready'`, `mimeType`, `sizeBytes`, `durationSeconds`, `metadata`, `channel: { id, name, nickname }`, `streamUrl`, `downloadUrl`, `thumbnailUrl`, `createdAt`).
- **Errors:** `404 VIDEO_NOT_FOUND` (when slug does not exist OR `status !== 'ready'`).

#### 9. GET /videos/:slug/stream (SI-03.6 — `@Public()`, `@SkipThrottle()`)

- **Request headers:** optional `Range: bytes=<start>-<end?>`
- **Response `206 Partial Content`** (when valid `Range` provided) or **`200 OK`** (when `Range` omitted):
  - Headers: `Accept-Ranges: bytes`, `Content-Type: <mimeType>`, `Content-Length: <chunkLength>`, `Content-Range: bytes <start>-<end>/<total>` (on `206`).
- **Errors:** `404 VIDEO_NOT_FOUND` (unknown or not `ready`), `416 INVALID_RANGE` (with `Content-Range: bytes */<total>`).

#### 10. GET /videos/:slug/download (SI-03.6 — `@Public()`, `@SkipThrottle()`)

- **Response `200 OK`:** Binary video stream with `Content-Type: <mimeType>`, `Content-Length: <total>`, `Content-Disposition: attachment; filename="<slug>.<ext>"`.
- **Errors:** `404 VIDEO_NOT_FOUND`.

#### 11. GET /videos/:slug/thumbnail (SI-03.6 — `@Public()`, `@SkipThrottle()`)

- **Response `200 OK`:** Binary JPEG stream (`Content-Type: image/jpeg`, `Cache-Control: public, max-age=86400`).
- **Errors:** `404 VIDEO_NOT_FOUND`, `404 VIDEO_THUMBNAIL_NOT_FOUND`.

#### Validation Rules — Video Uploads

| Field | Rule |
|-------|------|
| `title` | Non-empty trimmed string, 1..150 chars |
| `description` | Optional string, max 5000 chars |
| `filename` | Non-empty string, 1..255 chars |
| `mimeType` | One of `video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska` |
| `fileSizeBytes` | Integer `1 <= n <= 10737418240` (10 GiB) |
| `partNumber` | Integer `1 <= n <= 10000` |
| `parts` | Non-empty array (1..10000 items) of `{ partNumber: 1..10000, eTag: non-empty string }` |

---

### Authorization Matrix

| Endpoint | Public | Authenticated (Owner) | Rate Limit | Notes |
|----------|--------|-----------------------|------------|-------|
| `POST /videos/uploads/initiate` | | ✓ (Own channel) | Default (`10/min`) | Creates `draft` bound to `user.sub` channel |
| `POST /videos/:id/uploads/part-url` | | ✓ (Own channel) | `@Throttle(120/min)` | Multipart uploads require high part-signing budget |
| `POST /videos/:id/uploads/complete` | | ✓ (Own channel) | Default (`10/min`) | Owner only (`403` otherwise) |
| `POST /videos/:id/uploads/abort` | | ✓ (Own channel) | Default (`10/min`) | Owner only (`403` otherwise) |
| `POST /videos/:id/retry-processing` | | ✓ (Own channel) | Default (`10/min`) | Owner only; `status === 'failed'` |
| `GET /videos/my` | | ✓ (Own channel) | Default (`10/min`) | Lists all statuses for owner |
| `GET /videos/:id/status` | | ✓ (Own channel) | Default (`10/min`) | Owner only (`403` otherwise) |
| `GET /videos/:slug` | ✓ (`ready` only) | ✓ (`ready` only) | `@SkipThrottle()` | `404` if not `'ready'` |
| `GET /videos/:slug/stream` | ✓ (`ready` only) | ✓ (`ready` only) | `@SkipThrottle()` | `206` Byte-Range seeks cannot be throttled at 10/min |
| `GET /videos/:slug/download` | ✓ (`ready` only) | ✓ (`ready` only) | `@SkipThrottle()` | `404` if not `'ready'` |
| `GET /videos/:slug/thumbnail` | ✓ (`ready` only) | ✓ (`ready` only) | `@SkipThrottle()` | `404` if not `'ready'` or thumbnail absent |

---

### Error Catalog

**Error response format:** `{ statusCode: number, error: string, message: string }` (or `error: "VALIDATION_ERROR"` with `message: string[]` from `ValidationExceptionFilter`).

| Code | HTTP | Message | Trigger |
|------|------|---------|---------|
| `VIDEO_NOT_FOUND` | 404 | Video not found | Video ID/slug missing, or public `/videos/:slug*` access when `status !== 'ready'` |
| `VIDEO_ACCESS_DENIED` | 403 | You do not have permission to access this video | Authenticated user does not own the video's `channel_id` |
| `VIDEO_INVALID_STATUS` | 409 | Video operation is invalid for current status | Upload `part-url`/`complete`/`abort` when not `'draft'`, or retry when not `'failed'` |
| `VIDEO_NOT_READY` | 409 | Video is not ready for playback | Internal/owner guard when attempting playback action before `'ready'` |
| `VIDEO_THUMBNAIL_NOT_FOUND` | 404 | Video thumbnail not found | `GET /videos/:slug/thumbnail` when `thumbnail_key` is null or missing in storage |
| `VIDEO_FILE_TOO_LARGE` | 400 | Video file size exceeds the maximum limit of 10GB | `fileSizeBytes > 10737418240` or completed `HeadObject.contentLength > 10737418240` |
| `VIDEO_UNSUPPORTED_MEDIA_TYPE` | 415 | Unsupported video media type | `mimeType` outside allowed video MIME types |
| `UPLOAD_SESSION_NOT_FOUND` | 404 | Upload session not found | `part-url`/`complete` called when `upload_id` is null or missing in MinIO/S3 |
| `UPLOAD_INVALID_PART_NUMBER` | 400 | Invalid multipart upload part number | `partNumber < 1` or `> 10000` |
| `UPLOAD_COMPLETION_FAILED` | 400 | Failed to complete multipart upload | S3 rejects invalid `ETag`/part list during `CompleteMultipartUploadCommand` |
| `STORAGE_OPERATION_FAILED` | 502 | Object storage operation failed | Unexpected S3/MinIO transport or service error |
| `INVALID_RANGE` | 416 | Requested byte range is not satisfiable | Malformed or out-of-bounds `Range` header on `/stream` |

---

### Events/Messages

#### `video-processing` / `process-video`

**Payload:**

```json
{
  "videoId": "uuid",
  "channelId": "uuid",
  "storageKey": "videos/<channelId>/<videoId>/source.mp4",
  "mimeType": "video/mp4"
}
```

**Producer:** `VideoProcessingProducer` via `@InjectQueue('video-processing')` (per `phase-03-videos/TD-01` and `TD-03`)  
**Consumer:** `VideoProcessingProcessor` (`extends WorkerHost` inside `video-worker` container, `concurrency: 2`, per `phase-03-videos/TD-01` and `TD-04`)  
**Trigger:** Immediately after `VideosUploadService.completeUpload()` verifies `HeadObject` size (`<= 10 GiB`) and transitions the `videos` record from `draft` to `processing` (or on `retryProcessing()` transitioning `failed -> processing`).  
**Delivery semantics:** `at-least-once` (per `phase-03-videos/TD-01` and `TD-07`). Retries up to `3` attempts with exponential backoff (`2000ms` base delay) for transient MinIO/Redis errors; deterministic malformed-media/missing-object errors throw `UnrecoverableError` to fail immediately without useless retries. Processor performs an idempotency guard (`video.status === 'processing'`) before executing FFmpeg.

---

## Dependency Map

```
SI-03.1 (Deps, Config, Compose: Redis + MinIO + video-worker + ffmpeg)
├── SI-03.2 (Video Entity, Enum, Slug, Exceptions, Migration, Test Harness)
├── SI-03.3 (StorageModule & S3/MinIO Dual-Endpoint Service)
└── [both feed SI-03.4]

SI-03.2 + SI-03.3
└── SI-03.4 (BullMQ Producer, FFmpegService, VideoProcessingProcessor, Worker Entrypoint)
    └── SI-03.5 (Multipart Upload Lifecycle & Draft Pre-Registration)
        └── SI-03.6 (Video Queries, Range Streaming 206, Download & Thumbnail)
            └── SI-03.7 (Full Real-Infra E2E Suite & OpenAPI Verification)
                └── SI-03.8 (AI Docs Sync, Mermaid Update & DoD Audit)
```

Linearized implementation order: `SI-03.1` → `SI-03.2`, `SI-03.3` (parallel) → `SI-03.4` → `SI-03.5` → `SI-03.6` → `SI-03.7` → `SI-03.8`.

---

## Deliverables

- [ ] `docs/decisions/technical-decisions-phase-03-videos.md` covering queue, upload strategy, storage, streaming, worker/FFmpeg/thumbnail, slug, and status lifecycle
- [ ] `docs/phases/phase-03-videos/` artifacts complete (`context.md`, `validation.md` with `status: clean`, `library-refs.md`, `phase-03-videos.md`, `progress.md`)
- [ ] Docker Compose services running via `docker compose up -d` (`nestjs-api`, `db`, `mailpit`, `redis`, `minio`, `minio-init`, `video-worker`)
- [ ] Migration `<timestamp>-CreateVideos.ts` creates `videos` table + `videos_status_enum` linked to `channels(id)`
- [ ] Direct-to-storage S3 multipart upload supporting up to 10GB (`10,737,418,240` bytes) without buffering media bytes through `nestjs-api`
- [ ] Automatic pre-registration of video record as `draft` at upload initiation
- [ ] Background BullMQ + FFmpeg/ffprobe worker extracting `duration_seconds` + JSONB `metadata` and uploading JPEG thumbnail (`status: processing -> ready | failed`)
- [ ] Collision-free 11-char URL-safe `slug` per video enforced with DB `UNIQUE` constraint
- [ ] HTTP `Range` streaming (`206 Partial Content`, `Accept-Ranges: bytes`, `416` on invalid range), streaming attachment download (`Content-Disposition: attachment`), and thumbnail delivery
- [ ] Real-infra unit, integration, and E2E suites green (`docker compose exec -T nestjs-api npm test -- --runInBand` & `npm run test:e2e -- --runInBand`)
- [ ] Clean TypeScript compilation (`npx tsc --noEmit`), ESLint (`npm run lint`), and production build (`npm run build`)
- [ ] `CLAUDE.md`, `AGENTS.md`, `nestjs-project/CLAUDE.md`, `nestjs-project/AGENTS.md`, and `docs/diagrams/software-arch.mermaid` updated coherently with actual codebase
- [ ] Git Flow respected (`feature/phase-03-videos` branched from `dev`, zero commits on `main`)

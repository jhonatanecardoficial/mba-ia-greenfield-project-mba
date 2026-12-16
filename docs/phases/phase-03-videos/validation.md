---
kind: phase
name: phase-03-videos
status: clean
issue_count: 0
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-16T00:08:59Z"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-16T00:08:28Z"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-16T00:08:59Z"
issues: []
advisories: []
---

# phase-03-videos — Validation

## Findings

### Inconsistencies

_None._

### Ambiguities

_None._

### Missing Decisions

_None._

### Dependency Gaps

_None._

### Inherited Constraint Conflicts

_None._

### Unresolved Open Questions

_None._

### UI Coverage Gaps

_None._

## Resolved Issues

The following architectural, security, infrastructure, and library compatibility issues were identified during cross-checking against existing Phase 01–02 code and resolved in `technical-decisions-phase-03-videos.md`, `context.md`, and `library-refs.md`:

- **V-01 — Global `ThrottlerGuard` (10 req/min) vs Multipart Signing & Range Streaming:** `AuthModule` registers `ThrottlerGuard` as a global `APP_GUARD` defaulting to 10 requests/min. Without explicit overrides, multi-part uploads (`POST /videos/:id/uploads/part-url`) and HTML5 `<video>` byte-range seeks (`GET /videos/:slug/stream`) would hit spurious HTTP 429 errors. **Resolution:** Configure a higher `@Throttle({ default: { limit: 120, ttl: 60000 } })` on upload chunk endpoints (`part-url`) and `@SkipThrottle()` on playback streaming/download/thumbnail routes; reset `ThrottlerStorage` in `beforeEach` of `test/videos.e2e-spec.ts`.
- **V-02 — MinIO SigV4 `Host` Mismatch & AWS SDK v3 Flexible Checksums:** Inside Docker, API/Worker services reach MinIO via `http://minio:9000`, whereas host/external HTTP clients upload presigned URLs against `http://localhost:9000`. Additionally, recent `@aws-sdk/client-s3` v3 defaults append flexible checksum headers/query params rejected by plain HTTP PUT uploads to MinIO. **Resolution (`TD-02`):** Configure dual S3 clients (`S3_ENDPOINT` for internal container ops + `S3_PUBLIC_ENDPOINT` exclusively for client presigning), `forcePathStyle: true`, and `requestChecksumCalculation: 'WHEN_REQUIRED'` / `responseChecksumValidation: 'WHEN_REQUIRED'`.
- **V-03 — Legacy `@nestjs/bull` Rule Discrepancy vs `@nestjs/bullmq`:** The repository rule `.agents/skills/nestjs-best-practices/rules/micro-use-queues.md` uses legacy `@nestjs/bull` decorators (`@Process`, `@OnQueueCompleted`), which do not exist in `@nestjs/bullmq@^11.x`. **Resolution:** Documented verified Context7 `@nestjs/bullmq` patterns (`extends WorkerHost`, `async process(job)`, `@OnWorkerEvent('failed')`) in `library-refs.md` and mandated them in `TD-01` / `TD-04` / `SI-03.4`.
- **V-04 — Visibility Leak Guard for Non-Ready Videos & Identity Resolution:** `JwtAuthGuard` protects all endpoints unless `@Public()` is applied, and `@CurrentUser()` returns `JwtPayload { sub, email }` (user ID, not channel ID). **Resolution:** Public `@Public()` read/stream/download/thumbnail routes require `status === 'ready'` (returning `404 VIDEO_NOT_FOUND` otherwise); owner draft/processing/failed inspection and upload mutations authenticate via JWT and resolve `Channel` from `user.sub` via `ChannelsService.findByUserId()`, enforcing strict `video.channel_id === channel.id` ownership (`403 VIDEO_ACCESS_DENIED`). Register static route `GET /videos/my` before parameterized `GET /videos/:slug`.
- **V-05 — O(1) Disk Safety for 10GB Worker Processing:** Downloading up to 10GB video files to worker local `/tmp` disk before running `ffprobe`/`ffmpeg` risks disk exhaustion. **Resolution (`TD-04`):** Feed short-lived internal presigned MinIO GET URLs directly to native `ffprobe`/`ffmpeg` via `child_process.execFile` so FFmpeg reads only required container headers and target keyframe byte ranges, outputting the JPEG thumbnail via `image2pipe`.
- **V-06 — Upstream Database Test Cleanliness (`ENUM` & `cleanAllTables`):** Pre-existing `migrations.integration-spec.ts` omitted PG `ENUM` drops in `beforeAll` and `try/finally` around `dataSource.destroy()`, causing open-handle hangs on errors; `create-test-data-source.ts` hardcodes managed tables in `cleanAllTables()`. **Resolution:** Fixed baseline `migrations.integration-spec.ts` and explicitly scoped updates to `MANAGED_TABLES` / `MANAGED_ENUM_TYPES` and `cleanAllTables()` into `SI-03.2`.
- **V-07 — Pre-existing ESLint Type-Checked Errors in Phase 02 Baseline:** Baseline `npm run lint` surfaced type-checked unsafe errors in Phase 02 files. **Resolution:** Resolved cleanly before planning via explicit typing in `channels.service.ts` and `create-test-data-source.ts`, unused/promise cleanups in Phase 02 specs, and a test-only ESLint override block in `eslint.config.mjs` keeping strict production linting intact (`npm run lint` exits 0).
